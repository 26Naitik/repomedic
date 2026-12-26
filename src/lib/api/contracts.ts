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
  isPrivate: z.literal(false),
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
