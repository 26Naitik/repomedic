import { afterEach, describe, expect, it } from "vitest";
import { openDB } from "idb";
import {
  HISTORY_DB_NAME,
  HISTORY_DB_VERSION,
  SCANS_STORE,
  clearAllHistory,
  clearRepoHistory,
  closeHistoryDb,
  deleteHistorySnapshot,
  listRepoSnapshots,
  saveHistorySnapshot,
} from "../src/services/historyDb.js";

const BASE_TS = Date.UTC(2026, 11, 22, 10, 0, 0);

function makeTestAnalysis(repoName = "acme/widget", overrides = {}) {
  return {
    repoName,
    repoUrl: `https://github.com/${repoName}`,
    lastCommitSha: "d".repeat(40),
    analyzedAt: new Date(BASE_TS).toISOString(),
    scoringVersion: "v2.0",
    healthScore: 82,
    riskScore: 18,
    securityScore: 90,
    riskLevel: "Low Risk",
    scoreStatus: { health: "measured", risk: "measured", security: "measured" },
    scoreDetails: {
      health: { confidencePct: 100, eligibleMaxWeight: 75, availableWeight: 75, optionalRequested: false },
      risk: { confidencePct: 100 },
      security: { confidencePct: 100 },
    },
    vulnerabilityScan: { status: "completed", queriedPackages: 10, advisoryCount: 0 },
    vulnerabilities: [],
    scorecard: { status: "completed", score: 8.5, evaluatedChecks: 10, inconclusiveChecks: 0, totalChecks: 10 },
    maintenanceMetrics: { detailsStatus: "not_requested" },
    stars: 100,
    forks: 20,
    openIssues: 2,
    codeMetrics: { totalFiles: 30 },
    fileTreeState: "complete",
    ...overrides,
  };
}

afterEach(async () => {
  await clearAllHistory();
  await closeHistoryDb();
});

