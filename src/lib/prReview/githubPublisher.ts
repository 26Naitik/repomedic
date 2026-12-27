import { sanitizeSecretString } from "../api/http.ts";
import type { StaticFinding } from "../api/contracts.ts";
import type { PrDependencyCheckResult } from "./dependencyDiff.ts";
import type { RepomedicRepoConfig } from "./configParser.ts";

export const PR_COMMENT_MARKER = "<!-- repomedic-pr-review -->";

export interface PrReviewReportPayload {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  partial: boolean;
  partialReasons: string[];
  filesInspected: number;
  totalFilesChanged: number;
  staticFindings: Array<StaticFinding & { inChangedHunk?: boolean }>;
  dependencyCheck: PrDependencyCheckResult;
  configStatus: { found: boolean; valid: boolean; error: string | null };
  config: RepomedicRepoConfig;
  aiSummary?: {
    text: string;
    modelId: string;
    evidenceIds: string[];
  } | null;
}

function escapeMdCell(value: string): string {
  return sanitizeSecretString(value)
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .slice(0, 180);
}

const SEVERITY_ORDER: Record<string, number> = {
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
  UNKNOWN: 0,
};

export function filterFindingsByThreshold<T extends { severity: string }>(
  items: T[],
  minSeverity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL"
): T[] {
  const minRank = SEVERITY_ORDER[minSeverity] ?? 1;
  return items.filter((f) => {
    if (f.severity === "UNKNOWN") return minRank <= 1;
    return (SEVERITY_ORDER[f.severity] ?? 0) >= minRank;
  });
}

export function determineCheckConclusion(
  report: PrReviewReportPayload
): "action_required" | "neutral" | "success" {
  const hasCriticalOrHighSecret = report.staticFindings.some(
    (f) => f.source === "secret_scan" && (f.severity === "CRITICAL" || f.severity === "HIGH")
  );
  const hasCriticalOrHighVuln = report.dependencyCheck.findings.some(
    (v) => v.severity === "CRITICAL" || v.severity === "HIGH"
  );
  if (hasCriticalOrHighSecret || hasCriticalOrHighVuln) {
    return "action_required";
  }
  if (
    report.partial ||
    report.dependencyCheck.status === "failed" ||
    report.dependencyCheck.status === "partial" ||
    report.staticFindings.length > 0 ||
    report.dependencyCheck.findings.length > 0 ||
    !report.configStatus.valid
  ) {
    return "neutral";
  }
  return "success";
}

