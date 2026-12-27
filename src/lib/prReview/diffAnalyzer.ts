import type { StaticFinding } from "../api/contracts.ts";
import type { AnalysisJobRecord, Phase4Store } from "../db/repositories.ts";
import { scanFileForSecrets, scanTreeForDangerousSinks } from "../index/staticScanner.ts";
import { isBinaryBuffer, isBinaryExtension } from "../index/tarballFetcher.ts";
import { createAstParserSession, detectAstLanguage } from "../index/treeSitterLoader.ts";
import { sanitizeSecretString } from "../api/http.ts";
import {
  createGoogleGeminiAdapter,
  estimateReservationMicrodollars,
  type LlmAdapter,
} from "../llm/adapter.ts";
import {
  getUtcDateKey,
  parseDailyBudgetUsd,
  reconcileDailyBudget,
  releaseReservedBudgetOnError,
  reserveDailyBudget,
  type RedisLike,
} from "../protection/redisProtection.ts";
import {
  DEFAULT_REPOMEDIC_CONFIG,
  isIgnoredRepoPath,
  MAX_REPOMEDIC_CONFIG_BYTES,
  parseRepomedicConfigYaml,
  type RepomedicRepoConfig,
} from "./configParser.ts";
import {
  isSupportedPrLockfile,
  runPrDependencyDeltaCheck,
  type PrDependencyCheckResult,
} from "./dependencyDiff.ts";
import {
  publishPrReviewToGitHub,
  type PublishPrReviewCheckpoint,
  type PrReviewReportPayload,
} from "./githubPublisher.ts";

export const MAX_PR_FILES_FETCH = 100;
export const MAX_PR_FILE_BYTES = 250 * 1024;
export const MAX_PR_JSON_RESPONSE_BYTES = 5 * 1024 * 1024;
export const PR_PUBLISH_RESERVE_MS = 1_800;

export interface GitHubPrChangedFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

export interface HunkRange {
  startLine: number;
  endLine: number;
}

export function parsePatchAddedHunks(patch: string | undefined): HunkRange[] {
  if (typeof patch !== "string" || !patch) return [];
  const ranges: HunkRange[] = [];
  const regex = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,(\d+))?\s+@@/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(patch)) !== null) {
    const start = Number.parseInt(match[1], 10);
    const len = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
    if (Number.isFinite(start) && start > 0 && len > 0) {
      ranges.push({ startLine: start, endLine: start + len - 1 });
    }
  }
  return ranges;
}

export function isLineInHunks(startLine: number, endLine: number, hunks: HunkRange[]): boolean {
  if (!hunks || hunks.length === 0) return false;
  return hunks.some((h) => startLine <= h.endLine && endLine >= h.startLine);
}

