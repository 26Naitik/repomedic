import { useState } from "react";
import { motion } from "framer-motion";
import {
  History,
  GitCompare,
  Trash2,
  AlertTriangle,
  ShieldAlert,
  CheckCircle2,
  PlusCircle,
  Lock,
} from "lucide-react";
import { compareSnapshots } from "../services/historyDiff";

function formatDateTime(isoOrMs) {
  if (!isoOrMs) return "Unknown time";
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return "Unknown time";
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function DeltaPill({ label, delta, invertGood = false, suffix = "" }) {
  if (delta === null || delta === undefined || Number.isNaN(delta)) {
    return (
      <div
        style={{
          background: "var(--bg-surface)",
          border: "1px solid var(--border)",
          borderRadius: "var(--radius-sm)",
          padding: "10px 12px",
          minWidth: 0,
        }}
      >
        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{label}</div>
        <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-muted)", marginTop: 4 }}>
          Unavailable
        </div>
      </div>
    );
  }

  const isPositive = delta > 0;
  const isZero = delta === 0;
  const isGood = !isZero && (invertGood ? !isPositive : isPositive);
  const color = isZero
    ? "var(--text-secondary)"
    : isGood
      ? "var(--status-success)"
      : "var(--status-danger)";
  const prefix = isPositive ? "+" : "";

  return (
    <div
      style={{
        background: "var(--bg-surface)",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-sm)",
        padding: "10px 12px",
        minWidth: 0,
      }}
    >
      <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{label}</div>
      <div style={{ fontSize: 18, fontWeight: 700, fontFamily: "var(--font-head)", color, marginTop: 2 }}>
        {prefix}
        {delta}
        {suffix}
      </div>
    </div>
  );
}

