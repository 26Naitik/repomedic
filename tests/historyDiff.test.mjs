import test from "node:test";
import assert from "node:assert/strict";
import {
  HISTORY_SCHEMA_VERSION,
  compareSnapshots,
  createScanId,
  extractHistorySnapshot,
  isValidHistorySnapshot,
  normalizeLoadedSnapshot,
  normalizeRepoKey,
} from "../src/services/historyDiff.js";

const BASE_TS = Date.UTC(2026, 11, 20, 12, 0, 0);

function makeAnalysis(overrides = {}) {
  return {
    repoName: "Acme/Widget",
    repoUrl: "https://github.com/Acme/Widget",
    lastCommitSha: "a".repeat(40),
    analyzedAt: new Date(BASE_TS).toISOString(),
    scoringVersion: "v2.0",
    healthScore: 80,
    riskScore: 22,
    securityScore: 70,
    riskLevel: "Low Risk",
    scoreStatus: { health: "measured", risk: "measured", security: "measured" },
    scoreDetails: {
      health: { confidencePct: 100, eligibleMaxWeight: 75, availableWeight: 75, optionalRequested: false },
      risk: { confidencePct: 100 },
      security: { confidencePct: 100 },
    },
    vulnerabilityScan: {
      status: "completed",
      queriedPackages: 10,
      unpinnedPackages: 0,
      vulnerablePackagesCount: 1,
      advisoryCount: 1,
    },
    vulnerabilities: [
      {
        id: "CVE-2026-1001",
        ecosystem: "npm",
        package: "lodash",
        version: "4.17.20",
        severity: "HIGH",
        isDirect: true,
        fixedVersions: ["4.17.21"],
        summary: "Verbose summary should not be kept",
        references: [{ url: "https://example.com" }],
      },
    ],
    scorecard: {
      status: "completed",
      score: 7.5,
      evaluatedChecks: 10,
      inconclusiveChecks: 0,
      totalChecks: 10,
      date: "2026-12-19",
      indexedCommit: "b".repeat(40),
    },
    maintenanceMetrics: {
      detailsStatus: "not_requested",
      contributorConcentration: {
        lifetime: { status: "available", busFactor50: 3, top1SharePct: 40 },
      },
    },
    stars: 50,
    forks: 10,
    openIssues: 4,
    codeMetrics: { totalFiles: 25 },
    fileTreeState: "complete",
    knowledgeGraph: { nodes: [{ id: "huge" }], edges: [] },
    fileTree: [{ path: "package.json" }],
    readmeText: "# Huge README",
    dependencyInventory: { files: ["package-lock.json"] },
    _raw: { private: false, secretLeakCheck: "never_persist" },
    ...overrides,
  };
}

test("extractHistorySnapshot minimizes data, strips sensitive/raw blobs, and blocks private repos", () => {
  assert.equal(normalizeRepoKey("Acme", "Widget"), "acme/widget");
  const scanId = createScanId("Acme/Widget", BASE_TS, 2);
  assert.equal(scanId, `acme/widget@${BASE_TS}#2`);

  assert.equal(extractHistorySnapshot(makeAnalysis({ isPrivate: true }), { scanId }), null);
  assert.equal(extractHistorySnapshot(makeAnalysis(), { scanId, isPrivate: true }), null);

  const snap = extractHistorySnapshot(makeAnalysis(), { scanId, analyzedAtMs: BASE_TS });
  assert.equal(snap.schemaVersion, HISTORY_SCHEMA_VERSION);
  assert.equal(snap.repoKey, "acme/widget");
  assert.equal(snap.commitSha, "a".repeat(40));
  assert.equal(snap.healthScore, 80);
  assert.equal(snap._raw, undefined);
  assert.equal(snap.knowledgeGraph, undefined);
  assert.equal(snap.fileTree, undefined);
  assert.equal(snap.readmeText, undefined);
  assert.equal(snap.dependencyInventory, undefined);
  assert.equal(snap.vulnerabilities.length, 1);
  assert.equal(snap.vulnerabilities[0].summary, undefined);
  assert.equal(snap.vulnerabilities[0].references, undefined);
  assert.deepEqual(snap.vulnerabilities[0].fixedVersions, ["4.17.21"]);
});

