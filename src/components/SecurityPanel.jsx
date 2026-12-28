import { useState } from "react";
import { motion } from "framer-motion";
import {
  Shield,
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  RefreshCw,
  GitPullRequest,
} from "lucide-react";

const SEVERITY_MAP = {
  CRITICAL: { color: "#E56B6F", bg: "rgba(229,107,111,0.12)", border: "rgba(229,107,111,0.28)", label: "Critical" },
  HIGH:     { color: "#E56B6F", bg: "rgba(229,107,111,0.1)",  border: "rgba(229,107,111,0.22)", label: "High"     },
  MEDIUM:   { color: "#F0A842", bg: "rgba(240,168,66,0.1)",   border: "rgba(240,168,66,0.24)",  label: "Medium"   },
  LOW:      { color: "#FFD43B", bg: "rgba(255,212,59,0.09)",  border: "rgba(255,212,59,0.22)",  label: "Low"      },
  UNKNOWN:  { color: "var(--text-muted)", bg: "rgba(255,255,255,0.05)", border: "rgba(255,255,255,0.12)", label: "Unknown" },
};

const INITIAL_VISIBLE_ADVISORIES = 10;

function safeAdvisoryHref(vuln) {
  const candidate = vuln?.advisoryUrl;
  if (typeof candidate === "string") {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.href;
      }
    } catch {
      // Fallback below
    }
  }
  if (typeof vuln?.id === "string" && vuln.id.trim()) {
    return `https://osv.dev/vulnerability/${encodeURIComponent(vuln.id.trim())}`;
  }
  return null;
}

function getEffectiveStatus(scanStatus, vulnerabilityScan) {
  const raw = vulnerabilityScan?.status || scanStatus || "not_scanned";
  if (raw === "scanned") return "completed";
  return raw;
}

