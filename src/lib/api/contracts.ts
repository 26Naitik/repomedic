import { z } from "zod";

export const EXPLAIN_PROMPT_VERSION = "explain-v1.0.0";

export const ExplainModeSchema = z.enum(["fast", "reasoning"]);
export type ExplainMode = z.infer<typeof ExplainModeSchema>;

export const ExplainRequestSchema = z.object({
  repoUrl: z
    .string()
    .trim()
    .min(1, "Repository URL is required.")
    .max(2048, "Repository URL is too long."),
  mode: ExplainModeSchema.optional().default("fast"),
  bypassCache: z.boolean().optional().default(false),
});
export type ExplainRequest = z.infer<typeof ExplainRequestSchema>;

export const EvidenceCategorySchema = z.enum([
  "score",
  "vulnerability",
  "scorecard",
  "maintenance",
  "architecture",
  "dependency",
  "repo",
]);
export type EvidenceCategory = z.infer<typeof EvidenceCategorySchema>;

export const EvidenceItemSchema = z.object({
  id: z.string().min(1),
  category: EvidenceCategorySchema,
  label: z.string().min(1),
  summary: z.string().min(1),
  evidenceLevel: z.enum(["VERIFIED", "STATIC", "HEURISTIC"]),
  relatedPaths: z.array(z.string()).default([]),
  advisoryId: z.string().nullable().optional(),
  advisorySeverity: z.string().nullable().optional(),
  packageName: z.string().nullable().optional(),
});
export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;

export const EvidenceBundleSchema = z.object({
  repoKey: z.string().min(1),
  repoName: z.string().min(1),
  repoUrl: z.string().min(1),
  defaultBranch: z.string().nullable(),
  resolvedCommitSha: z.string().nullable(),
  scoringVersion: z.string().min(1),
  isPrivate: z.boolean(),
  analyzedAt: z.string().min(1),
  summaryMetrics: z.object({
    healthScore: z.number().nullable(),
    riskScore: z.number().nullable(),
    riskLevel: z.string().nullable(),
    securityScore: z.number().nullable(),
    maintainabilityScore: z.number().nullable(),
    performanceScore: z.number().nullable(),
    vulnerabilityCount: z.number().int().nonnegative(),
    scorecardScore: z.number().nullable(),
    scorecardStatus: z.string(),
    maintenanceStatus: z.string(),
    fileTreeState: z.string(),
  }),
  evidenceItems: z.array(EvidenceItemSchema).min(1),
  knownAdvisoryIds: z.array(z.string()),
  knownRepoPaths: z.array(z.string()),
  knownPackages: z.array(z.string()),
  readmeExcerpt: z.string(),
  dataCoverageNotes: z.array(z.string()),
});
export type EvidenceBundle = z.infer<typeof EvidenceBundleSchema>;

export const ExplainRiskCategorySchema = z.enum([
  "security",
  "maintenance",
  "architecture",
  "governance",
  "reliability",
]);
export type ExplainRiskCategory = z.infer<typeof ExplainRiskCategorySchema>;

export const ExplainRiskItemSchema = z.object({
  title: z.string().trim().min(3).max(180),
  severity: z.enum(["critical", "high", "medium", "low"]),
  category: ExplainRiskCategorySchema,
  explanation: z.string().trim().min(5).max(800),
  evidenceIds: z.array(z.string().trim().min(1)).min(1).max(6),
});

export const ExplainActionStepSchema = z.object({
  priority: z.number().int().min(1).max(10),
  action: z.string().trim().min(3).max(200),
  rationale: z.string().trim().min(5).max(800),
  effort: z.enum(["low", "medium", "high"]),
  category: ExplainRiskCategorySchema,
  evidenceIds: z.array(z.string().trim().min(1)).min(1).max(6),
});

export const ExplainVerificationItemSchema = z.object({
  check: z.string().trim().min(3).max(240),
  evidenceIds: z.array(z.string().trim().min(1)).min(1).max(6),
});

/** Raw structured JSON output requested from Gemini (cannot omit evidenceIds). */
export const RawLlmExplainSchema = z.object({
  summary: z.string().trim().min(10).max(1200),
  topRisks: z.array(ExplainRiskItemSchema).min(1).max(6),
  remediationPlan: z.array(ExplainActionStepSchema).min(1).max(6),
  verificationChecklist: z.array(ExplainVerificationItemSchema).min(1).max(6),
});
export type RawLlmExplain = z.infer<typeof RawLlmExplainSchema>;

