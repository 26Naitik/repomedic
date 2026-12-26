import crypto from "node:crypto";
import { and, asc, desc, eq, ilike, inArray, sql } from "drizzle-orm";
import type { StaticFinding, StaticSymbol } from "../api/contracts.ts";
import type { DrizzleDb } from "./client.ts";
import {
  analysisRuns,
  chatMessages,
  chatSessions,
  findings,
  indexSymbols,
  llmUsage,
  repositories,
} from "./schema.ts";

export interface RepositoryRecord {
  id: string;
  githubRepoId: number | null;
  owner: string;
  name: string;
  isPrivate: boolean;
  defaultBranch: string | null;
}

export interface AnalysisRunRecord {
  id: string;
  repositoryId: string;
  commitSha: string;
  scoringVersion: string;
  analyzerVersion: string;
  status: "queued" | "running" | "completed" | "partial" | "superseded" | "failed";
  attemptCount: number;
  healthScore: number | null;
  riskScore: number | null;
  metricsJson: Record<string, unknown>;
  partialReasons: string[];
  errorCode: string | null;
  errorMessage: string | null;
  leaseExpiresAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
}

export interface FindingRecord {
  id: string;
  analysisRunId: string;
  evidenceId: string;
  source: string;
  evidenceLevel: "VERIFIED" | "STATIC" | "HEURISTIC" | "AI_HYPOTHESIS";
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO";
  title: string;
  filePath: string | null;
  startLine: number | null;
  endLine: number | null;
  metadataJson: Record<string, unknown>;
  aiTriageJson: Record<string, unknown> | null;
}

export interface ChatSessionRecord {
  id: string;
  analysisRunId: string;
  anonTokenHash: string;
  model: string | null;
  promptVersion: string | null;
  turnCount: number;
  tokensUsed: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ChatMessageRecord {
  id: string;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  citationsJson: Array<Record<string, unknown>>;
  createdAt: Date;
}

export interface LlmUsageInput {
  invocationId: string;
  analysisRunId?: string | null;
  chatSessionId?: string | null;
  feature: "explain_plan" | "ask_chat" | "triage";
  model: string;
  promptVersion: string;
  inputTokens: number;
  outputTokens: number;
  costMicrodollars: number;
  latencyMs: number;
}

export interface AcquireRunResult {
  action: "acquired" | "reused" | "in_flight";
  run: AnalysisRunRecord;
}

export interface Phase4Store {
  upsertRepository(input: {
    githubRepoId?: number | null;
    owner: string;
    name: string;
    isPrivate?: boolean;
    defaultBranch?: string | null;
  }): Promise<RepositoryRecord>;

  acquireOrReuseAnalysisRun(input: {
    repositoryId: string;
    commitSha: string;
    scoringVersion: string;
    analyzerVersion: string;
    bypassCache?: boolean;
    leaseDurationMs?: number;
    nowMs?: number;
  }): Promise<AcquireRunResult>;

  finalizeAnalysisRun(input: {
    runId: string;
    status: "completed" | "partial";
    healthScore?: number | null;
    riskScore?: number | null;
    metricsJson: Record<string, unknown>;
    partialReasons: string[];
    symbols: StaticSymbol[];
    findingsList: StaticFinding[];
    nowMs?: number;
  }): Promise<AnalysisRunRecord>;

  failAnalysisRun(input: {
    runId: string;
    errorCode: string;
    errorMessage: string;
    nowMs?: number;
  }): Promise<void>;

  getLatestUsableRun(input: {
    repositoryId: string;
    commitSha: string;
    scoringVersion?: string;
    analyzerVersion?: string;
  }): Promise<AnalysisRunRecord | null>;

  searchSymbolsInRun(
    analysisRunId: string,
    query: string,
    limit?: number
  ): Promise<StaticSymbol[]>;

  getFindingsInRun(
    analysisRunId: string,
    filePath?: string | null
  ): Promise<FindingRecord[]>;

