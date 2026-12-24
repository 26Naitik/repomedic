import { useId, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { ChevronDown, ChevronUp, Info } from "lucide-react";

const STATUS_META = {
  measured: {
    label: "Measured",
    color: "var(--neon-green)",
    bg: "rgba(142,160,109,0.12)",
    border: "rgba(142,160,109,0.28)",
  },
  partial: {
    label: "Partial",
    color: "var(--neon-orange)",
    bg: "rgba(201,139,43,0.12)",
    border: "rgba(201,139,43,0.28)",
  },
  insufficient_data: {
    label: "Insufficient Data",
    color: "var(--text-muted)",
    bg: "rgba(255,255,255,0.05)",
    border: "rgba(255,255,255,0.12)",
  },
  unavailable: {
    label: "Unavailable",
    color: "var(--text-muted)",
    bg: "rgba(255,255,255,0.05)",
    border: "rgba(255,255,255,0.1)",
  },
  not_measured: {
    label: "Not measured yet",
    color: "var(--text-muted)",
    bg: "rgba(255,255,255,0.05)",
    border: "rgba(255,255,255,0.1)",
  },
  calculating: {
    label: "Calculating…",
    color: "var(--purple-soft)",
    bg: "var(--purple-bg)",
    border: "1px solid var(--purple-border)",
  },
  not_requested: {
    label: "Not requested",
    color: "var(--text-muted)",
    bg: "rgba(255,255,255,0.04)",
    border: "rgba(255,255,255,0.1)",
  },
};

const SOURCE_LABELS = {
  github: "GitHub",
  osv: "OSV",
  maintenance: "Maintenance",
  scorecard: "OpenSSF Scorecard",
};

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function getScoreColor(score) {
  if (score >= 80) return "var(--neon-green)";
  if (score >= 60) return "var(--neon-orange)";
  return "var(--neon-red)";
}

function getRiskColor(score, baseLevel) {
  if (baseLevel === "Low Risk") return "var(--neon-green)";
  if (baseLevel === "Moderate Risk") return "var(--neon-orange)";
  if (baseLevel === "High Risk") return "var(--neon-red)";
  if (!isFiniteNumber(score)) return "var(--text-muted)";
  if (score < 25) return "var(--neon-green)";
  if (score < 55) return "var(--neon-orange)";
  return "var(--neon-red)";
}

function getStatusMeta(status) {
  return STATUS_META[status] || STATUS_META.not_measured;
}

function formatWeightSubtitle(status, details) {
  const maxDenom = isFiniteNumber(details?.eligibleMaxWeight)
    ? details.eligibleMaxWeight
    : details?.maxWeight;
  const hasWeights =
    details &&
    isFiniteNumber(details.availableWeight) &&
    isFiniteNumber(maxDenom);
  const confSuffix = isFiniteNumber(details?.confidencePct)
    ? ` · ${details.confidencePct}% conf`
    : "";

  if (details?.isUpdating && !isFiniteNumber(details?.score)) {
    return "Calculating…";
  }
  if (status === "insufficient_data") {
    return hasWeights
      ? `Insufficient (${details.availableWeight}/${maxDenom} weight)`
      : "Insufficient data";
  }
  if (status === "partial") {
    return hasWeights
      ? `Partial · ${details.availableWeight}/${maxDenom} weight${confSuffix}`
      : "Partial signals";
  }
  if (status === "measured") {
    return hasWeights
      ? `Measured · ${details.availableWeight}/${maxDenom} weight${confSuffix}`
      : "Measured · GitHub signals";
  }
  return "Not measured yet";
}

function StatusPill({ status, text }) {
  const meta = getStatusMeta(status);
  return (
    <span
      className="badge"
      style={{
        background: meta.bg,
        color: meta.color,
        border: meta.border?.startsWith("1px") ? meta.border : `1px solid ${meta.border}`,
        textTransform: "none",
        letterSpacing: "0.02em",
      }}
    >
      {text || meta.label}
    </span>
  );
}

// ── SVG Ring ─────────────────────────────────────────────────────────────────
function ScoreRing({
  score,
  label,
  subtitle,
  emptyText = "Insufficient data",
  size = 118,
  strokeWidth = 8,
  delay = 0,
}) {
  const hasScore = isFiniteNumber(score);
  const r = (size - strokeWidth * 2) / 2;
  const circumference = 2 * Math.PI * r;
  const clampedScore = hasScore ? Math.max(0, Math.min(100, score)) : 0;
  const offset = circumference - (clampedScore / 100) * circumference;
  const color = hasScore ? getScoreColor(clampedScore) : "var(--text-muted)";

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.85 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ delay, duration: 0.5, type: "spring", stiffness: 200 }}
      style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}
    >
      <div
        role="img"
        aria-label={hasScore ? `${label}: ${clampedScore} out of 100` : `${label}: ${emptyText}`}
        style={{ position: "relative", width: size, height: size }}
      >
        <svg width={size} height={size} style={{ transform: "rotate(-90deg)" }} aria-hidden="true">
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke="rgba(255,255,255,0.06)"
            strokeWidth={strokeWidth}
            strokeDasharray={!hasScore ? "4 6" : undefined}
          />
          {hasScore && (
            <motion.circle
              cx={size / 2}
              cy={size / 2}
              r={r}
              fill="none"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeDasharray={circumference}
              initial={{ strokeDashoffset: circumference }}
              animate={{ strokeDashoffset: offset }}
              transition={{ delay: delay + 0.3, duration: 1.4, ease: "easeOut" }}
              filter={`drop-shadow(0 0 8px ${color})`}
            />
          )}
        </svg>
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <motion.span
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: delay + 0.5 }}
            style={{
              fontFamily: "var(--font-head)",
              fontSize: hasScore ? 24 : 18,
              fontWeight: hasScore ? 800 : 600,
              color,
              lineHeight: 1,
              filter: hasScore ? `drop-shadow(0 0 6px ${color})` : "none",
            }}
          >
            {hasScore ? clampedScore : "—"}
          </motion.span>
        </div>
      </div>
      <div style={{ textAlign: "center" }}>
        <div
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: hasScore ? "var(--text-primary)" : "var(--text-secondary)",
          }}
        >
          {label}
        </div>
        <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
          {hasScore ? subtitle : emptyText}
        </div>
      </div>
    </motion.div>
  );
}