/** Validated API payload delivered to frontend with forced AI_HYPOTHESIS label. */
export const ValidatedExplainPayloadSchema = RawLlmExplainSchema.extend({
  evidenceLevel: z.literal("AI_HYPOTHESIS"),
  fallbackUsed: z.boolean(),
  fallbackReason: z.string().nullable(),
  droppedItemsCount: z.number().int().nonnegative(),
});
export type ValidatedExplainPayload = z.infer<typeof ValidatedExplainPayloadSchema>;

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ApiEnvelope<T = unknown> {
  ok: boolean;
  requestId: string;
  data?: T;
  error?: ApiErrorBody;
}

export const INDEX_ANALYZER_VERSION = "p3.1.0";

export const IndexRequestSchema = z.object({
  repoUrl: z
    .string()
    .trim()
    .min(1, "Repository URL is required.")
    .max(2048, "Repository URL is too long."),
  commitSha: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{7,40}$/i, "Commit SHA must be a 7-40 character hex hash.")
    .optional(),
  bypassCache: z.boolean().optional().default(false),
});
export type IndexRequest = z.infer<typeof IndexRequestSchema>;

export const StaticImportEdgeSchema = z.object({
  sourcePath: z.string().min(1),
  targetPath: z.string().min(1),
  specifier: z.string().min(1),
  kind: z.enum(["relative", "barrel", "alias", "exports", "python"]),
  line: z.number().int().positive(),
  evidenceLevel: z.literal("STATIC"),
});
export type StaticImportEdge = z.infer<typeof StaticImportEdgeSchema>;

export const UnresolvedImportSchema = z.object({
  sourcePath: z.string().min(1),
  specifier: z.string().min(1),
  line: z.number().int().positive(),
  ecosystem: z.enum(["js_ts", "python"]),
  reason: z.string().min(1),
});
export type UnresolvedImport = z.infer<typeof UnresolvedImportSchema>;

export const StaticSymbolSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(["function", "class", "method"]),
  filePath: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  complexity: z.number().int().min(1),
});
export type StaticSymbol = z.infer<typeof StaticSymbolSchema>;

export const StaticFindingSchema = z.object({
  id: z.string().min(1),
  source: z.enum(["secret_scan", "pattern_scan"]),
  evidenceLevel: z.literal("STATIC"),
  severity: z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"]),
  ruleId: z.string().min(1),
  title: z.string().min(1),
  filePath: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  maskedSnippet: z.string().max(240),
});
export type StaticFinding = z.infer<typeof StaticFindingSchema>;

export const IndexedFileSummarySchema = z.object({
  path: z.string().min(1),
  language: z.enum(["javascript", "typescript", "tsx", "python"]),
  lines: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  functionCount: z.number().int().nonnegative(),
  maxComplexity: z.number().int().nonnegative(),
  avgComplexity: z.number().nonnegative(),
  todoCount: z.number().int().nonnegative(),
  exportsCount: z.number().int().nonnegative(),
  importsOut: z.number().int().nonnegative(),
  importsIn: z.number().int().nonnegative(),
  isDeadModuleCandidate: z.boolean(),
  isTestFile: z.boolean(),
  testedSources: z.array(z.string()),
});
export type IndexedFileSummary = z.infer<typeof IndexedFileSummarySchema>;

export const StaticCodeIndexSchema = z.object({
  repoKey: z.string().min(1),
  repoName: z.string().min(1),
  repoUrl: z.string().min(1),
  resolvedCommitSha: z.string().nullable(),
  analyzerVersion: z.string().min(1),
  cached: z.boolean(),
  partial: z.boolean(),
  partialReasons: z.array(z.string()),
  analyzedAt: z.string().min(1),
  stats: z.object({
    totalTarEntries: z.number().int().nonnegative(),
    indexedFilesCount: z.number().int().nonnegative(),
    jsTsFilesCount: z.number().int().nonnegative(),
    pythonFilesCount: z.number().int().nonnegative(),
    skippedBinaryCount: z.number().int().nonnegative(),
    skippedOversizedCount: z.number().int().nonnegative(),
    skippedSensitiveFilesCount: z.number().int().nonnegative(),
    skippedSecurityEntriesCount: z.number().int().nonnegative(),
    totalLines: z.number().int().nonnegative(),
    totalFunctions: z.number().int().nonnegative(),
    avgComplexity: z.number().nonnegative(),
    maxComplexity: z.number().int().nonnegative(),
    todoCount: z.number().int().nonnegative(),
    importEdgesCount: z.number().int().nonnegative(),
    unresolvedImportsCount: z.number().int().nonnegative(),
    deadModuleCount: z.number().int().nonnegative(),
    testToSourceMappedCount: z.number().int().nonnegative(),
    secretFindingsCount: z.number().int().nonnegative(),
    sinkFindingsCount: z.number().int().nonnegative(),
  }),
  codeMetrics: z.object({
    evidenceLevel: z.literal("STATIC"),
    indexedFiles: z.number().int().nonnegative(),
    totalLines: z.number().int().nonnegative(),
    avgFileSizeBytes: z.number().nonnegative(),
    avgComplexity: z.number().nonnegative(),
    maxComplexity: z.number().int().nonnegative(),
    todoCount: z.number().int().nonnegative(),
    todoDensityPer1kLoc: z.number().nonnegative(),
    testFilesIndexed: z.number().int().nonnegative(),
    testMappedSourcesCount: z.number().int().nonnegative(),
  }),
  files: z.array(IndexedFileSummarySchema),
  importEdges: z.array(StaticImportEdgeSchema),
  unresolvedImports: z.array(UnresolvedImportSchema),
  deadModuleCandidates: z.array(z.string()),
  findings: z.array(StaticFindingSchema),
  topComplexFunctions: z.array(StaticSymbolSchema),
  telemetry: z.object({
    fetchMs: z.number().nonnegative(),
    parseMs: z.number().nonnegative(),
    resolveMs: z.number().nonnegative(),
    scanMs: z.number().nonnegative(),
    totalMs: z.number().nonnegative(),
    compressedBytes: z.number().int().nonnegative(),
    extractedBytes: z.number().int().nonnegative(),
  }),
});
export type StaticCodeIndex = z.infer<typeof StaticCodeIndexSchema>;

