import type { StaticFinding, StaticSymbol } from "../api/contracts.ts";
import type { Phase4Store } from "../db/repositories.ts";
import type { RedisLike } from "../protection/redisProtection.ts";
import { readSanitizedRepoFileSlice, type ReadRepoSliceOutcome } from "./codeReader.ts";

export const MAX_ASK_TOOL_CALLS_PER_TURN = 8;
const MAX_TREE_RESULTS = 120;
const MAX_SYMBOL_RESULTS = 30;
const MAX_DEPENDENCY_RESULTS = 50;
const MAX_FINDING_RESULTS = 30;

export interface AskDependencyItem {
  name: string;
  version?: string | null;
  ecosystem: string;
  direct?: boolean;
}

export interface AskRetrievalContext {
  owner: string;
  repo: string;
  repoKey: string;
  resolvedCommitSha: string | null;
  analysisRunId: string | null;
  filePaths: string[];
  fallbackSymbols?: StaticSymbol[];
  dependencies?: AskDependencyItem[];
  fallbackFindings?: StaticFinding[];
  store?: Phase4Store | null;
  redis?: RedisLike | null;
  githubToken?: string | null;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  /** Mutable verification cache of every line read during this Ask turn (for citation validation). */
  inspectedFiles: Map<string, string[]>;
  onRecordFileLines?: (path: string, startLine: number, lines: string[]) => void;
}