// ── Onboarding Complexity ────────────────────────────────────────────────────
function ComplexityDots({ level }) {
  const labels = ["", "Very Easy", "Easy", "Moderate", "Complex", "Very Complex"];
  const colors = [
    "",
    "var(--neon-green)",
    "var(--neon-green)",
    "var(--neon-orange)",
    "var(--neon-orange)",
    "var(--neon-red)",
  ];
  const isValid = typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 5;
  const displayLabel = isValid ? labels[level] : "Unavailable";
  const displayColor = isValid ? colors[level] : "var(--text-muted)";

  return (
    <div
      role="img"
      aria-label={isValid ? `Onboarding Complexity: ${displayLabel} (${level} of 5)` : "Onboarding Complexity: Unavailable"}
      style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}
    >
      <div style={{ display: "flex", gap: 5 }}>
        {[1, 2, 3, 4, 5].map((i) => (
          <motion.div
            key={i}
            initial={{ scale: 0 }}
            animate={{ scale: 1 }}
            transition={{ delay: i * 0.1 + 0.3 }}
            style={{
              width: 10,
              height: 10,
              borderRadius: "50%",
              background: isValid && i <= level ? displayColor : "rgba(255,255,255,0.1)",
              boxShadow: isValid && i <= level ? `0 0 6px ${displayColor}` : "none",
            }}
          />
        ))}
      </div>
      <div style={{ fontSize: 13, fontWeight: 600, color: displayColor }}>{displayLabel}</div>
      <div style={{ fontSize: 11, color: "var(--text-muted)" }}>Onboarding Complexity</div>
      {!isValid && (
        <div style={{ fontSize: 10, color: "var(--text-muted)" }}>Needs ≥ 2 repo signals</div>
      )}
    </div>
  );
}