describe("historyDb (IndexedDB via idb + fake-indexeddb)", () => {
  it("upserts progressive updates under the same scanId without duplicating snapshots", async () => {
    const scanId = "acme/widget@1000#1";
    const initial = makeTestAnalysis("acme/widget", {
      securityScore: null,
      scoreStatus: { health: "measured", risk: "partial", security: "not_measured" },
      vulnerabilityScan: { status: "scanning", queriedPackages: 0, advisoryCount: 0 },
    });

    const firstWrite = await saveHistorySnapshot(initial, { scanId, analyzedAtMs: BASE_TS });
    expect(firstWrite.status).toBe("saved");

    const settled = makeTestAnalysis("acme/widget", {
      securityScore: 94,
      vulnerabilityScan: { status: "completed", queriedPackages: 12, advisoryCount: 0 },
    });
    const upsertWrite = await saveHistorySnapshot(settled, { scanId, analyzedAtMs: BASE_TS });
    expect(upsertWrite.status).toBe("saved");

    const listed = await listRepoSnapshots("acme/widget", { activeScanId: scanId });
    expect(listed.status).toBe("ready");
    expect(listed.snapshots).toHaveLength(1);
    expect(listed.snapshots[0].securityScore).toBe(94);
    expect(listed.snapshots[0].vulnerabilityScan.status).toBe("completed");
  });

  it("blocks persistence completely for private repositories", async () => {
    const res1 = await saveHistorySnapshot(makeTestAnalysis("acme/secret", { isPrivate: true }), {
      scanId: "sec-1",
      analyzedAtMs: BASE_TS,
    });
    expect(res1.status).toBe("skipped_private");

    const res2 = await saveHistorySnapshot(makeTestAnalysis("acme/secret"), {
      scanId: "sec-2",
      isPrivate: true,
      analyzedAtMs: BASE_TS,
    });
    expect(res2.status).toBe("skipped_private");

    const listed = await listRepoSnapshots("acme/secret");
    expect(listed.snapshots).toHaveLength(0);
  });

  it("enforces per-repo (20) and global (100) snapshot retention limits and supports delete/clear", async () => {
    for (let i = 1; i <= 25; i += 1) {
      await saveHistorySnapshot(makeTestAnalysis("acme/many", { healthScore: i }), {
        scanId: `many-${i}`,
        analyzedAtMs: BASE_TS + i * 1000,
      });
    }

    const repoList = await listRepoSnapshots("acme/many");
    expect(repoList.snapshots).toHaveLength(20);
    // Newest kept, oldest 1..5 pruned
    expect(repoList.snapshots[0].healthScore).toBe(25);
    expect(repoList.snapshots[19].healthScore).toBe(6);

    // Custom global cap verification
    for (let g = 1; g <= 5; g += 1) {
      await saveHistorySnapshot(makeTestAnalysis(`org/repo-${g}`), {
        scanId: `g-${g}`,
        analyzedAtMs: BASE_TS + 100000 + g * 1000,
        maxGlobal: 10,
      });
    }
    const db = await openDB(HISTORY_DB_NAME, HISTORY_DB_VERSION);
    const totalCount = await db.count(SCANS_STORE);
    db.close();
    expect(totalCount).toBe(10);

    await deleteHistorySnapshot("g-5");
    const afterDel = await listRepoSnapshots("org/repo-5");
    expect(afterDel.snapshots).toHaveLength(0);

    await clearRepoHistory("org/repo-4");
    const afterClear = await listRepoSnapshots("org/repo-4");
    expect(afterClear.snapshots).toHaveLength(0);
  });

  it("filters corrupted or legacy-incompatible records cleanly without crashing", async () => {
    await saveHistorySnapshot(makeTestAnalysis("acme/corrupt-test"), {
      scanId: "valid-1",
      analyzedAtMs: BASE_TS,
    });

    // Inject malformed/incompatible records directly into IDB store
    const db = await openDB(HISTORY_DB_NAME, HISTORY_DB_VERSION);
    await db.put(SCANS_STORE, {
      id: "corrupt-schema",
      schemaVersion: 99,
      repoKey: "acme/corrupt-test",
      repoName: "acme/corrupt-test",
      analyzedAtMs: BASE_TS + 1000,
    });
    await db.put(SCANS_STORE, {
      id: "corrupt-ts",
      schemaVersion: 1,
      repoKey: "acme/corrupt-test",
      repoName: "acme/corrupt-test",
      analyzedAtMs: "invalid-ts",
    });
    await db.put(SCANS_STORE, {
      id: "leaked-private-flag",
      schemaVersion: 1,
      isPrivate: true,
      repoKey: "acme/corrupt-test",
      repoName: "acme/corrupt-test",
      analyzedAtMs: BASE_TS + 2000,
    });
    db.close();

    const res = await listRepoSnapshots("acme/corrupt-test");
    expect(res.status).toBe("ready");
    expect(res.snapshots).toHaveLength(1);
    expect(res.snapshots[0].id).toBe("valid-1");
    expect(res.corruptedCount).toBe(3);
  });

  it("degrades gracefully when IndexedDB is unsupported in browser", async () => {
    const origIdb = globalThis.indexedDB;
    await closeHistoryDb();
    Object.defineProperty(globalThis, "indexedDB", { value: undefined, configurable: true });
    try {
      const saveRes = await saveHistorySnapshot(makeTestAnalysis(), {
        scanId: "unsupported-1",
        analyzedAtMs: BASE_TS,
      });
      expect(saveRes.status).toBe("unsupported");

      const listRes = await listRepoSnapshots("acme/widget");
      expect(listRes.status).toBe("unsupported");
      expect(listRes.snapshots).toEqual([]);
    } finally {
      Object.defineProperty(globalThis, "indexedDB", { value: origIdb, configurable: true });
    }
  });

  it("handles QuotaExceededError by trimming older entries cleanly", async () => {
    await saveHistorySnapshot(makeTestAnalysis("acme/other"), {
      scanId: "old-1",
      analyzedAtMs: BASE_TS - 5000,
    });

    await closeHistoryDb();
    const origOpen = globalThis.indexedDB.open.bind(globalThis.indexedDB);
    let simulatedQuotaOnce = false;

    // Intercept IDBObjectStore.prototype.put once to throw QuotaExceededError cleanly
    const origPut = globalThis.IDBObjectStore.prototype.put;
    globalThis.IDBObjectStore.prototype.put = function patchedPut(...args) {
      if (!simulatedQuotaOnce) {
        simulatedQuotaOnce = true;
        const quotaErr = new DOMException("Storage quota exceeded", "QuotaExceededError");
        throw quotaErr;
      }
      return origPut.apply(this, args);
    };

    try {
      const res = await saveHistorySnapshot(makeTestAnalysis("acme/new"), {
        scanId: "new-1",
        analyzedAtMs: BASE_TS,
      });
      expect(res.status).toBe("saved");
      expect(res.quotaTrimmed).toBe(true);
      const listNew = await listRepoSnapshots("acme/new");
      expect(listNew.snapshots).toHaveLength(1);
    } finally {
      globalThis.IDBObjectStore.prototype.put = origPut;
      void origOpen;
    }
  });

  it("purges corrupted records on read and during pruning without evicting valid entries", async () => {
    await saveHistorySnapshot(makeTestAnalysis("acme/purge-test"), {
      scanId: "valid-keep",
      analyzedAtMs: BASE_TS,
    });

    const db = await openDB(HISTORY_DB_NAME, HISTORY_DB_VERSION);
    await db.put(SCANS_STORE, {
      id: "bad-string-ts",
      schemaVersion: 1,
      repoKey: "acme/purge-test",
      repoName: "acme/purge-test",
      analyzedAtMs: "not-a-number",
    });
    db.close();

    // First read reports 1 corrupted record skipped and purges it from store
    const first = await listRepoSnapshots("acme/purge-test");
    expect(first.corruptedCount).toBe(1);
    expect(first.snapshots).toHaveLength(1);

    // Reload read confirms store healed (corruptedCount === 0)
    const second = await listRepoSnapshots("acme/purge-test");
    expect(second.corruptedCount).toBe(0);
    expect(second.snapshots).toHaveLength(1);
  });

  it("returns quota_exceeded gracefully when persistent QuotaExceededError survives trim retry", async () => {
    await saveHistorySnapshot(makeTestAnalysis("acme/existing"), {
      scanId: "existing-1",
      analyzedAtMs: BASE_TS - 2000,
    });

    const origPut = globalThis.IDBObjectStore.prototype.put;
    globalThis.IDBObjectStore.prototype.put = function alwaysThrowQuota() {
      throw new DOMException("Storage full", "QuotaExceededError");
    };

    try {
      const res = await saveHistorySnapshot(makeTestAnalysis("acme/blocked"), {
        scanId: "blocked-1",
        analyzedAtMs: BASE_TS,
      });
      expect(res.status).toBe("quota_exceeded");
      expect(res.error).toMatch(/Storage full/i);
    } finally {
      globalThis.IDBObjectStore.prototype.put = origPut;
    }

    // Existing valid history remains intact because failed transactions roll back atomically
    const existing = await listRepoSnapshots("acme/existing");
    expect(existing.snapshots).toHaveLength(1);
    expect(existing.snapshots[0].id).toBe("existing-1");
  });

  it("normalizes in-flight scanning/loading scans to interrupted across database close & reload", async () => {
    const scanId = "acme/reload@1000#1";
    await saveHistorySnapshot(
      makeTestAnalysis("acme/reload", {
        securityScore: null,
        vulnerabilityScan: { status: "scanning", queriedPackages: 0, advisoryCount: 0 },
        scorecard: { status: "loading" },
        maintenanceMetrics: { detailsStatus: "loading" },
      }),
      { scanId, analyzedAtMs: BASE_TS }
    );

    // Simulate closing tab / reload
    await closeHistoryDb();

    const reloaded = await listRepoSnapshots("acme/reload", { activeScanId: null });
    expect(reloaded.status).toBe("ready");
    expect(reloaded.snapshots).toHaveLength(1);
    expect(reloaded.snapshots[0].vulnerabilityScan.status).toBe("interrupted");
    expect(reloaded.snapshots[0].scorecard.status).toBe("interrupted");
    expect(reloaded.snapshots[0].maintenanceSummary.detailsStatus).toBe("interrupted");
  });
});