export default function SecurityPanel({
  vulnerabilities = [],
  scanStatus = "not_scanned",
  vulnerabilityScan = null,
  dependencyInventory = null,
  onRetryScan = null,
  canSuggestFixes = false,
  fixByEvidenceId = {},
  onSuggestDependencyFix = null,
}) {
  const [showAll, setShowAll] = useState(false);

  const safeVulns = Array.isArray(vulnerabilities) ? vulnerabilities : [];
  const status = getEffectiveStatus(scanStatus, vulnerabilityScan);
  const reason = vulnerabilityScan?.reason || null;
  const queriedPackages = vulnerabilityScan?.queriedPackages ?? 0;
  const unpinnedPackages =
    vulnerabilityScan?.unpinnedPackages ?? dependencyInventory?.summary?.totalUnpinned ?? 0;
  const manifestOnlyCount = dependencyInventory?.manifestOnlyFiles?.length ?? 0;
  const deferredCount = dependencyInventory?.deferredLockfiles?.length ?? 0;

  const isScanning = status === "scanning";
  const isFailed = status === "failed";
  const isPartial = status === "partial";
  const isCompleted = status === "completed";
  const hasFindings = safeVulns.length > 0;
  const hasCriticalOrHigh =
    (isCompleted || isPartial) &&
    safeVulns.some((v) => v.severity === "CRITICAL" || v.severity === "HIGH");

  const canRetry =
    typeof onRetryScan === "function" &&
    (isFailed ||
      (isPartial &&
        (reason === "partial_detail_failures" ||
          reason === "osv_request_failed" ||
          reason === "partial_pagination_capped")));

  const visibleVulns = showAll ? safeVulns : safeVulns.slice(0, INITIAL_VISIBLE_ADVISORIES);

  let headerIconBg = "var(--purple-bg)";
  let headerIconBorder = "1px solid var(--purple-border)";
  let headerIconColor = "var(--purple-light)";
  if (isFailed) {
    headerIconBg = "rgba(229,107,111,0.12)";
    headerIconBorder = "1px solid rgba(229,107,111,0.24)";
    headerIconColor = "var(--neon-red)";
  } else if (isPartial) {
    headerIconBg = "rgba(240,168,66,0.12)";
    headerIconBorder = "1px solid rgba(240,168,66,0.26)";
    headerIconColor = "var(--neon-orange)";
  } else if (isCompleted) {
    headerIconBg = hasCriticalOrHigh
      ? "rgba(229,107,111,0.12)"
      : hasFindings
        ? "rgba(240,168,66,0.12)"
        : "rgba(82,196,138,0.12)";
    headerIconBorder = "1px solid transparent";
    headerIconColor = hasCriticalOrHigh
      ? "var(--neon-red)"
      : hasFindings
        ? "var(--neon-orange)"
        : "var(--neon-green)";
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5, delay: 0.2 }}
      className="glass-card"
      style={{ padding: "28px", marginBottom: 24 }}
    >
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 20, flexWrap: "wrap" }}>
        <div
          style={{
            width: 32,
            height: 32,
            borderRadius: 8,
            background: headerIconBg,
            border: headerIconBorder,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Shield size={16} color={headerIconColor} />
        </div>
        <h3 style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700, margin: 0 }}>
          Dependency Vulnerabilities
        </h3>

        {status === "not_scanned" && (
          <span
            className="badge"
            style={{
              marginLeft: "auto",
              background: "rgba(255,255,255,0.05)",
              color: "var(--text-muted)",
              border: "1px solid rgba(255,255,255,0.1)",
            }}
          >
            Not scanned yet
          </span>
        )}
        {isScanning && (
          <span
            className="badge"
            style={{
              marginLeft: "auto",
              background: "var(--purple-bg)",
              color: "var(--purple-light)",
              border: "1px solid var(--purple-border)",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <Loader2 size={12} className="animate-spin" />
            Scanning OSV…
          </span>
        )}
        {isFailed && (
          <span className="badge badge-red" style={{ marginLeft: "auto" }}>
            Scan unavailable
          </span>
        )}
        {isPartial && (
          <span
            className="badge"
            style={{
              marginLeft: "auto",
              background: "rgba(240,168,66,0.12)",
              color: "var(--neon-orange)",
              border: "1px solid rgba(240,168,66,0.28)",
            }}
          >
            Partial scan · {safeVulns.length} advisor{safeVulns.length === 1 ? "y" : "ies"}
          </span>
        )}
        {isCompleted && (
          <span
            className={`badge ${hasCriticalOrHigh ? "badge-red" : hasFindings ? "badge-orange" : "badge-green"}`}
            style={{ marginLeft: "auto" }}
          >
            {safeVulns.length} {safeVulns.length === 1 ? "advisory" : "advisories"} found
          </span>
        )}
      </div>

      {/* Scanning state */}
      {isScanning && (
        <div style={{ textAlign: "center", padding: "36px 16px" }}>
          <Loader2
            size={40}
            color="var(--gold)"
            style={{ margin: "0 auto 12px", display: "block" }}
            className="animate-spin"
          />
          <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-primary)", marginBottom: 6 }}>
            Checking lockfile dependencies against OSV.dev…
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted)", lineHeight: 1.55, maxWidth: 420, margin: "0 auto" }}>
            {vulnerabilityScan?.message || "Querying exact pinned package versions in the background."}
          </div>
        </div>
      )}

      {/* Not scanned state */}
      {status === "not_scanned" && (
        <div style={{ textAlign: "center", padding: "32px 16px" }}>
          <Shield size={44} color="var(--text-muted)" style={{ margin: "0 auto 12px", display: "block", opacity: 0.7 }} />
          <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-primary)", marginBottom: 6 }}>
            Dependency Vulnerabilities — Not scanned yet
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted)", lineHeight: 1.55, maxWidth: 420, margin: "0 auto" }}>
            {reason && vulnerabilityScan?.message
              ? vulnerabilityScan.message
              : "Lockfiles and vulnerability advisories are not scanned in this version."}
          </div>
          {(unpinnedPackages > 0 || manifestOnlyCount > 0 || deferredCount > 0) && (
            <div style={{ fontSize: 12, color: "var(--text-secondary)", marginTop: 10 }}>
              {unpinnedPackages > 0 && `${unpinnedPackages} unpinned/non-registry entries skipped (version unknown). `}
              {manifestOnlyCount > 0 && `${manifestOnlyCount} manifest-only file(s) lack lockfiles. `}
              {deferredCount > 0 && `${deferredCount} deferred lockfile format(s) detected.`}
            </div>
          )}
        </div>
      )}

      {/* Failed state */}
      {isFailed && (
        <div
          style={{
            padding: "24px 18px",
            borderRadius: 12,
            background: "rgba(229,107,111,0.08)",
            border: "1px solid rgba(229,107,111,0.22)",
            textAlign: "center",
          }}
        >
          <AlertTriangle size={36} color="var(--neon-red)" style={{ margin: "0 auto 10px", display: "block" }} />
          <div style={{ fontSize: 15, fontWeight: 600, color: "var(--neon-red)", marginBottom: 6 }}>
            Vulnerability scan failed
          </div>
          <div style={{ fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.55, maxWidth: 420, margin: "0 auto" }}>
            {vulnerabilityScan?.message || "Could not query OSV.dev for known advisories."}
          </div>
          {canRetry && (
            <button
              type="button"
              className="btn-ghost"
              onClick={onRetryScan}
              style={{ marginTop: 14, fontSize: 12.5 }}
            >
              <RefreshCw size={13} />
              Retry OSV Scan
            </button>
          )}
        </div>
      )}

      {/* Partial disclosure banner */}
      {isPartial && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
            padding: "12px 14px",
            borderRadius: 10,
            background: "rgba(240,168,66,0.1)",
            border: "1px solid rgba(240,168,66,0.26)",
            marginBottom: 16,
            fontSize: 12.5,
            color: "var(--text-secondary)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flex: "1 1 240px" }}>
            <AlertTriangle size={15} color="var(--neon-orange)" style={{ flexShrink: 0 }} />
            <span>
              <strong style={{ color: "var(--neon-orange)" }}>Partial coverage:</strong>{" "}
              {vulnerabilityScan?.message || "Some lockfiles or OSV advisory details were unavailable."}
              {unpinnedPackages > 0 ? ` (${unpinnedPackages} unpinned dependencies skipped.)` : ""}
            </span>
          </div>
          {canRetry && (
            <button type="button" className="btn-ghost" onClick={onRetryScan} style={{ fontSize: 12, padding: "6px 12px" }}>
              <RefreshCw size={12} />
              Retry OSV Scan
            </button>
          )}
        </div>
      )}

      {/* Zero advisories: completed clean vs partial incomplete */}
      {isCompleted && !hasFindings && (
        <div style={{ textAlign: "center", padding: "32px 12px" }}>
          <CheckCircle2 size={46} color="var(--neon-green)" style={{ margin: "0 auto 12px", display: "block" }} />
          <div style={{ fontSize: 16, fontWeight: 600, color: "var(--neon-green)", marginBottom: 6 }}>
            0 known advisories in OSV for parsed lockfile
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted)", lineHeight: 1.55, maxWidth: 420, margin: "0 auto" }}>
            {queriedPackages > 0
              ? `Checked ${queriedPackages} exact dependency version${queriedPackages === 1 ? "" : "s"} against OSV.dev (VERIFIED).`
              : "No matching advisories were reported for the scanned dependencies."}
          </div>
          {unpinnedPackages > 0 && (
            <div style={{ fontSize: 12, color: "var(--neon-orange)", marginTop: 10 }}>
              Note: {unpinnedPackages} unpinned or non-registry dependencies were skipped because exact versions could not be verified.
            </div>
          )}
        </div>
      )}

      {isPartial && !hasFindings && (
        <div style={{ textAlign: "center", padding: "24px 12px" }}>
          <AlertTriangle size={40} color="var(--neon-orange)" style={{ margin: "0 auto 10px", display: "block" }} />
          <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-primary)", marginBottom: 6 }}>
            0 advisories matched in partial scope
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted)", maxWidth: 420, margin: "0 auto", lineHeight: 1.55 }}>
            Checked {queriedPackages} exact dependencies, but coverage is incomplete — unparsed lockfiles or truncated tree paths may contain unscanned packages.
          </div>
        </div>
      )}

      {/* Findings list */}
      {(isCompleted || isPartial) && hasFindings && (
        <>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
              marginBottom: 14,
              fontSize: 12,
              color: "var(--text-muted)",
            }}
          >
            <span
              className="badge"
              style={{
                background: "rgba(82,196,138,0.12)",
                color: "var(--neon-green)",
                border: "1px solid rgba(82,196,138,0.28)",
                fontSize: 10,
              }}
            >
              VERIFIED · OSV.dev
            </span>
            {queriedPackages > 0 && <span>{queriedPackages} exact deps scanned</span>}
            {unpinnedPackages > 0 && <span>· {unpinnedPackages} unpinned skipped</span>}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {visibleVulns.map((vuln, i) => {
              const scheme = SEVERITY_MAP[vuln.severity] || SEVERITY_MAP.UNKNOWN;
              const href = safeAdvisoryHref(vuln);
              const extraAliases = Array.isArray(vuln.cveIds) && vuln.cveIds.length > 0
                ? vuln.cveIds.filter((c) => c !== vuln.id)
                : Array.isArray(vuln.aliases)
                  ? vuln.aliases.filter((a) => a !== vuln.id)
                  : [];
              const fixedList = Array.isArray(vuln.fixedVersions) ? vuln.fixedVersions : [];
              const fixedText = fixedList.length > 0
                ? `Fixed in ${fixedList.slice(0, 3).join(", ")}${fixedList.length > 3 ? ` (+${fixedList.length - 3} more)` : ""}`
                : vuln.fixed
                  ? `Fixed in v${vuln.fixed}`
                  : null;
              const pkgLabel = vuln.installedVersion
                ? `${vuln.ecosystem ? `${vuln.ecosystem}: ` : ""}${vuln.package}@${vuln.installedVersion}`
                : vuln.package;
              const directLabel = vuln.isDirect === true ? "Direct" : vuln.isDirect === false ? "Transitive" : null;

              return (
                <motion.div
                  key={vuln.findingKey || `${vuln.id}-${vuln.package}-${i}`}
                  initial={{ opacity: 0, x: -12 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: Math.min(i, 8) * 0.05 }}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 14,
                    padding: "14px 18px",
                    borderRadius: 12,
                    background: scheme.bg,
                    border: `1px solid ${scheme.border}`,
                  }}
                >
                  <AlertTriangle size={18} color={scheme.color} style={{ flexShrink: 0, marginTop: 2 }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
                      <span
                        style={{
                          fontSize: 10,
                          fontWeight: 700,
                          letterSpacing: "0.06em",
                          textTransform: "uppercase",
                          color: scheme.color,
                          background: scheme.bg,
                          border: `1px solid ${scheme.border}`,
                          padding: "1px 8px",
                          borderRadius: 100,
                        }}
                      >
                        {scheme.label}
                      </span>

                      {typeof vuln.cvssScore === "number" && (
                        <span
                          style={{
                            fontSize: 10.5,
                            fontFamily: "var(--font-mono)",
                            color: "var(--text-secondary)",
                          }}
                        >
                          CVSS {vuln.cvssScore.toFixed(1)}
                        </span>
                      )}

                      {href ? (
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          style={{
                            fontFamily: "var(--font-mono)",
                            fontSize: 12,
                            color: scheme.color,
                            fontWeight: 600,
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            textDecoration: "none",
                          }}
                        >
                          {vuln.id}
                          <ExternalLink size={11} />
                        </a>
                      ) : (
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 12, color: scheme.color, fontWeight: 600 }}>
                          {vuln.id}
                        </span>
                      )}

                      {extraAliases.slice(0, 2).map((alias) => (
                        <span
                          key={alias}
                          style={{
                            fontFamily: "var(--font-mono)",
                            fontSize: 11,
                            color: "var(--text-secondary)",
                            background: "rgba(255,255,255,0.04)",
                            border: "1px solid rgba(255,255,255,0.08)",
                            padding: "1px 7px",
                            borderRadius: 100,
                          }}
                        >
                          {alias}
                        </span>
                      ))}

                      <span
                        style={{
                          fontFamily: "var(--font-mono)",
                          fontSize: 12,
                          color: "var(--text-primary)",
                          background: "rgba(255,255,255,0.05)",
                          border: "1px solid rgba(255,255,255,0.1)",
                          padding: "1px 8px",
                          borderRadius: 100,
                        }}
                      >
                        {pkgLabel}
                      </span>

                      {directLabel && (
                        <span
                          style={{
                            fontSize: 10.5,
                            fontWeight: 600,
                            color: vuln.isDirect ? "var(--gold)" : "var(--text-muted)",
                            background: vuln.isDirect ? "rgba(255,212,59,0.08)" : "rgba(255,255,255,0.04)",
                            border: `1px solid ${vuln.isDirect ? "rgba(255,212,59,0.24)" : "rgba(255,255,255,0.08)"}`,
                            padding: "1px 8px",
                            borderRadius: 100,
                          }}
                        >
                          {directLabel}
                        </span>
                      )}
                    </div>

                    <div style={{ fontSize: 13.5, color: "var(--text-secondary)", lineHeight: 1.5, marginBottom: 6 }}>
                      {vuln.summary ||
                        vuln.description ||
                        (vuln.detailStatus === "partial_detail_unavailable"
                          ? "Advisory details were unavailable from OSV.dev; open the advisory link for full information."
                          : "No summary provided by OSV advisory.")}
                    </div>

                    <div style={{ fontSize: 12, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                      {fixedText ? (
                        <span style={{ color: "var(--neon-green)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <CheckCircle2 size={12} />
                          {fixedText}
                        </span>
                      ) : (
                        <span style={{ color: "var(--text-muted)" }}>No fixed version listed</span>
                      )}
                      {vuln.detailStatus === "partial_detail_unavailable" && (
                        <span style={{ color: "var(--neon-orange)" }}>· Partial details</span>
                      )}

                      {canSuggestFixes &&
                        fixedList.length > 0 &&
                        (vuln.ecosystem === "PyPI" || vuln.ecosystem === "npm") &&
                        typeof onSuggestDependencyFix === "function" && (
                          <button
                            type="button"
                            data-testid={`suggest-fix-dep-${vuln.id}-${vuln.package}`}
                            onClick={() => onSuggestDependencyFix(vuln)}
                            style={{
                              marginLeft: "auto",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 5,
                              padding: "3px 10px",
                              borderRadius: 999,
                              fontSize: 11,
                              fontWeight: 600,
                              cursor: "pointer",
                              border: "1px solid rgba(231, 200, 75, 0.42)",
                              background: "rgba(231, 200, 75, 0.12)",
                              color: "#E7C84B",
                            }}
                          >
                            <GitPullRequest size={11} />
                            {fixByEvidenceId?.[`${vuln.id}::${vuln.ecosystem}::${vuln.package}@${vuln.installedVersion}`]?.prNumber
                              ? `PR #${fixByEvidenceId[`${vuln.id}::${vuln.ecosystem}::${vuln.package}@${vuln.installedVersion}`].prNumber} (${fixByEvidenceId[`${vuln.id}::${vuln.ecosystem}::${vuln.package}@${vuln.installedVersion}`].status})`
                              : "Suggest Fix PR"}
                          </button>
                        )}
                    </div>
                  </div>
                </motion.div>
              );
            })}
          </div>

          {safeVulns.length > INITIAL_VISIBLE_ADVISORIES && (
            <div style={{ marginTop: 14, textAlign: "center" }}>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setShowAll((prev) => !prev)}
                style={{ fontSize: 12.5 }}
              >
                {showAll
                  ? "Show fewer advisories"
                  : `Show all ${safeVulns.length} advisories`}
              </button>
            </div>
          )}
        </>
      )}
    </motion.div>
  );
}
