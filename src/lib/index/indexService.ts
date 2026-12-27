import { GHError, parseGitHubUrl } from "../../services/githubApi.js";
import { isTestFile } from "../../services/graphBuilder.js";
import {
  INDEX_ANALYZER_VERSION,
  type IndexedFileSummary,
  type StaticCodeIndex,
  type StaticFinding,
  type StaticSymbol,
} from "../api/contracts.ts";
import {
  InvalidRepoUrlError,
  PrivateRepoForbiddenError,
} from "../evidence/builder.ts";
import {
  acquireIndexLock,
  buildIndexCacheKey,
  getCachedIndex,
  releaseIndexLock,
  setCachedIndex,
  type RedisLike,
} from "../protection/redisProtection.ts";
import { extractFileAst, type FileAstExtraction } from "./extractors.ts";
import { resolveRepositoryImports } from "./importResolver.ts";
import { scanFileForSecrets, scanTreeForDangerousSinks } from "./staticScanner.ts";
import {
  fetchAndExtractRepoTarball,
  type TarballFetchResult,
  type TarballLimits,
} from "./tarballFetcher.ts";
import { createAstParserSession, detectAstLanguage } from "./treeSitterLoader.ts";

export const DEFAULT_PARSE_BUDGET_MS = 7_000;
const MAX_RETURNED_EDGES = 1_000;
const MAX_RETURNED_UNRESOLVED = 200;
const MAX_RETURNED_DEAD_MODULES = 100;
const MAX_RETURNED_FINDINGS = 200;
const MAX_TOP_COMPLEX_FUNCTIONS = 25;

export interface ResolvedPublicRepoTarget {
  owner: string;
  repo: string;
  repoKey: string;
  repoName: string;
  repoUrl: string;
  defaultBranch: string;
  resolvedCommitSha: string | null;
  isPrivate?: boolean;
}

export interface BuildStaticIndexDeps {
  resolveRepoTargetFn?: (
    owner: string,
    repo: string,
    opts: { githubToken?: string | null; signal?: AbortSignal; requestedSha?: string }
  ) => Promise<ResolvedPublicRepoTarget>;
  fetchTarballFn?: (
    owner: string,
    repo: string,
    ref: string,
    opts: {
      githubToken?: string | null;
      env?: Record<string, string | undefined>;
      limits?: Partial<TarballLimits>;
      signal?: AbortSignal;
    }
  ) => Promise<TarballFetchResult>;
}

const SEVERITY_ORDER: Record<StaticFinding["severity"], number> = {
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
};

