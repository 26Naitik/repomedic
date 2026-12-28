import { useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  ExternalLink,
  Loader2,
  MessageSquare,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
} from "lucide-react";

function formatSafeGitHubLineUrl(repoUrl, commitSha, citation) {
  if (typeof repoUrl !== "string" || !repoUrl.startsWith("https://github.com/")) return null;
  if (!citation?.path) return null;
  const cleanRepo = repoUrl.replace(/\/+$/, "");
  const ref = encodeURIComponent(commitSha || "HEAD");
  const encodedPath = citation.path
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
  return `${cleanRepo}/blob/${ref}/${encodedPath}#L${citation.startLine}-L${citation.endLine}`;
}

export default function AskRepoMedicPanel({
  repoName,
  repoUrl,
  isPrivate = false,
  allowAiAccess = undefined,
  onOpenConsentModal = null,
  askState = null,
  onSendQuestion = null,
  onResetSession = null,
}) {
  const canRunAi = typeof allowAiAccess === "boolean" ? allowAiAccess : !isPrivate;
  const [question, setQuestion] = useState("");
  const [mode, setMode] = useState("fast");
  const [selectedCitationKey, setSelectedCitationKey] = useState(null);

  const status = askState?.status || "idle";
  const messages = Array.isArray(askState?.messages) ? askState.messages : [];
  const turnCount = Number(askState?.turnCount) || 0;
  const maxTurns = Number(askState?.maxTurns) || 12;
  const tokensUsed = Number(askState?.tokensUsed) || 0;
  const maxSessionTokens = Number(askState?.maxSessionTokens) || 30_000;
  const atCap = turnCount >= maxTurns || tokensUsed >= maxSessionTokens;
  const loading = status === "loading";

  function handleSubmit(e) {
    e.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || loading || !canRunAi || atCap || typeof onSendQuestion !== "function") {
      return;
    }
    setQuestion("");
    onSendQuestion(trimmed, { mode });
  }

  return (
    <section
      className="glass-card"
      data-testid="ask-repomedic-panel"
      style={{
        padding: "24px 28px",
        marginBottom: 24,
        background: "linear-gradient(145deg, rgba(36, 35, 43, 0.94), rgba(28, 27, 34, 0.96))",
        border: "1px solid rgba(130, 117, 143, 0.32)",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 14,
          marginBottom: 16,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
            <MessageSquare size={18} color="#E7C84B" />
            <h3 style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700, margin: 0 }}>
              Ask RepoMedic (Cited Q&amp;A)
            </h3>
            <span
              style={{
                fontSize: 11,
                fontFamily: "var(--font-mono)",
                fontWeight: 700,
                padding: "2px 8px",
                borderRadius: 999,
                background: "rgba(231, 200, 75, 0.14)",
                border: "1px solid rgba(231, 200, 75, 0.4)",
                color: "#E7C84B",
              }}
            >
              AI_HYPOTHESIS · Line-Cited
            </span>
          </div>
          <p style={{ fontSize: 13, color: "var(--text-secondary)", margin: 0, lineHeight: 1.55 }}>
            Ask technical questions about {repoName}. Answers inspect pinned commit slices via bounded
            read-only tools and require verified file/line quotes.
          </p>
        </div>

        {/* Session controls */}
        {canRunAi && (
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div
              data-testid="ask-session-meter"
              style={{
                fontSize: 11.5,
                fontFamily: "var(--font-mono)",
                color: atCap ? "#E56B6F" : "var(--text-muted)",
                padding: "4px 10px",
                borderRadius: 999,
                border: "1px solid rgba(130, 117, 143, 0.28)",
                background: "rgba(255,255,255,0.03)",
              }}
            >
              {turnCount}/{maxTurns} turns · {tokensUsed.toLocaleString()}/{maxSessionTokens.toLocaleString()} tok
            </div>

            <div
              role="group"
              aria-label="Ask model mode"
              style={{
                display: "inline-flex",
                borderRadius: 999,
                border: "1px solid rgba(130, 117, 143, 0.3)",
                overflow: "hidden",
              }}
            >
              {[
                { key: "fast", label: "Fast" },
                { key: "reasoning", label: "Reasoning" },
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  disabled={loading}
                  onClick={() => setMode(opt.key)}
                  style={{
                    border: "none",
                    padding: "5px 11px",
                    fontSize: 11.5,
                    fontWeight: 600,
                    cursor: loading ? "not-allowed" : "pointer",
                    background: mode === opt.key ? "rgba(231, 200, 75, 0.18)" : "transparent",
                    color: mode === opt.key ? "#E7C84B" : "var(--text-muted)",
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {messages.length > 0 && typeof onResetSession === "function" && (
              <button
                type="button"
                className="btn-ghost"
                disabled={loading}
                onClick={() => {
                  setSelectedCitationKey(null);
                  onResetSession();
                }}
                style={{ fontSize: 12 }}
              >
                <RotateCcw size={13} />
                New Session
              </button>
            )}
          </div>
        )}
      </div>

      {/* Private repository guard */}
      {!canRunAi && (
        <div
          data-testid="ask-private-notice"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
            padding: "12px 16px",
            borderRadius: 12,
            border: "1px solid rgba(231, 200, 75, 0.3)",
            background: "rgba(231, 200, 75, 0.08)",
            fontSize: 13,
            color: "var(--text-secondary)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <ShieldAlert size={16} color="#E7C84B" style={{ flexShrink: 0 }} />
            <span>
              {isPrivate
                ? "Ask RepoMedic is disabled for private repositories unless authorized via GitHub App with explicit AI code consent."
                : "Ask RepoMedic is paused while Deterministic-Only mode is enabled."}
            </span>
          </div>
          {typeof onOpenConsentModal === "function" && (
            <button type="button" className="btn-ghost" onClick={onOpenConsentModal} style={{ fontSize: 12 }}>
              Privacy &amp; Consent Settings
            </button>
          )}
        </div>
      )}

      {/* Conversation history */}
      {canRunAi && messages.length > 0 && (
        <div
          data-testid="ask-thread"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 14,
            marginBottom: 16,
            maxHeight: 480,
            overflowY: "auto",
            paddingRight: 4,
          }}
        >
          {messages.map((msg, idx) => {
            const isUser = msg.role === "user";
            return (
              <div
                key={`${msg.role}:${idx}`}
                style={{
                  padding: "12px 16px",
                  borderRadius: 12,
                  border: isUser
                    ? "1px solid rgba(130, 117, 143, 0.35)"
                    : "1px solid rgba(231, 200, 75, 0.25)",
                  background: isUser
                    ? "rgba(130, 117, 143, 0.1)"
                    : "rgba(255, 255, 255, 0.025)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    marginBottom: 6,
                    fontSize: 11,
                    fontFamily: "var(--font-mono)",
                    color: isUser ? "#B8ACC4" : "#E7C84B",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontWeight: 700, textTransform: "uppercase" }}>
                    {isUser ? "You" : "RepoMedic AI (AI_HYPOTHESIS)"}
                  </span>
                  {!isUser && msg.meta && (
                    <span style={{ color: "var(--text-muted)" }}>
                      · conf={msg.meta.confidence} · tools={msg.meta.toolCallsUsed} · commit=
                      {msg.meta.resolvedCommitSha?.slice(0, 7) || "HEAD"}
                    </span>
                  )}
                </div>

                {!isUser && msg.meta?.insufficientEvidence && (
                  <div
                    data-testid="ask-insufficient-evidence"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      padding: "6px 10px",
                      marginBottom: 8,
                      borderRadius: 8,
                      background: "rgba(240, 168, 66, 0.1)",
                      border: "1px solid rgba(240, 168, 66, 0.35)",
                      fontSize: 12,
                      color: "var(--text-secondary)",
                    }}
                  >
                    <AlertTriangle size={14} color="#F0A842" />
                    <span>
                      Insufficient verified line citations ({msg.meta.fallbackReason || "unverified"}).
                    </span>
                  </div>
                )}

                <div
                  style={{
                    fontSize: 13.5,
                    color: "var(--text-primary)",
                    lineHeight: 1.6,
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere",
                  }}
                >
                  {msg.content}
                </div>

                {/* Clickable Citations */}
                {!isUser && Array.isArray(msg.citations) && msg.citations.length > 0 && (
                  <div style={{ marginTop: 10 }}>
                    <div
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        color: "var(--text-muted)",
                        marginBottom: 6,
                        display: "flex",
                        alignItems: "center",
                        gap: 5,
                      }}
                    >
                      <BookOpen size={12} color="#E7C84B" />
                      Verified Citations ({msg.citations.length} — click to inspect quoted lines)
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {msg.citations.map((cite, cIdx) => {
                        const cKey = `${idx}:${cIdx}`;
                        const isOpen = selectedCitationKey === cKey;
                        return (
                          <button
                            key={cKey}
                            type="button"
                            data-testid={`ask-citation-${idx}-${cIdx}`}
                            onClick={() => setSelectedCitationKey(isOpen ? null : cKey)}
                            style={{
                              fontFamily: "var(--font-mono)",
                              fontSize: 11.5,
                              padding: "4px 9px",
                              borderRadius: 8,
                              cursor: "pointer",
                              border: isOpen
                                ? "1px solid #E7C84B"
                                : "1px solid rgba(130, 117, 143, 0.35)",
                              background: isOpen
                                ? "rgba(231, 200, 75, 0.16)"
                                : "rgba(130, 117, 143, 0.12)",
                              color: isOpen ? "#E7C84B" : "var(--text-primary)",
                            }}
                          >
                            {cite.path}:{cite.startLine}-{cite.endLine}
                          </button>
                        );
                      })}
                    </div>

                    {msg.citations.map((cite, cIdx) => {
                      const cKey = `${idx}:${cIdx}`;
                      if (selectedCitationKey !== cKey) return null;
                      const blobUrl = formatSafeGitHubLineUrl(
                        repoUrl,
                        msg.meta?.resolvedCommitSha,
                        cite
                      );
                      return (
                        <div
                          key={`${cKey}:viewer`}
                          data-testid="ask-citation-viewer"
                          style={{
                            marginTop: 8,
                            padding: "10px 12px",
                            borderRadius: 10,
                            border: "1px solid rgba(231, 200, 75, 0.3)",
                            background: "rgba(16, 16, 22, 0.72)",
                          }}
                        >
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 8,
                              marginBottom: 6,
                              flexWrap: "wrap",
                            }}
                          >
                            <span style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, color: "#E7C84B" }}>
                              {cite.path} · Lines {cite.startLine}–{cite.endLine}
                            </span>
                            {blobUrl && (
                              <a
                                href={blobUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 4,
                                  fontSize: 11,
                                  color: "#B8ACC4",
                                  textDecoration: "none",
                                }}
                              >
                                View on GitHub
                                <ExternalLink size={11} />
                              </a>
                            )}
                          </div>
                          <pre
                            style={{
                              margin: 0,
                              fontFamily: "var(--font-mono)",
                              fontSize: 11.5,
                              color: "var(--text-secondary)",
                              whiteSpace: "pre-wrap",
                              overflowWrap: "anywhere",
                            }}
                          >
                            {cite.quote}
                          </pre>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Error banner */}
      {canRunAi && askState?.error && (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 10,
            padding: "10px 14px",
            borderRadius: 10,
            border: "1px solid rgba(229, 107, 111, 0.4)",
            background: "rgba(229, 107, 111, 0.08)",
            fontSize: 12.5,
            marginBottom: 14,
            color: "var(--text-primary)",
          }}
        >
          <AlertTriangle size={15} color="#E56B6F" style={{ flexShrink: 0, marginTop: 2 }} />
          <span>{askState.error}</span>
        </div>
      )}

      {/* Input form */}
      {canRunAi && (
        <form onSubmit={handleSubmit} style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <input
            id="ask-repomedic-question"
            name="question"
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={
              atCap
                ? "Session turn/token limit reached — click New Session to continue"
                : "Ask about a module, entry point, auth flow, or static finding..."
            }
            disabled={loading || atCap}
            aria-label="Ask a question about this repository"
            style={{
              flex: "1 1 260px",
              padding: "10px 14px",
              borderRadius: 10,
              border: "1px solid rgba(130, 117, 143, 0.35)",
              background: "rgba(18, 18, 24, 0.72)",
              color: "var(--text-primary)",
              fontSize: 13.5,
              outline: "none",
            }}
          />
          <button
            type="submit"
            disabled={loading || atCap || !question.trim()}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              padding: "10px 18px",
              borderRadius: 10,
              border: "1px solid rgba(231, 200, 75, 0.5)",
              background:
                loading || atCap || !question.trim()
                  ? "rgba(231, 200, 75, 0.08)"
                  : "rgba(231, 200, 75, 0.2)",
              color: "#E7C84B",
              fontSize: 13,
              fontWeight: 700,
              cursor: loading || atCap || !question.trim() ? "not-allowed" : "pointer",
            }}
          >
            {loading ? (
              <>
                <Loader2 size={14} className="animate-spin" />
                Inspecting Code…
              </>
            ) : (
              <>
                <Sparkles size={14} />
                Ask
                <Send size={13} />
              </>
            )}
          </button>
        </form>
      )}
    </section>
  );
}
