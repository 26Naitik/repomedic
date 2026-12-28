import { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Activity, Shield, Zap, GitBranch, Star, Key, X, Lock } from "lucide-react";
import { theme } from "../theme";
import {
  clearStoredPat,
  getStoredPatInfo,
  saveStoredPat,
} from "../services/githubApi";
import { useRateLimitStatus } from "../hooks/useRateLimitStatus";

export default function Navbar({
  onReset,
  quota: quotaOverride = null,
  tokenModalOpen = null,
  onOpenTokenModal = null,
  onCloseTokenModal = null,
  authState = null,
  onOpenAccountModal = null,
}) {
  const initialPat = getStoredPatInfo();
  const [internalModalOpen, setInternalModalOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState(initialPat.token || "");
  const [storageMode, setStorageMode] = useState(initialPat.storage || "session");
  const [hasStoredToken, setHasStoredToken] = useState(Boolean(initialPat.token));
  const [isSaved, setIsSaved] = useState(false);

  const isControlledModal = typeof tokenModalOpen === "boolean";
  const isTokenModalOpen = isControlledModal ? tokenModalOpen : internalModalOpen;

  const { rateLimit: activeQuota, isRateLimitedNow: isQuotaBlocked } = useRateLimitStatus(quotaOverride);
  const hasQuotaNumbers =
    activeQuota &&
    typeof activeQuota.remaining === "number" &&
    Number.isFinite(activeQuota.remaining);
  const quotaLimit =
    activeQuota && typeof activeQuota.limit === "number" && Number.isFinite(activeQuota.limit)
      ? activeQuota.limit
      : null;
  const quotaTone = !hasQuotaNumbers
    ? null
    : isQuotaBlocked
      ? "danger"
      : quotaLimit !== null && activeQuota.remaining <= Math.max(10, Math.round(quotaLimit * 0.2))
        ? "warning"
        : "ok";
  const resetTimeText =
    activeQuota && typeof activeQuota.resetAtMs === "number" && Number.isFinite(activeQuota.resetAtMs)
      ? new Date(activeQuota.resetAtMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : null;

  function syncDraftFromStorage() {
    const currentPat = getStoredPatInfo();
    setTokenInput(currentPat.token || "");
    setStorageMode(currentPat.storage || "session");
    setHasStoredToken(Boolean(currentPat.token));
    setIsSaved(false);
  }

  function closeModal() {
    syncDraftFromStorage();
    if (isControlledModal) {
      onCloseTokenModal?.();
    } else {
      setInternalModalOpen(false);
    }
  }

  function handleOpenModal() {
    syncDraftFromStorage();
    if (isControlledModal) {
      onOpenTokenModal?.();
    } else {
      setInternalModalOpen(true);
    }
  }

  function handleSaveToken(e) {
    e.preventDefault();
    const saved = saveStoredPat(tokenInput, storageMode);
    setHasStoredToken(Boolean(saved.token));
    setIsSaved(true);
    setTimeout(() => {
      setIsSaved(false);
      if (isControlledModal) {
        onCloseTokenModal?.();
      } else {
        setInternalModalOpen(false);
      }
    }, 800);
  }

  function handleClearToken() {
    clearStoredPat();
    setTokenInput("");
    setStorageMode("session");
    setHasStoredToken(false);
    setIsSaved(true);
    setTimeout(() => {
      setIsSaved(false);
      if (isControlledModal) {
        onCloseTokenModal?.();
      } else {
        setInternalModalOpen(false);
      }
    }, 800);
  }

  return (
    <>
      <motion.nav
        initial={false}
        animate={{ y: 0, opacity: 1 }}
        style={{
          position: "sticky",
          top: 0,
          zIndex: 100,
          background: "rgba(20, 21, 25, 0.9)",
          backdropFilter: "blur(24px)",
          WebkitBackdropFilter: "blur(24px)",
          borderBottom: "1px solid var(--purple-border)",
        }}
      >
        <div className="container navbar-inner" style={{ height: 64, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          {/* Logo */}
          <button
            type="button"
            onClick={onReset}
            style={{ background: "none", border: "none", cursor: "pointer", display: "flex", alignItems: "center", gap: 10, minWidth: 0, flexShrink: 1 }}
          >
            <div style={{
              width: 36, height: 36,
              borderRadius: 10,
              background: theme.gradients.primary,
              display: "flex", alignItems: "center", justifyContent: "center",
              boxShadow: "0 6px 16px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(255, 212, 59, 0.35)",
            }}>
              <Activity size={18} color="#141519" strokeWidth={2.5} />
            </div>
            <div style={{ textAlign: "left" }}>
              <div style={{ fontFamily: "var(--font-head)", fontWeight: 700, fontSize: 17, color: "var(--text-primary)", lineHeight: 1 }}>
                RepoMedic
              </div>
              <div style={{ fontSize: 9.5, color: "var(--purple-soft)", fontWeight: 700, letterSpacing: "0.09em", lineHeight: 1.4, textTransform: "uppercase" }}>
                Dashboard
              </div>
            </div>
          </button>

          {/* Nav Items */}
          <div className="navbar-actions" style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
            <div className="flex items-center hide-tablet">
              <NavPill icon={<Shield size={13} />} label="Security" />
              <NavPill icon={<Zap size={13} />} label="Performance" />
              <NavPill icon={<GitBranch size={13} />} label="Insights" />
            </div>

            <div className="hide-tablet" style={{ width: 1, height: 24, background: "var(--border)", margin: "0 8px" }} />

            {/* Remaining GitHub API quota badge (shown once live headers are observed) */}
            {hasQuotaNumbers && (
              <div
                className="navbar-quota-badge"
                aria-label="GitHub API remaining quota"
                title={
                  quotaLimit !== null
                    ? `GitHub API quota: ${activeQuota.remaining} of ${quotaLimit} requests remaining${activeQuota.resetAtMs ? ` (resets ${new Date(activeQuota.resetAtMs).toLocaleTimeString()})` : ""}`
                    : `GitHub API quota: ${activeQuota.remaining} requests remaining`
                }
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  padding: "5px 10px",
                  borderRadius: 100,
                  fontFamily: "var(--font-mono)",
                  fontSize: 11.5,
                  fontWeight: 600,
                  whiteSpace: "nowrap",
                  background:
                    quotaTone === "danger"
                      ? "rgba(229,107,111,0.12)"
                      : quotaTone === "warning"
                        ? "rgba(240,168,66,0.12)"
                        : "var(--purple-bg)",
                  border: `1px solid ${
                    quotaTone === "danger"
                      ? "rgba(229,107,111,0.34)"
                      : quotaTone === "warning"
                        ? "rgba(240,168,66,0.34)"
                        : "var(--purple-border)"
                  }`,
                  color:
                    quotaTone === "danger"
                      ? "var(--status-danger)"
                      : quotaTone === "warning"
                        ? "var(--status-warning)"
                        : "var(--purple-light)",
                }}
              >
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: "50%",
                    background:
                      quotaTone === "danger"
                        ? "var(--status-danger)"
                        : quotaTone === "warning"
                          ? "var(--status-warning)"
                          : "var(--status-success)",
                    flexShrink: 0,
                  }}
                />
                <span>
                  {quotaLimit !== null ? `${activeQuota.remaining}/${quotaLimit}` : activeQuota.remaining}
                </span>
                {quotaTone === "danger" && resetTimeText ? (
                  <span className="hide-mobile-xs" style={{ color: "var(--status-danger)", fontFamily: "var(--font-sans)", fontSize: 10.5 }}>
                    · resets {resetTimeText}
                  </span>
                ) : (
                  <span className="hide-mobile" style={{ color: "var(--text-muted)", fontFamily: "var(--font-sans)", fontSize: 11 }}>
                    quota
                  </span>
                )}
              </div>
            )}

            {/* GitHub App Auth / Privacy button */}
            {typeof onOpenAccountModal === "function" && (
              <button
                type="button"
                onClick={onOpenAccountModal}
                data-testid="navbar-auth-btn"
                className="btn-ghost navbar-action-btn"
                aria-label={
                  authState?.authenticated && authState?.user?.login
                    ? `GitHub App account (@${authState.user.login})`
                    : "GitHub App Sign-In and Privacy Consent Settings"
                }
                style={{
                  fontSize: 13,
                  padding: "7px 12px",
                  borderColor: authState?.authenticated ? "rgba(82, 196, 138, 0.45)" : "var(--purple-border)",
                  background: authState?.authenticated ? "rgba(82, 196, 138, 0.1)" : "rgba(130, 117, 143, 0.12)",
                  color: authState?.authenticated ? "#52C48A" : "var(--text-primary)",
                }}
                title="GitHub App Sign-In and Privacy Consent Settings"
              >
                <Shield size={13} />
                <span className="hide-mobile">
                  {authState?.authenticated && authState?.user?.login
                    ? `@${authState.user.login}`
                    : "GitHub App"}
                </span>
              </button>
            )}

            {/* Token settings trigger button */}
            <button
              type="button"
              onClick={handleOpenModal}
              className="btn-ghost navbar-action-btn"
              aria-label="GitHub API Token Authentication"
              style={{
                fontSize: 13,
                padding: "7px 12px",
                borderColor: hasStoredToken ? "var(--gold-border)" : "var(--border)",
                background: hasStoredToken ? "var(--gold-bg)" : "rgba(255,255,255,0.03)",
                color: hasStoredToken ? "var(--gold)" : "var(--text-secondary)",
              }}
              title="GitHub API Authentication Settings"
            >
              <Key size={13} />
              <span className="hide-mobile">API Token</span>
            </button>

            <a
              href="https://github.com/26Naitik/repomedic-ai"
              target="_blank"
              rel="noopener noreferrer"
              className="btn-ghost navbar-action-btn"
              aria-label="Star RepoMedic on GitHub"
              title="Star RepoMedic on GitHub"
              style={{ fontSize: 13, padding: "7px 14px" }}
            >
              <Star size={13} />
              <span className="hide-mobile">Star on GitHub</span>
            </a>
          </div>
        </div>
      </motion.nav>

      {/* API Token Settings Modal */}
      <AnimatePresence>
        {isTokenModalOpen && (
          <div
            style={{
              position: "fixed",
              inset: 0,
              zIndex: 200,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: "rgba(0, 0, 0, 0.7)",
              backdropFilter: "blur(8px)",
            }}
            onClick={closeModal}
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0, y: 10 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.95, opacity: 0, y: 10 }}
              transition={{ duration: 0.2 }}
              style={{
                maxWidth: 460,
                width: "92%",
                background: "var(--bg-surface)",
                border: "1px solid var(--purple-border)",
                borderRadius: "20px",
                boxShadow: "0 24px 60px rgba(0,0,0,0.65)",
                padding: 28,
                position: "relative",
              }}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Close Button */}
              <button
                type="button"
                aria-label="Close token settings"
                onClick={closeModal}
                style={{
                  position: "absolute",
                  top: 20,
                  right: 20,
                  background: "rgba(255,255,255,0.04)",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  width: 30,
                  height: 30,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  color: "var(--text-muted)",
                }}
              >
                <X size={16} />
              </button>

              <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16 }}>
                <div
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 12,
                    background: "var(--purple-bg)",
                    border: "1px solid var(--purple-border)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Lock size={18} color="var(--purple-soft)" />
                </div>
                <div>
                  <h3 style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700 }}>GitHub API Authentication</h3>
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>Bypass default 60 requests/hour limit</span>
                </div>
              </div>

              <p style={{ fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.6, marginBottom: 20 }}>
                GitHub imposes a strict limit of 60 unauthenticated requests/hour per IP. Paste a <strong style={{ color: "var(--text-primary)" }}>Personal Access Token (PAT)</strong> to increase your limit to <strong style={{ color: "var(--gold)" }}>5,000 requests/hour</strong>.
              </p>

              <div
                style={{
                  background: "var(--purple-bg)",
                  border: "1px solid var(--purple-border)",
                  borderRadius: 12,
                  padding: "12px 14px",
                  fontSize: 12.5,
                  color: "var(--text-secondary)",
                  lineHeight: 1.5,
                  marginBottom: 18,
                }}
              >
                🔒 Privacy First: Your token is saved only in your browser (<code>{storageMode === "local" ? "localStorage" : "sessionStorage"}</code>) and sent directly to the official GitHub API (<code>api.github.com</code>).
              </div>

              <form onSubmit={handleSaveToken}>
                <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 16 }}>
                  <label htmlFor="pat-token-input" style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
                    GitHub Personal Access Token
                  </label>
                  <input
                    id="pat-token-input"
                    name="githubPat"
                    type="password"
                    autoComplete="off"
                    placeholder="github_pat_..."
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    className="input-neon"
                    style={{ fontSize: 13, letterSpacing: tokenInput ? "0.15em" : "normal" }}
                  />
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    Create a token with 0 scopes (fine-grained or classic) at{" "}
                    <a href="https://github.com/settings/tokens" target="_blank" rel="noopener noreferrer" style={{ color: "var(--gold)", textDecoration: "none" }}>
                      github.com/settings/tokens
                    </a>.
                  </span>
                </div>

                {/* Storage persistence selection */}
                <fieldset style={{ border: "none", padding: 0, margin: "0 0 20px" }}>
                  <legend style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)", marginBottom: 8 }}>
                    Token Storage Mode
                  </legend>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    {[
                      { id: "session", title: "Session only", desc: "Clears when tab closes (Recommended)" },
                      { id: "local", title: "Remember device", desc: "Persists in localStorage" },
                    ].map((opt) => {
                      const active = storageMode === opt.id;
                      return (
                        <label
                          key={opt.id}
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            gap: 2,
                            padding: "10px 12px",
                            borderRadius: 10,
                            cursor: "pointer",
                            border: `1px solid ${active ? "var(--gold-border)" : "var(--border-subtle)"}`,
                            background: active ? "var(--gold-bg)" : "rgba(255,255,255,0.02)",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, color: active ? "var(--gold)" : "var(--text-primary)" }}>
                            <input
                              id={`pat-storage-${opt.id}`}
                              type="radio"
                              name="pat-storage-mode"
                              value={opt.id}
                              checked={active}
                              onChange={() => setStorageMode(opt.id)}
                              style={{ accentColor: "#FFD43B" }}
                            />
                            {opt.title}
                          </div>
                          <span style={{ fontSize: 10.5, color: "var(--text-muted)", paddingLeft: 18 }}>
                            {opt.desc}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </fieldset>

                <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
                  {hasStoredToken && (
                    <button type="button" className="btn-ghost" onClick={handleClearToken} style={{ fontSize: 13, padding: "8px 16px" }}>
                      Clear Token
                    </button>
                  )}
                  <button type="submit" className="btn-primary" style={{ fontSize: 13, padding: "8px 24px" }} disabled={isSaved}>
                    {isSaved ? "Saved! ✓" : "Save Changes"}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </>
  );
}

function NavPill({ icon, label }) {
  return (
    <div style={{
      display: "flex", alignItems: "center", gap: 5,
      padding: "6px 12px",
      borderRadius: 100,
      fontSize: 13,
      color: "var(--text-secondary)",
      cursor: "default",
      transition: "all 0.2s",
    }}
    onMouseEnter={e => { e.currentTarget.style.color = "var(--text-primary)"; e.currentTarget.style.background = "var(--purple-bg)"; }}
    onMouseLeave={e => { e.currentTarget.style.color = "var(--text-secondary)"; e.currentTarget.style.background = "transparent"; }}
    >
      <span style={{ color: "var(--purple-soft)", display: "inline-flex" }}>{icon}</span>
      <span style={{ fontWeight: 500 }} className="hide-tablet">{label}</span>
    </div>
  );
}
