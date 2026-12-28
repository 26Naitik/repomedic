import { useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  GitBranch,
  Lock,
  LogOut,
  Shield,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { getGitHubAppLoginUrl } from "../services/authApi";

export default function AuthConsentModal({
  isOpen,
  onClose,
  authState,
  onUpdatePreferences,
  onLogout,
  onDeleteAccount,
  onSelectPrivateRepo,
}) {
  const [busyAction, setBusyAction] = useState(null);
  const [statusError, setStatusError] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  if (!isOpen) return null;

  const authenticated = Boolean(authState?.authenticated && authState?.user);
  const user = authState?.user || null;
  const installations = Array.isArray(authState?.installations) ? authState.installations : [];

  async function handleToggle(patch) {
    if (!onUpdatePreferences) return;
    setBusyAction("consent");
    setStatusError(null);
    try {
      await onUpdatePreferences(patch);
    } catch (err) {
      setStatusError(err?.message || "Failed to update privacy settings.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleLogoutClick() {
    if (!onLogout) return;
    setBusyAction("logout");
    setStatusError(null);
    try {
      await onLogout();
      onClose?.();
    } catch (err) {
      setStatusError(err?.message || "Failed to sign out.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDeleteAccountClick() {
    if (!onDeleteAccount) return;
    setBusyAction("delete");
    setStatusError(null);
    try {
      await onDeleteAccount();
      setConfirmDelete(false);
      onClose?.();
    } catch (err) {
      setStatusError(err?.message || "Failed to delete account data.");
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="GitHub App Account and Privacy Consent"
      data-testid="auth-consent-modal"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 220,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(0, 0, 0, 0.72)",
        backdropFilter: "blur(8px)",
        padding: 16,
      }}
      onClick={onClose}
    >
      <div
        style={{
          maxWidth: 540,
          width: "100%",
          maxHeight: "90vh",
          overflowY: "auto",
          background: "#24232B",
          border: "1px solid rgba(130, 117, 143, 0.45)",
          borderRadius: 20,
          padding: 26,
          boxShadow: "0 24px 64px rgba(0,0,0,0.65)",
          color: "var(--text-primary)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 18 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Shield size={18} color="#E7C84B" />
            <h2 style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700, margin: 0 }}>
              GitHub App &amp; Data Privacy Controls
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close account and consent dialog"
            style={{
              background: "none",
              border: "none",
              color: "var(--text-muted)",
              cursor: "pointer",
              padding: 4,
            }}
          >
            <X size={18} />
          </button>
        </div>

        {statusError && (
          <div
            role="alert"
            style={{
              padding: "10px 12px",
              borderRadius: 10,
              background: "rgba(229, 107, 111, 0.12)",
              border: "1px solid rgba(229, 107, 111, 0.4)",
              fontSize: 12.5,
              marginBottom: 14,
            }}
          >
            {statusError}
          </div>
        )}

        {!authenticated ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <p style={{ fontSize: 13.5, color: "var(--text-secondary)", lineHeight: 1.6, margin: 0 }}>
              Sign in with the read-only RepoMedic GitHub App (<strong>contents, metadata, pull_requests: read</strong>)
              to analyze authorized private repositories, store server-side scan trends, and control per-service privacy
              consent. Public repositories remain inspectable without signing in.
            </p>
            <a
              href={getGitHubAppLoginUrl("/")}
              data-testid="github-app-signin-link"
              className="btn-primary"
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                textDecoration: "none",
                padding: "11px 18px",
                fontSize: 13.5,
                fontWeight: 700,
              }}
            >
              <GitBranch size={15} />
              Sign in with GitHub App
            </a>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {/* Signed-in identity */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "12px 14px",
                borderRadius: 12,
                background: "rgba(255,255,255,0.03)",
                border: "1px solid rgba(130, 117, 143, 0.3)",
                flexWrap: "wrap",
              }}
            >
              <div>
                <div style={{ fontSize: 13.5, fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                  <CheckCircle2 size={14} color="#52C48A" />
                  Signed in as @{user.login}
                </div>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                  Encrypted HTTP-only session · Read-only GitHub App
                </div>
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                {authState.installUrl && (
                  <a
                    href={authState.installUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="btn-ghost"
                    style={{ fontSize: 12, textDecoration: "none" }}
                  >
                    Manage App
                    <ExternalLink size={12} />
                  </a>
                )}
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={busyAction !== null}
                  onClick={handleLogoutClick}
                  style={{ fontSize: 12 }}
                >
                  <LogOut size={12} />
                  Sign out
                </button>
              </div>
            </div>

            {/* Separate Consent Disclosures (M5.3) */}
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ fontSize: 12, fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.06em", color: "#E7C84B" }}>
                Explicit Data-Sharing Controls (Private &amp; Authenticated)
              </div>

              <label
                style={{
                  display: "flex",
                  gap: 10,
                  alignItems: "flex-start",
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid rgba(130, 117, 143, 0.3)",
                  background: "rgba(255,255,255,0.02)",
                  cursor: "pointer",
                }}
              >
                <input
                  id="consent-ai-code"
                  name="aiCodeConsent"
                  type="checkbox"
                  checked={Boolean(user.aiCodeConsent)}
                  disabled={busyAction !== null}
                  onChange={(e) => handleToggle({ aiCodeConsent: e.target.checked })}
                  style={{ marginTop: 3 }}
                />
                <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                  <strong style={{ display: "flex", alignItems: "center", gap: 5 }}>
                    <Sparkles size={13} color="#E7C84B" />
                    Gemini AI Code Processing Consent
                  </strong>
                  <span style={{ color: "var(--text-muted)" }}>
                    Explicitly authorize sending sanitized repository evidence, AST symbols, and bounded slices to
                    Google Gemini for Explain, Ask, and AI Triage. Never implicitly enables other services.
                  </span>
                </div>
              </label>

              <label
                style={{
                  display: "flex",
                  gap: 10,
                  alignItems: "flex-start",
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid rgba(130, 117, 143, 0.3)",
                  background: "rgba(255,255,255,0.02)",
                  cursor: "pointer",
                }}
              >
                <input
                  id="consent-deterministic-only"
                  name="deterministicOnly"
                  type="checkbox"
                  checked={Boolean(user.deterministicOnly)}
                  disabled={busyAction !== null}
                  onChange={(e) => handleToggle({ deterministicOnly: e.target.checked })}
                  style={{ marginTop: 3 }}
                />
                <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                  <strong style={{ display: "flex", alignItems: "center", gap: 5 }}>
                    <Lock size={13} color="#F0A842" />
                    Deterministic-Only Mode (Do Not Send Code to AI)
                  </strong>
                  <span style={{ color: "var(--text-muted)" }}>
                    Blocks all AI/LLM features cleanly while still running Scoring v2, lockfile checks, and AST static scanning.
                  </span>
                </div>
              </label>

              <label
                style={{
                  display: "flex",
                  gap: 10,
                  alignItems: "flex-start",
                  padding: "10px 12px",
                  borderRadius: 10,
                  border: "1px solid rgba(130, 117, 143, 0.3)",
                  background: "rgba(255,255,255,0.02)",
                  cursor: "pointer",
                }}
              >
                <input
                  id="consent-osv-lookup"
                  name="osvLookupConsent"
                  type="checkbox"
                  checked={Boolean(user.osvLookupConsent)}
                  disabled={busyAction !== null}
                  onChange={(e) => handleToggle({ osvLookupConsent: e.target.checked })}
                  style={{ marginTop: 3 }}
                />
                <div style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                  <strong>OSV.dev Dependency Metadata Lookup (Separate Opt-Out)</strong>
                  <br />
                  <span style={{ color: "var(--text-muted)" }}>
                    Queries only <code>(ecosystem, package_name, exact_version)</code> against OSV.dev — never repo source or repository name. Uncheck to opt out cleanly.
                  </span>
                </div>
              </label>

              <div
                style={{
                  padding: "8px 12px",
                  borderRadius: 10,
                  background: "rgba(130, 117, 143, 0.12)",
                  fontSize: 11.5,
                  color: "var(--text-secondary)",
                }}
              >
                <strong>OpenSSF Scorecard Policy:</strong> Automatically skipped for all private repositories so private <code>owner/repo</code> identities are never queried externally.
              </div>
            </div>

            {/* Installations & authorized private repos */}
            <div>
              <div style={{ fontSize: 12, fontWeight: 700, color: "var(--text-muted)", marginBottom: 8 }}>
                Authorized GitHub App Installations ({installations.length})
              </div>
              {installations.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  No installations synced yet. Click Manage App above to install RepoMedic on repositories.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {installations.map((inst) => (
                    <div
                      key={inst.installationId}
                      style={{
                        padding: "10px 12px",
                        borderRadius: 10,
                        border: "1px solid rgba(255,255,255,0.08)",
                        background: "rgba(255,255,255,0.02)",
                      }}
                    >
                      <div style={{ fontSize: 12.5, fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                        <span>@{inst.accountLogin}</span>
                        {(inst.suspended || inst.revoked) && (
                          <span style={{ color: "#E56B6F", fontSize: 11 }}>
                            ({inst.revoked ? "Revoked" : "Suspended"})
                          </span>
                        )}
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                        {(inst.repositories || []).slice(0, 12).map((r) => (
                          <button
                            key={r.fullName}
                            type="button"
                            disabled={inst.suspended || inst.revoked}
                            onClick={() => {
                              onSelectPrivateRepo?.(`https://github.com/${r.fullName}`);
                              onClose?.();
                            }}
                            style={{
                              fontSize: 11,
                              fontFamily: "var(--font-mono)",
                              padding: "3px 8px",
                              borderRadius: 6,
                              border: "1px solid rgba(231, 200, 75, 0.35)",
                              background: "rgba(231, 200, 75, 0.08)",
                              color: "#E7C84B",
                              cursor: inst.suspended || inst.revoked ? "not-allowed" : "pointer",
                            }}
                          >
                            {r.isPrivate ? "🔒 " : ""}
                            {r.fullName}
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* M5.5 Data Deletion Control */}
            <div style={{ borderTop: "1px solid rgba(255,255,255,0.08)", paddingTop: 14 }}>
              {!confirmDelete ? (
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={busyAction !== null}
                  onClick={() => setConfirmDelete(true)}
                  style={{ color: "#E56B6F", borderColor: "rgba(229, 107, 111, 0.35)", fontSize: 12 }}
                >
                  <Trash2 size={13} />
                  Delete Account &amp; Server History Data
                </button>
              ) : (
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <ShieldAlert size={14} color="#E56B6F" />
                  <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                    Permanently purge sessions, private snapshots, and chat history?
                  </span>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={handleDeleteAccountClick}
                    style={{
                      padding: "5px 12px",
                      borderRadius: 8,
                      border: "1px solid #E56B6F",
                      background: "rgba(229, 107, 111, 0.2)",
                      color: "#E56B6F",
                      fontSize: 12,
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    Confirm Delete All
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setConfirmDelete(false)}
                    style={{ fontSize: 12 }}
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