export const ASK_PROMPT_VERSION = "ask-v1.0.0";
export const TRIAGE_PROMPT_VERSION = "triage-v1.0.0";

export const AskCitationSchema = z.object({
  path: z.string().trim().min(1).max(500),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  quote: z.string().trim().min(1).max(600),
});
export type AskCitation = z.infer<typeof AskCitationSchema>;

export const AskRequestSchema = z.object({
  repoUrl: z
    .string()
    .trim()
    .min(1, "Repository URL is required.")
    .max(2048, "Repository URL is too long."),
  question: z
    .string()
    .trim()
    .min(2, "Question must be at least 2 characters.")
    .max(2000, "Question must not exceed 2,000 characters."),
  commitSha: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{7,40}$/i, "Commit SHA must be a 7-40 character hex hash.")
    .optional(),
  sessionId: z.string().uuid("Invalid sessionId format.").optional(),
  sessionToken: z.string().trim().min(16).max(256).optional(),
  mode: ExplainModeSchema.optional().default("fast"),
  analysisRunId: z.string().uuid().optional(),
  findingsSnapshot: z.array(StaticFindingSchema).max(200).optional(),
  dependencySummary: z
    .object({
      ecosystems: z.array(z.string()).max(10).optional(),
      totalDependencies: z.number().int().nonnegative().optional(),
      directCount: z.number().int().nonnegative().optional(),
      packages: z
        .array(
          z.object({
            name: z.string().min(1).max(200),
            version: z.string().max(100).nullable().optional(),
            ecosystem: z.string().min(1).max(40),
            direct: z.boolean().optional(),
          })
        )
        .max(200)
        .optional(),
    })
    .optional(),
});
export type AskRequest = z.infer<typeof AskRequestSchema>;

export const RawAskAnswerSchema = z.object({
  answer: z.string().trim().min(3).max(4000),
  citations: z.array(AskCitationSchema).max(16).default([]),
  confidence: z.enum(["high", "medium", "low"]).default("medium"),
  insufficientEvidence: z.boolean().default(false),
});
export type RawAskAnswer = z.infer<typeof RawAskAnswerSchema>;

export const ValidatedAskResponseSchema = z.object({
  answer: z.string().min(1),
  citations: z.array(AskCitationSchema),
  evidenceLevel: z.literal("AI_HYPOTHESIS"),
  confidence: z.enum(["high", "medium", "low"]),
  insufficientEvidence: z.boolean(),
  fallbackReason: z.string().nullable(),
  droppedCitationsCount: z.number().int().nonnegative(),
  sessionId: z.string().min(1),
  sessionToken: z.string().min(16).optional(),
  turnCount: z.number().int().nonnegative(),
  maxTurns: z.number().int().positive(),
  sessionTokensUsed: z.number().int().nonnegative(),
  maxSessionTokens: z.number().int().positive(),
  toolCallsUsed: z.number().int().nonnegative(),
  resolvedCommitSha: z.string().nullable(),
  modelUsed: z.string(),
  promptVersion: z.string(),
  cached: z.boolean(),
});
export type ValidatedAskResponse = z.infer<typeof ValidatedAskResponseSchema>;

