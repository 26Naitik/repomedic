import { AlertTriangle, Database, RefreshCw, Trash2, TrendingUp } from "lucide-react";

function TrendSparkline({ points }) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const width = 260;
  const height = 56;
  const coords = points.map((pt, idx) => {
    const x = (idx / Math.max(1, points.length - 1)) * (width - 16) + 8;
    const score = typeof pt.healthScore === "number" ? pt.healthScore : 50;
    const y = height - 8 - (Math.max(0, Math.min(100, score)) / 100) * (height - 16);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-label="Health score trend sparkline"
      style={{ display: "block", maxWidth: "100%" }}
    >
      <polyline
        fill="none"
        stroke="#E7C84B"
        strokeWidth="2.2"
        points={coords.join(" ")}
      />
    </svg>
  );
}

export default function ServerHistoryPanel({
  repoName,
  authenticated = false,
  serverHistoryState = null,
  onRefreshHistory = null,
  onDeleteServerHistory = null,
}) {
  if (!authenticated && serverHistoryState?.status === "idle") {
    return null;
  }

  const data = serverHistoryState?.data || null;
  const snapshots = Array.isArray(data?.snapshots) ? data.snapshots : [];
  const trends = Array.isArray(data?.trends) ? data.trends : [];
  const diff = data?.latestDiff || null;
  const loading = serverHistoryState?.status === "loading";

  return (
    <section
      className="glass-card"
      data-testid="server-history-panel"
      style={{ padding: "24px 28px", marginBottom: 24 }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
          marginBottom: 14,
        }}
      >
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Database size={17} color="#E7C84B" />
            <h3 style={{ fontFamily: "var(--font-head)", fontSize: 17, fontWeight: 700, margin: 0 }}>
              Server-Side History &amp; Trends (Postgres)
            </h3>
          </div>
          <p style={{ fontSize: 12.5, color: "var(--text-muted)", margin: "4px 0 0" }}>
            Versioned snapshots for {repoName} · Retention: max{" "}
            {data?.retentionPolicy?.maxSnapshotsPerRepo || 50} runs /{" "}
            {data?.retentionPolicy?.historyRetentionDays || 90} days
          </p>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {typeof onRefreshHistory === "function" && (
            <button
              type="button"
              className="btn-ghost"
              disabled={loading}
              onClick={onRefreshHistory}
              style={{ fontSize: 12 }}
            >
              <RefreshCw size={12} />
              {loading ? "Refreshing…" : "Refresh Trends"}
            </button>
          )}
          {authenticated && snapshots.length > 0 && typeof onDeleteServerHistory === "function" && (
            <button
              type="button"
              className="btn-ghost"
              onClick={onDeleteServerHistory}
              data-testid="delete-server-history-btn"
              style={{ fontSize: 12, color: "#E56B6F", borderColor: "rgba(229, 107, 111, 0.35)" }}
            >
              <Trash2 size={12} />
              Delete My Server History
            </button>
          )}
        </div>
      </div>

      {serverHistoryState?.error && (
        <div role="alert" style={{ fontSize: 12.5, color: "#E56B6F", marginBottom: 10 }}>
          {serverHistoryState.error}
        </div>
      )}

      {snapshots.length === 0 ? (
        <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
          No persisted Postgres snapshots for this repository yet.
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {trends.length >= 2 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 16,
                flexWrap: "wrap",
                padding: "12px 14px",
                borderRadius: 12,
                background: "rgba(255,255,255,0.025)",
                border: "1px solid rgba(130, 117, 143, 0.25)",
              }}
            >
              <div>
                <div style={{ fontSize: 11.5, fontWeight: 700, display: "flex", alignItems: "center", gap: 5 }}>
                  <TrendingUp size={13} color="#E7C84B" />
                  Health Trend ({trends.length} runs)
                </div>
                <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                  Chronological score trajectory across compatible versions
                </div>
              </div>
              <TrendSparkline points={trends} />
            </div>
          )}

          {diff && (
            <div
              data-testid="server-history-diff"
              style={{
                padding: "12px 14px",
                borderRadius: 12,
                background: "rgba(36, 35, 43, 0.8)",
                border: "1px solid rgba(130, 117, 143, 0.3)",
                fontSize: 12.5,
              }}
            >
              <div style={{ fontWeight: 700, marginBottom: 6 }}>
                What Changed Since Previous Scan
              </div>
              {diff.scoringVersionMismatch && (
                <div style={{ color: "#F0A842", fontSize: 12, marginBottom: 6 }}>
                  <AlertTriangle size={12} style={{ verticalAlign: "middle", marginRight: 4 }} />
                  Scoring versions differ across snapshots; numeric score deltas suppressed.
                </div>
              )}
              {diff.findingsCaveat && (
                <div style={{ color: "#F0A842", fontSize: 12, marginBottom: 6 }}>
                  <AlertTriangle size={12} style={{ verticalAlign: "middle", marginRight: 4 }} />
                  {diff.findingsCaveat}
                </div>
              )}
              <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontFamily: "var(--font-mono)", fontSize: 11.5 }}>
                <span>Health Δ: {diff.healthDelta ?? "N/A"}</span>
                <span>Risk Δ: {diff.riskDelta ?? "N/A"}</span>
                <span>Security Δ: {diff.securityDelta ?? "N/A"}</span>
                <span>Added findings: {diff.addedFindings?.length ?? 0}</span>
                <span>
                  Resolved findings:{" "}
                  {diff.findingsComparisonReliable ? diff.resolvedFindings?.length ?? 0 : "Suppressed (incomplete)"}
                </span>
              </div>
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {snapshots.slice(0, 6).map((snap) => (
              <div
                key={snap.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 8,
                  padding: "8px 12px",
                  borderRadius: 8,
                  background: "rgba(255,255,255,0.02)",
                  fontSize: 12,
                  fontFamily: "var(--font-mono)",
                }}
              >
                <span>
                  {snap.commitSha.slice(0, 7)} · {snap.scoringVersion} · {snap.status}
                  {snap.isPrivate ? " · private" : ""}
                </span>
                <span style={{ color: "var(--text-secondary)" }}>
                  H:{snap.healthScore ?? "—"} R:{snap.riskScore ?? "—"} S:{snap.securityScore ?? "—"} · OSV:{snap.osvAdvisoryCount}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