export default function HistoryPanel({
  repoName = "",
  isPrivate = false,
  historyState = { status: "loading", snapshots: [], corruptedCount: 0, error: null },
  activeScanId = null,
  onDeleteSnapshot = null,
  onClearRepoHistory = null,
}) {
  const [selectedIds, setSelectedIds] = useState({ older: null, newer: null });

  const snapshots = Array.isArray(historyState?.snapshots) ? historyState.snapshots : [];
  const status = isPrivate ? "skipped_private" : historyState?.status || "loading";
  const corruptedCount = historyState?.corruptedCount || 0;
  const warningError = historyState?.error || null;

  // Derive valid chronological comparison pair (validOlder <= validNewer) cleanly without effects
  const pickOlder =
    snapshots.find((s) => s.id === selectedIds.older) || snapshots[1] || null;
  const pickNewer =
    snapshots.find((s) => s.id === selectedIds.newer && s.id !== pickOlder?.id) ||
    snapshots.find((s) => s.id !== pickOlder?.id) ||
    snapshots[0] ||
    null;

  let validOlder = pickOlder;
  let validNewer = pickNewer;
  if (validOlder && validNewer && validOlder.id !== validNewer.id) {
    const olderIdx = snapshots.findIndex((s) => s.id === validOlder.id);
    const newerIdx = snapshots.findIndex((s) => s.id === validNewer.id);
    const mustSwap =
      validOlder.analyzedAtMs > validNewer.analyzedAtMs ||
      (validOlder.analyzedAtMs === validNewer.analyzedAtMs && olderIdx < newerIdx);
    if (mustSwap) {
      validOlder = pickNewer;
      validNewer = pickOlder;
    }
  }

  const comparison =
    snapshots.length >= 2 && validOlder && validNewer && validOlder.id !== validNewer.id
      ? compareSnapshots(validOlder, validNewer)
      : null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, delay: 0.12 }}
      className="glass-card"
      style={{ padding: "28px", marginBottom: 24 }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 18,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
          <div
            style={{
              width: 32,
              height: 32,
              borderRadius: 8,
              background: "var(--purple-bg)",
              border: "1px solid var(--purple-border)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <History size={16} color="var(--purple-soft)" />
          </div>
          <div style={{ minWidth: 0 }}>
            <h3 style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700, margin: 0 }}>
              Local Scan History
            </h3>
            <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
              Browser-only IndexedDB snapshots for {repoName || "this repository"} (max 20/repo · 100 global)
            </p>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {status === "ready" && (
            <span className="badge badge-purple" style={{ textTransform: "none" }}>
              {snapshots.length} saved scan{snapshots.length === 1 ? "" : "s"}
            </span>
          )}
          {!isPrivate && snapshots.length > 0 && typeof onClearRepoHistory === "function" && (
            <button
              type="button"
              className="btn-ghost"
              onClick={onClearRepoHistory}
              style={{ fontSize: 12, padding: "6px 12px" }}
            >
              <Trash2 size={13} />
              Clear Repo History
            </button>
          )}
        </div>
      </div>

      {/* Private repo notice */}
      {status === "skipped_private" && (
        <div
          style={{
            padding: "16px",
            borderRadius: "var(--radius-md)",
            background: "rgba(255,255,255,0.02)",
            border: "1px dashed var(--border)",
            display: "flex",
            alignItems: "center",
            gap: 10,
            fontSize: 13,
            color: "var(--text-secondary)",
          }}
        >
          <Lock size={16} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          <span>Local scan history is disabled for private repositories in Phase 1.</span>
        </div>
      )}

      {/* Unsupported browser */}
      {status === "unsupported" && (
        <div
          style={{
            padding: "16px",
            borderRadius: "var(--radius-md)",
            background: "rgba(240,168,66,0.08)",
            border: "1px solid rgba(240,168,66,0.24)",
            fontSize: 13,
            color: "var(--text-secondary)",
          }}
        >
          IndexedDB local storage is unavailable in this browser or private session. Live diagnostics still work cleanly.
        </div>
      )}

      {/* Storage error / quota warning */}
      {(status === "error" || status === "quota_exceeded") && (
        <div
          style={{
            padding: "12px 14px",
            borderRadius: "var(--radius-sm)",
            background: "rgba(229,107,111,0.08)",
            border: "1px solid rgba(229,107,111,0.25)",
            marginBottom: snapshots.length > 0 ? 14 : 0,
            fontSize: 12.5,
            color: "var(--status-danger)",
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <AlertTriangle size={15} style={{ flexShrink: 0 }} />
          <span>
            {status === "quota_exceeded"
              ? "Browser storage quota exceeded; some snapshots could not be persisted."
              : warningError || "Could not access local IndexedDB history."}
          </span>
        </div>
      )}

      {/* Corrupted records skipped notice */}
      {corruptedCount > 0 && (
        <div
          style={{
            padding: "10px 14px",
            borderRadius: "var(--radius-sm)",
            background: "rgba(240,168,66,0.08)",
            border: "1px solid rgba(240,168,66,0.24)",
            marginBottom: 14,
            fontSize: 12,
            color: "var(--status-warning)",
          }}
        >
          Skipped {corruptedCount} corrupted or incompatible history record{corruptedCount === 1 ? "" : "s"}.
        </div>
      )}

      {status === "loading" && snapshots.length === 0 && (
        <div className="skeleton" style={{ height: 64, width: "100%" }} />
      )}

      {status === "ready" && snapshots.length === 0 && (
        <div
          style={{
            padding: "16px",
            borderRadius: "var(--radius-md)",
            background: "rgba(255,255,255,0.02)",
            border: "1px dashed var(--border)",
            fontSize: 13,
            color: "var(--text-muted)",
          }}
        >
          No local scan history recorded for this repository yet.
        </div>
      )}

      {status !== "skipped_private" && status !== "unsupported" && snapshots.length === 1 && (
        <div
          style={{
            marginBottom: 14,
            padding: "10px 14px",
            borderRadius: "var(--radius-sm)",
            background: "rgba(255,255,255,0.02)",
            border: "1px solid var(--border)",
            fontSize: 12.5,
            color: "var(--text-muted)",
          }}
        >
          1 local scan saved. Run another scan later to compare score trends and added/resolved vulnerabilities.
        </div>
      )}

      {/* Side-by-side comparison */}
      {comparison?.valid && (
        <div
          style={{
            marginBottom: 18,
            padding: "16px",
            borderRadius: "var(--radius-md)",
            background: "var(--bg-elevated)",
            border: "1px solid var(--purple-border)",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              flexWrap: "wrap",
              marginBottom: 14,
            }}
          >
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 14, fontFamily: "var(--font-head)" }}>
              <GitCompare size={16} color="var(--gold)" />
              Snapshot Comparison
            </div>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <label style={{ fontSize: 11.5, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 5 }}>
                Baseline:
                <select
                  id="history-baseline-select"
                  name="baselineSnapshotId"
                  aria-label="Baseline snapshot"
                  value={validOlder.id}
                  onChange={(e) => setSelectedIds((prev) => ({ ...prev, older: e.target.value }))}
                  style={{
                    background: "var(--bg-base)",
                    color: "var(--text-primary)",
                    border: "1px solid var(--border)",
                    borderRadius: 6,
                    padding: "4px 8px",
                    fontSize: 12,
                    maxWidth: "100%",
                  }}
                >
                  {snapshots.map((s) => (
                    <option
                      key={s.id}
                      value={s.id}
                      disabled={s.id === validNewer.id || s.analyzedAtMs > validNewer.analyzedAtMs}
                    >
                      {formatDateTime(s.analyzedAtMs)} ({s.commitSha ? s.commitSha.slice(0, 7) : "no-sha"})
                    </option>
                  ))}
                </select>
              </label>

              <label style={{ fontSize: 11.5, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 5, minWidth: 0, maxWidth: "100%" }}>
                Target:
                <select
                  id="history-target-select"
                  name="targetSnapshotId"
                  aria-label="Target snapshot"
                  value={validNewer.id}
                  onChange={(e) => setSelectedIds((prev) => ({ ...prev, newer: e.target.value }))}
                  style={{
                    background: "var(--bg-base)",
                    color: "var(--text-primary)",
                    border: "1px solid var(--border)",
                    borderRadius: 6,
                    padding: "4px 8px",
                    fontSize: 12,
                    maxWidth: "100%",
                  }}
                >
                  {snapshots.map((s) => (
                    <option
                      key={s.id}
                      value={s.id}
                      disabled={s.id === validOlder.id || s.analyzedAtMs < validOlder.analyzedAtMs}
                    >
                      {formatDateTime(s.analyzedAtMs)} ({s.commitSha ? s.commitSha.slice(0, 7) : "no-sha"})
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {comparison.scoringVersionMismatch && (
            <div
              style={{
                marginBottom: 12,
                padding: "9px 12px",
                borderRadius: "var(--radius-sm)",
                background: "rgba(240,168,66,0.1)",
                border: "1px solid rgba(240,168,66,0.28)",
                fontSize: 12,
                color: "var(--status-warning)",
                display: "flex",
                alignItems: "center",
                gap: 8,
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span>
                <strong>Scoring version mismatch:</strong> Baseline used{" "}
                <code>{comparison.older.scoringVersion}</code> while target used{" "}
                <code>{comparison.newer.scoringVersion}</code>; deltas reflect formula updates as well as repository changes.
              </span>
            </div>
          )}

          {/* Metric deltas */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(130px, 100%), 1fr))",
              gap: 10,
              marginBottom: 14,
            }}
          >
            <DeltaPill label="Health Delta" delta={comparison.scoreDeltas.health} />
            <DeltaPill label="Risk Delta" delta={comparison.scoreDeltas.risk} invertGood />
            <DeltaPill label="Security Delta" delta={comparison.scoreDeltas.security} />
            <DeltaPill label="Scorecard Delta" delta={comparison.scoreDeltas.scorecard} />
            <DeltaPill label="Bus Factor Delta" delta={comparison.scoreDeltas.busFactor50} />
            <DeltaPill label="Open Issues" delta={comparison.scoreDeltas.openIssues} invertGood />
          </div>

          {/* Vulnerability diff */}
          <div
            style={{
              padding: "12px",
              borderRadius: "var(--radius-sm)",
              background: "var(--bg-surface)",
              border: "1px solid var(--border)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 6 }}>
                <ShieldAlert size={14} color="var(--purple-soft)" />
                Vulnerability Changes
              </span>
              {comparison.vulnerabilityDiff.status === "unavailable" && (
                <span className="badge" style={{ background: "rgba(255,255,255,0.05)", color: "var(--text-muted)", border: "1px solid rgba(255,255,255,0.12)" }}>
                  Diff Unavailable
                </span>
              )}
              {comparison.vulnerabilityDiff.status === "partial" && (
                <span className="badge badge-orange">Partial OSV Diff</span>
              )}
              {comparison.vulnerabilityDiff.status === "verified" && (
                <span className="badge badge-green">Verified OSV Diff</span>
              )}
            </div>

            {comparison.vulnerabilityDiff.status === "unavailable" ? (
              <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
                {comparison.vulnerabilityDiff.reason}
              </p>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {comparison.vulnerabilityDiff.reason && (
                  <p style={{ fontSize: 11.5, color: "var(--status-warning)", margin: 0 }}>
                    {comparison.vulnerabilityDiff.reason}
                  </p>
                )}
                <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontSize: 12 }}>
                  <span style={{ color: comparison.vulnerabilityDiff.addedCount > 0 ? "var(--status-danger)" : "var(--text-secondary)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <PlusCircle size={13} />
                    {comparison.vulnerabilityDiff.addedCount} newly detected
                  </span>
                  <span style={{ color: comparison.vulnerabilityDiff.resolvedCount > 0 ? "var(--status-success)" : "var(--text-secondary)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <CheckCircle2 size={13} />
                    {comparison.vulnerabilityDiff.resolvedCount} resolved
                  </span>
                  <span style={{ color: "var(--text-muted)" }}>
                    {comparison.vulnerabilityDiff.persistingCount} unchanged
                  </span>
                </div>

                {comparison.vulnerabilityDiff.added.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {comparison.vulnerabilityDiff.added.slice(0, 6).map((v, idx) => (
                      <span
                        key={`add-${v.id}-${v.package}-${v.version}-${idx}`}
                        style={{
                          fontSize: 11,
                          padding: "2px 8px",
                          borderRadius: 6,
                          background: "rgba(229,107,111,0.12)",
                          color: "var(--status-danger)",
                          border: "1px solid rgba(229,107,111,0.28)",
                          fontFamily: "var(--font-mono)",
                          overflowWrap: "anywhere",
                        }}
                      >
                        + {v.id} ({v.package}@{v.version})
                      </span>
                    ))}
                  </div>
                )}

                {comparison.vulnerabilityDiff.resolved.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {comparison.vulnerabilityDiff.resolved.slice(0, 6).map((v, idx) => (
                      <span
                        key={`res-${v.id}-${v.package}-${v.version}-${idx}`}
                        style={{
                          fontSize: 11,
                          padding: "2px 8px",
                          borderRadius: 6,
                          background: "rgba(82,196,138,0.1)",
                          color: "var(--status-success)",
                          border: "1px solid rgba(82,196,138,0.25)",
                          fontFamily: "var(--font-mono)",
                          overflowWrap: "anywhere",
                        }}
                      >
                        − {v.id} ({v.package}@{v.version})
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Snapshot timeline list */}
      {snapshots.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {snapshots.map((snap) => {
            const isCurrent = activeScanId && snap.id === activeScanId;
            return (
              <div
                key={snap.id}
                style={{
                  padding: "12px 14px",
                  borderRadius: "var(--radius-sm)",
                  background: isCurrent ? "var(--purple-bg)" : "var(--bg-surface)",
                  border: isCurrent ? "1px solid var(--purple-border)" : "1px solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                  flexWrap: "wrap",
                  minWidth: 0,
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 13, fontWeight: 600, color: "var(--text-primary)" }}>
                      {formatDateTime(snap.analyzedAtMs)}
                    </span>
                    {isCurrent && (
                      <span className="badge badge-gold" style={{ fontSize: 10 }}>
                        Current Scan
                      </span>
                    )}
                    <span style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--purple-soft)" }}>
                      {snap.scoringVersion}
                    </span>
                    {snap.commitSha && (
                      <span style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-muted)" }} title={snap.commitSha}>
                        @{snap.commitSha.slice(0, 7)}
                      </span>
                    )}
                  </div>

                  <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 12, color: "var(--text-secondary)" }}>
                    <span>Health: {snap.healthScore ?? "—"}</span>
                    <span>Risk: {snap.riskScore ?? "—"}</span>
                    <span>Security: {snap.securityScore ?? "—"}</span>
                    <span>
                      OSV:{" "}
                      {snap.vulnerabilityScan?.status === "completed" ||
                      snap.vulnerabilityScan?.status === "partial"
                        ? `${snap.vulnerabilityScan.advisoryCount} advisories`
                        : snap.vulnerabilityScan?.status || "not_scanned"}
                    </span>
                  </div>
                </div>

                {typeof onDeleteSnapshot === "function" && (
                  <button
                    type="button"
                    aria-label={`Delete snapshot ${snap.id}`}
                    className="btn-ghost"
                    onClick={() => onDeleteSnapshot(snap.id)}
                    style={{ padding: "5px 10px", fontSize: 11.5 }}
                  >
                    <Trash2 size={12} />
                    Delete
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </motion.div>
  );
}