  getFindingByEvidenceId(
    analysisRunId: string,
    evidenceId: string
  ): Promise<FindingRecord | null>;

  saveFindingTriage(
    analysisRunId: string,
    evidenceId: string,
    triageJson: Record<string, unknown>
  ): Promise<boolean>;

  createChatSession(input: {
    analysisRunId: string;
    anonTokenHash: string;
    model: string | null;
    promptVersion: string;
  }): Promise<ChatSessionRecord>;

  verifyAndLoadChatSession(
    sessionId: string,
    sessionToken: string
  ): Promise<ChatSessionRecord | null>;

  getRecentMessages(sessionId: string, limit?: number): Promise<ChatMessageRecord[]>;

  appendChatTurn(input: {
    sessionId: string;
    userContent: string;
    assistantContent: string;
    citationsJson: Array<Record<string, unknown>>;
    tokensDelta: number;
    model: string;
    promptVersion: string;
  }): Promise<{ turnCount: number; tokensUsed: number }>;

  upsertLlmUsage(input: LlmUsageInput): Promise<void>;
}

export function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token.trim()).digest("hex");
}

export function verifySessionTokenHash(expectedHashHex: string, rawToken: string): boolean {
  if (!expectedHashHex || !rawToken || rawToken.trim().length < 16) {
    return false;
  }
  const actualHashHex = hashSessionToken(rawToken);
  const a = Buffer.from(expectedHashHex, "utf8");
  const b = Buffer.from(actualHashHex, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const MAX_DB_SYMBOLS_PER_RUN = 10_000;
const SYMBOL_INSERT_CHUNK = 500;

export function createDrizzlePhase4Store(db: DrizzleDb): Phase4Store {
  return {
    async upsertRepository(input) {
      const owner = input.owner.toLowerCase();
      const name = input.name.toLowerCase();
      const isPrivate = Boolean(input.isPrivate);
      const defaultBranch = input.defaultBranch || null;

      if (typeof input.githubRepoId === "number" && Number.isFinite(input.githubRepoId)) {
        const [row] = await db
          .insert(repositories)
          .values({
            githubRepoId: input.githubRepoId,
            owner,
            name,
            isPrivate,
            defaultBranch,
          })
          .onConflictDoUpdate({
            target: repositories.githubRepoId,
            set: {
              owner,
              name,
              isPrivate,
              defaultBranch,
              updatedAt: new Date(),
            },
          })
          .returning();
        return row as RepositoryRecord;
      }

      const [existing] = await db
        .select()
        .from(repositories)
        .where(and(eq(repositories.owner, owner), eq(repositories.name, name)))
        .limit(1);

      if (existing) {
        return existing as RepositoryRecord;
      }

      const [inserted] = await db
        .insert(repositories)
        .values({
          githubRepoId: null,
          owner,
          name,
          isPrivate,
          defaultBranch,
        })
        .onConflictDoNothing()
        .returning();

      if (inserted) return inserted as RepositoryRecord;

      const [raced] = await db
        .select()
        .from(repositories)
        .where(and(eq(repositories.owner, owner), eq(repositories.name, name)))
        .limit(1);
      return raced as RepositoryRecord;
    },

    async acquireOrReuseAnalysisRun(input) {
      const nowMs = input.nowMs ?? Date.now();
      const now = new Date(nowMs);
      const leaseMs = input.leaseDurationMs ?? 30_000;
      const leaseExpiresAt = new Date(nowMs + leaseMs);

      const priorRuns = await db
        .select()
        .from(analysisRuns)
        .where(
          and(
            eq(analysisRuns.repositoryId, input.repositoryId),
            eq(analysisRuns.commitSha, input.commitSha),
            eq(analysisRuns.scoringVersion, input.scoringVersion),
            eq(analysisRuns.analyzerVersion, input.analyzerVersion)
          )
        )
        .orderBy(desc(analysisRuns.attemptCount));

      const maxAttempt = priorRuns.reduce((m, r) => Math.max(m, r.attemptCount), 0);
      const active = priorRuns.find((r) =>
        ["queued", "running", "completed", "partial"].includes(r.status)
      );

      if (active) {
        if (!input.bypassCache && (active.status === "completed" || active.status === "partial")) {
          return { action: "reused", run: active as AnalysisRunRecord };
        }
        if (active.status === "queued" || active.status === "running") {
          const leaseEndMs = active.leaseExpiresAt ? active.leaseExpiresAt.getTime() : 0;
          if (leaseEndMs > nowMs) {
            return { action: "in_flight", run: active as AnalysisRunRecord };
          }
          // Recover expired lease safely before spawning new attempt
          await db
            .update(analysisRuns)
            .set({
              status: "failed",
              errorCode: "LEASE_EXPIRED",
              errorMessage: "Previous indexing lease expired cleanly before completion.",
              completedAt: now,
            })
            .where(
              and(
                eq(analysisRuns.id, active.id),
                inArray(analysisRuns.status, ["queued", "running"])
              )
            );
        } else if (input.bypassCache && (active.status === "completed" || active.status === "partial")) {
          // Supersede completed/partial run while preserving immutable audit rows & chat FKs
          await db
            .update(analysisRuns)
            .set({ status: "superseded" })
            .where(
              and(
                eq(analysisRuns.id, active.id),
                inArray(analysisRuns.status, ["completed", "partial"])
              )
            );
        }
      }

      const [inserted] = await db
        .insert(analysisRuns)
        .values({
          repositoryId: input.repositoryId,
          commitSha: input.commitSha,
          scoringVersion: input.scoringVersion,
          analyzerVersion: input.analyzerVersion,
          status: "running",
          attemptCount: maxAttempt + 1,
          startedAt: now,
          heartbeatAt: now,
          leaseExpiresAt,
        })
        .onConflictDoNothing()
        .returning();

      if (inserted) {
        return { action: "acquired", run: inserted as AnalysisRunRecord };
      }

      const [raced] = await db
        .select()
        .from(analysisRuns)
        .where(
          and(
            eq(analysisRuns.repositoryId, input.repositoryId),
            eq(analysisRuns.commitSha, input.commitSha),
            eq(analysisRuns.scoringVersion, input.scoringVersion),
            eq(analysisRuns.analyzerVersion, input.analyzerVersion),
            inArray(analysisRuns.status, ["queued", "running", "completed", "partial"])
          )
        )
        .limit(1);

      if (raced && (raced.status === "completed" || raced.status === "partial")) {
        return { action: "reused", run: raced as AnalysisRunRecord };
      }
      return { action: "in_flight", run: raced as AnalysisRunRecord };
    },

    async finalizeAnalysisRun(input) {
      const now = new Date(input.nowMs ?? Date.now());
      try {
        // Idempotent cleanup of prior partial symbols for this attempt before re-inserting
        await db.delete(indexSymbols).where(eq(indexSymbols.analysisRunId, input.runId));

        const cappedSymbols = input.symbols.slice(0, MAX_DB_SYMBOLS_PER_RUN);
        for (let i = 0; i < cappedSymbols.length; i += SYMBOL_INSERT_CHUNK) {
          const slice = cappedSymbols.slice(i, i + SYMBOL_INSERT_CHUNK);
          await db.insert(indexSymbols).values(
            slice.map((s) => ({
              analysisRunId: input.runId,
              name: s.name,
              kind: s.kind,
              filePath: s.filePath,
              startLine: s.startLine,
              endLine: s.endLine,
              complexity: s.complexity,
            }))
          );
        }

        if (input.findingsList.length > 0) {
          await db
            .insert(findings)
            .values(
              input.findingsList.map((f) => ({
                analysisRunId: input.runId,
                evidenceId: f.id,
                source: f.source,
                evidenceLevel: f.evidenceLevel,
                severity: f.severity,
                title: f.title,
                filePath: f.filePath,
                startLine: f.startLine,
                endLine: f.endLine,
                metadataJson: {
                  ruleId: f.ruleId,
                  maskedSnippet: f.maskedSnippet,
                },
                aiTriageJson: null,
              }))
            )
            .onConflictDoNothing();
        }

        const [updated] = await db
          .update(analysisRuns)
          .set({
            status: input.status,
            healthScore: input.healthScore ?? null,
            riskScore: input.riskScore ?? null,
            metricsJson: input.metricsJson,
            partialReasons: input.partialReasons,
            heartbeatAt: now,
            completedAt: now,
          })
          .where(eq(analysisRuns.id, input.runId))
          .returning();

        return updated as AnalysisRunRecord;
      } catch (err) {
        // Neon HTTP is stateless (no multi-statement transactions): roll back partial
        // artifacts and release idx_runs_active_cache_key immediately on failure.
        await db.delete(indexSymbols).where(eq(indexSymbols.analysisRunId, input.runId)).catch(() => {});
        await db.delete(findings).where(eq(findings.analysisRunId, input.runId)).catch(() => {});
        await db
          .update(analysisRuns)
          .set({
            status: "failed",
            errorCode: "FINALIZE_FAILED",
            errorMessage:
              err instanceof Error ? err.message.slice(0, 400) : "Finalization failed",
            completedAt: now,
          })
          .where(eq(analysisRuns.id, input.runId))
          .catch(() => {});
        throw err;
      }
    },

    async failAnalysisRun(input) {
      const now = new Date(input.nowMs ?? Date.now());
      await db
        .update(analysisRuns)
        .set({
          status: "failed",
          errorCode: input.errorCode,
          errorMessage: input.errorMessage.slice(0, 400),
          completedAt: now,
        })
        .where(eq(analysisRuns.id, input.runId));
    },

    async getLatestUsableRun(input) {
      const conditions = [
        eq(analysisRuns.repositoryId, input.repositoryId),
        eq(analysisRuns.commitSha, input.commitSha),
        inArray(analysisRuns.status, ["completed", "partial"]),
      ];
      if (input.scoringVersion) {
        conditions.push(eq(analysisRuns.scoringVersion, input.scoringVersion));
      }
      if (input.analyzerVersion) {
        conditions.push(eq(analysisRuns.analyzerVersion, input.analyzerVersion));
      }
      const [row] = await db
        .select()
        .from(analysisRuns)
        .where(and(...conditions))
        .orderBy(desc(analysisRuns.createdAt))
        .limit(1);
      return (row as AnalysisRunRecord) || null;
    },

    async searchSymbolsInRun(analysisRunId, query, limit = 30) {
      const clean = query.trim();
      if (!clean) return [];
      const rows = await db
        .select()
        .from(indexSymbols)
        .where(
          and(
            eq(indexSymbols.analysisRunId, analysisRunId),
            ilike(indexSymbols.name, `%${clean}%`)
          )
        )
        .limit(Math.max(1, Math.min(50, limit)));

      return rows.map((r) => ({
        name: r.name,
        kind: r.kind as StaticSymbol["kind"],
        filePath: r.filePath,
        startLine: r.startLine,
        endLine: r.endLine,
        complexity: r.complexity,
      }));
    },

    async getFindingsInRun(analysisRunId, filePath) {
      const rows = await db
        .select()
        .from(findings)
        .where(
          filePath
            ? and(eq(findings.analysisRunId, analysisRunId), eq(findings.filePath, filePath))
            : eq(findings.analysisRunId, analysisRunId)
        )
        .limit(100);
      return rows as FindingRecord[];
    },

    async getFindingByEvidenceId(analysisRunId, evidenceId) {
      const [row] = await db
        .select()
        .from(findings)
        .where(
          and(eq(findings.analysisRunId, analysisRunId), eq(findings.evidenceId, evidenceId))
        )
        .limit(1);
      return (row as FindingRecord) || null;
    },

    async saveFindingTriage(analysisRunId, evidenceId, triageJson) {
      // Strictly updates ONLY aiTriageJson; original STATIC fields are immutable
      const updated = await db
        .update(findings)
        .set({ aiTriageJson: triageJson })
        .where(
          and(eq(findings.analysisRunId, analysisRunId), eq(findings.evidenceId, evidenceId))
        )
        .returning({ id: findings.id });
      return updated.length > 0;
    },

    async createChatSession(input) {
      const [row] = await db
        .insert(chatSessions)
        .values({
          analysisRunId: input.analysisRunId,
          anonTokenHash: input.anonTokenHash,
          model: input.model,
          promptVersion: input.promptVersion,
          turnCount: 0,
          tokensUsed: 0,
        })
        .returning();
      return row as ChatSessionRecord;
    },

    async verifyAndLoadChatSession(sessionId, sessionToken) {
      const [row] = await db
        .select()
        .from(chatSessions)
        .where(eq(chatSessions.id, sessionId))
        .limit(1);
      if (!row) return null;
      if (!verifySessionTokenHash(row.anonTokenHash, sessionToken)) {
        return null;
      }
      return row as ChatSessionRecord;
    },

    async getRecentMessages(sessionId, limit = 6) {
      const rows = await db
        .select()
        .from(chatMessages)
        .where(eq(chatMessages.sessionId, sessionId))
        .orderBy(desc(chatMessages.createdAt))
        .limit(Math.max(1, limit));
      return (rows.reverse() as ChatMessageRecord[]);
    },

    async appendChatTurn(input) {
      const userTs = new Date();
      const assistantTs = new Date(userTs.getTime() + 1);
      await db.insert(chatMessages).values([
        {
          sessionId: input.sessionId,
          role: "user",
          content: input.userContent,
          citationsJson: [],
          createdAt: userTs,
        },
        {
          sessionId: input.sessionId,
          role: "assistant",
          content: input.assistantContent,
          citationsJson: input.citationsJson,
          createdAt: assistantTs,
        },
      ]);

      const [updated] = await db
        .update(chatSessions)
        .set({
          turnCount: sql`${chatSessions.turnCount} + 1`,
          tokensUsed: sql`${chatSessions.tokensUsed} + ${Math.max(0, Math.trunc(input.tokensDelta))}`,
          model: input.model,
          promptVersion: input.promptVersion,
          updatedAt: new Date(),
        })
        .where(eq(chatSessions.id, input.sessionId))
        .returning({
          turnCount: chatSessions.turnCount,
          tokensUsed: chatSessions.tokensUsed,
        });

      return updated || { turnCount: 0, tokensUsed: 0 };
    },

    async upsertLlmUsage(input) {
      await db
        .insert(llmUsage)
        .values({
          invocationId: input.invocationId,
          analysisRunId: input.analysisRunId ?? null,
          chatSessionId: input.chatSessionId ?? null,
          feature: input.feature,
          model: input.model,
          promptVersion: input.promptVersion,
          inputTokens: Math.max(0, Math.trunc(input.inputTokens)),
          outputTokens: Math.max(0, Math.trunc(input.outputTokens)),
          costMicrodollars: Math.max(0, Math.trunc(input.costMicrodollars)),
          latencyMs: Math.max(0, Math.trunc(input.latencyMs)),
        })
        .onConflictDoUpdate({
          target: llmUsage.invocationId,
          targetWhere: sql`${llmUsage.invocationId} IS NOT NULL`,
          set: {
            inputTokens: sql`GREATEST(${llmUsage.inputTokens}, ${Math.max(0, Math.trunc(input.inputTokens))})`,
            outputTokens: sql`GREATEST(${llmUsage.outputTokens}, ${Math.max(0, Math.trunc(input.outputTokens))})`,
            costMicrodollars: sql`GREATEST(${llmUsage.costMicrodollars}, ${Math.max(0, Math.trunc(input.costMicrodollars))})`,
            latencyMs: sql`GREATEST(${llmUsage.latencyMs}, ${Math.max(0, Math.trunc(input.latencyMs))})`,
          },
        });
    },
  };
}

/** Deterministic in-memory mirror of Phase4Store enforcing every SQL index, lease, IDOR & upsert invariant. */
export class InMemoryPhase4Store implements Phase4Store {
  readonly repos = new Map<string, RepositoryRecord>();
  readonly runs = new Map<string, AnalysisRunRecord>();
  readonly symbols = new Map<string, StaticSymbol[]>();
  readonly findingsMap = new Map<string, FindingRecord[]>();
  readonly sessions = new Map<string, ChatSessionRecord>();
  readonly messages = new Map<string, ChatMessageRecord[]>();
  readonly usageRows = new Map<string, LlmUsageInput & { id: string; createdAt: Date }>();
  private injectedFinalizeFailure: "after_symbols" | "after_findings" | null = null;

  setNextFinalizeFailureForTest(stage: "after_symbols" | "after_findings" | null): void {
    this.injectedFinalizeFailure = stage;
  }

  async upsertRepository(input: {
    githubRepoId?: number | null;
    owner: string;
    name: string;
    isPrivate?: boolean;
    defaultBranch?: string | null;
  }): Promise<RepositoryRecord> {
    const owner = input.owner.toLowerCase();
    const name = input.name.toLowerCase();

    for (const r of this.repos.values()) {
      if (
        (input.githubRepoId != null && r.githubRepoId === input.githubRepoId) ||
        (r.owner === owner && r.name === name)
      ) {
        r.isPrivate = Boolean(input.isPrivate);
        r.defaultBranch = input.defaultBranch ?? r.defaultBranch;
        return { ...r };
      }
    }

    const rec: RepositoryRecord = {
      id: crypto.randomUUID(),
      githubRepoId: input.githubRepoId ?? null,
      owner,
      name,
      isPrivate: Boolean(input.isPrivate),
      defaultBranch: input.defaultBranch ?? null,
    };
    this.repos.set(rec.id, rec);
    return { ...rec };
  }

  async acquireOrReuseAnalysisRun(input: {
    repositoryId: string;
    commitSha: string;
    scoringVersion: string;
    analyzerVersion: string;
    bypassCache?: boolean;
    leaseDurationMs?: number;
    nowMs?: number;
  }): Promise<AcquireRunResult> {
    const nowMs = input.nowMs ?? Date.now();
    const now = new Date(nowMs);
    const leaseMs = input.leaseDurationMs ?? 30_000;

    const matching = Array.from(this.runs.values()).filter(
      (r) =>
        r.repositoryId === input.repositoryId &&
        r.commitSha === input.commitSha &&
        r.scoringVersion === input.scoringVersion &&
        r.analyzerVersion === input.analyzerVersion
    );
    const maxAttempt = matching.reduce((m, r) => Math.max(m, r.attemptCount), 0);
    const active = matching.find((r) =>
      ["queued", "running", "completed", "partial"].includes(r.status)
    );

    if (active) {
      if (!input.bypassCache && (active.status === "completed" || active.status === "partial")) {
        return { action: "reused", run: { ...active } };
      }
      if (active.status === "queued" || active.status === "running") {
        if (active.leaseExpiresAt && active.leaseExpiresAt.getTime() > nowMs) {
          return { action: "in_flight", run: { ...active } };
        }
        active.status = "failed";
        active.errorCode = "LEASE_EXPIRED";
        active.errorMessage = "Previous indexing lease expired cleanly before completion.";
        active.completedAt = now;
      } else if (input.bypassCache) {
        active.status = "superseded";
      }
    }

    const fresh: AnalysisRunRecord = {
      id: crypto.randomUUID(),
      repositoryId: input.repositoryId,
      commitSha: input.commitSha,
      scoringVersion: input.scoringVersion,
      analyzerVersion: input.analyzerVersion,
      status: "running",
      attemptCount: maxAttempt + 1,
      healthScore: null,
      riskScore: null,
      metricsJson: {},
      partialReasons: [],
      errorCode: null,
      errorMessage: null,
      leaseExpiresAt: new Date(nowMs + leaseMs),
      completedAt: null,
      createdAt: now,
    };
    this.runs.set(fresh.id, fresh);
    return { action: "acquired", run: { ...fresh } };
  }

  async finalizeAnalysisRun(input: {
    runId: string;
    status: "completed" | "partial";
    healthScore?: number | null;
    riskScore?: number | null;
    metricsJson: Record<string, unknown>;
    partialReasons: string[];
    symbols: StaticSymbol[];
    findingsList: StaticFinding[];
    nowMs?: number;
  }): Promise<AnalysisRunRecord> {
    const run = this.runs.get(input.runId);
    if (!run) throw new Error("Run not found");

    try {
      this.symbols.set(input.runId, input.symbols.slice(0, MAX_DB_SYMBOLS_PER_RUN));
      if (this.injectedFinalizeFailure === "after_symbols") {
        this.injectedFinalizeFailure = null;
        throw new Error("Simulated mid-finalization failure after symbols insert");
      }

      const existingFindings = this.findingsMap.get(input.runId) || [];
      const byId = new Set(existingFindings.map((f) => f.evidenceId));
      for (const f of input.findingsList) {
        if (byId.has(f.id)) continue;
        byId.add(f.id);
        existingFindings.push({
          id: crypto.randomUUID(),
          analysisRunId: input.runId,
          evidenceId: f.id,
          source: f.source,
          evidenceLevel: f.evidenceLevel,
          severity: f.severity,
          title: f.title,
          filePath: f.filePath,
          startLine: f.startLine,
          endLine: f.endLine,
          metadataJson: { ruleId: f.ruleId, maskedSnippet: f.maskedSnippet },
          aiTriageJson: null,
        });
      }
      this.findingsMap.set(input.runId, existingFindings);
      if (this.injectedFinalizeFailure === "after_findings") {
        this.injectedFinalizeFailure = null;
        throw new Error("Simulated mid-finalization failure after findings insert");
      }

      run.status = input.status;
      run.healthScore = input.healthScore ?? null;
      run.riskScore = input.riskScore ?? null;
      run.metricsJson = input.metricsJson;
      run.partialReasons = input.partialReasons;
      run.completedAt = new Date(input.nowMs ?? Date.now());
      return { ...run };
    } catch (err) {
      this.symbols.delete(input.runId);
      this.findingsMap.delete(input.runId);
      run.status = "failed";
      run.errorCode = "FINALIZE_FAILED";
      run.errorMessage =
        err instanceof Error ? err.message.slice(0, 400) : "Finalization failed";
      run.completedAt = new Date(input.nowMs ?? Date.now());
      throw err;
    }
  }

  async failAnalysisRun(input: {
    runId: string;
    errorCode: string;
    errorMessage: string;
    nowMs?: number;
  }): Promise<void> {
    const run = this.runs.get(input.runId);
    if (!run) return;
    run.status = "failed";
    run.errorCode = input.errorCode;
    run.errorMessage = input.errorMessage.slice(0, 400);
    run.completedAt = new Date(input.nowMs ?? Date.now());
  }

  async getLatestUsableRun(input: {
    repositoryId: string;
    commitSha: string;
    scoringVersion?: string;
    analyzerVersion?: string;
  }): Promise<AnalysisRunRecord | null> {
    const candidates = Array.from(this.runs.values())
      .filter(
        (r) =>
          r.repositoryId === input.repositoryId &&
          r.commitSha === input.commitSha &&
          (r.status === "completed" || r.status === "partial") &&
          (!input.scoringVersion || r.scoringVersion === input.scoringVersion) &&
          (!input.analyzerVersion || r.analyzerVersion === input.analyzerVersion)
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return candidates[0] ? { ...candidates[0] } : null;
  }

  async searchSymbolsInRun(analysisRunId: string, query: string, limit = 30): Promise<StaticSymbol[]> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const list = this.symbols.get(analysisRunId) || [];
    return list
      .filter((s) => s.name.toLowerCase().includes(q))
      .slice(0, Math.max(1, Math.min(50, limit)));
  }

  async getFindingsInRun(analysisRunId: string, filePath?: string | null): Promise<FindingRecord[]> {
    const list = this.findingsMap.get(analysisRunId) || [];
    return filePath ? list.filter((f) => f.filePath === filePath) : [...list];
  }

  async getFindingByEvidenceId(analysisRunId: string, evidenceId: string): Promise<FindingRecord | null> {
    const list = this.findingsMap.get(analysisRunId) || [];
    return list.find((f) => f.evidenceId === evidenceId) || null;
  }

  async saveFindingTriage(
    analysisRunId: string,
    evidenceId: string,
    triageJson: Record<string, unknown>
  ): Promise<boolean> {
    const list = this.findingsMap.get(analysisRunId) || [];
    const target = list.find((f) => f.evidenceId === evidenceId);
    if (!target) return false;
    target.aiTriageJson = triageJson;
    return true;
  }

  async createChatSession(input: {
    analysisRunId: string;
    anonTokenHash: string;
    model: string | null;
    promptVersion: string;
  }): Promise<ChatSessionRecord> {
    const rec: ChatSessionRecord = {
      id: crypto.randomUUID(),
      analysisRunId: input.analysisRunId,
      anonTokenHash: input.anonTokenHash,
      model: input.model,
      promptVersion: input.promptVersion,
      turnCount: 0,
      tokensUsed: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.sessions.set(rec.id, rec);
    return { ...rec };
  }

  async verifyAndLoadChatSession(
    sessionId: string,
    sessionToken: string
  ): Promise<ChatSessionRecord | null> {
    const rec = this.sessions.get(sessionId);
    if (!rec) return null;
    if (!verifySessionTokenHash(rec.anonTokenHash, sessionToken)) return null;
    return { ...rec };
  }

  async getRecentMessages(sessionId: string, limit = 6): Promise<ChatMessageRecord[]> {
    const list = this.messages.get(sessionId) || [];
    return list.slice(-Math.max(1, limit)).map((m) => ({ ...m }));
  }

  async appendChatTurn(input: {
    sessionId: string;
    userContent: string;
    assistantContent: string;
    citationsJson: Array<Record<string, unknown>>;
    tokensDelta: number;
    model: string;
    promptVersion: string;
  }): Promise<{ turnCount: number; tokensUsed: number }> {
    const list = this.messages.get(input.sessionId) || [];
    const now = Date.now();
    list.push(
      {
        id: crypto.randomUUID(),
        sessionId: input.sessionId,
        role: "user",
        content: input.userContent,
        citationsJson: [],
        createdAt: new Date(now),
      },
      {
        id: crypto.randomUUID(),
        sessionId: input.sessionId,
        role: "assistant",
        content: input.assistantContent,
        citationsJson: input.citationsJson,
        createdAt: new Date(now + 1),
      }
    );
    this.messages.set(input.sessionId, list);
    const sess = this.sessions.get(input.sessionId)!;
    sess.turnCount += 1;
    sess.tokensUsed += Math.max(0, Math.trunc(input.tokensDelta));
    sess.model = input.model;
    sess.promptVersion = input.promptVersion;
    sess.updatedAt = new Date();
    return { turnCount: sess.turnCount, tokensUsed: sess.tokensUsed };
  }

  async upsertLlmUsage(input: LlmUsageInput): Promise<void> {
    const existing = this.usageRows.get(input.invocationId);
    if (!existing) {
      this.usageRows.set(input.invocationId, {
        ...input,
        id: crypto.randomUUID(),
        createdAt: new Date(),
      });
      return;
    }
    existing.inputTokens = Math.max(existing.inputTokens, Math.trunc(input.inputTokens));
    existing.outputTokens = Math.max(existing.outputTokens, Math.trunc(input.outputTokens));
    existing.costMicrodollars = Math.max(
      existing.costMicrodollars,
      Math.trunc(input.costMicrodollars)
    );
    existing.latencyMs = Math.max(existing.latencyMs, Math.trunc(input.latencyMs));
  }
}

void asc;