test("normalizeLoadedSnapshot handles interrupted scans, corrupted records, and private leakage checks", () => {
  const valid = extractHistorySnapshot(
    makeAnalysis({
      vulnerabilityScan: { status: "scanning", queriedPackages: 0 },
      scorecard: { status: "loading" },
      maintenanceMetrics: { detailsStatus: "loading" },
    }),
    { scanId: "acme/widget@100#1", analyzedAtMs: 100 }
  );

  // Active scan preserves live in-flight status
  const active = normalizeLoadedSnapshot(valid, { activeScanId: "acme/widget@100#1" });
  assert.equal(active.vulnerabilityScan.status, "scanning");
  assert.equal(active.scorecard.status, "loading");

  // Previous/reloaded interrupted scan normalizes cleanly
  const interrupted = normalizeLoadedSnapshot(valid, { activeScanId: "other-scan" });
  assert.equal(interrupted.vulnerabilityScan.status, "interrupted");
  assert.equal(interrupted.scorecard.status, "interrupted");
  assert.equal(interrupted.maintenanceSummary.detailsStatus, "interrupted");

  // Corrupted or private records rejected cleanly
  assert.equal(isValidHistorySnapshot(null), false);
  assert.equal(isValidHistorySnapshot({ ...valid, isPrivate: true }), false);
  assert.equal(isValidHistorySnapshot({ ...valid, schemaVersion: 99 }), false);
  assert.equal(normalizeLoadedSnapshot({ id: "bad", analyzedAtMs: NaN }), null);
});

test("compareSnapshots computes deltas, flags scoringVersion mismatches, and blocks false vuln resolutions", () => {
  const older = extractHistorySnapshot(
    makeAnalysis({
      scoringVersion: "v1.0",
      healthScore: 70,
      riskScore: 40,
      securityScore: null,
      scorecard: { status: "not_scored", score: null },
      vulnerabilities: [
        { id: "CVE-1", ecosystem: "npm", package: "a", version: "1.0.0", severity: "HIGH", isDirect: true },
        { id: "CVE-2", ecosystem: "npm", package: "b", version: "2.0.0", severity: "LOW", isDirect: false },
      ],
    }),
    { scanId: "s1", analyzedAtMs: BASE_TS }
  );

  const newer = extractHistorySnapshot(
    makeAnalysis({
      scoringVersion: "v2.0",
      lastCommitSha: "c".repeat(40),
      healthScore: 85,
      riskScore: 15,
      securityScore: 88,
      scorecard: { status: "completed", score: 8.5 },
      vulnerabilities: [
        { id: "CVE-1", ecosystem: "npm", package: "a", version: "1.0.0", severity: "HIGH", isDirect: true },
        { id: "CVE-3", ecosystem: "npm", package: "c", version: "3.0.0", severity: "CRITICAL", isDirect: true },
      ],
    }),
    { scanId: "s2", analyzedAtMs: BASE_TS + 60000 }
  );

  const diff = compareSnapshots(older, newer);
  assert.equal(diff.valid, true);
  assert.equal(diff.scoringVersionMismatch, true);
  assert.equal(diff.commitChanged, true);
  assert.equal(diff.scoreDeltas.health, 15);
  assert.equal(diff.scoreDeltas.risk, -25);
  assert.equal(diff.scoreDeltas.security, null); // null vs 88 must stay null!
  assert.equal(diff.scoreDeltas.scorecard, null); // not_scored vs 8.5 must stay null!
  assert.equal(diff.vulnerabilityDiff.status, "verified");
  assert.equal(diff.vulnerabilityDiff.addedCount, 1);
  assert.equal(diff.vulnerabilityDiff.resolvedCount, 1);
  assert.equal(diff.vulnerabilityDiff.persistingCount, 1);
  assert.equal(diff.vulnerabilityDiff.added[0].id, "CVE-3");
  assert.equal(diff.vulnerabilityDiff.resolved[0].id, "CVE-2");

  // Incomplete or failed OSV scan in newer snapshot must NEVER claim CVE-1 / CVE-2 were resolved
  const newerFailedOsv = extractHistorySnapshot(
    makeAnalysis({
      vulnerabilityScan: { status: "failed", queriedPackages: 0, advisoryCount: 0 },
      vulnerabilities: [],
    }),
    { scanId: "s3", analyzedAtMs: BASE_TS + 120000 }
  );
  const unsafeDiff = compareSnapshots(older, newerFailedOsv);
  assert.equal(unsafeDiff.vulnerabilityDiff.status, "unavailable");
  assert.equal(unsafeDiff.vulnerabilityDiff.resolvedCount, null);
  assert.deepEqual(unsafeDiff.vulnerabilityDiff.resolved, []);
});
