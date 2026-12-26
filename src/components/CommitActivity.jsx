import { motion } from "framer-motion";
import { BarChart2, RefreshCw } from "lucide-react";
import { useRateLimitStatus } from "../hooks/useRateLimitStatus";

export default function CommitActivity({
  commitActivity,
  commitActivityStatus = "unavailable",
  commitActivityDetail = null,
  commitActivitySkipReason = null,
  onRetry,
  retrying = false,
  retryMessage = null,
  retryError = null,
}) {
  const { rateLimit, isRateLimitedNow } = useRateLimitStatus();
  const safeActivity = Array.isArray(commitActivity) ? commitActivity : [];

  if (safeActivity.length === 0) {
    const isComputing = commitActivityDetail === "computing_202";
    const isBudgetSkipped = commitActivitySkipReason === "budget_exhausted";
    const isQuotaSkipped = commitActivitySkipReason === "rate_limit_exhausted";
    const isMeasuredEmpty = commitActivityStatus === "available";
    const badgeText = isComputing
      ? "Computing (202)"
      : isQuotaSkipped
        ? "Quota Exhausted"
        : isBudgetSkipped
          ? "Budget Skipped"
          : isMeasuredEmpty
            ? "0 commits"
            : "Unavailable";
    const titleText = isComputing
      ? "Commit stats are still computing"
      : isQuotaSkipped
        ? "Commit stats skipped (rate limit exhausted)"
        : isBudgetSkipped
          ? "Commit stats skipped by scan budget"
          : isMeasuredEmpty
            ? "No recent commit activity"
            : "Commit activity unavailable";
    const descText = isComputing
      ? "GitHub returned HTTP 202 while compiling 12-week commit statistics. Retry once to check if results are ready."
      : isQuotaSkipped
        ? "GitHub API rate limit reached 0 remaining calls before this endpoint ran. Wait for reset or add a Personal Access Token."
        : isBudgetSkipped
          ? "Skipped to protect the per-scan GitHub API request budget. Retry manually once if needed (1 API call)."
          : isMeasuredEmpty
            ? "GitHub reported 0 commits over the last 12 weeks. No estimated bars are shown."
            : "GitHub's commit stats API did not return usable data. No estimated bars are shown.";

    const showRetry = (isComputing || isBudgetSkipped || isQuotaSkipped) && typeof onRetry === "function";
    const resetLabel =
      isRateLimitedNow &&
      typeof rateLimit?.resetAtMs === "number" &&
      Number.isFinite(rateLimit.resetAtMs)
        ? `Quota exhausted (0 left) · resets ${new Date(rateLimit.resetAtMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
        : isRateLimitedNow
          ? "Quota exhausted (0 remaining). Wait for reset or add a PAT."
          : null;

    return (
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5, delay: 0.25 }}
        className="glass-card"
        style={{ padding: "28px", marginBottom: 24, display: "flex", flexDirection: "column", minHeight: 220 }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 24, flexWrap: "wrap" }}>
          <div style={{ width: 32, height: 32, borderRadius: 8, background: "rgba(255,255,255,0.05)", display: "flex", alignItems: "center", justifyContent: "center" }}>
            <BarChart2 size={16} color={isComputing || isBudgetSkipped || isQuotaSkipped ? "var(--neon-orange)" : "var(--text-muted)"} />
          </div>
          <h3 style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700 }}>Commit Activity</h3>
          <span
            className="badge"
            style={{
              marginLeft: "auto",
              background: isComputing || isBudgetSkipped || isQuotaSkipped ? "rgba(201,139,43,0.12)" : "rgba(255,255,255,0.05)",
              color: isComputing || isBudgetSkipped || isQuotaSkipped ? "var(--neon-orange)" : "var(--text-muted)",
              border: `1px solid ${isComputing || isBudgetSkipped || isQuotaSkipped ? "rgba(201,139,43,0.28)" : "rgba(255,255,255,0.1)"}`,
            }}
          >
            {badgeText}
          </span>
        </div>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", textAlign: "center", padding: "18px 12px" }}>
          <BarChart2 size={36} color={isComputing || isBudgetSkipped || isQuotaSkipped ? "var(--neon-orange)" : "var(--text-muted)"} style={{ marginBottom: 12, opacity: 0.75 }} />
          <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-primary)", marginBottom: 6 }}>
            {titleText}
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted)", lineHeight: 1.55, maxWidth: 360 }}>
            {descText}
          </div>
          {showRetry && (
            <button
              type="button"
              className="btn-ghost"
              onClick={onRetry}
              disabled={retrying || isRateLimitedNow}
              style={{
                marginTop: 14,
                fontSize: 12.5,
                padding: "8px 14px",
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                opacity: retrying || isRateLimitedNow ? 0.6 : 1,
                cursor: retrying || isRateLimitedNow ? "not-allowed" : "pointer",
              }}
            >
              <RefreshCw size={13} />
              {retrying ? "Retrying..." : "Retry Commit Stats"}
            </button>
          )}
          {resetLabel && !retryError && (
            <div style={{ fontSize: 12, color: "var(--status-danger)", marginTop: 10 }}>
              {resetLabel}
            </div>
          )}
          {retryMessage && (
            <div style={{ fontSize: 12, color: "var(--neon-orange)", marginTop: 10 }}>
              {retryMessage}
            </div>
          )}
          {retryError && (
            <div style={{ fontSize: 12, color: "var(--neon-red)", marginTop: 10 }}>
              {retryError}
            </div>
          )}
        </div>
      </motion.div>
    );
  }

  const maxCommits = Math.max(...safeActivity.map(d => d.commits), 1);
  const total = safeActivity.reduce((a, b) => a + b.commits, 0);
  const avg   = Math.round(total / safeActivity.length);
  const peak  = maxCommits;

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5, delay: 0.25 }}
      className="glass-card"
      style={{ padding: "28px", marginBottom: 24 }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 24 }}>
        <div style={{ width: 32, height: 32, borderRadius: 8, background: "var(--purple-bg)", border: "1px solid var(--purple-border)", display: "flex", alignItems: "center", justifyContent: "center" }}>
          <BarChart2 size={16} color="var(--purple-light)" />
        </div>
        <h3 style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700 }}>Commit Activity</h3>
        <span style={{ marginLeft: "auto", fontSize: 11, color: "var(--text-muted)", fontWeight: 500 }}>Last 12 weeks</span>
      </div>

      {/* Bar chart */}
      <div style={{ display: "flex", alignItems: "flex-end", gap: 6, height: 110, padding: "0 2px" }}>
        {safeActivity.map((week, i) => {
          const heightPct = maxCommits > 0 ? (week.commits / maxCommits) * 100 : 0;
          const isLatest  = i === safeActivity.length - 1;

          return (
            <div key={week.week} style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 6, height: "100%", justifyContent: "flex-end" }}
              title={`${week.week}: ${week.commits} commits`}
            >
              <motion.div
                initial={{ height: 0 }}
                animate={{ height: `${heightPct}%` }}
                transition={{ delay: i * 0.04 + 0.3, duration: 0.7, ease: "easeOut" }}
                style={{
                  width: "100%",
                  borderRadius: "4px 4px 2px 2px",
                  background: isLatest
                    ? "linear-gradient(180deg, #FFD43B 0%, #D9AD1C 100%)"
                    : week.commits > avg * 1.3
                    ? "linear-gradient(180deg, rgba(169,150,196,0.85) 0%, rgba(142,122,168,0.55) 100%)"
                    : "linear-gradient(180deg, rgba(142,122,168,0.42) 0%, rgba(142,122,168,0.18) 100%)",
                  boxShadow: isLatest ? "0 8px 16px rgba(255,212,59,0.22)" : "none",
                  minHeight: week.commits > 0 ? 4 : 2,
                  cursor: "default",
                  transition: "filter 0.2s",
                }}
              />
              <span style={{ fontSize: 8, color: "var(--text-muted)", letterSpacing: "0.02em", fontWeight: 500 }}>
                {week.week}
              </span>
            </div>
          );
        })}
      </div>

      {/* Summary stats */}
      <div style={{ display: "flex", gap: 24, marginTop: 18, paddingTop: 14, borderTop: "1px solid rgba(255,255,255,0.06)" }}>
        {[
          { label: "Avg / week", value: avg },
          { label: "Peak",       value: peak },
          { label: "Total",      value: total },
        ].map(s => (
          <div key={s.label}>
            <div style={{ fontFamily: "var(--font-head)", fontSize: 20, fontWeight: 800, color: s.label === "Peak" ? "var(--gold)" : "var(--purple-light)" }}>{s.value}</div>
            <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>{s.label}</div>
          </div>
        ))}
      </div>
    </motion.div>
  );
}
