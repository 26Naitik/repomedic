import { useMemo, useState } from "react";
import {
  Sparkles,
  Loader2,
  AlertTriangle,
  ShieldAlert,
  CheckCircle2,
  RefreshCw,
  Lock,
  Link2,
} from "lucide-react";

const SEVERITY_COLORS = {
  critical: "var(--neon-red)",
  high: "var(--neon-orange)",
  medium: "var(--accent-gold, #facc15)",
  low: "var(--neon-cyan)",
};

function EvidenceChip({ evidenceId, evidenceMap, isSelected, onToggle }) {
  const item = evidenceMap.get(evidenceId);
  const label = item ? item.label : evidenceId;
  const level = item?.evidenceLevel || "STATIC";

  return (
    <button
      type="button"
      onClick={() => onToggle(evidenceId)}
      title={item ? `${item.summary} (${level})` : `Evidence ID: ${evidenceId}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        padding: "3px 9px",
        borderRadius: 999,
        fontSize: 11,
        fontFamily: "var(--font-mono)",
        border: isSelected
          ? "1px solid rgba(250, 204, 21, 0.7)"
          : "1px solid rgba(167, 139, 250, 0.35)",
        background: isSelected
          ? "rgba(250, 204, 21, 0.14)"
          : "rgba(167, 139, 250, 0.1)",
        color: isSelected ? "var(--accent-gold, #fde047)" : "var(--text-primary)",
        cursor: "pointer",
        maxWidth: "100%",
        overflowWrap: "anywhere",
        textAlign: "left",
      }}
    >
      <Link2 size={11} />
      <span>{evidenceId}</span>
      {item && (
        <span style={{ opacity: 0.75, fontFamily: "var(--font-sans)" }}>
          · {label} ({level})
        </span>
      )}
    </button>
  );
}

export default function ExplainPlanPanel({
  repoName,
  isPrivate = false,
  allowAiAccess = undefined,
  onOpenConsentModal = null,
  explainState = { status: "idle", mode: "fast", data: null, error: null },
  onGenerateExplain,
}) {
  const canRunAi = typeof allowAiAccess === "boolean" ? allowAiAccess : !isPrivate;
  const [selectedMode, setSelectedMode] = useState(explainState?.mode || "fast");
  const [selectedEvidenceId, setSelectedEvidenceId] = useState(null);

  const resultData = explainState?.data || null;
  const explanation = resultData?.explanation || null;

  const evidenceMap = useMemo(() => {
    const map = new Map();
    const list = Array.isArray(resultData?.evidenceItems) ? resultData.evidenceItems : [];
    for (const item of list) {
      if (item?.id) map.set(item.id, item);
    }
    return map;
  }, [resultData]);

  const activeEvidence = selectedEvidenceId ? evidenceMap.get(selectedEvidenceId) : null;
  const isLoading = explainState?.status === "loading";

  function handleToggleEvidence(id) {
    setSelectedEvidenceId((prev) => (prev === id ? null : id));
  }

  return (
    <section
      className="glass-card"
      aria-label="AI Explain & Remediation Plan"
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
            <Sparkles size={18} color="var(--accent-gold, #facc15)" />
            <h2
              style={{
                fontFamily: "var(--font-head)",
                fontSize: 18,
                fontWeight: 700,
                margin: 0,
              }}
            >
              Explain &amp; Remediation Plan
            </h2>
            <span
              data-testid="ai-hypothesis-badge"
              style={{
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: "0.06em",
                padding: "2px 8px",
                borderRadius: 999,
                background: "rgba(250, 204, 21, 0.14)",
                border: "1px solid rgba(250, 204, 21, 0.45)",
                color: "var(--accent-gold, #fde047)",
              }}
            >
              AI_HYPOTHESIS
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
            Optional server-side synthesis grounded strictly in verified OSV, OpenSSF Scorecard,
            maintenance, and structural metrics for {repoName || "this repository"}.
          </p>
        </div>

        {/* Controls */}
        {canRunAi && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div
              role="group"
              aria-label="Explanation depth mode"
              style={{
                display: "inline-flex",
                borderRadius: 10,
                padding: 3,
                background: "rgba(255,255,255,0.04)",
                border: "1px solid rgba(255,255,255,0.1)",
              }}
            >
              {["fast", "reasoning"].map((modeOption) => {
                const active = selectedMode === modeOption;
                return (
                  <button
                    key={modeOption}
                    type="button"
                    disabled={isLoading}
                    onClick={() => setSelectedMode(modeOption)}
                    style={{
                      padding: "6px 12px",
                      borderRadius: 8,
                      border: "none",
                      fontSize: 12,
                      fontWeight: 600,
                      textTransform: "capitalize",
                      cursor: isLoading ? "not-allowed" : "pointer",
                      background: active ? "rgba(167, 139, 250, 0.25)" : "transparent",
                      color: active ? "var(--text-primary)" : "var(--text-muted)",
                    }}
                  >
                    {modeOption}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              className="btn-primary"
              disabled={isLoading || !onGenerateExplain}
              onClick={() => onGenerateExplain?.(selectedMode)}
              style={{ fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6 }}
            >
              {isLoading ? (
                <>
                  <Loader2 size={14} className="animate-spin" />
                  Generating…
                </>
              ) : explanation ? (
                <>
                  <RefreshCw size={14} />
                  Explain ({selectedMode})
                </>
              ) : (
                <>
                  <Sparkles size={14} />
                  Explain &amp; Plan
                </>
              )}
            </button>
          </div>
        )}
      </div>

      {/* Private repository guard notice */}
      {!canRunAi && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
            padding: "14px 16px",
            borderRadius: 12,
            border: "1px solid rgba(250, 204, 21, 0.3)",
            background: "rgba(250, 204, 21, 0.08)",
            fontSize: 13,
            color: "var(--text-secondary)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Lock size={16} color="var(--accent-gold, #facc15)" />
            <span>
              {isPrivate
                ? "AI Explain & Plan is disabled for private repositories without GitHub App authorization and explicit AI code consent."
                : "AI Explain & Plan is paused while Deterministic-Only mode is active."}
            </span>
          </div>
          {typeof onOpenConsentModal === "function" && (
            <button type="button" className="btn-ghost" onClick={onOpenConsentModal} style={{ fontSize: 12 }}>
              Privacy &amp; Consent Settings
            </button>
          )}
        </div>
      )}

      {/* Error Banner */}
      {canRunAi && explainState?.status === "error" && explainState?.error && (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 10,
            padding: "12px 16px",
            borderRadius: 12,
            border: "1px solid rgba(248, 113, 113, 0.4)",
            background: "rgba(248, 113, 113, 0.08)",
            fontSize: 13,
            color: "var(--text-primary)",
            marginBottom: explanation ? 16 : 0,
          }}
        >
          <AlertTriangle size={16} color="var(--neon-red)" style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <div style={{ fontWeight: 600 }}>AI Explanation Unavailable</div>
            <div style={{ color: "var(--text-muted)", marginTop: 2 }}>{explainState.error}</div>
          </div>
        </div>
      )}

      {/* Grounded Explanation Result */}
      {canRunAi && explanation && (
        <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
          {/* Provenance + Telemetry Strip */}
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
            <span>model={resultData.modelId}</span>
            <span>· mode={resultData.mode}</span>
            <span>· commit={resultData.resolvedCommitSha?.slice(0, 7) || "HEAD"}</span>
            <span>· {resultData.cached ? "cache=HIT ($0)" : "cache=MISS"}</span>
            {explanation.fallbackUsed && (
              <span style={{ color: "var(--accent-gold, #facc15)" }}>
                · deterministic-fallback ({explanation.fallbackReason || "validation"})
              </span>
            )}
            {explanation.droppedItemsCount > 0 && (
              <span style={{ color: "var(--neon-orange)" }}>
                · stripped={explanation.droppedItemsCount} ungrounded claim(s)
              </span>
            )}
          </div>

          {/* Executive Summary */}
          <div
            style={{
              padding: "14px 16px",
              borderRadius: 12,
              background: "rgba(167, 139, 250, 0.08)",
              border: "1px solid rgba(167, 139, 250, 0.22)",
              fontSize: 13.5,
              lineHeight: 1.65,
              color: "var(--text-primary)",
            }}
          >
            {explanation.summary}
          </div>

          {/* Selected Evidence Detail Drawer */}
          {activeEvidence && (
            <div
              data-testid="selected-evidence-detail"
              style={{
                padding: "12px 14px",
                borderRadius: 10,
                border: "1px solid rgba(250, 204, 21, 0.45)",
                background: "rgba(250, 204, 21, 0.07)",
                fontSize: 12.5,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 4 }}>
                <strong style={{ fontFamily: "var(--font-mono)" }}>
                  [{activeEvidence.id}] {activeEvidence.label}
                </strong>
                <span style={{ fontSize: 11, color: "var(--accent-gold, #fde047)" }}>
                  {activeEvidence.evidenceLevel}
                </span>
              </div>
              <div style={{ color: "var(--text-secondary)", lineHeight: 1.5 }}>
                {activeEvidence.summary}
              </div>
            </div>
          )}

          {/* Top Risks & Remediation Plan */}
          <div className="grid-2" style={{ gap: 16 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                <ShieldAlert size={15} color="var(--neon-orange)" />
                Top Grounded Risks ({explanation.topRisks.length})
              </div>
              {explanation.topRisks.map((risk, idx) => {
                const color = SEVERITY_COLORS[risk.severity] || "var(--neon-cyan)";
                return (
                  <div
                    key={`${risk.title}-${idx}`}
                    style={{
                      padding: "12px 14px",
                      borderRadius: 12,
                      border: `1px solid ${color}33`,
                      background: "rgba(255,255,255,0.02)",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
                      <span
                        style={{
                          fontSize: 10,
                          fontWeight: 700,
                          textTransform: "uppercase",
                          color,
                          border: `1px solid ${color}44`,
                          borderRadius: 999,
                          padding: "1px 7px",
                        }}
                      >
                        {risk.severity}
                      </span>
                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{risk.category}</span>
                    </div>
                    <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 4 }}>{risk.title}</div>
                    <div style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.55, marginBottom: 8 }}>
                      {risk.explanation}
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {risk.evidenceIds.map((id) => (
                        <EvidenceChip
                          key={id}
                          evidenceId={id}
                          evidenceMap={evidenceMap}
                          isSelected={selectedEvidenceId === id}
                          onToggle={handleToggleEvidence}
                        />
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ fontSize: 13, fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                <CheckCircle2 size={15} color="var(--neon-green)" />
                Remediation Plan ({explanation.remediationPlan.length})
              </div>
              {explanation.remediationPlan.map((step, idx) => (
                <div
                  key={`${step.action}-${idx}`}
                  style={{
                    padding: "12px 14px",
                    borderRadius: 12,
                    border: "1px solid rgba(255,255,255,0.1)",
                    background: "rgba(255,255,255,0.02)",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: "var(--accent-gold, #facc15)" }}>
                      P{step.priority}
                    </span>
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      effort: {step.effort} · {step.category}
                    </span>
                  </div>
                  <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 4 }}>{step.action}</div>
                  <div style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.55, marginBottom: 8 }}>
                    {step.rationale}
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {step.evidenceIds.map((id) => (
                      <EvidenceChip
                        key={id}
                        evidenceId={id}
                        evidenceMap={evidenceMap}
                        isSelected={selectedEvidenceId === id}
                        onToggle={handleToggleEvidence}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Verification Checklist */}
          <div
            style={{
              padding: "12px 14px",
              borderRadius: 12,
              border: "1px solid rgba(255,255,255,0.08)",
              background: "rgba(255,255,255,0.02)",
            }}
          >
            <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8 }}>
              Verification Checklist
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {explanation.verificationChecklist.map((item, idx) => (
                <div
                  key={`${item.check}-${idx}`}
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: 10,
                    flexWrap: "wrap",
                    fontSize: 12.5,
                  }}
                >
                  <span style={{ color: "var(--text-secondary)", flex: "1 1 240px" }}>
                    • {item.check}
                  </span>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {item.evidenceIds.map((id) => (
                      <EvidenceChip
                        key={id}
                        evidenceId={id}
                        evidenceMap={evidenceMap}
                        isSelected={selectedEvidenceId === id}
                        onToggle={handleToggleEvidence}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
