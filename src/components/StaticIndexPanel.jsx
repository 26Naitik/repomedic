import { useState } from "react";
import {
  Code2,
  Loader2,
  AlertTriangle,
  Lock,
  ShieldAlert,
  FileCode2,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Sparkles,
  GitPullRequest,
} from "lucide-react";

const SEVERITY_COLORS = {
  CRITICAL: "var(--neon-red, #E56B6F)",
  HIGH: "var(--neon-orange, #F0A842)",
  MEDIUM: "var(--accent-gold, #FFD43B)",
  LOW: "var(--neon-cyan, #6FA8DC)",
};

const TRIAGE_VERDICT_BADGE = {
  likely_true_positive: {
    label: "Likely True Positive",
    color: "#E56B6F",
    bg: "rgba(229, 107, 111, 0.12)",
  },
  likely_false_positive: {
    label: "Likely False Positive",
    color: "#52C48A",
    bg: "rgba(82, 196, 138, 0.12)",
  },
  needs_manual_review: {
    label: "Needs Manual Review",
    color: "#E7C84B",
    bg: "rgba(231, 200, 75, 0.12)",
  },
};

export default function StaticIndexPanel({
  repoName,
  isPrivate = false,
  allowServerAccess = undefined,
  allowAiTriage = undefined,
  canSuggestFixes = false,
  staticCodeIndex = null,
  indexState = { status: "idle", error: null },
  onRunStaticIndex = null,
  triageByEvidenceId = {},
  onTriageFinding = null,
  fixByEvidenceId = {},
  onSuggestSecretFix = null,
}) {
  const canRunStatic = typeof allowServerAccess === "boolean" ? allowServerAccess : !isPrivate;
  const canRunAiTriage = typeof allowAiTriage === "boolean" ? allowAiTriage : canRunStatic;
  const [showUnresolved, setShowUnresolved] = useState(false);
  const [showDeadModules, setShowDeadModules] = useState(false);

  const isLoading = indexState?.status === "loading";
  const data = staticCodeIndex;
  const stats = data?.stats || null;
  const metrics = data?.codeMetrics || null;
  const findings = Array.isArray(data?.findings) ? data.findings : [];
  const unresolvedImports = Array.isArray(data?.unresolvedImports) ? data.unresolvedImports : [];
  const deadModules = Array.isArray(data?.deadModuleCandidates) ? data.deadModuleCandidates : [];
  const topFunctions = Array.isArray(data?.topComplexFunctions) ? data.topComplexFunctions : [];

  return (
    <section
      className="glass-card"
      aria-label="Static AST Code Index and Scanner"
      style={{ padding: "24px 28px", marginBottom: 24 }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 16,
          flexWrap: "wrap",
          marginBottom: 16,
        }}
      >
        <div style={{ minWidth: 0, flex: "1 1 280px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Code2 size={18} color="var(--gold, #FFD43B)" />
            <h2
              style={{
                fontFamily: "var(--font-head)",
                fontSize: 18,
                fontWeight: 700,
                margin: 0,
              }}
            >
              AST Code Index &amp; Static Scanner
            </h2>
            <span
              data-testid="static-index-badge"
              style={{
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: "0.06em",
                padding: "2px 8px",
                borderRadius: 999,
                background: data
                  ? "rgba(82, 196, 138, 0.14)"
                  : "rgba(167, 139, 250, 0.12)",
                border: data
                  ? "1px solid rgba(82, 196, 138, 0.4)"
                  : "1px solid rgba(167, 139, 250, 0.35)",
                color: data ? "var(--status-success, #52C48A)" : "var(--purple-light)",
              }}
            >
              {data ? "STATIC" : "ON-DEMAND"}
            </span>
          </div>
          <p
            style={{
              margin: "6px 0 0",
              fontSize: 13,
              color: "var(--text-muted)",
              lineHeight: 1.5,
            }}
          >
            Streams a bounded server tarball for {repoName || "this repository"}, builds a JS/TS/Python
            Tree-sitter AST import graph, computes cyclomatic complexity, and scans for masked secrets
            and dangerous sinks. Does not change Scoring v2.
          </p>
        </div>

        {canRunStatic && (
          <button
            type="button"
            className="btn-primary"
            disabled={isLoading || !onRunStaticIndex}
            onClick={() => onRunStaticIndex?.()}
            style={{ fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            {isLoading ? (
              <>
                <Loader2 size={14} className="animate-spin" />
                Indexing Repository…
              </>
            ) : data ? (
              <>
                <RefreshCw size={14} />
                Re-run Deep Code Index (AST)
              </>
            ) : (
              <>
                <Code2 size={14} />
                Run Deep Code Index (AST)
              </>
            )}
          </button>
        )}
      </div>

      {/* Private repository guard */}
      {!canRunStatic && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "14px 16px",
            borderRadius: 12,
            border: "1px solid rgba(250, 204, 21, 0.3)",
            background: "rgba(250, 204, 21, 0.08)",
            fontSize: 13,
            color: "var(--text-secondary)",
          }}
        >
          <Lock size={16} color="var(--gold, #FFD43B)" />
          <span>
            Server-side AST tarball indexing is disabled for private repositories. Knowledge Graph
            retains its local HEURISTIC structure safely in-browser.
          </span>
        </div>
      )}

      {/* Error alert */}
      {canRunStatic && indexState?.status === "error" && indexState?.error && (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 10,
            padding: "12px 16px",
            borderRadius: 12,
            border: "1px solid rgba(229, 107, 111, 0.4)",
            background: "rgba(229, 107, 111, 0.08)",
            fontSize: 13,
            color: "var(--text-primary)",
            marginBottom: data ? 16 : 0,
          }}
        >
          <AlertTriangle size={16} color="var(--neon-red, #E56B6F)" style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <div style={{ fontWeight: 600 }}>AST Code Index Failed</div>
            <div style={{ color: "var(--text-muted)", marginTop: 2 }}>{indexState.error}</div>
          </div>
        </div>
      )}

      {/* Ready state */}
      {canRunStatic && data && stats && metrics && (
        <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
          {/* Partial warning banner */}
          {data.partial && (
            <div
              data-testid="static-partial-warning"
              style={{
                padding: "10px 14px",
                borderRadius: 10,
                background: "rgba(240, 168, 66, 0.1)",
                border: "1px solid rgba(240, 168, 66, 0.35)",
                fontSize: 12.5,
                color: "var(--text-secondary)",
                lineHeight: 1.5,
              }}
            >
              <strong>Partial AST Index:</strong> Bounded safety limits reached (
              {(data.partialReasons || []).join(", ") || "limits_enforced"}). Counts reflect indexed
              files only.
            </div>
          )}

          {/* Provenance strip */}
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 12,
              fontSize: 11,
              fontFamily: "var(--font-mono)",
              color: "var(--text-muted)",
              padding: "8px 12px",
              borderRadius: 10,
              background: "rgba(255,255,255,0.03)",
              border: "1px solid rgba(255,255,255,0.08)",
            }}
          >
            <span>analyzer={data.analyzerVersion}</span>
            <span>· commit={data.resolvedCommitSha?.slice(0, 7) || "HEAD"}</span>
            <span>· {data.cached ? "cache=HIT" : "cache=MISS"}</span>
            <span>· skipped_sensitive={stats.skippedSensitiveFilesCount}</span>
            <span>· skipped_oversized={stats.skippedOversizedCount}</span>
            <span>· skipped_binary={stats.skippedBinaryCount}</span>
            {stats.skippedSecurityEntriesCount > 0 && (
              <span>· blocked_entries={stats.skippedSecurityEntriesCount}</span>
            )}
          </div>

          {/* Static metrics grid */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(145px, 1fr))",
              gap: 12,
            }}
          >
            {[
              { label: "Indexed Files (STATIC)", value: stats.indexedFilesCount },
              { label: "AST Lines of Code", value: metrics.totalLines.toLocaleString() },
              { label: "AST Import Edges", value: stats.importEdgesCount },
              { label: "Unresolved Imports", value: stats.unresolvedImportsCount },
              { label: "Avg / Max Complexity", value: `${metrics.avgComplexity} / ${metrics.maxComplexity}` },
              { label: "Dead Module Candidates", value: stats.deadModuleCount },
              { label: "Test-Mapped Sources", value: stats.testToSourceMappedCount },
              { label: "TODO/FIXME Density", value: `${metrics.todoCount} (${metrics.todoDensityPer1kLoc}/1k)` },
            ].map((item) => (
              <div
                key={item.label}
                style={{
                  padding: "12px 14px",
                  borderRadius: 12,
                  border: "1px solid rgba(255,255,255,0.08)",
                  background: "rgba(255,255,255,0.02)",
                }}
              >
                <div style={{ fontSize: 11, color: "var(--text-muted)", marginBottom: 4 }}>
                  {item.label}
                </div>
                <div style={{ fontFamily: "var(--font-head)", fontSize: 17, fontWeight: 700 }}>
                  {item.value}
                </div>
              </div>
            ))}
          </div>

          {/* Masked Secret & Dangerous Sink Findings */}
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
              <ShieldAlert size={15} color="var(--neon-orange, #F0A842)" />
              <span style={{ fontSize: 13.5, fontWeight: 700 }}>
                Deterministic Static Scanner Findings ({findings.length})
              </span>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                · STATIC rule match (all detected secret literals are masked)
              </span>
            </div>

            {findings.length === 0 ? (
              <div
                style={{
                  padding: "12px 14px",
                  borderRadius: 10,
                  border: "1px solid rgba(82, 196, 138, 0.25)",
                  background: "rgba(82, 196, 138, 0.06)",
                  fontSize: 12.5,
                  color: "var(--text-secondary)",
                }}
              >
                0 secret pattern matches or AST dangerous sink hits across {stats.indexedFilesCount} indexed
                source files.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {findings.slice(0, 15).map((f) => {
                  const color = SEVERITY_COLORS[f.severity] || "var(--neon-cyan)";
                  const triageState = triageByEvidenceId?.[f.id] || null;
                  const triageLoading = triageState?.status === "loading";
                  const triageData = triageState?.data || null;
                  const badgeStyle = triageData
                    ? TRIAGE_VERDICT_BADGE[triageData.verdict] || TRIAGE_VERDICT_BADGE.needs_manual_review
                    : null;

                  return (
                    <div
                      key={f.id}
                      style={{
                        padding: "10px 14px",
                        borderRadius: 10,
                        border: `1px solid ${color}33`,
                        background: "rgba(255,255,255,0.02)",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 4 }}>
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 700, color }}>
                          {f.id} · {f.severity}
                        </span>
                        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {f.ruleId} · STATIC ({f.source})
                        </span>
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-secondary)", marginLeft: "auto" }}>
                          {f.filePath}:{f.startLine}
                        </span>
                        {canRunAiTriage && typeof onTriageFinding === "function" && (
                          <button
                            type="button"
                            data-testid={`triage-btn-${f.id}`}
                            disabled={triageLoading}
                            onClick={() => onTriageFinding(f)}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 5,
                              padding: "3px 10px",
                              borderRadius: 999,
                              fontSize: 11,
                              fontWeight: 600,
                              cursor: triageLoading ? "not-allowed" : "pointer",
                              border: "1px solid rgba(231, 200, 75, 0.4)",
                              background: "rgba(231, 200, 75, 0.12)",
                              color: "#E7C84B",
                            }}
                          >
                            {triageLoading ? (
                              <>
                                <Loader2 size={11} className="animate-spin" />
                                Triaging…
                              </>
                            ) : (
                              <>
                                <Sparkles size={11} />
                                {triageData ? "Re-Triage" : "Triage with AI"}
                              </>
                            )}
                          </button>
                        )}
                        {canSuggestFixes &&
                          f.source === "secret_scan" &&
                          /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|py)$/i.test(f.filePath || "") &&
                          typeof onSuggestSecretFix === "function" && (
                            <button
                              type="button"
                              data-testid={`suggest-fix-sec-${f.id}`}
                              onClick={() => onSuggestSecretFix(f)}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 5,
                                padding: "3px 10px",
                                borderRadius: 999,
                                fontSize: 11,
                                fontWeight: 600,
                                cursor: "pointer",
                                border: "1px solid rgba(130, 117, 143, 0.48)",
                                background: "rgba(130, 117, 143, 0.18)",
                                color: "#E9E3F0",
                              }}
                            >
                              <GitPullRequest size={11} />
                              {fixByEvidenceId?.[f.id]?.prNumber
                                ? `PR #${fixByEvidenceId[f.id].prNumber} (${fixByEvidenceId[f.id].status})`
                                : "Remediate Secret"}
                            </button>
                          )}
                      </div>
                      <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 4 }}>{f.title}</div>
                      {f.maskedSnippet && (
                        <code
                          style={{
                            display: "block",
                            fontSize: 11,
                            fontFamily: "var(--font-mono)",
                            color: "var(--text-muted)",
                            overflowWrap: "anywhere",
                          }}
                        >
                          {f.maskedSnippet}
                        </code>
                      )}

                      {triageState?.status === "error" && triageState?.error && (
                        <div
                          role="alert"
                          style={{
                            marginTop: 8,
                            padding: "8px 10px",
                            borderRadius: 8,
                            background: "rgba(229, 107, 111, 0.1)",
                            border: "1px solid rgba(229, 107, 111, 0.35)",
                            fontSize: 11.5,
                            color: "var(--text-primary)",
                          }}
                        >
                          AI Triage Error: {triageState.error}
                        </div>
                      )}

                      {triageData && badgeStyle && (
                        <div
                          data-testid={`triage-drawer-${f.id}`}
                          style={{
                            marginTop: 8,
                            padding: "10px 12px",
                            borderRadius: 8,
                            background: "rgba(36, 35, 43, 0.85)",
                            border: "1px solid rgba(130, 117, 143, 0.35)",
                            fontSize: 12,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
                            <span
                              style={{
                                fontSize: 11,
                                fontWeight: 700,
                                padding: "2px 8px",
                                borderRadius: 999,
                                background: badgeStyle.bg,
                                color: badgeStyle.color,
                              }}
                            >
                              {badgeStyle.label}
                            </span>
                            <span
                              style={{
                                fontSize: 10.5,
                                fontFamily: "var(--font-mono)",
                                color: "#E7C84B",
                              }}
                            >
                              AI_HYPOTHESIS · conf={triageData.confidence}
                              {triageData.cached ? " · cached ($0)" : ""}
                            </span>
                          </div>
                          <p style={{ margin: "0 0 6px 0", color: "var(--text-secondary)", lineHeight: 1.5 }}>
                            {triageData.rationale}
                          </p>
                          {Array.isArray(triageData.remediationSteps) && triageData.remediationSteps.length > 0 && (
                            <ul style={{ margin: 0, paddingLeft: 18, color: "var(--text-muted)", lineHeight: 1.5 }}>
                              {triageData.remediationSteps.map((step, sIdx) => (
                                <li key={`${f.id}:step:${sIdx}`}>{step}</li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Top complex functions */}
          {topFunctions.length > 0 && (
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
                <FileCode2 size={15} color="var(--purple-light)" />
                <span style={{ fontSize: 13.5, fontWeight: 700 }}>
                  Highest Cyclomatic Complexity Functions (Top {Math.min(8, topFunctions.length)})
                </span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {topFunctions.slice(0, 8).map((fn, idx) => (
                  <div
                    key={`${fn.filePath}:${fn.startLine}:${fn.name}:${idx}`}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: 10,
                      flexWrap: "wrap",
                      fontSize: 12,
                      padding: "6px 12px",
                      borderRadius: 8,
                      background: "rgba(255,255,255,0.02)",
                      border: "1px solid rgba(255,255,255,0.06)",
                    }}
                  >
                    <span style={{ fontFamily: "var(--font-mono)", color: "var(--text-primary)" }}>
                      {fn.name} <span style={{ color: "var(--text-muted)" }}>({fn.filePath}:{fn.startLine}-{fn.endLine})</span>
                    </span>
                    <span style={{ fontFamily: "var(--font-mono)", fontWeight: 700, color: "var(--gold, #FFD43B)" }}>
                      CC={fn.complexity}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Collapsible unresolved & dead-module transparency drawers */}
          {(unresolvedImports.length > 0 || deadModules.length > 0) && (
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              {unresolvedImports.length > 0 && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setShowUnresolved((p) => !p)}
                  style={{ fontSize: 12 }}
                >
                  {showUnresolved ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  Unresolved Imports ({stats.unresolvedImportsCount})
                </button>
              )}
              {deadModules.length > 0 && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setShowDeadModules((p) => !p)}
                  style={{ fontSize: 12 }}
                >
                  {showDeadModules ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  Dead-Module Candidates ({stats.deadModuleCount})
                </button>
              )}
            </div>
          )}

          {showUnresolved && unresolvedImports.length > 0 && (
            <div
              style={{
                padding: "10px 14px",
                borderRadius: 10,
                background: "rgba(255,255,255,0.02)",
                border: "1px solid rgba(255,255,255,0.08)",
                fontSize: 11.5,
                fontFamily: "var(--font-mono)",
              }}
            >
              {unresolvedImports.slice(0, 20).map((u, idx) => (
                <div key={`${u.sourcePath}:${u.line}:${idx}`} style={{ padding: "2px 0" }}>
                  {u.sourcePath}:{u.line} → "{u.specifier}" ({u.reason})
                </div>
              ))}
            </div>
          )}

          {showDeadModules && deadModules.length > 0 && (
            <div
              style={{
                padding: "10px 14px",
                borderRadius: 10,
                background: "rgba(255,255,255,0.02)",
                border: "1px solid rgba(255,255,255,0.08)",
                fontSize: 11.5,
                fontFamily: "var(--font-mono)",
              }}
            >
              {deadModules.slice(0, 25).map((m) => (
                <div key={m} style={{ padding: "2px 0" }}>
                  {m} (0 inbound AST imports; heuristic dead-module candidate)
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