export interface RetrievalToolExecutor {
  readonly callsUsed: number;
  readonly maxCalls: number;
  readonly inspectedFiles: Map<string, Map<number, string>>;
  execute(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
}

function clampLimit(raw: unknown, defaultVal: number, maxVal: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return defaultVal;
  return Math.min(Math.trunc(n), maxVal);
}

/**
 * Creates a bounded read-only retrieval toolbox for Ask RepoMedic.
 * Hard-caps total invocations at 8 calls per user turn and records every
 * sanitized line returned by `read_file` for strict post-generation citation checking.
 */
export function createAskRetrievalToolbox(ctx: AskRetrievalContext): RetrievalToolExecutor {
  let callsUsed = 0;
  const inspectedLinesByFile = new Map<string, Map<number, string>>();

  function recordInspectedSlice(slice: Extract<ReadRepoSliceOutcome, { ok: true }>) {
    let map = inspectedLinesByFile.get(slice.path);
    if (!map) {
      map = new Map<number, string>();
      inspectedLinesByFile.set(slice.path, map);
    }
    for (const item of slice.lines) {
      map.set(item.lineNumber, item.text);
    }
  }

  return {
    get callsUsed() {
      return callsUsed;
    },
    get maxCalls() {
      return MAX_ASK_TOOL_CALLS_PER_TURN;
    },
    get inspectedFiles() {
      return inspectedLinesByFile;
    },
    async execute(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
      if (callsUsed >= MAX_ASK_TOOL_CALLS_PER_TURN) {
        return {
          ok: false,
          errorCode: "TOOL_BUDGET_EXCEEDED",
          message: `Tool budget exhausted (${MAX_ASK_TOOL_CALLS_PER_TURN} calls max per turn). Answer now using already inspected evidence or declare insufficient evidence.`,
        };
      }
      callsUsed += 1;

      switch (name) {
        case "list_tree": {
          const prefix = typeof args.prefix === "string" ? args.prefix.trim().replace(/^\/+/, "") : "";
          const limit = clampLimit(args.limit, MAX_TREE_RESULTS, MAX_TREE_RESULTS);
          const filtered = prefix
            ? ctx.filePaths.filter((p) => p.toLowerCase().startsWith(prefix.toLowerCase()))
            : ctx.filePaths;
          return {
            ok: true,
            totalFilesKnown: filtered.length,
            truncated: filtered.length > limit,
            paths: filtered.slice(0, limit),
          };
        }

        case "read_file": {
          const rawPath = typeof args.path === "string" ? args.path : "";
          const startLine = typeof args.startLine === "number" ? args.startLine : Number(args.startLine);
          const endLine = typeof args.endLine === "number" ? args.endLine : Number(args.endLine);

          const outcome = await readSanitizedRepoFileSlice({
            owner: ctx.owner,
            repo: ctx.repo,
            repoKey: ctx.repoKey,
            resolvedCommitSha: ctx.resolvedCommitSha,
            path: rawPath,
            startLine: Number.isFinite(startLine) ? startLine : undefined,
            endLine: Number.isFinite(endLine) ? endLine : undefined,
            redis: ctx.redis,
            githubToken: ctx.githubToken,
            signal: ctx.signal,
            fetchFn: ctx.fetchFn,
          });

          if (!outcome.ok) {
            return outcome as unknown as Record<string, unknown>;
          }

          recordInspectedSlice(outcome);
          return {
            ok: true,
            path: outcome.path,
            ref: outcome.ref,
            startLine: outcome.startLine,
            endLine: outcome.endLine,
            totalLines: outcome.totalLines,
            truncatedByLines: outcome.truncatedByLines,
            truncatedByBytes: outcome.truncatedByBytes,
            lines: outcome.lines,
          };
        }

        case "search_symbols": {
          const query = typeof args.query === "string" ? args.query.trim() : "";
          const limit = clampLimit(args.limit, MAX_SYMBOL_RESULTS, MAX_SYMBOL_RESULTS);
          if (!query) {
            return {
              ok: false,
              errorCode: "EMPTY_QUERY",
              message: "Provide a non-empty symbol search query.",
            };
          }

          if (ctx.store && ctx.analysisRunId) {
            const dbSymbols = await ctx.store.searchSymbolsInRun(ctx.analysisRunId, query, limit);
            if (dbSymbols.length > 0) {
              return {
                ok: true,
                source: "postgres_index_symbols",
                count: dbSymbols.length,
                symbols: dbSymbols.map((s) => ({
                  name: s.name,
                  kind: s.kind,
                  filePath: s.filePath,
                  startLine: s.startLine,
                  endLine: s.endLine,
                  complexity: s.complexity,
                })),
              };
            }
          }

          const needle = query.toLowerCase();
          const fallbackMatches = (ctx.fallbackSymbols || [])
            .filter(
              (s) =>
                s.name.toLowerCase().includes(needle) ||
                s.filePath.toLowerCase().includes(needle)
            )
            .slice(0, limit);

          return {
            ok: true,
            source: ctx.analysisRunId ? "postgres_empty_fallback" : "memory_fallback",
            count: fallbackMatches.length,
            symbols: fallbackMatches,
          };
        }

        case "get_dependencies": {
          const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
          const directOnly = Boolean(args.directOnly);
          const limit = clampLimit(args.limit, MAX_DEPENDENCY_RESULTS, MAX_DEPENDENCY_RESULTS);
          const deps = (ctx.dependencies || []).filter((d) => {
            if (directOnly && !d.direct) return false;
            if (query && !d.name.toLowerCase().includes(query)) return false;
            return true;
          });
          return {
            ok: true,
            totalMatched: deps.length,
            truncated: deps.length > limit,
            dependencies: deps.slice(0, limit),
          };
        }

        case "get_findings": {
          const filePath = typeof args.filePath === "string" ? args.filePath.trim() : "";
          const severity = typeof args.severity === "string" ? args.severity.trim().toUpperCase() : "";
          const limit = clampLimit(args.limit, MAX_FINDING_RESULTS, MAX_FINDING_RESULTS);

          let items: Array<{
            evidenceId: string;
            source: string;
            severity: string;
            filePath: string;
            startLine: number | null;
            endLine: number | null;
            title: string;
            maskedSnippet: string | null;
          }> = [];

          if (ctx.store && ctx.analysisRunId) {
            const dbFindings = await ctx.store.getFindingsInRun(
              ctx.analysisRunId,
              filePath || undefined
            );
            items = dbFindings.map((f) => ({
              evidenceId: f.evidenceId,
              source: f.source,
              severity: f.severity,
              filePath: f.filePath || "",
              startLine: f.startLine,
              endLine: f.endLine,
              title: f.title,
              maskedSnippet:
                typeof f.metadataJson?.maskedSnippet === "string"
                  ? f.metadataJson.maskedSnippet
                  : null,
            }));
          } else {
            items = (ctx.fallbackFindings || [])
              .filter((f) => !filePath || f.filePath === filePath)
              .map((f) => ({
                evidenceId: f.id,
                source: f.source,
                severity: f.severity,
                filePath: f.filePath,
                startLine: f.startLine,
                endLine: f.endLine,
                title: f.title,
                maskedSnippet: f.maskedSnippet,
              }));
          }

          const filtered = severity
            ? items.filter((item) => item.severity.toUpperCase() === severity)
            : items;

          return {
            ok: true,
            totalMatched: filtered.length,
            truncated: filtered.length > limit,
            findings: filtered.slice(0, limit),
          };
        }

        default:
          return {
            ok: false,
            errorCode: "UNKNOWN_TOOL",
            message: `Unknown read-only tool "${name}".`,
          };
      }
    },
  };
}
