/**
 * RepoMedic M1.6 — IndexedDB Local History Persistence (`idb`)
 * Stores minimized scan snapshots per public repository without authentication secrets.
 * Completely disabled for private repositories; gracefully handles unsupported browsers,
 * QuotaExceededError, schema upgrades, corrupted records, and interrupted scans.
 */

import { openDB } from "idb";
import {
  HISTORY_SCHEMA_VERSION,
  MAX_SNAPSHOTS_PER_REPO,
  MAX_TOTAL_SNAPSHOTS,
  extractHistorySnapshot,
  isValidHistorySnapshot,
  normalizeLoadedSnapshot,
  normalizeRepoKey,
} from "./historyDiff.js";

export const HISTORY_DB_NAME = "repomedic_history";
export const HISTORY_DB_VERSION = HISTORY_SCHEMA_VERSION;
export const SCANS_STORE = "scans";

let dbPromise = null;

export function isIndexedDbSupported() {
  return (
    typeof globalThis !== "undefined" &&
    typeof globalThis.indexedDB !== "undefined" &&
    globalThis.indexedDB !== null
  );
}

/** Close cached database handle (primarily for isolated tests and reloads). */
export async function closeHistoryDb() {
  if (!dbPromise) return;
  try {
    const db = await dbPromise;
    db?.close?.();
  } catch {
    // Ignore close errors if open failed
  } finally {
    dbPromise = null;
  }
}

function isQuotaError(err) {
  if (!err) return false;
  return (
    err.name === "QuotaExceededError" ||
    err.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    err.code === 22
  );
}