// ── Risk Gauge ───────────────────────────────────────────────────────────────
function RiskGauge({ score, riskLevel, riskStatus, riskDetails }) {
  const hasScore = isFiniteNumber(score);
  const clampedScore = hasScore ? Math.max(0, Math.min(100, score)) : 0;
  const resolvedStatus =
    riskStatus || riskDetails?.status || (hasScore ? "measured" : "insufficient_data");
  const baseLevel = riskDetails?.baseLevel ?? null;
  const color = hasScore ? getRiskColor(clampedScore, baseLevel) : "var(--text-muted)";

  const fallbackLabel = hasScore
    ? clampedScore < 25
      ? "Low Risk"
      : clampedScore < 55
        ? "Moderate Risk"
        : "High Risk"
    : "Insufficient Data";

  const label =
    typeof riskLevel === "string" && riskLevel.trim().length > 0 ? riskLevel : fallbackLabel;

  const hasWeights =
    riskDetails &&
    isFiniteNumber(riskDetails.availableWeight) &&
    isFiniteNumber(riskDetails.maxWeight);

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      className="glass-card"
      style={{
        padding: "28px 20px",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 8,
        position: "relative",
        overflow: "hidden",
        borderColor: hasScore ? `${color}33` : undefined,
      }}
    >
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 3,
          background: `linear-gradient(90deg, transparent, ${color}, transparent)`,
        }}
      />

      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "center" }}>
        <div
          style={{
            fontSize: 11,
            color: "var(--text-muted)",
            fontWeight: 700,
            letterSpacing: "0.1em",
            textTransform: "uppercase",
          }}
        >
          Risk Score
        </div>
        <StatusPill status={resolvedStatus} />
      </div>

      {/* Big number highlight */}
      <motion.div
        initial={{ scale: 0.5, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        transition={{ delay: 0.3, type: "spring", stiffness: 200 }}
        style={{
          fontFamily: "var(--font-head)",
          fontSize: hasScore ? 64 : 42,
          fontWeight: 900,
          lineHeight: 1,
          color,
          filter: hasScore ? `drop-shadow(0 0 16px ${color})` : "none",
        }}
      >
        {hasScore ? clampedScore : "—"}
      </motion.div>

      <div style={{ fontSize: 10, color: "var(--text-muted)", fontWeight: 500 }}>
        {hasScore ? "out of 100" : "Insufficient evidence"}
      </div>

      <div
        style={{
          padding: "5px 14px",
          borderRadius: 100,
          background: hasScore ? `${color}18` : "rgba(255,255,255,0.05)",
          border: `1px solid ${hasScore ? `${color}40` : "rgba(255,255,255,0.1)"}`,
          fontSize: 12,
          fontWeight: 700,
          color,
          textAlign: "center",
        }}
      >
        {label}
      </div>

      {hasWeights && (resolvedStatus === "partial" || resolvedStatus === "insufficient_data" || isFiniteNumber(riskDetails?.confidencePct)) && (
        <div style={{ fontSize: 11, color: "var(--text-secondary)", textAlign: "center" }}>
          {riskDetails.availableWeight}/{riskDetails.maxWeight} signal weight
          {isFiniteNumber(riskDetails?.confidencePct) ? ` · ${riskDetails.confidencePct}% confidence` : ""}
        </div>
      )}

      {!hasScore && riskDetails?.reason && (
        <div
          style={{
            fontSize: 11,
            color: "var(--text-muted)",
            textAlign: "center",
            lineHeight: 1.45,
            marginTop: 2,
          }}
        >
          {riskDetails.reason}
        </div>
      )}

      {/* Mini bar */}
      <div style={{ width: "100%", marginTop: 8 }}>
        <div className="progress-track">
          <motion.div
            className="progress-fill"
            style={{ background: color, width: 0 }}
            animate={{ width: `${clampedScore}%` }}
            transition={{ delay: 0.5, duration: 1.2, ease: "easeOut" }}
          />
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", marginTop: 5 }}>
          <span style={{ fontSize: 10, color: "var(--text-muted)" }}>Low (&lt;25)</span>
          <span style={{ fontSize: 10, color: "var(--text-muted)" }}>High (≥55)</span>
        </div>
      </div>
    </motion.div>
  );
}