function parsePositiveInt(val: string | undefined, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export async function defaultResolvePublicRepoTarget(
  owner: string,
  repo: string,
  options: {
    githubToken?: string | null;
    allowPrivate?: boolean;
    signal?: AbortSignal;
    requestedSha?: string;
    fetchFn?: typeof globalThis.fetch;
  } = {}
): Promise<ResolvedPublicRepoTarget> {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (typeof options.githubToken === "string" && options.githubToken.trim()) {
    headers["Authorization"] = `Bearer ${options.githubToken.trim()}`;
  }

  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const repoRes = await fetchFn(`https://api.github.com${repoPath}`, {
    headers,
    signal: options.signal,
  });

  if (!repoRes.ok) {
    let msg = `GitHub returned HTTP ${repoRes.status}`;
    try {
      const errBody = await repoRes.json();
      if (typeof errBody?.message === "string" && errBody.message.trim()) {
        msg = errBody.message.trim();
      }
    } catch {
      // Ignore non-JSON error body
    }
    throw new GHError(repoRes.status, msg, repoPath);
  }

  const repoData = (await repoRes.json()) as Record<string, any>;
  if (repoData?.private === true && !options.allowPrivate) {
    throw new PrivateRepoForbiddenError();
  }

  const defaultBranch =
    typeof repoData?.default_branch === "string" && repoData.default_branch.trim()
      ? repoData.default_branch.trim()
      : "main";
  const canonicalName =
    typeof repoData?.full_name === "string" && repoData.full_name.trim()
      ? repoData.full_name.trim()
      : `${owner}/${repo}`;
  const htmlUrl =
    typeof repoData?.html_url === "string" && repoData.html_url.trim()
      ? repoData.html_url.trim()
      : `https://github.com/${canonicalName}`;

  let resolvedCommitSha: string | null = options.requestedSha?.trim() || null;
  if (!resolvedCommitSha) {
    const commitsRes = await fetchFn(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?per_page=1&sha=${encodeURIComponent(defaultBranch)}`,
      { headers, signal: options.signal }
    );
    if (commitsRes.ok) {
      const commits = (await commitsRes.json()) as Array<{ sha?: string }>;
      if (Array.isArray(commits) && typeof commits[0]?.sha === "string") {
        resolvedCommitSha = commits[0].sha.trim() || null;
      }
    }
  }

  return {
    owner,
    repo,
    repoKey: canonicalName.toLowerCase(),
    repoName: canonicalName,
    repoUrl: htmlUrl,
    defaultBranch,
    resolvedCommitSha,
    isPrivate: Boolean(repoData?.private),
  };
}

export interface StaticCodeIndexWithSymbolsResult {
  index: StaticCodeIndex;
  allSymbols: StaticSymbol[];
  resolvedTarget: ResolvedPublicRepoTarget;
}

export async function runStaticCodeIndexWithSymbols(
  repoUrl: string,
  options: {
    commitSha?: string;
    bypassCache?: boolean;
    githubToken?: string | null;
    allowPrivateAuthorized?: boolean;
    allowSharedRedisCache?: boolean;
    lockTenantScope?: string | null;
    env?: Record<string, string | undefined>;
    redis?: RedisLike | null;
    parseBudgetMs?: number;
    limits?: Partial<TarballLimits>;
    signal?: AbortSignal;
    nowMs?: number;
    deps?: BuildStaticIndexDeps;
  } = {}
): Promise<StaticCodeIndexWithSymbolsResult> {
  const startedAt = Date.now();
  const parsedUrl = parseGitHubUrl(repoUrl);
  if (!parsedUrl) {
    throw new InvalidRepoUrlError();
  }

  const env = options.env || process.env;
  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const parseBudgetMs =
    typeof options.parseBudgetMs === "number" && options.parseBudgetMs > 0
      ? options.parseBudgetMs
      : parsePositiveInt(env.INDEX_PARSE_BUDGET_MS, DEFAULT_PARSE_BUDGET_MS);

  const authToken =
    typeof options.githubToken === "string" && options.githubToken.trim()
      ? options.githubToken.trim()
      : null;

  const resolveFn = options.deps?.resolveRepoTargetFn || defaultResolvePublicRepoTarget;
  const target = await resolveFn(parsedUrl.owner, parsedUrl.repo, {
    githubToken: authToken,
    allowPrivate: Boolean(options.allowPrivateAuthorized),
    signal: options.signal,
    requestedSha: options.commitSha,
  });

  if (target.isPrivate && !options.allowPrivateAuthorized) {
    throw new PrivateRepoForbiddenError();
  }

  // Strictly prevent private repository AST cache reads/writes in shared global Redis
  const allowRedisCache =
    options.allowSharedRedisCache !== false && !target.isPrivate && !options.allowPrivateAuthorized;

  const cacheKey = buildIndexCacheKey(
    target.repoKey,
    target.resolvedCommitSha,
    INDEX_ANALYZER_VERSION
  );
  const lockKey = allowRedisCache
    ? `${cacheKey}:lock`
    : `${cacheKey}:priv:${options.lockTenantScope || "anon"}:lock`;

  if (allowRedisCache && !options.bypassCache && options.redis) {
    let cached: StaticCodeIndex | null = null;
    try {
      cached = await getCachedIndex<StaticCodeIndex>(options.redis, cacheKey);
    } catch {
      throw new RedisProtectionUnavailableError(
        "Index cache service is temporarily unavailable."
      );
    }
    if (cached && cached.repoKey === target.repoKey) {
      return {
        index: {
          ...cached,
          cached: true,
        },
        allSymbols: [],
        resolvedTarget: target,
      };
    }
  }

  let lockAcquired = false;
  if (options.redis) {
    try {
      lockAcquired = await acquireIndexLock(options.redis, lockKey, 30);
    } catch {
      throw new RedisProtectionUnavailableError(
        "Distributed index lock service is temporarily unavailable."
      );
    }
    if (!lockAcquired) {
      if (allowRedisCache && !options.bypassCache) {
        // Wait briefly once if another request is mid-flight, then re-check cache
        await new Promise((r) => setTimeout(r, 350));
        try {
          const maybeCached = await getCachedIndex<StaticCodeIndex>(options.redis, cacheKey);
          if (maybeCached && maybeCached.repoKey === target.repoKey) {
            return {
              index: { ...maybeCached, cached: true },
              allSymbols: [],
              resolvedTarget: target,
            };
          }
        } catch {
          throw new RedisProtectionUnavailableError(
            "Index cache service is temporarily unavailable."
          );
        }
      }
      throw new IndexConflictError(
        "Repository AST indexing is already in progress. Please retry in a few seconds."
      );
    }
  }

  try {
    const fetchStartedAt = Date.now();
    const fetchFn = options.deps?.fetchTarballFn || fetchAndExtractRepoTarball;
    const tarballRef = target.resolvedCommitSha || target.defaultBranch;
    const tarballResult = await fetchFn(target.owner, target.repo, tarballRef, {
      githubToken: authToken,
      env,
      limits: options.limits,
      signal: options.signal,
    });
    const fetchMs = Math.max(0, Date.now() - fetchStartedAt);

    const partialReasons = new Set<string>(tarballResult.partialReasons);
    let partial = tarballResult.partial;

    const parseStartedAt = Date.now();
    const extractions: FileAstExtraction[] = [];
    const sinkFindings: StaticFinding[] = [];
    const secretFindings: StaticFinding[] = [];
    const allSymbols: StaticSymbol[] = [];
    const bytesByPath = new Map<string, number>();

    const session = await createAstParserSession();
    try {
      for (const file of tarballResult.sourceFiles) {
        if (options.signal?.aborted) {
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        if (Date.now() - parseStartedAt > parseBudgetMs) {
          partial = true;
          partialReasons.add("parse_time_budget_reached");
          break;
        }

        const lang = detectAstLanguage(file.path);
        if (!lang) continue;

        bytesByPath.set(file.path, file.bytes);

        session.parseWithTree(lang, file.content, (tree) => {
          const extraction = extractFileAst(file.path, lang, file.content, tree);
          extractions.push(extraction);

          for (const sym of extraction.symbols) {
            allSymbols.push({
              name: sym.name,
              kind: sym.kind,
              filePath: file.path,
              startLine: sym.startLine,
              endLine: sym.endLine,
              complexity: sym.complexity,
            });
          }

          const fileSinks = scanTreeForDangerousSinks(file.path, lang, file.content, tree);
          sinkFindings.push(...fileSinks);
        });
      }
    } finally {
      session.dispose();
    }
    const parseMs = Math.max(0, Date.now() - parseStartedAt);

    // Run deterministic regex + Shannon entropy secret scanner separately
    const scanStartedAt = Date.now();
    for (const file of tarballResult.sourceFiles) {
      if (!bytesByPath.has(file.path)) continue;
      secretFindings.push(...scanFileForSecrets(file.path, file.content));
    }
    const scanMs = Math.max(0, Date.now() - scanStartedAt);

    // Resolve intra-repo JS/TS relative, alias, exports, and Python imports
    const resolveStartedAt = Date.now();
    const knownPaths = tarballResult.sourceFiles.map((f) => f.path);
    const resolution = resolveRepositoryImports(
      extractions,
      knownPaths,
      tarballResult.configFiles,
      isTestFile
    );
    const resolveMs = Math.max(0, Date.now() - resolveStartedAt);

    // Combine & assign deterministic IDs to findings (secrets first, then highest severity)
    const combinedFindings = [...secretFindings, ...sinkFindings].sort((a, b) => {
      if (a.source !== b.source) return a.source === "secret_scan" ? -1 : 1;
      const sevDiff = SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity];
      if (sevDiff !== 0) return sevDiff;
      const fileDiff = a.filePath.localeCompare(b.filePath, "en");
      if (fileDiff !== 0) return fileDiff;
      return a.startLine - b.startLine;
    });

    let secSeq = 0;
    let sinkSeq = 0;
    const finalizedFindings: StaticFinding[] = combinedFindings
      .slice(0, MAX_RETURNED_FINDINGS)
      .map((f) => {
        const id =
          f.source === "secret_scan"
            ? `SEC-${String(++secSeq).padStart(3, "0")}`
            : `SINK-${String(++sinkSeq).padStart(3, "0")}`;
        return { ...f, id };
      });

    // Aggregate per-file and repo-level metrics
    let totalLines = 0;
    let totalBytes = 0;
    let totalFunctions = 0;
    let complexitySum = 0;
    let maxComplexity = 0;
    let todoCount = 0;
    let jsTsFilesCount = 0;
    let pythonFilesCount = 0;
    let testFilesIndexed = 0;
    const testedSourceUnion = new Set<string>();

    const fileSummaries: IndexedFileSummary[] = extractions.map((ext) => {
      const fBytes = bytesByPath.get(ext.path) || 0;
      const fFuncs = ext.symbols.filter((s) => s.kind !== "class");
      const fFuncCount = fFuncs.length;
      const fCompSum = fFuncs.reduce((acc, s) => acc + s.complexity, 0);
      const fMaxComp = fFuncs.reduce((m, s) => Math.max(m, s.complexity), 0);
      const fAvgComp = fFuncCount > 0 ? Number((fCompSum / fFuncCount).toFixed(2)) : 0;

      const isTest = isTestFile(ext.path);
      const testedSources = resolution.testedSourcesByFile.get(ext.path) || [];
      for (const t of testedSources) testedSourceUnion.add(t);

      const importsOut = resolution.outboundCounts.get(ext.path) || 0;
      const importsIn = resolution.inboundCounts.get(ext.path) || 0;
      const isDead = resolution.deadModuleCandidates.includes(ext.path);

      totalLines += ext.lines;
      totalBytes += fBytes;
      totalFunctions += fFuncCount;
      complexitySum += fCompSum;
      maxComplexity = Math.max(maxComplexity, fMaxComp);
      todoCount += ext.todoCount;
      if (ext.language === "python") pythonFilesCount += 1;
      else jsTsFilesCount += 1;
      if (isTest) testFilesIndexed += 1;

      return {
        path: ext.path,
        language: ext.language,
        lines: ext.lines,
        bytes: fBytes,
        functionCount: fFuncCount,
        maxComplexity: fMaxComp,
        avgComplexity: fAvgComp,
        todoCount: ext.todoCount,
        exportsCount: ext.exportsCount,
        importsOut,
        importsIn,
        isDeadModuleCandidate: isDead,
        isTestFile: isTest,
        testedSources,
      };
    });

    const indexedCount = fileSummaries.length;
    const avgComplexity =
      totalFunctions > 0 ? Number((complexitySum / totalFunctions).toFixed(2)) : 0;
    const avgFileSizeBytes =
      indexedCount > 0 ? Math.round(totalBytes / indexedCount) : 0;
    const todoDensityPer1kLoc =
      totalLines > 0 ? Number(((todoCount / totalLines) * 1000).toFixed(2)) : 0;

    const topComplexFunctions = allSymbols
      .filter((s) => s.kind !== "class")
      .sort((a, b) => b.complexity - a.complexity || a.filePath.localeCompare(b.filePath, "en"))
      .slice(0, MAX_TOP_COMPLEX_FUNCTIONS);

    const result: StaticCodeIndex = {
      repoKey: target.repoKey,
      repoName: target.repoName,
      repoUrl: target.repoUrl,
      resolvedCommitSha: target.resolvedCommitSha,
      analyzerVersion: INDEX_ANALYZER_VERSION,
      cached: false,
      partial,
      partialReasons: Array.from(partialReasons),
      analyzedAt: new Date(nowMs).toISOString(),
      stats: {
        totalTarEntries: tarballResult.stats.totalTarEntries,
        indexedFilesCount: indexedCount,
        jsTsFilesCount,
        pythonFilesCount,
        skippedBinaryCount: tarballResult.stats.skippedBinaryCount,
        skippedOversizedCount: tarballResult.stats.skippedOversizedCount,
        skippedSensitiveFilesCount: tarballResult.stats.skippedSensitiveFilesCount,
        skippedSecurityEntriesCount: tarballResult.stats.skippedSecurityEntriesCount,
        totalLines,
        totalFunctions,
        avgComplexity,
        maxComplexity,
        todoCount,
        importEdgesCount: resolution.importEdges.length,
        unresolvedImportsCount: resolution.unresolvedImports.length,
        deadModuleCount: resolution.deadModuleCandidates.length,
        testToSourceMappedCount: testedSourceUnion.size,
        secretFindingsCount: secretFindings.length,
        sinkFindingsCount: sinkFindings.length,
      },
      codeMetrics: {
        evidenceLevel: "STATIC",
        indexedFiles: indexedCount,
        totalLines,
        avgFileSizeBytes,
        avgComplexity,
        maxComplexity,
        todoCount,
        todoDensityPer1kLoc,
        testFilesIndexed,
        testMappedSourcesCount: testedSourceUnion.size,
      },
      files: fileSummaries,
      importEdges: resolution.importEdges.slice(0, MAX_RETURNED_EDGES),
      unresolvedImports: resolution.unresolvedImports.slice(0, MAX_RETURNED_UNRESOLVED),
      deadModuleCandidates: resolution.deadModuleCandidates.slice(0, MAX_RETURNED_DEAD_MODULES),
      findings: finalizedFindings,
      topComplexFunctions,
      telemetry: {
        fetchMs,
        parseMs,
        resolveMs,
        scanMs,
        totalMs: Math.max(0, Date.now() - startedAt),
        compressedBytes: tarballResult.stats.compressedBytes,
        extractedBytes: tarballResult.stats.extractedBytes,
      },
    };

    if (allowRedisCache && options.redis) {
      await setCachedIndex(options.redis, cacheKey, result).catch(() => false);
    }

    return {
      index: result,
      allSymbols,
      resolvedTarget: target,
    };
  } finally {
    if (options.redis && lockAcquired) {
      await releaseIndexLock(options.redis, lockKey);
    }
  }
}

export async function runStaticCodeIndex(
  repoUrl: string,
  options: {
    commitSha?: string;
    bypassCache?: boolean;
    githubToken?: string | null;
    env?: Record<string, string | undefined>;
    redis?: RedisLike | null;
    parseBudgetMs?: number;
    limits?: Partial<TarballLimits>;
    signal?: AbortSignal;
    nowMs?: number;
    deps?: BuildStaticIndexDeps;
  } = {}
): Promise<StaticCodeIndex> {
  const { index } = await runStaticCodeIndexWithSymbols(repoUrl, options);
  return index;
}

export class IndexConflictError extends Error {
  readonly code = "index_in_progress";
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "IndexConflictError";
  }
}

export class RedisProtectionUnavailableError extends Error {
  readonly code = "protection_unavailable";
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = "RedisProtectionUnavailableError";
  }
}
