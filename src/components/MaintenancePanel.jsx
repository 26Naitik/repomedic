import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import {
  Activity,
  Users,
  Clock,
  AlertCircle,
  GitPullRequest,
  Tag,
  HeartHandshake,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { getLatestRateLimit, subscribeRateLimit } from "../services/githubApi";

function formatDurationHours(hours) {
  if (typeof hours !== "number" || !Number.isFinite(hours)) return "—";
  if (hours < 1) return `${Math.round(hours * 60)}m`;
  if (hours < 48) return `${hours}h`;
  return `${Math.round((hours / 24) * 10) / 10}d`;
}

function formatDays(days) {
  if (typeof days !== "number" || !Number.isFinite(days)) return "—";
  return `${days}d`;
}

function explainReason(reason) {
  switch (reason) {
    case "contributors_unavailable":
      return "Contributor list unavailable from GitHub API.";
    case "truncated_over_100":
      return "Repository has >100 contributors; top-100 list lacks complete lifetime denominator.";
    case "no_contributions":
      return "No valid positive contribution counts were returned.";
    case "commits_unavailable":
      return "Recent commit sample unavailable from GitHub API.";
    case "no_commits":
      return "No commits available in default branch sample.";
    case "requires_per_item_comment_fetches":
      return "Requires per-item comment/review fetches (updated_at is never substituted).";
    case "all_sampled_items_were_prs":
      return "All sampled items in the oldest open issues page were Pull Requests.";
    case "no_open_issues":
      return "No valid open non-PR issues found in sampled page.";
    case "no_closed_issues":
      return "No valid closed non-PR issues found in recent sample.";
    case "no_closed_prs":
      return "No closed Pull Requests found in recent sample.";
    case "all_pr_records_invalid":
      return "Closed PR records lacked valid created_at/merged_at timestamps.";
    case "no_releases_published":
      return "No published non-draft releases detected (verified).";
    case "insufficient_releases_for_interval":
      return "Only 1 release published; interval requires at least 2 releases.";
    case "not_applicable_404":
      return "Community profile endpoint returned HTTP 404 (treated as unavailable, not 0%).";
    case "rate_limited":
      return "Stopped immediately due to GitHub rate-limit exhaustion (403/429).";
    case "auth_error":
      return "GitHub authentication failed or token lacks permission.";
    case "budget_exhausted":
      return "Dedicated 5-request maintenance budget was exhausted before this endpoint ran.";
    case "malformed_profile_payload":
      return "GitHub returned an unexpected community profile format.";
    case "skipped_private_repo":
      return "Maintenance deep fetch skipped for private repository.";
    default:
      return reason ? String(reason).replace(/_/g, " ") : "Unavailable";
  }
}

function EvidenceBadge({ label, tone = "neutral" }) {
  const styles = {
    verified: {
      background: "rgba(82,196,138,0.12)",
      color: "var(--status-success)",
      border: "1px solid rgba(82,196,138,0.3)",
    },
    sampled: {
      background: "var(--purple-bg)",
      color: "var(--purple-soft)",
      border: "1px solid var(--purple-border)",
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

const CARD_STYLE = {
  background: "var(--bg-surface)",
  border: "1px solid var(--border)",
  borderRadius: "var(--radius-md)",
  padding: "16px",
  display: "flex",
  flexDirection: "column",
  gap: 10,
  minWidth: 0,
  overflowWrap: "anywhere",
};

export default function MaintenancePanel({ maintenanceMetrics = null, onFetchDetails = null }) {
  const [rateLimit, setRateLimit] = useState(() => getLatestRateLimit());

  useEffect(() => {
    return subscribeRateLimit((rl) => setRateLimit(rl));
  }, []);

  if (!maintenanceMetrics) return null;

  const {
    detailsStatus = "not_requested",
    detailsError = null,
    budget = null,
    contributorConcentration = null,
    issueFirstResponseLatency = null,
    prFirstResponseLatency = null,
    issueCloseLatency = null,
    staleIssueRatio = null,
    pullRequestMetrics = null,
    releaseCadence = null,
    communityProfile = null,
  } = maintenanceMetrics;

  const lifetime = contributorConcentration?.lifetime;
  const recentSample = contributorConcentration?.recentSample;

  const isLoading = detailsStatus === "loading";
  const isRequested = detailsStatus !== "not_requested";
  const isPartial = detailsStatus === "partial";
  const isFailed = detailsStatus === "failed";
  const isRateLimitedNow =
    typeof rateLimit?.remaining === "number" && rateLimit.remaining === 0;

  const canFetch =
    typeof onFetchDetails === "function" &&
    !isLoading &&
    !isRateLimitedNow &&
    detailsStatus !== "completed";

  const buttonLabel = isLoading
    ? "Fetching Maintenance Metrics…"
    : isPartial || isFailed
      ? "Retry Maintenance Metrics"
      : "Fetch Maintenance Metrics";

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.45, delay: 0.15 }}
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
            <Activity size={16} color="var(--purple-soft)" />
          </div>
          <div style={{ minWidth: 0 }}>
            <h3 style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700, margin: 0 }}>
              Maintenance & Contributor Health
            </h3>
            <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
              Zero-extra-cost concentration & explicit on-demand sampling (max 5 requests)
            </p>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          {typeof rateLimit?.remaining === "number" && (
            <span style={{ fontSize: 12, color: isRateLimitedNow ? "var(--status-danger)" : "var(--text-muted)" }}>
              GitHub quota: {rateLimit.remaining}/{rateLimit.limit} left
            </span>
          )}

          {typeof onFetchDetails === "function" && detailsStatus !== "completed" && (
            <button
              type="button"
              onClick={onFetchDetails}
              disabled={!canFetch}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 7,
                padding: "8px 14px",
                borderRadius: "var(--radius-sm)",
                border: canFetch ? "1px solid var(--gold-border)" : "1px solid var(--border)",
                background: canFetch ? "var(--gold)" : "var(--bg-elevated)",
                color: canFetch ? "var(--gold-ink)" : "var(--text-muted)",
                fontFamily: "var(--font-sans)",
                fontSize: 13,
                fontWeight: 600,
                cursor: canFetch ? "pointer" : "not-allowed",
                opacity: isLoading ? 0.85 : 1,
              }}
            >
              {isLoading ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <RefreshCw size={14} />
              )}
              {buttonLabel}
            </button>
          )}

          {detailsStatus === "completed" && (
            <EvidenceBadge label="Deep metrics fetched" tone="verified" />
          )}
          {isPartial && <EvidenceBadge label="Partial maintenance fetch" tone="warning" />}
          {isFailed && <EvidenceBadge label="Maintenance fetch failed" tone="danger" />}
        </div>
      </div>

      {/* Budget / Error strip */}
      {(detailsError || budget) && (
        <div
          style={{
            marginBottom: 16,
            padding: "10px 14px",
            borderRadius: "var(--radius-sm)",
            background: detailsError ? "rgba(229,107,111,0.08)" : "var(--bg-elevated)",
            border: detailsError
              ? "1px solid rgba(229,107,111,0.25)"
              : "1px solid var(--border)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 10,
            flexWrap: "wrap",
            fontSize: 12,
            color: detailsError ? "var(--status-danger)" : "var(--text-secondary)",
          }}
        >
          <span>{detailsError || "Dedicated on-demand maintenance budget completed."}</span>
          {budget && (
            <span style={{ color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
              Budget {budget.used}/{budget.limit} calls · 304 cache hits: {budget.cacheHits304 ?? 0}
              {budget.quotaExhausted ? " · halted: rate_limit_exhausted" : ""}
            </span>
          )}
        </div>
      )}

      {/* Always-available section: Contributor Concentration + First-Response Disclosed Unavailable */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(260px, 100%), 1fr))",
          gap: 14,
          marginBottom: 16,
        }}
      >
        {/* Lifetime Contributor Concentration */}
        <div style={CARD_STYLE}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
              <Users size={15} color="var(--gold)" />
              Lifetime Contributors
            </span>
            <EvidenceBadge
              label={lifetime?.status === "available" ? "VERIFIED" : "Unavailable"}
              tone={lifetime?.status === "available" ? "verified" : "neutral"}
            />
          </div>
          {lifetime?.status === "available" ? (
            <>
              <div style={{ display: "flex", gap: 18, flexWrap: "wrap" }}>
                <div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)" }}>Bus factor (50%)</div>
                  <div style={{ fontSize: 20, fontWeight: 700, fontFamily: "var(--font-head)", color: "var(--gold)" }}>
                    {lifetime.busFactor50}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)" }}>Top 1 share</div>
                  <div style={{ fontSize: 20, fontWeight: 700, fontFamily: "var(--font-head)" }}>
                    {lifetime.top1SharePct}%
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)" }}>Top 3 share</div>
                  <div style={{ fontSize: 20, fontWeight: 700, fontFamily: "var(--font-head)" }}>
                    {lifetime.top3SharePct}%
                  </div>
                </div>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Across {lifetime.contributorCount} contributors ({lifetime.totalContributions} contributions)
              </div>
            </>
          ) : (
            <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
              {explainReason(lifetime?.reason || "contributors_unavailable")}
            </p>
          )}
        </div>

        {/* Recent 100 Commits Concentration */}
        <div style={CARD_STYLE}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
              <Users size={15} color="var(--purple-soft)" />
              Recent Commit Sample
            </span>
            <EvidenceBadge
              label={recentSample?.status === "available" ? `Sampled: ${recentSample.sampleSize} commits` : "Unavailable"}
              tone={recentSample?.status === "available" ? "sampled" : "neutral"}
            />
          </div>
          {recentSample?.status === "available" ? (
            <>
              <div style={{ display: "flex", gap: 18, flexWrap: "wrap" }}>
                <div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)" }}>Bus factor (50%)</div>
                  <div style={{ fontSize: 20, fontWeight: 700, fontFamily: "var(--font-head)", color: "var(--purple-soft)" }}>
                    {recentSample.busFactor50}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)" }}>Top 1 share</div>
                  <div style={{ fontSize: 20, fontWeight: 700, fontFamily: "var(--font-head)" }}>
                    {recentSample.top1SharePct}%
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 11, color: "var(--text-muted)" }}>Unique authors</div>
                  <div style={{ fontSize: 20, fontWeight: 700, fontFamily: "var(--font-head)" }}>
                    {recentSample.uniqueAuthors}
                  </div>
                </div>
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Top 3 share: {recentSample.top3SharePct}% across latest {recentSample.sampleSize} commits
              </div>
            </>
          ) : (
            <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
              {explainReason(recentSample?.reason || "commits_unavailable")}
            </p>
          )}
        </div>

        {/* First-Response Latency — explicitly unavailable by design */}
        <div style={CARD_STYLE}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
              <Clock size={15} color="var(--text-muted)" />
              Issue & PR First Response
            </span>
            <EvidenceBadge label="Unavailable" tone="neutral" />
          </div>
          <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
            Issue ({issueFirstResponseLatency?.status || "unavailable"}) &amp; PR (
            {prFirstResponseLatency?.status || "unavailable"}):{" "}
            {explainReason(
              issueFirstResponseLatency?.reason || "requires_per_item_comment_fetches"
            )}
          </p>
        </div>
      </div>

      {/* On-demand section */}
      {!isRequested && !isLoading && (
        <div
          style={{
            padding: "14px 16px",
            borderRadius: "var(--radius-md)",
            background: "rgba(255,255,255,0.02)",
            border: "1px dashed var(--border)",
            fontSize: 13,
            color: "var(--text-secondary)",
          }}
        >
          Click <strong>Fetch Maintenance Metrics</strong> to run up to 5 targeted GitHub requests for
          issue close latency, oldest-50 stale issue sampling, closed PR merge rate, release cadence, and
          GitHub community profile.
        </div>
      )}

      {(isRequested || isLoading) && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(240px, 100%), 1fr))",
            gap: 14,
          }}
        >
          {/* Issue Close Latency */}
          <div style={CARD_STYLE}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
                <Clock size={15} color="var(--purple-soft)" />
                Issue Close Latency
              </span>
              <EvidenceBadge
                label={
                  issueCloseLatency?.status === "available" || issueCloseLatency?.status === "partial"
                    ? `Sampled (${issueCloseLatency.sampleSize})`
                    : isLoading
                      ? "Loading"
                      : "Unavailable"
                }
                tone={
                  issueCloseLatency?.status === "partial"
                    ? "warning"
                    : issueCloseLatency?.status === "available"
                      ? "sampled"
                      : "neutral"
                }
              />
            </div>
            {typeof issueCloseLatency?.medianHours === "number" ? (
              <>
                <div style={{ fontSize: 22, fontWeight: 700, fontFamily: "var(--font-head)", color: "var(--text-primary)" }}>
                  {formatDurationHours(issueCloseLatency.medianHours)}{" "}
                  <span style={{ fontSize: 12, fontWeight: 500, color: "var(--text-muted)" }}>median</span>
                </div>
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {issueCloseLatency.sampleSize} closed issues ({issueCloseLatency.rawItemsInspected} inspected
                  {issueCloseLatency.prItemsExcluded > 0 ? `, ${issueCloseLatency.prItemsExcluded} PRs excluded` : ""})
                </div>
              </>
            ) : (
              <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
                {isLoading ? "Fetching closed issues…" : explainReason(issueCloseLatency?.reason)}
              </p>
            )}
          </div>

          {/* Stale Issue Ratio (>90d) — Strictly Sampled Disclosure */}
          <div style={CARD_STYLE}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
                <AlertCircle size={15} color="var(--gold)" />
                Stale Issues (&gt;90d)
              </span>
              <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                {staleIssueRatio?.reason === "zero_open_issues_confirmed" ? (
                  <EvidenceBadge label="VERIFIED" tone="verified" />
                ) : staleIssueRatio?.status === "available" || staleIssueRatio?.status === "partial" ? (
                  <EvidenceBadge label="Sampled: oldest 50 open issues" tone="sampled" />
                ) : (
                  <EvidenceBadge label={isLoading ? "Loading" : "Unavailable"} tone="neutral" />
                )}
                {staleIssueRatio?.isLimitedEvidence && (
                  <EvidenceBadge label="Limited evidence" tone="warning" />
                )}
              </div>
            </div>
            {typeof staleIssueRatio?.staleRatioPct === "number" ? (
              <>
                <div style={{ fontSize: 22, fontWeight: 700, fontFamily: "var(--font-head)", color: "var(--gold)" }}>
                  {staleIssueRatio.staleRatioPct}%
                </div>
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {staleIssueRatio.reason === "zero_open_issues_confirmed"
                    ? "0 open issues confirmed"
                    : `${staleIssueRatio.staleCount} stale of ${staleIssueRatio.sampleSize} non-PR issues (${staleIssueRatio.rawItemsInspected} inspected, ${staleIssueRatio.prItemsExcluded} PRs excluded). Sample only — not repo-wide.`}
                </div>
              </>
            ) : (
              <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
                {isLoading ? "Sampling oldest 50 open issues…" : explainReason(staleIssueRatio?.reason)}
              </p>
            )}
          </div>

          {/* Pull Request Merge Rate & Latency */}
          <div style={CARD_STYLE}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
                <GitPullRequest size={15} color="var(--status-success)" />
                Closed PR Merge Rate
              </span>
              <EvidenceBadge
                label={
                  pullRequestMetrics?.status === "available" || pullRequestMetrics?.status === "partial"
                    ? `Sampled (${pullRequestMetrics.sampleSize})`
                    : isLoading
                      ? "Loading"
                      : "Unavailable"
                }
                tone={
                  pullRequestMetrics?.status === "partial"
                    ? "warning"
                    : pullRequestMetrics?.status === "available"
                      ? "sampled"
                      : "neutral"
                }
              />
            </div>
            {typeof pullRequestMetrics?.mergeRatePct === "number" ? (
              <>
                <div style={{ display: "flex", gap: 16, alignItems: "baseline", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 22, fontWeight: 700, fontFamily: "var(--font-head)" }}>
                    {pullRequestMetrics.mergeRatePct}%
                  </span>
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    median merge {formatDurationHours(pullRequestMetrics.medianMergeLatencyHours)}
                  </span>
                </div>
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {pullRequestMetrics.mergedCount} merged / {pullRequestMetrics.sampleSize} valid closed PRs
                  {pullRequestMetrics.excludedCount > 0
                    ? ` (${pullRequestMetrics.excludedCount} excluded: invalid timestamps)`
                    : ""}
                </div>
              </>
            ) : (
              <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
                {isLoading ? "Fetching closed pull requests…" : explainReason(pullRequestMetrics?.reason)}
              </p>
            )}
          </div>

          {/* Release Cadence */}
          <div style={CARD_STYLE}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
                <Tag size={15} color="var(--purple-soft)" />
                Release Cadence
              </span>
              <EvidenceBadge
                label={
                  releaseCadence?.evidenceLevel === "VERIFIED"
                    ? "VERIFIED"
                    : releaseCadence?.status === "available" || releaseCadence?.status === "partial"
                      ? `Sampled (${releaseCadence.releaseCount})`
                      : isLoading
                        ? "Loading"
                        : "Unavailable"
                }
                tone={
                  releaseCadence?.evidenceLevel === "VERIFIED"
                    ? "verified"
                    : releaseCadence?.status === "partial"
                      ? "warning"
                      : releaseCadence?.status === "available"
                        ? "sampled"
                        : "neutral"
                }
              />
            </div>
            {releaseCadence?.status === "available" || releaseCadence?.status === "partial" ? (
              releaseCadence.releaseCount === 0 ? (
                <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
                  {explainReason(releaseCadence.reason || "no_releases_published")}
                </p>
              ) : (
                <>
                  <div style={{ display: "flex", gap: 16, alignItems: "baseline", flexWrap: "wrap" }}>
                    <span style={{ fontSize: 22, fontWeight: 700, fontFamily: "var(--font-head)" }}>
                      {releaseCadence.medianCadenceDays !== null
                        ? formatDays(releaseCadence.medianCadenceDays)
                        : "1 release"}
                    </span>
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      latest {releaseCadence.latestReleaseTag || "tag"} ({formatDays(releaseCadence.daysSinceLastRelease)} ago)
                    </span>
                  </div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    {releaseCadence.releaseCount} non-draft releases
                    {releaseCadence.includesPrereleases ? " (includes pre-releases)" : ""}
                  </div>
                </>
              )
            ) : (
              <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
                {isLoading ? "Fetching releases…" : explainReason(releaseCadence?.reason)}
              </p>
            )}
          </div>

          {/* Community Profile */}
          <div style={CARD_STYLE}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
                <HeartHandshake size={15} color="var(--status-success)" />
                Community Profile
              </span>
              <EvidenceBadge
                label={
                  communityProfile?.status === "available"
                    ? "VERIFIED"
                    : isLoading
                      ? "Loading"
                      : "Unavailable"
                }
                tone={communityProfile?.status === "available" ? "verified" : "neutral"}
              />
            </div>
            {communityProfile?.status === "available" ? (
              <>
                <div style={{ fontSize: 22, fontWeight: 700, fontFamily: "var(--font-head)", color: "var(--status-success)" }}>
                  {communityProfile.healthPercentage}%
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {[
                    ["README", communityProfile.files?.readme],
                    ["License", communityProfile.files?.license],
                    ["Contributing", communityProfile.files?.contributing],
                    ["CoC", communityProfile.files?.codeOfConduct],
                    ["Issue Tpl", communityProfile.files?.issueTemplate],
                    ["PR Tpl", communityProfile.files?.pullRequestTemplate],
                  ].map(([name, present]) => (
                    <span
                      key={name}
                      style={{
                        fontSize: 11,
                        padding: "2px 7px",
                        borderRadius: 6,
                        background: present ? "rgba(82,196,138,0.1)" : "rgba(255,255,255,0.03)",
                        color: present ? "var(--status-success)" : "var(--text-muted)",
                        border: present ? "1px solid rgba(82,196,138,0.25)" : "1px solid var(--border)",
                      }}
                    >
                      {present ? "✓" : "–"} {name}
                    </span>
                  ))}
                </div>
              </>
            ) : (
              <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>
                {isLoading ? "Fetching GitHub community profile…" : explainReason(communityProfile?.reason)}
              </p>
            )}
          </div>
        </div>
      )}
    </motion.div>
  );
}