async function getHistoryDb() {
  if (!isIndexedDbSupported()) return null;
  if (!dbPromise) {
    dbPromise = openDB(HISTORY_DB_NAME, HISTORY_DB_VERSION, {
      upgrade(db, _oldVersion, _newVersion, transaction) {
        const store = db.objectStoreNames.contains(SCANS_STORE)
          ? transaction.objectStore(SCANS_STORE)
          : db.createObjectStore(SCANS_STORE, { keyPath: "id" });

        if (!store.indexNames.contains("by_repo")) {
          store.createIndex("by_repo", "repoKey", { unique: false });
        }
        if (!store.indexNames.contains("by_repo_date")) {
          store.createIndex("by_repo_date", ["repoKey", "analyzedAtMs"], { unique: false });
        }
        if (!store.indexNames.contains("by_date")) {
          store.createIndex("by_date", "analyzedAtMs", { unique: false });
        }
      },
      blocked() {
        // Allow concurrent tabs cleanly without blocking UI
      },
      blocking() {
        closeHistoryDb();
      },
      terminated() {
        dbPromise = null;
      },
    }).catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

async function pruneOldSnapshots(store, repoKey, { maxPerRepo, maxGlobal }) {
  const validForRepo = [];
  const validGlobal = [];

  let cursor = await store.openCursor();
  while (cursor) {
    const val = cursor.value;
    if (!isValidHistorySnapshot(val)) {
      await cursor.delete();
    } else {
      validGlobal.push({ id: val.id, analyzedAtMs: val.analyzedAtMs });
      if (repoKey && val.repoKey === repoKey) {
        validForRepo.push({ id: val.id, analyzedAtMs: val.analyzedAtMs });
      }
    }
    cursor = await cursor.continue();
  }

  const deletedIds = new Set();

  if (repoKey && Number.isInteger(maxPerRepo) && maxPerRepo > 0 && validForRepo.length > maxPerRepo) {
    validForRepo.sort((a, b) => a.analyzedAtMs - b.analyzedAtMs);
    for (const entry of validForRepo.slice(0, validForRepo.length - maxPerRepo)) {
      deletedIds.add(entry.id);
      await store.delete(entry.id);
    }
  }

  if (Number.isInteger(maxGlobal) && maxGlobal > 0) {
    const remainingGlobal = validGlobal.filter((entry) => !deletedIds.has(entry.id));
    if (remainingGlobal.length > maxGlobal) {
      remainingGlobal.sort((a, b) => a.analyzedAtMs - b.analyzedAtMs);
      for (const entry of remainingGlobal.slice(0, remainingGlobal.length - maxGlobal)) {
        await store.delete(entry.id);
      }
    }
  }
}

/**
 * Save or upsert a minimized scan snapshot keyed by `scanId`.
 * Private repositories are unconditionally skipped.
 */
export async function saveHistorySnapshot(
  analysis,
  {
    scanId,
    isPrivate = false,
    analyzedAtMs,
    maxPerRepo = MAX_SNAPSHOTS_PER_REPO,
    maxGlobal = MAX_TOTAL_SNAPSHOTS,
  } = {}
) {
  if (isPrivate === true || analysis?.isPrivate === true) {
    return { status: "skipped_private", snapshot: null };
  }

  const snapshot = extractHistorySnapshot(analysis, { scanId, isPrivate, analyzedAtMs });
  if (!snapshot) {
    return { status: "invalid_input", snapshot: null };
  }

  if (!isIndexedDbSupported()) {
    return { status: "unsupported", snapshot };
  }

  const performWrite = async (trimFraction = 0) => {
    const db = await getHistoryDb();
    if (!db) throw new Error("IndexedDB unavailable");
    const tx = db.transaction(SCANS_STORE, "readwrite");
    const txDone = tx.done;
    // Prevent unhandled rejections if tx.abort() runs before await txDone is reached
    txDone.catch(() => {});
    const store = tx.objectStore(SCANS_STORE);

    try {
      if (trimFraction > 0) {
        const validExisting = [];
        let trimCursor = await store.openCursor();
        while (trimCursor) {
          const val = trimCursor.value;
          if (!isValidHistorySnapshot(val)) {
            await trimCursor.delete();
          } else if (val.id !== snapshot.id) {
            validExisting.push({ id: val.id, analyzedAtMs: val.analyzedAtMs });
          }
          trimCursor = await trimCursor.continue();
        }
        if (validExisting.length > 0) {
          validExisting.sort((a, b) => a.analyzedAtMs - b.analyzedAtMs);
          const trimCount = Math.max(1, Math.ceil(validExisting.length * trimFraction));
          for (const entry of validExisting.slice(0, trimCount)) {
            await store.delete(entry.id);
          }
        }
      }

      await store.put(snapshot);
      await pruneOldSnapshots(store, snapshot.repoKey, { maxPerRepo, maxGlobal });
      await txDone;
    } catch (txErr) {
      // Ensure partial cursor/trim deletes never commit when put/prune fails synchronously or throws
      try {
        tx.abort();
      } catch {
        // Transaction may already be aborted or finished
      }
      throw txErr;
    }
  };

  try {
    await performWrite(0);
    return { status: "saved", snapshot };
  } catch (err) {
    if (isQuotaError(err)) {
      try {
        await performWrite(0.25);
        return { status: "saved", snapshot, quotaTrimmed: true };
      } catch (retryErr) {
        return {
          status: "quota_exceeded",
          error: retryErr?.message || "Browser storage quota exceeded.",
          snapshot,
        };
      }
    }
    return {
      status: "error",
      error: err?.message || "Could not write snapshot to IndexedDB.",
      snapshot,
    };
  }
}

/**
 * Retrieve and validate saved snapshots for a repository (sorted newest first).
 * Filters out corrupted/invalid records without crashing.
 */
export async function listRepoSnapshots(repoNameOrKey, { activeScanId = null } = {}) {
  const repoKey = normalizeRepoKey(repoNameOrKey);
  if (!repoKey) {
    return { status: "invalid_repo", snapshots: [], corruptedCount: 0 };
  }

  if (!isIndexedDbSupported()) {
    return { status: "unsupported", snapshots: [], corruptedCount: 0 };
  }

  try {
    const db = await getHistoryDb();
    if (!db) {
      return { status: "unsupported", snapshots: [], corruptedCount: 0 };
    }
    const rawList = await db.getAllFromIndex(SCANS_STORE, "by_repo", repoKey);
    const valid = [];
    const corruptedPrimaryKeys = [];

    for (const item of rawList) {
      const normalized = normalizeLoadedSnapshot(item, { activeScanId });
      if (normalized) {
        valid.push(normalized);
      } else if (item && (typeof item.id === "string" || typeof item.id === "number")) {
        corruptedPrimaryKeys.push(item.id);
      }
    }

    const corruptedCount = rawList.length - valid.length;
    if (corruptedPrimaryKeys.length > 0) {
      try {
        const purgeTx = db.transaction(SCANS_STORE, "readwrite");
        for (const key of corruptedPrimaryKeys) {
          await purgeTx.store.delete(key);
        }
        await purgeTx.done;
      } catch {
        // Best-effort purge; ignore cleanup failure so UI keeps valid history safely
      }
    }

    valid.sort((a, b) => b.analyzedAtMs - a.analyzedAtMs);
    return { status: "ready", snapshots: valid, corruptedCount };
  } catch (err) {
    return {
      status: "error",
      error: err?.message || "Could not read local history from IndexedDB.",
      snapshots: [],
      corruptedCount: 0,
    };
  }
}

/** Delete a single history snapshot by ID. */
export async function deleteHistorySnapshot(id) {
  if (typeof id !== "string" || !id.trim()) return { status: "invalid_id" };
  if (!isIndexedDbSupported()) return { status: "unsupported" };
  try {
    const db = await getHistoryDb();
    if (!db) return { status: "unsupported" };
    await db.delete(SCANS_STORE, id.trim());
    return { status: "deleted", id: id.trim() };
  } catch (err) {
    return { status: "error", error: err?.message || "Failed to delete snapshot." };
  }
}

/** Clear all saved history snapshots for a given repository. */
export async function clearRepoHistory(repoNameOrKey) {
  const repoKey = normalizeRepoKey(repoNameOrKey);
  if (!repoKey) return { status: "invalid_repo", deletedCount: 0 };
  if (!isIndexedDbSupported()) return { status: "unsupported", deletedCount: 0 };
  try {
    const db = await getHistoryDb();
    if (!db) return { status: "unsupported", deletedCount: 0 };
    const tx = db.transaction(SCANS_STORE, "readwrite");
    const store = tx.objectStore(SCANS_STORE);
    const keys = await store.index("by_repo").getAllKeys(repoKey);
    for (const key of keys) {
      await store.delete(key);
    }
    await tx.done;
    return { status: "cleared", deletedCount: keys.length };
  } catch (err) {
    return { status: "error", error: err?.message || "Failed to clear repository history.", deletedCount: 0 };
  }
}

/** Clear entire local history store cleanly. */
export async function clearAllHistory() {
  if (!isIndexedDbSupported()) return { status: "unsupported" };
  try {
    const db = await getHistoryDb();
    if (!db) return { status: "unsupported" };
    await db.clear(SCANS_STORE);
    return { status: "cleared" };
  } catch (err) {
    return { status: "error", error: err?.message || "Failed to clear all local history." };
  }
}
