import { useState } from "react";
import {
  X,
  GitPullRequest,
  AlertTriangle,
  ShieldAlert,
  Loader2,
  ExternalLink,
  RefreshCw,
  CheckCircle2,
  XCircle,
  GitMerge,
} from "lucide-react";

const STATUS_BADGE = {
  suggested: { label: "Draft Diff", color: "#E7C84B", bg: "rgba(231, 200, 75, 0.14)" },
  pr_opening: { label: "Opening PR…", color: "#6FA8DC", bg: "rgba(111, 168, 220, 0.14)" },
  pr_opened: { label: "PR Opened", color: "#6FA8DC", bg: "rgba(111, 168, 220, 0.14)" },
  ci_pending: { label: "CI Pending", color: "#F0A842", bg: "rgba(240, 168, 66, 0.14)" },
  ci_passed: { label: "CI Passed", color: "#52C48A", bg: "rgba(82, 196, 138, 0.14)" },
  ci_failed: { label: "CI Failed", color: "#E56B6F", bg: "rgba(229, 107, 111, 0.14)" },
  merged: { label: "Merged", color: "#82758F", bg: "rgba(130, 117, 143, 0.22)" },
  closed_unmerged: { label: "Closed (Unmerged)", color: "var(--text-muted)", bg: "rgba(255,255,255,0.06)" },
  superseded: { label: "Superseded (Stale SHA)", color: "#F0A842", bg: "rgba(240, 168, 66, 0.12)" },
  failed: { label: "PR Failed", color: "#E56B6F", bg: "rgba(229, 107, 111, 0.14)" },
};