async function fetchGitHubFileRawText(
  owner: string,
  repo: string,
  path: string,
  ref: string,
  maxBytes: number,
  options: {
    githubToken: string | null;
    fetchFn: typeof globalThis.fetch;
    signal?: AbortSignal;
  }
): Promise<{ ok: true; text: string } | { ok: false; status: number; reason: string }> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.raw+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (options.githubToken) {
    headers.Authorization = `Bearer ${options.githubToken}`;
  }
  const encodedPath = path
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo
  )}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`;

  const res = await options.fetchFn(url, { headers, signal: options.signal });
  if (!res.ok) {
    return { ok: false, status: res.status, reason: `http_${res.status}` };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    return { ok: false, status: 413, reason: "file_size_exceeded" };
  }
  if (isBinaryBuffer(buf)) {
    return { ok: false, status: 415, reason: "binary_file_skipped" };
  }
  return { ok: true, text: buf.toString("utf8") };
}

async function generateOptionalPrAiSummary(
  report: PrReviewReportPayload,
  deps: {
    env: Record<string, string | undefined>;
    redis: RedisLike;
    createLlmAdapterFn?: (mode: "fast" | "reasoning") => LlmAdapter;
    signal?: AbortSignal;
    nowMs: number;
  }
): Promise<{ text: string; modelId: string; evidenceIds: string[] } | null> {
  if (report.staticFindings.length === 0 && report.dependencyCheck.findings.length === 0) {
    return null;
  }
  let adapter: LlmAdapter;
  try {
    adapter = deps.createLlmAdapterFn
      ? deps.createLlmAdapterFn("fast")
      : createGoogleGeminiAdapter("fast", { env: deps.env });
  } catch {
    return null;
  }

  const evidenceFacts = [
    ...report.staticFindings.slice(0, 12).map((f) => ({
      evidenceId: f.id,
      level: "STATIC",
      ruleId: f.ruleId,
      severity: f.severity,
      filePath: f.filePath,
      line: f.startLine,
      summary: f.title,
    })),
    ...report.dependencyCheck.findings.slice(0, 8).map((v) => ({
      evidenceId: v.evidenceId,
      level: "VERIFIED",
      advisoryId: v.advisoryId,
      package: `${v.packageName}@${v.installedVersion}`,
      severity: v.severity,
    })),
  ];

  const validIds = new Set(evidenceFacts.map((e) => e.evidenceId));
  const userPrompt = JSON.stringify({
    prNumber: report.prNumber,
    headSha: report.headSha.slice(0, 7),
    findings: evidenceFacts,
  });
  const systemInstruction =
    'Summarize ONLY the provided verified/static PR findings in <= 3 concise sentences as JSON {"summary": string, "evidenceIds": string[]}. Never invent findings or expose secrets.';

  const dailyBudgetUsd = parseDailyBudgetUsd(deps.env);
  const dateKey = getUtcDateKey(deps.nowMs);
  const reserveMicrodollars = estimateReservationMicrodollars(
    systemInstruction.length + userPrompt.length,
    adapter.config
  );

  let reserved = false;
  let llmInvoked = false;
  try {
    const reservation = await reserveDailyBudget(deps.redis, {
      reserveMicrodollars,
      dailyBudgetUsd,
      dateKey,
    });
    if (!reservation.allowed) return null;
    reserved = true;

    llmInvoked = true;
    const llmRes = await adapter.generateStructuredExplain({
      systemInstruction,
      userPrompt,
      signal: deps.signal,
    });

    await reconcileDailyBudget(deps.redis, {
      reservedMicrodollars: reserveMicrodollars,
      actualMicrodollars: llmRes.telemetry.estimatedMicrodollars,
      inputTokens: llmRes.telemetry.inputTokens,
      outputTokens: llmRes.telemetry.outputTokens,
      dailyBudgetUsd,
      dateKey,
    }).catch(() => {});

    const parsed = JSON.parse(llmRes.rawText) as { summary?: unknown; evidenceIds?: unknown };
    const text =
      typeof parsed?.summary === "string" && parsed.summary.trim().length >= 10
        ? sanitizeSecretString(parsed.summary.trim())
        : null;
    const cited = Array.isArray(parsed?.evidenceIds)
      ? parsed.evidenceIds.filter((id): id is string => typeof id === "string" && validIds.has(id))
      : [];

    if (!text || cited.length === 0) return null;
    return { text, modelId: adapter.config.modelId, evidenceIds: cited };
  } catch {
    if (reserved && !llmInvoked) {
      await releaseReservedBudgetOnError(deps.redis, {
        reservedMicrodollars: reserveMicrodollars,
        dateKey,
        dailyBudgetUsd,
      }).catch(() => {});
    }
    return null;
  }
}

export interface PrReviewRunnerDeps {
  env?: Record<string, string | undefined>;
  store: Phase4Store;
  redis: RedisLike;
  fetchFn?: typeof globalThis.fetch;
  scanOsvFn?: Parameters<typeof runPrDependencyDeltaCheck>[1]["scanOsvFn"];
  createLlmAdapterFn?: (mode: "fast" | "reasoning") => LlmAdapter;
  publishFn?: typeof publishPrReviewToGitHub;
  nowMs?: number;
}

export async function executePrReviewJob(
  ctx: {
    job: AnalysisJobRecord;
    githubToken: string | null;
    owner: string;
    repo: string;
    isPrivate: boolean;
    budgetMs: number;
  },
  deps: PrReviewRunnerDeps
): Promise<
  | { outcome: "completed"; checkpointJson: Record<string, unknown> }
  | { outcome: "reschedule"; checkpointJson: Record<string, unknown>; reason: string }
> {
  const startedAt = Date.now();
  const env = deps.env || process.env;
  const fetchFn = deps.fetchFn || globalThis.fetch;
  const nowMs = deps.nowMs ?? startedAt;
  const { job, githubToken, owner, repo, budgetMs } = ctx;
  const prNumber = job.prNumber ?? 0;
  const isFinalAttempt = job.attempts >= job.maxAttempts;
  const remainingMs = () => budgetMs - (Date.now() - startedAt);
  const overallCtrl = new AbortController();
  const overallTimer = setTimeout(() => overallCtrl.abort(), Math.max(500, budgetMs));

  const ghHeaders: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (githubToken) {
    ghHeaders.Authorization = `Bearer ${githubToken}`;
  }

  try {
    // Resolve base SHA if missing from job
    let baseSha = job.baseSha;
    if (!baseSha && prNumber > 0) {
      const prRes = await fetchFn(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
          repo
        )}/pulls/${prNumber}`,
        { headers: ghHeaders, signal: overallCtrl.signal }
      );
      if (!prRes.ok) {
        throw new Error(`Failed to fetch PR #${prNumber} metadata (HTTP ${prRes.status})`);
      }
      const prData = (await prRes.json()) as { base?: { sha?: string } };
      baseSha = typeof prData?.base?.sha === "string" ? prData.base.sha : null;
    }

    // Fetch PR changed files (bounded at 100 entries)
    const filesRes = await fetchFn(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
        repo
      )}/pulls/${prNumber}/files?per_page=${MAX_PR_FILES_FETCH}`,
      { headers: ghHeaders, signal: overallCtrl.signal }
    );
    if (!filesRes.ok) {
      throw new Error(`Failed to fetch PR #${prNumber} changed files (HTTP ${filesRes.status})`);
    }
    const filesRaw = Buffer.from(await filesRes.arrayBuffer());
    if (filesRaw.length > MAX_PR_JSON_RESPONSE_BYTES) {
      throw new Error("GitHub PR files payload exceeded 5 MB limit.");
    }
    const changedFiles = JSON.parse(filesRaw.toString("utf8")) as GitHubPrChangedFile[];
    const safeFiles = Array.isArray(changedFiles) ? changedFiles : [];

    const partialReasons = new Set<string>(
      Array.isArray(job.checkpointJson?.partialReasons)
        ? (job.checkpointJson.partialReasons as string[])
        : []
    );
    let partial = Boolean(job.checkpointJson?.partial);
    if (safeFiles.length >= MAX_PR_FILES_FETCH) {
      partial = true;
      partialReasons.add("pr_file_list_cap_100");
    }

    // Load optional `.repomedic.yml` safely from head commit
    let config: RepomedicRepoConfig = DEFAULT_REPOMEDIC_CONFIG;
    let configStatus: { found: boolean; valid: boolean; error: string | null } = {
      found: false,
      valid: true,
      error: null,
    };
    const cfgFetch = await fetchGitHubFileRawText(
      owner,
      repo,
      ".repomedic.yml",
      job.commitSha,
      MAX_REPOMEDIC_CONFIG_BYTES,
      { githubToken, fetchFn, signal: overallCtrl.signal }
    );
    if (cfgFetch.ok) {
      const parsedCfg = parseRepomedicConfigYaml(cfgFetch.text);
      configStatus = { found: true, valid: parsedCfg.valid, error: parsedCfg.error };
      config = parsedCfg.config;
    } else if (cfgFetch.status !== 404) {
      configStatus = {
        found: true,
        valid: false,
        error: cfgFetch.reason === "file_size_exceeded"
          ? ".repomedic.yml exceeds 16 KB size cap."
          : `.repomedic.yml fetch failed (${cfgFetch.reason}).`,
      };
    }

    if (!config.prReview.enabled) {
      return {
        outcome: "completed",
        checkpointJson: { skippedByRepoConfig: true },
      };
    }

    const policy = await deps.store.getRepoAutomationPolicy(job.repositoryId, job.installationId);

    // Resume checkpoint state if rescheduled
    const processedSet = new Set<string>(
      Array.isArray(job.checkpointJson?.processedPaths)
        ? (job.checkpointJson.processedPaths as string[])
        : []
    );
    const findings: Array<StaticFinding & { inChangedHunk?: boolean }> = Array.isArray(
      job.checkpointJson?.findings
    )
      ? (job.checkpointJson.findings as Array<StaticFinding & { inChangedHunk?: boolean }>)
      : [];

    let filesInspected =
      typeof job.checkpointJson?.filesInspected === "number"
        ? job.checkpointJson.filesInspected
        : 0;

    let publishState: PublishPrReviewCheckpoint =
      job.checkpointJson?.publishState && typeof job.checkpointJson.publishState === "object"
        ? (job.checkpointJson.publishState as PublishPrReviewCheckpoint)
        : {};

    const eligibleFiles = safeFiles.filter((f) => f && typeof f.filename === "string" && f.status !== "removed");
    const cappedFiles = eligibleFiles.slice(0, config.prReview.maxFiles);
    if (eligibleFiles.length > config.prReview.maxFiles) {
      partial = true;
      partialReasons.add("pr_max_files_cap");
    }

    // Pre-loop execution deadline guard
    if (remainingMs() <= PR_PUBLISH_RESERVE_MS) {
      if (!isFinalAttempt) {
        partial = true;
        partialReasons.add("execution_budget_rescheduled");
        return {
          outcome: "reschedule",
          reason: "Pre-loop execution budget exhausted; saving checkpoint for retry.",
          checkpointJson: {
            partial,
            partialReasons: Array.from(partialReasons),
            filesInspected,
            processedPaths: Array.from(processedSet),
            findings,
            publishState,
          },
        };
      }
      partial = true;
      partialReasons.add("execution_budget_capped");
    } else {
      const session = await createAstParserSession();
      try {
        for (const fileEntry of cappedFiles) {
          if (processedSet.has(fileEntry.filename)) continue;

          if (remainingMs() <= PR_PUBLISH_RESERVE_MS) {
            if (!isFinalAttempt) {
              partial = true;
              partialReasons.add("execution_budget_rescheduled");
              return {
                outcome: "reschedule",
                reason: "Approaching serverless execution budget; saving checkpoint for retry.",
                checkpointJson: {
                  partial,
                  partialReasons: Array.from(partialReasons),
                  filesInspected,
                  processedPaths: Array.from(processedSet),
                  findings,
                  publishState,
                },
              };
            }
            // Final attempt: cap remaining files and publish partial results already collected!
            partial = true;
            partialReasons.add("execution_budget_capped");
            break;
          }

          if (isBinaryExtension(fileEntry.filename)) {
            processedSet.add(fileEntry.filename);
            continue;
          }

          const contentRes = await fetchGitHubFileRawText(
            owner,
            repo,
            fileEntry.filename,
            job.commitSha,
            MAX_PR_FILE_BYTES,
            { githubToken, fetchFn, signal: overallCtrl.signal }
          );
          if (!contentRes.ok) {
            if (contentRes.reason === "file_size_exceeded") {
              partial = true;
              partialReasons.add("file_size_cap_exceeded");
            }
            processedSet.add(fileEntry.filename);
            continue;
          }

          filesInspected += 1;
          const hunks = parsePatchAddedHunks(fileEntry.patch);
          const ignored = isIgnoredRepoPath(fileEntry.filename, config.ignorePaths);

          // Mandatory secret scan runs even on ignoredPaths (cannot disable secret redaction/detection!)
          const secHits = scanFileForSecrets(fileEntry.filename, contentRes.text);
          for (const hit of secHits) {
            findings.push({
              ...hit,
              inChangedHunk: isLineInHunks(hit.startLine, hit.endLine, hunks),
            });
          }

          if (!ignored) {
            const lang = detectAstLanguage(fileEntry.filename);
            if (lang) {
              session.parseWithTree(lang, contentRes.text, (tree) => {
                const sinkHits = scanTreeForDangerousSinks(
                  fileEntry.filename,
                  lang,
                  contentRes.text,
                  tree
                );
                for (const hit of sinkHits) {
                  findings.push({
                    ...hit,
                    inChangedHunk: isLineInHunks(hit.startLine, hit.endLine, hunks),
                  });
                }
              });
            }
          }

          processedSet.add(fileEntry.filename);
        }
      } finally {
        session.dispose();
      }
    }

    // M6.3 Dependency PR Check (changed root & nested lockfiles) with execution deadline guard
    let dependencyCheck: PrDependencyCheckResult;
    if (!config.dependencyCheck.enabled) {
      dependencyCheck = {
        status: "not_applicable",
        reason: "disabled_by_repo_config",
        lockfilesChecked: [],
        changedPackagesCount: 0,
        queriedPackages: 0,
        findings: [],
        message: "Dependency PR check disabled in .repomedic.yml.",
      };
    } else if (remainingMs() <= PR_PUBLISH_RESERVE_MS + 400) {
      partial = true;
      partialReasons.add("execution_budget_capped");
      dependencyCheck = {
        status: "partial",
        reason: "execution_budget_capped",
        lockfilesChecked: [],
        changedPackagesCount: 0,
        queriedPackages: 0,
        findings: [],
        message:
          "Skipped PR dependency/OSV lookup because remaining serverless budget is reserved for publishing.",
      };
    } else {
      const lockPairs: Array<{
        path: string;
        kind: "npm" | "pypi";
        baseContent: string | null;
        headContent: string;
      }> = [];

      for (const f of safeFiles) {
        if (!f?.filename || f.status === "removed") continue;
        const kind = isSupportedPrLockfile(f.filename);
        if (!kind) continue;
        if (remainingMs() <= PR_PUBLISH_RESERVE_MS + 250) {
          partial = true;
          partialReasons.add("execution_budget_capped");
          break;
        }

        const headFetch = await fetchGitHubFileRawText(
          owner,
          repo,
          f.filename,
          job.commitSha,
          2 * 1024 * 1024,
          { githubToken, fetchFn, signal: overallCtrl.signal }
        );
        if (!headFetch.ok) {
          partial = true;
          partialReasons.add("lockfile_fetch_failed");
          continue;
        }

        let baseContent: string | null = null;
        if (baseSha && f.status !== "added") {
          const baseFetch = await fetchGitHubFileRawText(
            owner,
            repo,
            f.filename,
            baseSha,
            2 * 1024 * 1024,
            { githubToken, fetchFn, signal: overallCtrl.signal }
          );
          if (baseFetch.ok) {
            baseContent = baseFetch.text;
          }
        }

        lockPairs.push({
          path: f.filename,
          kind,
          baseContent,
          headContent: headFetch.text,
        });
      }

      if (lockPairs.length > 0 && remainingMs() <= PR_PUBLISH_RESERVE_MS + 250) {
        partial = true;
        partialReasons.add("execution_budget_capped");
        dependencyCheck = {
          status: "partial",
          reason: "execution_budget_capped",
          lockfilesChecked: lockPairs.map((l) => l.path),
          changedPackagesCount: 0,
          queriedPackages: 0,
          findings: [],
          message:
            "Skipped OSV dependency lookup because remaining serverless budget is reserved for publishing.",
        };
      } else {
        const osvBudget = Math.max(300, remainingMs() - PR_PUBLISH_RESERVE_MS);
        const osvCtrl = new AbortController();
        const osvTimer = setTimeout(() => osvCtrl.abort(), osvBudget);
        try {
          dependencyCheck = await runPrDependencyDeltaCheck(lockPairs, {
            allowOsvLookup: policy.allowOsvLookup,
            scanOsvFn: deps.scanOsvFn,
            signal: osvCtrl.signal,
            nowMs,
          });
        } finally {
          clearTimeout(osvTimer);
        }
        if (dependencyCheck.status === "partial" || dependencyCheck.status === "failed") {
          partial = true;
          if (dependencyCheck.reason) partialReasons.add(dependencyCheck.reason);
        }
      }
    }

    // Ensure a newer commit has not superseded this PR job before publishing
    if (!(await deps.store.isLatestPrJob(job.id))) {
      return {
        outcome: "completed",
        checkpointJson: { skippedSupersededBeforePublish: true },
      };
    }

    const reportPayload: PrReviewReportPayload = {
      owner,
      repo,
      prNumber,
      headSha: job.commitSha,
      partial,
      partialReasons: Array.from(partialReasons),
      filesInspected,
      totalFilesChanged: safeFiles.length,
      staticFindings: findings,
      dependencyCheck,
      configStatus,
      config,
      aiSummary: null,
    };

    if (
      policy.aiAllowed &&
      !policy.deterministicOnly &&
      remainingMs() > PR_PUBLISH_RESERVE_MS + 1_200
    ) {
      const aiCtrl = new AbortController();
      const aiTimer = setTimeout(
        () => aiCtrl.abort(),
        Math.max(400, remainingMs() - PR_PUBLISH_RESERVE_MS)
      );
      try {
        reportPayload.aiSummary = await generateOptionalPrAiSummary(reportPayload, {
          env,
          redis: deps.redis,
          createLlmAdapterFn: deps.createLlmAdapterFn,
          signal: aiCtrl.signal,
          nowMs,
        });
      } finally {
        clearTimeout(aiTimer);
      }
    } else if (policy.aiAllowed && !policy.deterministicOnly) {
      partial = true;
      partialReasons.add("ai_summary_skipped_budget");
      reportPayload.partial = true;
      reportPayload.partialReasons = Array.from(partialReasons);
    }

    let publishResult: {
      checkRunPosted: boolean;
      checkRunId?: number | null;
      commentAction: "created" | "updated" | "skipped";
      commentId?: number | null;
    } = { checkRunPosted: false, commentAction: "skipped" };

    if (githubToken && prNumber > 0) {
      const publisher = deps.publishFn || publishPrReviewToGitHub;
      publishResult = await publisher(reportPayload, {
        githubToken,
        fetchFn,
        checkpoint: publishState,
        onCheckpoint: async (cp) => {
          publishState = { ...publishState, ...cp };
          await deps.store.heartbeatAnalysisJob({
            jobId: job.id,
            checkpointJson: {
              partial,
              partialReasons: Array.from(partialReasons),
              filesInspected,
              processedPaths: Array.from(processedSet),
              findings,
              publishState,
            },
            nowMs,
          });
        },
      });
    }

    return {
      outcome: "completed",
      checkpointJson: {
        partial,
        partialReasons: Array.from(partialReasons),
        filesInspected,
        processedPaths: Array.from(processedSet),
        staticFindingsCount: findings.length,
        osvFindingsCount: dependencyCheck.findings.length,
        dependencyStatus: dependencyCheck.status,
        publishState,
        publishResult,
      },
    };
  } finally {
    clearTimeout(overallTimer);
  }
}