// ── Unmeasured Diagnostics Summary ───────────────────────────────────────────
function UnmeasuredDiagnostics({ scoreDetails, hideSecurity = false }) {
  const allItems = [
    {
      key: "maintainability",
      label: "Maintainability",
      fallbackReason: "Requires static code analysis (planned in Phase 3).",
    },
    {
      key: "security",
      label: "Security",
      fallbackReason: "Requires lockfile OSV scan or OpenSSF Scorecard.",
    },
    {
      key: "performance",
      label: "Performance",
      fallbackReason: "Runtime performance cannot be measured from repository metadata.",
    },
  ];
  const items = hideSecurity ? allItems.filter((item) => item.key !== "security") : allItems;

  return (
    <div
      style={{
        flex: "1 1 210px",
        minWidth: 0,
        padding: "14px 16px",
        borderRadius: "var(--radius-md)",
        background: "rgba(255,255,255,0.02)",
        border: "1px solid rgba(255,255,255,0.06)",
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      <div
        style={{
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: "0.06em",
          textTransform: "uppercase",
          color: "var(--text-muted)",
        }}
      >
        Unmeasured Diagnostics
      </div>

      {items.map((item) => {
        const detail = scoreDetails?.[item.key];
        const reason = detail?.reason || item.fallbackReason;
        const status = detail?.status || "not_measured";
        return (
          <div
            key={item.key}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 3,
              paddingTop: 6,
              borderTop: "1px solid rgba(255,255,255,0.04)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                {item.label}
              </span>
              <StatusPill status={status} />
            </div>
            <div style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.4 }}>{reason}</div>
          </div>
        );
      })}
    </div>
  );
}

// ── Factor Breakdown ─────────────────────────────────────────────────────────
function FactorRow({ factor, isRisk }) {
  const isMeasured =
    (factor.status === "measured" || factor.status === "partial") && isFiniteNumber(factor.earned);
  const max = isFiniteNumber(factor.max) && factor.max > 0 ? factor.max : 1;
  const pct = isMeasured ? Math.min(100, Math.max(0, (factor.earned / max) * 100)) : 0;

  let barColor = "transparent";
  if (isMeasured) {
    if (isRisk) {
      barColor =
        pct === 0
          ? "var(--neon-green)"
          : pct < 50
            ? "var(--neon-orange)"
            : "var(--neon-red)";
    } else {
      barColor =
        pct >= 70
          ? "var(--neon-green)"
          : pct >= 35
            ? "var(--neon-orange)"
            : "var(--neon-red)";
    }
  }

  const pointsText = isMeasured
    ? isRisk
      ? `+${factor.earned} / ${factor.max} risk pts`
      : `${factor.earned} / ${factor.max} pts`
    : `— / ${factor.max} ${isRisk ? "risk pts" : "pts"}`;

  const pillStatus =
    factor.status === "not_requested" || factor.status === "calculating" || factor.status === "partial"
      ? factor.status
      : isMeasured
        ? "measured"
        : "unavailable";
  const sourceLabel = factor.source ? SOURCE_LABELS[factor.source] || factor.source : null;

  return (
    <div
      style={{
        minWidth: 0,
        padding: "11px 12px",
        borderRadius: "var(--radius-md)",
        background: "rgba(255,255,255,0.02)",
        border: "1px solid rgba(255,255,255,0.05)",
        display: "flex",
        flexDirection: "column",
        gap: 6,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <span style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-primary)" }}>
            {factor.label}
          </span>
          <StatusPill status={pillStatus} />
          {sourceLabel && (
            <span
              style={{
                fontSize: 10.5,
                padding: "1px 7px",
                borderRadius: 999,
                background: "var(--purple-bg)",
                color: "var(--purple-soft)",
                border: "1px solid var(--purple-border)",
              }}
            >
              {sourceLabel}
            </span>
          )}
        </div>
        <span
          style={{
            fontFamily: "var(--font-mono)",
            fontSize: 11.5,
            fontWeight: 600,
            color: isMeasured ? "var(--text-primary)" : "var(--text-muted)",
          }}
        >
          {pointsText}
        </span>
      </div>

      <div className="progress-track" style={{ height: 4 }}>
        <div
          className="progress-fill"
          style={{
            width: isMeasured && pct === 0 && isRisk ? "100%" : `${pct}%`,
            background: barColor,
            opacity: isMeasured && pct === 0 && isRisk ? 0.35 : 1,
          }}
        />
      </div>

      <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.45, overflowWrap: "anywhere" }}>
        {factor.reason}
      </div>
    </div>
  );
}

