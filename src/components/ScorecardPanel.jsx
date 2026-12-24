import { useState } from "react";
import { motion } from "framer-motion";
import {
  ShieldCheck,
  AlertTriangle,
  ExternalLink,
  Loader2,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Info,
} from "lucide-react";

const INITIAL_VISIBLE_CHECKS = 8;

const CARD_STYLE = {
  background: "var(--bg-surface)",
  border: "1px solid var(--border)",
  borderRadius: "var(--radius-md)",
  padding: "14px",
  display: "flex",
  flexDirection: "column",
  gap: 8,
  minWidth: 0,
  overflowWrap: "anywhere",
};

function ScoreBadge({ label, tone = "neutral" }) {
  const styles = {
    verified: {
      background: "rgba(82,196,138,0.12)",
      color: "var(--status-success)",
      border: "1px solid rgba(82,196,138,0.3)",
    },
    warning: {
      background: "rgba(240,168,66,0.12)",
      color: "var(--status-warning)",
      border: "1px solid rgba(240,168,66,0.3)",
    },
    danger: {
      background: "rgba(229,107,111,0.12)",
      color: "var(--status-danger)",
      border: "1px solid rgba(229,107,111,0.3)",
    },
    gold: {
      background: "var(--gold-bg)",
      color: "var(--gold)",
      border: "1px solid var(--gold-border)",
    },
    neutral: {
      background: "rgba(255,255,255,0.05)",
      color: "var(--text-muted)",
      border: "1px solid rgba(255,255,255,0.12)",
    },
  };
  return (
    <span
      className="badge"
      style={{
        fontSize: 11,
        fontWeight: 600,
        padding: "2px 8px",
        borderRadius: 999,
        maxWidth: "100%",
        whiteSpace: "normal",
        textAlign: "center",
        lineHeight: 1.3,
        ...(styles[tone] || styles.neutral),
      }}
    >
      {label}
    </span>
  );
}

function getCheckTone(check) {
  if (check.status === "inconclusive" || check.score === null) return "neutral";
  if (check.score >= 7) return "verified";
  if (check.score >= 4) return "warning";
  return "danger";
}

function formatCheckLabel(check) {
  if (check.status === "inconclusive" || check.score === null) {
    return "Inconclusive (-1)";
  }
  return `${check.score}/10`;
}