export const TriageRequestSchema = z.object({
  repoUrl: z
    .string()
    .trim()
    .min(1, "Repository URL is required.")
    .max(2048, "Repository URL is too long."),
  evidenceId: z.string().trim().min(1, "Finding evidenceId is required.").max(128),
  commitSha: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{7,40}$/i, "Commit SHA must be a 7-40 character hex hash.")
    .optional(),
  mode: ExplainModeSchema.optional().default("fast"),
  finding: StaticFindingSchema.optional(),
  bypassCache: z.boolean().optional().default(false),
});
export type TriageRequest = z.infer<typeof TriageRequestSchema>;

export const RawTriageVerdictSchema = z.object({
  verdict: z.enum(["likely_true_positive", "likely_false_positive", "needs_manual_review"]),
  confidence: z.enum(["high", "medium", "low"]),
  rationale: z.string().trim().min(10).max(1600),
  remediationSteps: z.array(z.string().trim().min(3).max(300)).min(1).max(6),
  falsePositiveIndicators: z.array(z.string().trim().min(3).max(240)).max(5).default([]),
});
export type RawTriageVerdict = z.infer<typeof RawTriageVerdictSchema>;

export const ValidatedTriageResponseSchema = RawTriageVerdictSchema.extend({
  evidenceId: z.string().min(1),
  evidenceLevel: z.literal("AI_HYPOTHESIS"),
  filePath: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  resolvedCommitSha: z.string().nullable(),
  cached: z.boolean(),
  modelUsed: z.string(),
  promptVersion: z.string(),
  analyzedAt: z.string().min(1),
  fallbackUsed: z.boolean(),
  fallbackReason: z.string().nullable(),
});
export type ValidatedTriageResponse = z.infer<typeof ValidatedTriageResponseSchema>;

export const ConsentUpdateSchema = z.object({
  aiCodeConsent: z.boolean().optional(),
  osvLookupConsent: z.boolean().optional(),
  deterministicOnly: z.boolean().optional(),
});
export type ConsentUpdateRequest = z.infer<typeof ConsentUpdateSchema>;

export const PrivateAnalyzeRequestSchema = z.object({
  repoUrl: z
    .string()
    .trim()
    .min(1, "Repository URL is required.")
    .max(2048, "Repository URL is too long."),
  deterministicOnly: z.boolean().optional().default(false),
  disableOsv: z.boolean().optional().default(false),
  saveHistory: z.boolean().optional().default(true),
  scheduleDaily: z.boolean().optional().default(false),
});
export type PrivateAnalyzeRequest = z.infer<typeof PrivateAnalyzeRequestSchema>;

export const FixSuggestRequestSchema = z.object({
  repoUrl: z
    .string()
    .trim()
    .min(1, "Repository URL is required.")
    .max(2048, "Repository URL is too long."),
  findingKind: z.enum(["osv_upgrade", "secret_env_extract"]),
  evidenceId: z.string().trim().min(1, "Evidence ID is required.").max(180),
  filePath: z.string().trim().min(1, "Target file path is required.").max(512),
  baseCommitSha: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{40}$/i, "baseCommitSha must be a full 40-character hex SHA.")
    .optional(),
  targetBranch: z.string().trim().min(1).max(160).optional(),
  // Advisory metadata hints (verified against pinned GitHub file & OSV.dev server-side)
  advisoryId: z.string().trim().min(1).max(80).optional(),
  ecosystem: z.enum(["npm", "PyPI"]).optional(),
  packageName: z.string().trim().min(1).max(214).optional(),
  // Secret metadata hints (verified against pinned GitHub file & staticScanner server-side)
  ruleId: z.string().trim().min(1).max(80).optional(),
  startLine: z.number().int().positive().max(100_000).optional(),
  endLine: z.number().int().positive().max(100_000).optional(),
});
export type FixSuggestRequest = z.infer<typeof FixSuggestRequestSchema>;

export const FixOpenPrRequestSchema = z.object({
  suggestionId: z.string().uuid("Valid suggestionId UUID is required."),
  confirmCreatePr: z.literal(true, {
    message: "Explicit user confirmation (confirmCreatePr: true) is required to open a PR.",
  }),
  expectedBaseSha: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{40}$/i, "expectedBaseSha must be a full 40-character hex SHA.")
    .optional(),
});
export type FixOpenPrRequest = z.infer<typeof FixOpenPrRequestSchema>;

export const FixSyncRequestSchema = z.object({
  repoUrl: z
    .string()
    .trim()
    .min(1, "Repository URL is required.")
    .max(2048, "Repository URL is too long."),
  suggestionId: z.string().uuid().optional(),
});
export type FixSyncRequest = z.infer<typeof FixSyncRequestSchema>;


export const HistoryQuerySchema = z.object({
  owner: z.string().trim().min(1).max(120),
  repo: z.string().trim().min(1).max(120),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});
export type HistoryQuery = z.infer<typeof HistoryQuerySchema>;
