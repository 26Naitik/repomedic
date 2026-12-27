import type { AnalysisRunRecord, FindingRecord } from "../db/repositories.ts";

export interface ServerHistorySnapshotSummary {
  id: string;
  commitSha: string;
  scoringVersion: string;
  analyzerVersion: string;
  status: string;
  isPrivate: boolean;
  healthScore: number | null;
  riskScore: number | null;
  securityScore: number | null;
  osvStatus: string;
  osvAdvisoryCount: number;
  staticFindingsCount: number;
  partialReasons: string[];
  analyzedAt: string;
  findings: Array<{
    evidenceId: string;
    severity: string;
    title: string;
    filePath: string | null;
    startLine: number | null;
  }>;
}

export interface ServerHistoryDiff {
  comparable: boolean;
  scoringVersionMismatch: boolean;
  baselineRunId: string;
  targetRunId: string;
  healthDelta: number | null;
  riskDelta: number | null;
  securityDelta: number | null;
  findingsComparisonReliable: boolean;
  findingsCaveat: string | null;
  addedFindings: Array<{ evidenceId: string; severity: string; title: string }>;
  resolvedFindings: Array<{ evidenceId: string; severity: string; title: string }>;
}

export function formatServerSnapshot(
  run: AnalysisRunRecord,
  findingsList: FindingRecord[]
): ServerHistorySnapshotSummary {
  const osv = run.osvSummaryJson || {};
  const osvStatus = typeof osv.status === "string" ? osv.status : "not_scanned";
  const osvAdvisoryCount =
    typeof osv.advisoryCount === "number" && Number.isFinite(osv.advisoryCount)
      ? osv.advisoryCount
      : 0;

  return {
    id: run.id,
    commitSha: run.commitSha,
    scoringVersion: run.scoringVersion,
    analyzerVersion: run.analyzerVersion,
    status: run.status,
    isPrivate: Boolean(run.isPrivate),
    healthScore: run.healthScore,
    riskScore: run.riskScore,
    securityScore: run.securityScore,
    osvStatus,
    osvAdvisoryCount,
    staticFindingsCount: findingsList.length,
    partialReasons: Array.isArray(run.partialReasons) ? run.partialReasons : [],
    analyzedAt: (run.completedAt || run.createdAt).toISOString(),
    findings: findingsList.map((f) => ({
      evidenceId: f.evidenceId,
      severity: f.severity,
      title: f.title,
      filePath: f.filePath,
      startLine: f.startLine,
    })),
  };
}

function finiteDelta(newer: number | null, older: number | null): number | null {
  if (typeof newer !== "number" || typeof older !== "number") return null;
  if (!Number.isFinite(newer) || !Number.isFinite(older)) return null;
  return Number((newer - older).toFixed(1));
}

/**
 * Compares two chronological snapshots while enforcing scoringVersion compatibility
 * and refusing to mark findings as resolved when either run was partial or incomplete.
 */
export function compareServerSnapshots(
  older: ServerHistorySnapshotSummary,
  newer: ServerHistorySnapshotSummary
): ServerHistoryDiff {
  const scoringVersionMismatch = older.scoringVersion !== newer.scoringVersion;

  const isScanComplete = (s: ServerHistorySnapshotSummary) =>
    s.status === "completed" && (!Array.isArray(s.partialReasons) || s.partialReasons.length === 0);

  const findingsComparisonReliable = isScanComplete(older) && isScanComplete(newer);
  let findingsCaveat: string | null = null;
  if (!findingsComparisonReliable) {
    findingsCaveat =
      "One or both scans were partial or incomplete; omitted findings are NOT treated as verified resolved.";
  }

  const olderMap = new Map(older.findings.map((f) => [f.evidenceId, f]));
  const newerMap = new Map(newer.findings.map((f) => [f.evidenceId, f]));

  const addedFindings = newer.findings
    .filter((f) => !olderMap.has(f.evidenceId))
    .map((f) => ({ evidenceId: f.evidenceId, severity: f.severity, title: f.title }));

  // Never report findings as resolved if scans were partial/incomplete
  const resolvedFindings = findingsComparisonReliable
    ? older.findings
        .filter((f) => !newerMap.has(f.evidenceId))
        .map((f) => ({ evidenceId: f.evidenceId, severity: f.severity, title: f.title }))
    : [];

  return {
    comparable: !scoringVersionMismatch,
    scoringVersionMismatch,
    baselineRunId: older.id,
    targetRunId: newer.id,
    healthDelta: scoringVersionMismatch ? null : finiteDelta(newer.healthScore, older.healthScore),
    riskDelta: scoringVersionMismatch ? null : finiteDelta(newer.riskScore, older.riskScore),
    securityDelta: scoringVersionMismatch
      ? null
      : finiteDelta(newer.securityScore, older.securityScore),
    findingsComparisonReliable,
    findingsCaveat,
    addedFindings,
    resolvedFindings,
  };
}

export function buildTrendPoints(snapshotsDesc: ServerHistorySnapshotSummary[]) {
  const chronological = [...snapshotsDesc].reverse();
  return chronological.map((s) => ({
    runId: s.id,
    analyzedAt: s.analyzedAt,
    commitSha: s.commitSha.slice(0, 7),
    scoringVersion: s.scoringVersion,
    healthScore: s.healthScore,
    riskScore: s.riskScore,
    securityScore: s.securityScore,
    osvAdvisoryCount: s.osvAdvisoryCount,
    staticFindingsCount: s.staticFindingsCount,
    status: s.status,
  }));
}