export default function ScorecardPanel({ scorecard = null, onRetry = null }) {
  const [showAll, setShowAll] = useState(false);

  if (!scorecard) return null;

  const {
    status = "not_requested",
    reason = null,
    score = null,
    evaluatedChecks = 0,
    inconclusiveChecks = 0,
    totalChecks = 0,
    checks = [],
    date = null,
    indexedCommit = null,
    scorecardVersion = null,
    message = null,
  } = scorecard;

  const isLoading = status === "loading";
  const isCompleted = status === "completed";
  const isPartial = status === "partial";
  const isNotScored = status === "not_scored" || status === "not_requested";
  const isUnavailable = status === "unavailable";
  const isPrivateSkipped = reason === "private_repo_skipped";

  const canRetry = typeof onRetry === "function" && isUnavailable;
  const visibleChecks = showAll ? checks : checks.slice(0, INITIAL_VISIBLE_CHECKS);

  let headerColor = "var(--purple-soft)";
  let headerBg = "var(--purple-bg)";
  let headerBorder = "1px solid var(--purple-border)";
  if (isCompleted) {
    headerColor = "var(--status-success)";
    headerBg = "rgba(82,196,138,0.12)";
    headerBorder = "1px solid rgba(82,196,138,0.28)";
  } else if (isPartial) {
    headerColor = "var(--status-warning)";
    headerBg = "rgba(240,168,66,0.12)";
    headerBorder = "1px solid rgba(240,168,66,0.28)";
  } else if (isUnavailable) {
    headerColor = "var(--status-danger)";
    headerBg = "rgba(229,107,111,0.12)";
    headerBorder = "1px solid rgba(229,107,111,0.24)";
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, delay: 0.18 }}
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
              background: headerBg,
              border: headerBorder,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <ShieldCheck size={16} color={headerColor} />
          </div>
          <div style={{ minWidth: 0 }}>
            <h3 style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700, margin: 0 }}>
              OpenSSF Scorecard
            </h3>
            <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
              Upstream OSS security practices from api.securityscorecards.dev
            </p>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {isLoading && (
            <span
              className="badge"
              style={{
                background: "var(--purple-bg)",
                color: "var(--purple-soft)",
                border: "1px solid var(--purple-border)",
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <Loader2 size={12} className="animate-spin" />
              Fetching Scorecard…
            </span>
          )}
          {isCompleted && <ScoreBadge label="VERIFIED · OpenSSF" tone="verified" />}
          {isPartial && (
            <ScoreBadge
              label={`Partial · ${evaluatedChecks}/${totalChecks} checks scored`}
              tone="warning"
            />
          )}
          {isNotScored && (
            <ScoreBadge
              label={isPrivateSkipped ? "Private repo skipped" : "Not scored yet"}
              tone="neutral"
            />
          )}
          {isUnavailable && <ScoreBadge label="Unavailable" tone="danger" />}
        </div>
      </div>

      {/* Loading */}
      {isLoading && (
        <div style={{ textAlign: "center", padding: "28px 16px" }}>
          <Loader2
            size={34}
            color="var(--gold)"
            className="animate-spin"
            style={{ margin: "0 auto 10px", display: "block" }}
          />
          <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-primary)", marginBottom: 4 }}>
            Checking OpenSSF Scorecard index…
          </div>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
            Querying public OpenSSF Scorecard evaluation (no GitHub quota consumed).
          </div>
        </div>
      )}

      {/* Not scored / Private skipped */}
      {isNotScored && (
        <div
          style={{
            padding: "20px 16px",
            borderRadius: "var(--radius-md)",
            background: "rgba(255,255,255,0.02)",
            border: "1px dashed var(--border)",
            display: "flex",
            alignItems: "center",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <Info size={20} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          <div style={{ minWidth: 0, flex: "1 1 220px" }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text-primary)", marginBottom: 4 }}>
              {isPrivateSkipped
                ? "OpenSSF Scorecard not queried for private repositories"
                : "OpenSSF Scorecard — Not scored yet"}
            </div>
            <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {message ||
                "OpenSSF Scorecard returned HTTP 404. Absence of an upstream Scorecard is treated as unmeasured, never as zero or passing."}
            </div>
          </div>
        </div>
      )}

      {/* Unavailable */}
      {isUnavailable && (
        <div
          style={{
            padding: "18px 16px",
            borderRadius: "var(--radius-md)",
            background: "rgba(229,107,111,0.08)",
            border: "1px solid rgba(229,107,111,0.24)",
            marginBottom: checks.length > 0 ? 16 : 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: "1 1 240px" }}>
            <AlertTriangle size={20} color="var(--status-danger)" style={{ flexShrink: 0 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: "var(--status-danger)" }}>
                OpenSSF Scorecard unavailable
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text-secondary)", marginTop: 2 }}>
                {message || "Could not retrieve a valid OpenSSF Scorecard evaluation."}
              </div>
            </div>
          </div>
          {canRetry && (
            <button type="button" className="btn-ghost" onClick={onRetry} style={{ fontSize: 12.5 }}>
              <RefreshCw size={13} />
              Retry Scorecard
            </button>
          )}
        </div>
      )}

      {/* Aggregate summary strip when completed or partial (and metadata strip when all_checks_inconclusive) */}
      {(isCompleted || isPartial || (isUnavailable && checks.length > 0)) && (
        <>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
              flexWrap: "wrap",
              padding: "14px 16px",
              borderRadius: "var(--radius-md)",
              background: "var(--bg-elevated)",
              border: "1px solid var(--border)",
              marginBottom: 16,
            }}
          >
            <div style={{ display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
              <div>
                <div style={{ fontSize: 11, color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.04em" }}>
                  Aggregate Score
                </div>
                <div style={{ fontSize: 26, fontWeight: 700, fontFamily: "var(--font-head)", color: score !== null ? "var(--gold)" : "var(--text-muted)" }}>
                  {score !== null ? (
                    <>
                      {score} <span style={{ fontSize: 13, fontWeight: 500, color: "var(--text-muted)" }}>/ 10</span>
                    </>
                  ) : (
                    <span style={{ fontSize: 16 }}>Inconclusive</span>
                  )}
                </div>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                {evaluatedChecks} scored check{evaluatedChecks === 1 ? "" : "s"}
                {inconclusiveChecks > 0 ? ` · ${inconclusiveChecks} inconclusive (-1 excluded)` : ""}
              </div>
            </div>

            <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontSize: 12, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
              {date && <span>Indexed: {date}</span>}
              {indexedCommit && (
                <span title={indexedCommit}>
                  Commit: {indexedCommit.slice(0, 7)}
                </span>
              )}
              {scorecardVersion && <span>Scorecard {scorecardVersion}</span>}
            </div>
          </div>

          {/* Checks Grid */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(240px, 100%), 1fr))",
              gap: 12,
            }}
          >
            {visibleChecks.map((check) => (
              <div key={check.name} style={CARD_STYLE}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontWeight: 600, fontSize: 13, color: "var(--text-primary)" }}>
                    {check.name}
                  </span>
                  <ScoreBadge label={formatCheckLabel(check)} tone={getCheckTone(check)} />
                </div>

                {check.reason && (
                  <p style={{ fontSize: 12, color: "var(--text-secondary)", margin: 0, lineHeight: 1.45 }}>
                    {check.reason}
                  </p>
                )}

                {Array.isArray(check.details) && check.details.length > 0 && (
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
                    {check.details[0]}
                  </div>
                )}

                {check.documentationUrl && (
                  <div>
                    <a
                      href={check.documentationUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        fontSize: 11.5,
                        color: "var(--purple-soft)",
                        textDecoration: "none",
                      }}
                    >
                      Check documentation
                      <ExternalLink size={11} />
                    </a>
                  </div>
                )}
              </div>
            ))}
          </div>

          {checks.length > INITIAL_VISIBLE_CHECKS && (
            <div style={{ marginTop: 14, display: "flex", justifyContent: "center" }}>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setShowAll((prev) => !prev)}
                style={{ fontSize: 12.5, padding: "7px 14px" }}
              >
                {showAll ? (
                  <>
                    Show fewer checks
                    <ChevronUp size={14} />
                  </>
                ) : (
                  <>
                    Show all {checks.length} checks
                    <ChevronDown size={14} />
                  </>
                )}
              </button>
            </div>
          )}
        </>
      )}
    </motion.div>
  );
}