function safeExternalUrl(raw) {
  if (typeof raw !== "string") return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

export default function FixSuggestionModal({
  isOpen,
  onClose,
  fixModalState,
  onOpenFixPr,
  onSyncFixStatus,
}) {
  const [confirmedForKey, setConfirmedForKey] = useState(null);

  const suggestion = fixModalState?.suggestion || null;
  const suggestionId = suggestion?.id || null;
  const currentConfirmKey = isOpen && suggestionId ? suggestionId : null;
  const confirmed = Boolean(currentConfirmKey && confirmedForKey === currentConfirmKey);

  if (!isOpen) return null;

  const isLoadingSuggest = fixModalState?.status === "loading_suggest";
  const isOpeningPr = fixModalState?.status === "opening_pr";
  const isSyncing = fixModalState?.status === "syncing";
  const errorMsg = fixModalState?.error || null;
  const canOpenPr = Boolean(fixModalState?.canOpenPr);
  const missingWritePerms = Boolean(fixModalState?.missingWritePermissions);
  const installUrl = safeExternalUrl(fixModalState?.installUrl);
  const prUrl = safeExternalUrl(suggestion?.prUrl);
  const meta = suggestion?.metadata || {};
  const badge = STATUS_BADGE[suggestion?.status] || STATUS_BADGE.suggested;

  const hasOpenPr =
    suggestion?.prNumber != null &&
    ["pr_opened", "ci_pending", "ci_passed", "ci_failed", "merged", "closed_unmerged"].includes(
      suggestion?.status
    );

  const diffLines =
    typeof suggestion?.diffPatch === "string" ? suggestion.diffPatch.split("\n") : [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Deterministic Fix Suggestion and PR Preview"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 80,
        background: "rgba(18, 17, 22, 0.78)",
        backdropFilter: "blur(6px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div
        className="glass-card"
        style={{
          width: "100%",
          maxWidth: 720,
          maxHeight: "90vh",
          overflowY: "auto",
          padding: "24px 26px",
          background: "#24232B",
          border: "1px solid rgba(130, 117, 143, 0.42)",
          boxShadow: "0 20px 60px rgba(0,0,0,0.5)",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, marginBottom: 14 }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 4 }}>
              <GitPullRequest size={18} color="#E7C84B" />
              <h3 style={{ margin: 0, fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700, color: "#FFFFFF" }}>
                Deterministic Fix Suggestion
              </h3>
              {suggestion && (
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    padding: "2px 9px",
                    borderRadius: 999,
                    background: badge.bg,
                    color: badge.color,
                  }}
                >
                  {badge.label}
                </span>
              )}
              {suggestion?.evidenceLevel && (
                <span
                  style={{
                    fontSize: 10.5,
                    fontFamily: "var(--font-mono)",
                    padding: "2px 8px",
                    borderRadius: 999,
                    background: "rgba(130, 117, 143, 0.2)",
                    color: "#D8CFE0",
                  }}
                >
                  {suggestion.evidenceLevel}
                </span>
              )}
            </div>
            {suggestion && (
              <div style={{ fontSize: 12.5, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
                {suggestion.filePath} · base {suggestion.baseCommitSha?.slice(0, 7)} ({suggestion.targetBranch}) · {suggestion.evidenceId}
              </div>
            )}
          </div>

          <button
            type="button"
            className="btn-ghost"
            onClick={onClose}
            aria-label="Close fix suggestion modal"
            style={{ padding: 6 }}
          >
            <X size={18} />
          </button>
        </div>

        {isLoadingSuggest && (
          <div style={{ padding: "36px 12px", textAlign: "center", color: "var(--text-secondary)" }}>
            <Loader2 size={28} color="#E7C84B" className="animate-spin" style={{ margin: "0 auto 10px", display: "block" }} />
            Validating pinned repository evidence and generating minimal deterministic diff…
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 10,
              padding: "12px 14px",
              borderRadius: 10,
              background: "rgba(229, 107, 111, 0.12)",
              border: "1px solid rgba(229, 107, 111, 0.35)",
              color: "#F8D7DA",
              fontSize: 13,
              marginBottom: 14,
            }}
          >
            <AlertTriangle size={16} color="#E56B6F" style={{ flexShrink: 0, marginTop: 2 }} />
            <div>{errorMsg}</div>
          </div>
        )}

        {!isLoadingSuggest && suggestion && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: "#FFFFFF" }}>{suggestion.title}</div>
            <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.55 }}>
              {suggestion.rationale}
            </p>

            {meta.rotationRequired && meta.rotationWarning && (
              <div
                data-testid="secret-rotation-warning"
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 10,
                  padding: "11px 14px",
                  borderRadius: 10,
                  background: "rgba(231, 200, 75, 0.12)",
                  border: "1px solid rgba(231, 200, 75, 0.35)",
                  fontSize: 12.5,
                  color: "#F5E7A1",
                  lineHeight: 1.5,
                }}
              >
                <ShieldAlert size={16} color="#E7C84B" style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{meta.rotationWarning}</span>
              </div>
            )}

            {meta.lockfileSyncRequired && (
              <div
                style={{
                  padding: "10px 14px",
                  borderRadius: 10,
                  background: "rgba(130, 117, 143, 0.16)",
                  border: "1px solid rgba(130, 117, 143, 0.36)",
                  fontSize: 12.5,
                  color: "var(--text-secondary)",
                  lineHeight: 1.5,
                }}
              >
                RepoMedic updates <code>package.json</code> cleanly without fabricating <code>package-lock.json</code> hashes or executing package managers. Refresh your lockfile in CI or locally via <code>npm install</code>.
              </div>
            )}

            <div>
              <div style={{ fontSize: 11.5, fontWeight: 700, color: "var(--text-muted)", marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.06em" }}>
                Validated Unified Diff Preview
              </div>
              <pre
                data-testid="fix-diff-preview"
                style={{
                  margin: 0,
                  padding: "12px 14px",
                  borderRadius: 10,
                  background: "#18171D",
                  border: "1px solid rgba(130, 117, 143, 0.28)",
                  fontFamily: "var(--font-mono)",
                  fontSize: 12,
                  lineHeight: 1.55,
                  overflowX: "auto",
                }}
              >
                {diffLines.map((line, idx) => {
                  const isAdd = line.startsWith("+") && !line.startsWith("+++ ");
                  const isDel = line.startsWith("-") && !line.startsWith("--- ");
                  return (
                    <div
                      key={`${suggestion.id}:line:${idx}`}
                      style={{
                        color: isAdd ? "#69DB7C" : isDel ? "#FF8787" : "#C9C5D4",
                        background: isAdd
                          ? "rgba(82, 196, 138, 0.1)"
                          : isDel
                            ? "rgba(229, 107, 111, 0.1)"
                            : "transparent",
                        padding: "0 4px",
                      }}
                    >
                      {line}
                    </div>
                  );
                })}
              </pre>
            </div>

            {hasOpenPr && (
              <div
                data-testid="fix-pr-status-card"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 10,
                  padding: "12px 14px",
                  borderRadius: 10,
                  background: "rgba(82, 196, 138, 0.08)",
                  border: "1px solid rgba(82, 196, 138, 0.28)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  {suggestion.status === "merged" ? (
                    <GitMerge size={16} color="#82758F" />
                  ) : suggestion.status === "ci_failed" || suggestion.status === "closed_unmerged" ? (
                    <XCircle size={16} color="#E56B6F" />
                  ) : (
                    <CheckCircle2 size={16} color="#52C48A" />
                  )}
                  <span style={{ fontSize: 13, fontWeight: 600, color: "#FFFFFF" }}>
                    Pull Request #{suggestion.prNumber} · {badge.label}
                  </span>
                  {prUrl && (
                    <a
                      href={prUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{
                        fontSize: 12.5,
                        color: "#E7C84B",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        textDecoration: "none",
                      }}
                    >
                      View on GitHub <ExternalLink size={12} />
                    </a>
                  )}
                </div>

                {typeof onSyncFixStatus === "function" && (
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={isSyncing}
                    onClick={() => onSyncFixStatus(suggestion)}
                    style={{ fontSize: 12, display: "inline-flex", alignItems: "center", gap: 6 }}
                  >
                    <RefreshCw size={12} className={isSyncing ? "animate-spin" : ""} />
                    {isSyncing ? "Syncing…" : "Refresh CI / Merge Status"}
                  </button>
                )}
              </div>
            )}

            {!hasOpenPr && missingWritePerms && (
              <div
                style={{
                  padding: "12px 14px",
                  borderRadius: 10,
                  background: "rgba(240, 168, 66, 0.1)",
                  border: "1px solid rgba(240, 168, 66, 0.35)",
                  fontSize: 12.5,
                  color: "var(--text-secondary)",
                }}
              >
                GitHub App installation currently lacks <code>contents: write</code> and/or <code>pull_requests: write</code> permissions. PR creation is disabled until an owner approves the permission update.
                {installUrl && (
                  <a
                    href={installUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ color: "#E7C84B", marginLeft: 8, fontWeight: 600 }}
                  >
                    Update App Permissions
                  </a>
                )}
              </div>
            )}

            {!hasOpenPr && canOpenPr && (
              <div
                style={{
                  padding: "12px 14px",
                  borderRadius: 10,
                  background: "rgba(255,255,255,0.03)",
                  border: "1px solid rgba(130, 117, 143, 0.25)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <label style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 12.5, color: "var(--text-secondary)", cursor: "pointer" }}>
                  <input
                    id="confirm-fix-pr-checkbox"
                    name="confirmOpenPr"
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) => setConfirmedForKey(e.target.checked ? currentConfirmKey : null)}
                    style={{ marginTop: 3 }}
                  />
                  <span>
                    I confirm creating a commit on a new RepoMedic fix branch and opening a Pull Request on GitHub so the repository&apos;s own CI can verify this patch.
                  </span>
                </label>

                <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
                  <button type="button" className="btn-ghost" onClick={onClose} style={{ fontSize: 13 }}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn-primary"
                    data-testid="confirm-open-fix-pr-btn"
                    disabled={!confirmed || isOpeningPr}
                    onClick={() => onOpenFixPr?.(suggestion)}
                    style={{ fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6 }}
                  >
                    {isOpeningPr ? (
                      <>
                        <Loader2 size={14} className="animate-spin" />
                        Opening Pull Request…
                      </>
                    ) : (
                      <>
                        <GitPullRequest size={14} />
                        Open Fix PR
                      </>
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