export function formatPrReviewCommentMarkdown(report: PrReviewReportPayload): string {
  const visibleStatic = filterFindingsByThreshold(
    report.staticFindings,
    report.config.prReview.severityThreshold
  );
  const lines: string[] = [
    PR_COMMENT_MARKER,
    `### RepoMedic PR Review · \`${report.headSha.slice(0, 7)}\``,
    "",
    `- **Files inspected:** ${report.filesInspected} / ${report.totalFilesChanged}${report.partial ? ` **(Partial: ${report.partialReasons.join(", ") || "limits reached"})**` : ""}`,
    `- **Static Code Findings:** ${visibleStatic.length} \`STATIC\``,
    `- **Dependency PR Check:** \`${report.dependencyCheck.status}\` — ${escapeMdCell(report.dependencyCheck.message)}`,
  ];

  if (!report.configStatus.valid && report.configStatus.error) {
    lines.push(
      `- **Config Notice (\`HEURISTIC\`):** \`.repomedic.yml\` rejected (${escapeMdCell(report.configStatus.error)}); applied safe defaults.`
    );
  }

  if (visibleStatic.length > 0) {
    lines.push("", "#### Static Findings (`STATIC`)", "");
    lines.push("| Evidence | ID | Rule | Severity | Location | Masked Snippet |");
    lines.push("|---|---|---|---|---|---|");
    for (const f of visibleStatic.slice(0, 25)) {
      const hunkLabel = f.inChangedHunk ? " *(diff)*" : "";
      lines.push(
        `| \`STATIC\` | \`${escapeMdCell(f.id)}\` | \`${escapeMdCell(f.ruleId)}\` | **${f.severity}** | \`${escapeMdCell(f.filePath)}:${f.startLine}\`${hunkLabel} | \`${escapeMdCell(f.maskedSnippet)}\` |`
      );
    }
    if (visibleStatic.length > 25) {
      lines.push("", `_Omitted ${visibleStatic.length - 25} additional static findings._`);
    }
  }

  if (report.dependencyCheck.findings.length > 0) {
    lines.push("", "#### Dependency Advisories (`VERIFIED` via OSV.dev)", "");
    lines.push("| Evidence | Evidence ID | Advisory | Package | Severity | Fixed Versions |");
    lines.push("|---|---|---|---|---|---|");
    for (const v of report.dependencyCheck.findings.slice(0, 25)) {
      const fixed = v.fixedVersions.length > 0 ? v.fixedVersions.join(", ") : "None listed";
      lines.push(
        `| \`VERIFIED\` | \`${escapeMdCell(v.evidenceId)}\` | \`${escapeMdCell(v.advisoryId)}\` | \`${escapeMdCell(v.packageName)}@${escapeMdCell(v.installedVersion)}\` | **${v.severity}** | \`${escapeMdCell(fixed)}\` |`
      );
    }
  }

  if (report.aiSummary) {
    lines.push(
      "",
      `#### Advisory Summary (\`AI_HYPOTHESIS\` · ${escapeMdCell(report.aiSummary.modelId)})`,
      "",
      sanitizeSecretString(report.aiSummary.text).slice(0, 1200),
      "",
      `Cited evidence IDs: ${report.aiSummary.evidenceIds.map((id) => `\`${escapeMdCell(id)}\``).join(", ")}`
    );
  }

  lines.push(
    "",
    "<sub>Deterministic findings carry `STATIC` / `VERIFIED` levels. AI narratives carry `AI_HYPOTHESIS` when explicitly consented. Secrets are masked prior to reporting.</sub>"
  );

  return sanitizeSecretString(lines.join("\n"));
}

export function buildGitHubCheckRunPayload(report: PrReviewReportPayload) {
  const conclusion = determineCheckConclusion(report);
  const summaryBody = formatPrReviewCommentMarkdown(report);
  const annotations = filterFindingsByThreshold(
    report.staticFindings,
    report.config.prReview.severityThreshold
  )
    .slice(0, 50)
    .map((f) => ({
      path: f.filePath,
      start_line: Math.max(1, f.startLine),
      end_line: Math.max(Math.max(1, f.startLine), f.endLine),
      annotation_level:
        f.severity === "CRITICAL" || f.severity === "HIGH"
          ? ("failure" as const)
          : ("warning" as const),
      title: `[STATIC] ${f.ruleId} (${f.id})`,
      message: sanitizeSecretString(`${f.title} — ${f.maskedSnippet}`).slice(0, 500),
    }));

  return {
    name: "RepoMedic PR Review",
    head_sha: report.headSha,
    status: "completed" as const,
    conclusion,
    output: {
      title: `RepoMedic (${report.staticFindings.length} static, ${report.dependencyCheck.findings.length} OSV)`,
      summary: summaryBody.slice(0, 65_000),
      annotations,
    },
  };
}

export interface PublishPrReviewCheckpoint {
  checkRunId?: number | null;
  commentId?: number | null;
}

const MAX_COMMENT_PAGES = 5;

function parseLinkHeaderNext(headers: Headers | undefined): boolean {
  if (!headers || typeof headers.get !== "function") return false;
  const link = headers.get("link") || "";
  return /;\s*rel=["']?next["']?/i.test(link);
}

export async function publishPrReviewToGitHub(
  report: PrReviewReportPayload,
  opts: {
    githubToken: string;
    fetchFn?: typeof globalThis.fetch;
    signal?: AbortSignal;
    checkpoint?: PublishPrReviewCheckpoint | null;
    onCheckpoint?: (cp: PublishPrReviewCheckpoint) => Promise<void> | void;
  }
): Promise<{
  checkRunPosted: boolean;
  checkRunId: number | null;
  commentAction: "created" | "updated" | "skipped";
  commentId: number | null;
}> {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${opts.githubToken}`,
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const ownerEnc = encodeURIComponent(report.owner);
  const repoEnc = encodeURIComponent(report.repo);

  let checkRunPosted = false;
  let checkRunId: number | null =
    typeof opts.checkpoint?.checkRunId === "number" ? opts.checkpoint.checkRunId : null;
  let commentId: number | null =
    typeof opts.checkpoint?.commentId === "number" ? opts.checkpoint.commentId : null;

  if (report.config.prReview.commentMode !== "comment_only") {
    const checkBody = buildGitHubCheckRunPayload(report);

    // Look up existing Check Run on headSha when checkpoint doesn't already track one
    if (checkRunId == null) {
      const lookupRes = await fetchFn(
        `https://api.github.com/repos/${ownerEnc}/${repoEnc}/commits/${encodeURIComponent(
          report.headSha
        )}/check-runs?check_name=${encodeURIComponent(checkBody.name)}&per_page=20`,
        { headers, signal: opts.signal }
      );
      if (lookupRes.ok) {
        const lookupData = (await lookupRes.json()) as {
          check_runs?: Array<{ id?: number; name?: string }>;
        };
        const match = Array.isArray(lookupData?.check_runs)
          ? lookupData.check_runs.find((r) => r?.name === checkBody.name && typeof r.id === "number")
          : undefined;
        if (match && typeof match.id === "number") {
          checkRunId = match.id;
        }
      }
    }

    if (checkRunId != null) {
      const patchRes = await fetchFn(
        `https://api.github.com/repos/${ownerEnc}/${repoEnc}/check-runs/${checkRunId}`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            name: checkBody.name,
            status: checkBody.status,
            conclusion: checkBody.conclusion,
            output: checkBody.output,
          }),
          signal: opts.signal,
        }
      );
      if (patchRes.status === 404) {
        checkRunId = null;
      } else if (!patchRes.ok) {
        throw new Error(`GitHub Check Run PATCH returned HTTP ${patchRes.status}`);
      } else {
        checkRunPosted = true;
      }
    }

    if (checkRunId == null && !checkRunPosted) {
      const checkRes = await fetchFn(
        `https://api.github.com/repos/${ownerEnc}/${repoEnc}/check-runs`,
        {
          method: "POST",
          headers,
          body: JSON.stringify(checkBody),
          signal: opts.signal,
        }
      );
      if (!checkRes.ok) {
        throw new Error(`GitHub Check Run API returned HTTP ${checkRes.status}`);
      }
      const createdCheck = (await checkRes.json().catch(() => null)) as { id?: unknown } | null;
      if (createdCheck && typeof createdCheck.id === "number") {
        checkRunId = createdCheck.id;
      }
      checkRunPosted = true;
    }

    if (opts.onCheckpoint) {
      await opts.onCheckpoint({ checkRunId, commentId });
    }
  }

  let commentAction: "created" | "updated" | "skipped" = "skipped";
  if (report.config.prReview.commentMode !== "check_only") {
    const markdown = formatPrReviewCommentMarkdown(report);
    let existingId: number | null = commentId;

    if (existingId == null) {
      for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
        const listRes = await fetchFn(
          `https://api.github.com/repos/${ownerEnc}/${repoEnc}/issues/${report.prNumber}/comments?per_page=100&page=${page}`,
          { headers, signal: opts.signal }
        );
        if (!listRes.ok) {
          throw new Error(
            `GitHub Comments lookup failed (HTTP ${listRes.status}); aborting to avoid duplicate comments.`
          );
        }
        const comments = (await listRes.json()) as Array<{ id?: number; body?: string }>;
        if (!Array.isArray(comments)) break;
        const match = comments.find(
          (c) => typeof c?.body === "string" && c.body.includes(PR_COMMENT_MARKER)
        );
        if (match && typeof match.id === "number") {
          existingId = match.id;
          commentId = existingId;
          break;
        }
        if (!parseLinkHeaderNext(listRes.headers) || comments.length < 100) {
          break;
        }
      }
    }

    if (existingId != null) {
      const patchRes = await fetchFn(
        `https://api.github.com/repos/${ownerEnc}/${repoEnc}/issues/comments/${existingId}`,
        {
          method: "PATCH",
          headers,
          body: JSON.stringify({ body: markdown }),
          signal: opts.signal,
        }
      );
      if (patchRes.status === 404) {
        existingId = null;
        commentId = null;
      } else if (!patchRes.ok) {
        throw new Error(`GitHub Comment PATCH returned HTTP ${patchRes.status}`);
      } else {
        commentAction = "updated";
      }
    }

    if (existingId == null) {
      const createRes = await fetchFn(
        `https://api.github.com/repos/${ownerEnc}/${repoEnc}/issues/${report.prNumber}/comments`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ body: markdown }),
          signal: opts.signal,
        }
      );
      if (!createRes.ok) {
        throw new Error(`GitHub Comment POST returned HTTP ${createRes.status}`);
      }
      const createdComment = (await createRes.json().catch(() => null)) as { id?: unknown } | null;
      if (createdComment && typeof createdComment.id === "number") {
        commentId = createdComment.id;
      }
      commentAction = "created";
    }

    if (opts.onCheckpoint) {
      await opts.onCheckpoint({ checkRunId, commentId });
    }
  }

  return { checkRunPosted, checkRunId, commentAction, commentId };
}