function FactorColumn({ title, polarityNote, details, score, isRisk }) {
  const factors = Array.isArray(details?.factors) ? details.factors : [];
  const hasWeights =
    details && isFiniteNumber(details.availableWeight) && isFiniteNumber(details.maxWeight);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <div>
          <div style={{ fontFamily: "var(--font-head)", fontSize: 14, fontWeight: 700 }}>
            {title}
          </div>
          <div style={{ fontSize: 11.5, color: "var(--text-secondary)", marginTop: 2 }}>
            {polarityNote}
          </div>
        </div>
        {hasWeights && (
          <div
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 11,
              color: "var(--text-muted)",
            }}
          >
            {isFiniteNumber(score) ? `${score}/100` : "—"} ·{" "}
            {isFiniteNumber(details.earnedPoints) ? details.earnedPoints : "—"}/
            {details.availableWeight} weight
          </div>
        )}
      </div>

      {factors.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {factors.map((factor) => (
            <FactorRow key={factor.key} factor={factor} isRisk={isRisk} />
          ))}
        </div>
      ) : (
        <div style={{ fontSize: 12, color: "var(--text-muted)", padding: "12px 0" }}>
          Factor breakdown unavailable for this snapshot.
        </div>
      )}
    </div>
  );
}

// ── Main ScorePanel ──────────────────────────────────────────────────────────
export default function ScorePanel({ data }) {
  const [showBreakdown, setShowBreakdown] = useState(false);
  const breakdownId = useId();

  const safeData = data && typeof data === "object" ? data : {};
  const codeMetrics = safeData.codeMetrics || {};
  const scoreDetails = safeData.scoreDetails || {};
  const scoreStatus = safeData.scoreStatus || {};

  const healthDetails = scoreDetails.health || null;
  const riskDetails = scoreDetails.risk || null;
  const securityDetails = scoreDetails.security || null;

  const healthStatus =
    scoreStatus.health ||
    healthDetails?.status ||
    (isFiniteNumber(safeData.healthScore) ? "measured" : "insufficient_data");
  const riskStatus =
    scoreStatus.risk ||
    riskDetails?.status ||
    (isFiniteNumber(safeData.riskScore) ? "measured" : "insufficient_data");
  const securityStatus =
    scoreStatus.security ||
    securityDetails?.status ||
    (isFiniteNumber(safeData.securityScore) ? "measured" : "not_measured");

  const securityUpdating = Boolean(securityDetails?.isUpdating);
  const showSecurityRing = isFiniteNumber(safeData.securityScore) || securityUpdating;

  const scoringVersion = safeData.scoringVersion || "v1.0";
  const isAnyPartial =
    healthStatus === "partial" || riskStatus === "partial" || securityStatus === "partial";

  const isTreeTruncated =
    codeMetrics.status?.totalFiles === "truncated" ||
    codeMetrics.totalFilesTruncated === true ||
    safeData.fileTreeTruncated === true;

  const totalFilesDisplay = isFiniteNumber(codeMetrics.totalFiles)
    ? `${codeMetrics.totalFiles.toLocaleString()}${isTreeTruncated ? "+" : ""}`
    : "Unavailable";

  const healthSummary =
    healthDetails && isFiniteNumber(healthDetails.earnedPoints) && isFiniteNumber(healthDetails.availableWeight)
      ? `Health ${healthDetails.earnedPoints}/${healthDetails.availableWeight}`
      : "Health —";
  const riskSummary =
    riskDetails && isFiniteNumber(riskDetails.earnedPoints) && isFiniteNumber(riskDetails.availableWeight)
      ? `Risk ${riskDetails.earnedPoints}/${riskDetails.availableWeight}`
      : "Risk —";
  const securitySummary =
    isFiniteNumber(safeData.securityScore)
      ? `Security ${safeData.securityScore}/100`
      : securityUpdating
        ? "Security Calculating…"
        : null;

  return (
    <div style={{ marginBottom: 24, minWidth: 0 }}>
      <div className="score-grid" style={{ marginBottom: 16 }}>
        <RiskGauge
          score={safeData.riskScore}
          riskLevel={safeData.riskLevel}
          riskStatus={riskStatus}
          riskDetails={riskDetails}
        />

        <motion.div
          initial={{ opacity: 0, x: 20 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.5, delay: 0.1 }}
          className="glass-card"
          style={{ padding: "24px", minWidth: 0 }}
        >
          {/* Card Header */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              flexWrap: "wrap",
              marginBottom: 24,
            }}
          >
            <h3
              style={{
                fontFamily: "var(--font-head)",
                fontSize: 13,
                fontWeight: 700,
                color: "var(--text-secondary)",
                textTransform: "uppercase",
                letterSpacing: "0.07em",
              }}
            >
              Health Metrics
            </h3>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <StatusPill status={healthStatus} />
              {healthDetails?.optionalRequested === false &&
                isFiniteNumber(healthDetails?.eligibleMaxWeight) &&
                isFiniteNumber(healthDetails?.maxWeight) && (
                <span
                  className="badge"
                  title="Optional on-demand M1.3 metrics are excluded until fetched"
                  style={{
                    background: "rgba(255,255,255,0.04)",
                    color: "var(--text-secondary)",
                    border: "1px solid var(--border)",
                    textTransform: "none",
                  }}
                >
                  Core {healthDetails.eligibleMaxWeight}/{healthDetails.maxWeight} weights
                </span>
              )}
              {isFiniteNumber(healthDetails?.confidencePct) && (
                <span
                  className="badge"
                  style={{
                    background: "rgba(255,212,59,0.1)",
                    color: "var(--gold)",
                    border: "1px solid var(--gold-border)",
                    textTransform: "none",
                  }}
                >
                  Confidence {healthDetails.confidencePct}% ({healthDetails.confidenceLabel || "Measured"})
                </span>
              )}
              <span
                className="badge"
                style={{
                  background: "var(--purple-bg)",
                  color: "var(--purple-light)",
                  border: "1px solid var(--purple-border)",
                  fontFamily: "var(--font-mono)",
                  textTransform: "none",
                }}
              >
                Scoring {scoringVersion}
              </span>
            </div>
          </div>

          {/* Primary Health Ring + Complexity + Unmeasured Summary */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 24,
              marginBottom: 28,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-around",
                flexWrap: "wrap",
                gap: 24,
                flex: "1 1 220px",
                minWidth: 0,
              }}
            >
              <ScoreRing
                score={safeData.healthScore}
                label="Overall Health"
                subtitle={formatWeightSubtitle(healthStatus, healthDetails)}
                emptyText="Insufficient data"
                delay={0.1}
              />

              {showSecurityRing && (
                <ScoreRing
                  score={isFiniteNumber(safeData.securityScore) ? safeData.securityScore : null}
                  label="Security Score"
                  subtitle={formatWeightSubtitle(securityStatus, securityDetails)}
                  emptyText={securityUpdating ? "Calculating…" : "Not measured yet"}
                  delay={0.2}
                />
              )}

              <motion.div
                initial={{ opacity: 0, scale: 0.85 }}
                animate={{ opacity: 1, scale: 1 }}
                transition={{ delay: 0.35 }}
                style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center" }}
              >
                <ComplexityDots level={safeData.onboardingComplexity} />
              </motion.div>
            </div>

            <UnmeasuredDiagnostics scoreDetails={scoreDetails} hideSecurity={showSecurityRing} />
          </div>

          {healthStatus === "insufficient_data" && healthDetails?.reason && (
            <div
              style={{
                padding: "10px 14px",
                borderRadius: "var(--radius-md)",
                background: "rgba(255,255,255,0.03)",
                border: "1px solid rgba(255,255,255,0.08)",
                fontSize: 12,
                color: "var(--text-secondary)",
                marginBottom: 20,
              }}
            >
              {healthDetails.reason}
            </div>
          )}

          {/* Code metric bars */}
          <div className="grid-2" style={{ gap: "14px 32px" }}>
            {[
              { label: "Test Coverage", value: codeMetrics.testCoverage, max: 100, suffix: "%", goodHigh: true },
              { label: "Code Duplication", value: codeMetrics.duplication, max: 20, suffix: "%", goodHigh: false },
              { label: "Complexity", value: codeMetrics.complexity, max: 15, suffix: " / 15", goodHigh: false },
              { label: "Lint Errors", value: codeMetrics.lintErrors, max: 50, suffix: "", goodHigh: false },
            ].map((m) => {
              const hasValue = isFiniteNumber(m.value);
              const pct = hasValue ? Math.min((m.value / m.max) * 100, 100) : 0;
              const barColor = !hasValue
                ? "transparent"
                : m.goodHigh
                  ? getScoreColor(pct)
                  : pct < 30
                    ? "var(--neon-green)"
                    : pct < 60
                      ? "var(--neon-orange)"
                      : "var(--neon-red)";
              return (
                <div key={m.label}>
                  <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                    <span style={{ fontSize: 12, color: "var(--text-secondary)", fontWeight: 500 }}>
                      {m.label}
                    </span>
                    <span
                      style={{
                        fontSize: 12,
                        color: hasValue ? "var(--text-primary)" : "var(--text-muted)",
                        fontFamily: hasValue ? "var(--font-mono)" : "inherit",
                        fontWeight: hasValue ? 600 : 500,
                      }}
                    >
                      {hasValue ? `${m.value}${m.suffix}` : "Not measured yet"}
                    </span>
                  </div>
                  <div className="progress-track">
                    <motion.div
                      className="progress-fill"
                      style={{ background: barColor, width: 0 }}
                      animate={{ width: `${pct}%` }}
                      transition={{ delay: 0.7, duration: 1.2, ease: "easeOut" }}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          {/* Code stats footer */}
          <div
            style={{
              display: "flex",
              gap: 24,
              marginTop: 20,
              paddingTop: 16,
              borderTop: "1px solid rgba(255,255,255,0.05)",
              flexWrap: "wrap",
            }}
          >
            {[
              { label: isTreeTruncated ? "Total Files (Truncated)" : "Total Files", value: totalFilesDisplay, muted: totalFilesDisplay === "Unavailable" },
              { label: "Est. Lines", value: codeMetrics.totalLines ?? "Unavailable", muted: !codeMetrics.totalLines },
              { label: "Tech Debt", value: codeMetrics.techDebt ?? "Not measured yet", muted: !codeMetrics.techDebt },
              { label: "Avg File", value: codeMetrics.avgFileSize ?? "Not measured yet", muted: !codeMetrics.avgFileSize },
            ].map((s) => (
              <div key={s.label}>
                <div
                  style={{
                    fontFamily: "var(--font-head)",
                    fontSize: s.muted ? 13 : 17,
                    fontWeight: s.muted ? 600 : 700,
                    color: s.muted ? "var(--text-muted)" : "var(--text-primary)",
                    lineHeight: "22px",
                  }}
                >
                  {s.value}
                </div>
                <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>{s.label}</div>
              </div>
            ))}
          </div>
        </motion.div>
      </div>

      {/* Collapsible Factor Breakdown */}
      <div className="glass-card" style={{ overflow: "hidden", minWidth: 0 }}>
        <button
          type="button"
          aria-expanded={showBreakdown}
          aria-controls={breakdownId}
          onClick={() => setShowBreakdown((prev) => !prev)}
          style={{
            width: "100%",
            background: "transparent",
            border: "none",
            padding: "16px 20px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            cursor: "pointer",
            color: "var(--text-primary)",
            textAlign: "left",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", minWidth: 0 }}>
            <Info size={16} color="var(--gold)" aria-hidden="true" />
            <span style={{ fontFamily: "var(--font-head)", fontSize: 14, fontWeight: 700 }}>
              How this is calculated
            </span>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {healthSummary} · {riskSummary}
              {securitySummary ? ` · ${securitySummary}` : ""} · {scoringVersion}
            </span>
          </div>

          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: 12,
              fontWeight: 600,
              color: showBreakdown ? "var(--gold)" : "var(--purple-light)",
            }}
          >
            {showBreakdown ? "Hide breakdown" : "Show breakdown"}
            {showBreakdown ? (
              <ChevronUp size={15} aria-hidden="true" />
            ) : (
              <ChevronDown size={15} aria-hidden="true" />
            )}
          </div>
        </button>

        <AnimatePresence initial={false}>
          {showBreakdown && (
            <motion.div
              key="score-breakdown"
              id={breakdownId}
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.25 }}
              style={{ overflow: "hidden" }}
            >
              <div
                style={{
                  padding: "18px 20px 20px",
                  borderTop: "1px solid rgba(255,255,255,0.06)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 18,
                  minWidth: 0,
                }}
              >
                {isAnyPartial && (
                  <div
                    style={{
                      padding: "10px 14px",
                      borderRadius: "var(--radius-md)",
                      background: "rgba(201,139,43,0.08)",
                      border: "1px solid rgba(201,139,43,0.25)",
                      fontSize: 12,
                      color: "var(--text-secondary)",
                      lineHeight: 1.5,
                    }}
                  >
                    <strong style={{ color: "var(--neon-orange)" }}>Partial signals:</strong>{" "}
                    Unavailable GitHub signals are excluded from the denominator rather than counted as zero
                    (score = round(earned / available weight × 100)).
                  </div>
                )}

                {healthDetails?.optionalRequested === false && (
                  <div
                    style={{
                      padding: "10px 14px",
                      borderRadius: "var(--radius-md)",
                      background: "var(--purple-bg)",
                      border: "1px solid var(--purple-border)",
                      fontSize: 12,
                      color: "var(--text-secondary)",
                      lineHeight: 1.5,
                    }}
                  >
                    <strong style={{ color: "var(--purple-soft)" }}>Current coverage:</strong>{" "}
                    Health is evaluated on {healthDetails.availableWeight}/{healthDetails.eligibleMaxWeight} core weights (of {healthDetails.maxWeight} max). Optional M1.3 metrics are excluded until requested.
                  </div>
                )}

                <div className="grid-2" style={{ gap: 24 }}>
                  <FactorColumn
                    title="Health Score Factors"
                    polarityNote="Higher points = healthier repository"
                    details={healthDetails}
                    score={safeData.healthScore}
                    isRisk={false}
                  />
                  <FactorColumn
                    title="Risk Score Factors"
                    polarityNote="Lower risk points = safer repository"
                    details={riskDetails}
                    score={safeData.riskScore}
                    isRisk={true}
                  />
                </div>

                {Array.isArray(securityDetails?.factors) && securityDetails.factors.length > 0 && (
                  <FactorColumn
                    title="Security Score Factors"
                    polarityNote="Higher points = stronger dependency & OpenSSF security posture"
                    details={securityDetails}
                    score={safeData.securityScore}
                    isRisk={false}
                  />
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
