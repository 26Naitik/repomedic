import { motion } from "framer-motion";
import { AlertTriangle, RefreshCw, Wifi, Lock, Search, Server, Key, Clock } from "lucide-react";

const ERROR_CONFIG = {
  not_found: {
    icon: <Search size={36} color="#C98B2B" />,
    color: "var(--neon-orange)",
    title: "Repository Not Found",
    hint: "Make sure the repository exists and is public. Private repos require authentication (coming soon).",
  },
  timeout: {
    icon: <Clock size={36} color="#C98B2B" />,
    color: "var(--neon-orange)",
    title: "GitHub API Request Timed Out",
    hint: "The GitHub API took too long to respond. Retry in a moment or check your connection.",
  },
  rate_limit: {
    icon: <Lock size={36} color="#B85C5C" />,
    color: "var(--neon-red)",
    title: "API Rate Limit Reached",
    hint: "GitHub allows 60 unauthenticated requests per hour. Wait until reset or add a Personal Access Token.",
  },
  secondary_rate_limit: {
    icon: <AlertTriangle size={36} color="#C98B2B" />,
    color: "var(--neon-orange)",
    title: "Secondary Rate Limit",
    hint: "GitHub temporarily throttled requests to protect its API. Pause briefly and retry.",
  },
  rate_limit_unknown: {
    icon: <AlertTriangle size={36} color="#C98B2B" />,
    color: "var(--neon-orange)",
    title: "Rate Limit Reached",
    hint: "GitHub temporarily limited requests. Wait before retrying or add a Personal Access Token.",
  },
  forbidden: {
    icon: <Lock size={36} color="#B85C5C" />,
    color: "var(--neon-red)",
    title: "Access Forbidden (403)",
    hint: "GitHub denied access to this repository or endpoint (e.g., SAML/SSO restriction or insufficient token scope).",
  },
  unauthorized: {
    icon: <AlertTriangle size={36} color="#C98B2B" />,
    color: "var(--neon-orange)",
    title: "Authentication Failed (401)",
    hint: "Your stored GitHub Personal Access Token appears invalid or expired. Update or clear it via API Token settings.",
  },
  invalid_url: {
    icon: <AlertTriangle size={36} color="#C98B2B" />,
    color: "var(--neon-orange)",
    title: "Invalid GitHub URL",
    hint: 'The URL must point to a GitHub repository. Example: https://github.com/facebook/react',
  },
  offline: {
    icon: <Wifi size={36} color="#B85C5C" />,
    color: "var(--neon-red)",
    title: "No Internet Connection",
    hint: "Check your network connection and try again.",
  },
  server_error: {
    icon: <Server size={36} color="#B85C5C" />,
    color: "var(--neon-red)",
    title: "GitHub Server Error",
    hint: "GitHub's API is having issues. Try again in a few moments.",
  },
  unknown: {
    icon: <AlertTriangle size={36} color="#C98B2B" />,
    color: "var(--neon-orange)",
    title: "Something Went Wrong",
    hint: "An unexpected error occurred. Check the console for details.",
  },
};

export default function ErrorScreen({ error, onReset, lastUrl, onOpenTokenSettings = null }) {
  const cfg = ERROR_CONFIG[error?.type] || ERROR_CONFIG.unknown;
  const showTokenCta =
    typeof onOpenTokenSettings === "function" &&
    (error?.type === "rate_limit" ||
      error?.type === "rate_limit_unknown" ||
      error?.type === "secondary_rate_limit" ||
      error?.type === "forbidden" ||
      error?.type === "unauthorized");

  return (
    <motion.div
      initial={{ opacity: 0, y: 24 }}
      animate={{ opacity: 1, y: 0 }}
      style={{
        minHeight: "calc(100vh - 64px)",
        display: "flex", alignItems: "center", justifyContent: "center",
        padding: "40px 24px",
      }}
    >
      <div className="glass-card" style={{ maxWidth: 540, width: "100%", textAlign: "center", padding: "36px 28px" }}>
        {/* Error mascot */}
        <motion.div
          initial={false}
          animate={{ y: [0, -4, 0] }}
          transition={{ repeat: Infinity, duration: 3, ease: "easeInOut" }}
          style={{ display: "flex", justifyContent: "center", marginBottom: 24 }}
        >
          <picture>
            <source srcSet="/sad_medic.webp" type="image/webp" />
            <img
              src="/sad_medic.png"
              alt="Sad Mascot"
              width={136}
              height={136}
              decoding="async"
              style={{
                display: "block",
                width: 136,
                maxWidth: "100%",
                aspectRatio: "1 / 1",
                height: "auto",
                filter: "drop-shadow(0 12px 24px rgba(0, 0, 0, 0.42))",
                borderRadius: 16,
                border: "1px solid var(--purple-border)",
              }}
            />
          </picture>
        </motion.div>

        <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 52, height: 52, borderRadius: 14, background: "rgba(255,255,255,0.04)", border: "1px solid var(--border)", marginBottom: 14 }}>
          {cfg.icon}
        </div>

        <h2 style={{ fontFamily: "var(--font-head)", fontSize: 24, fontWeight: 800, marginBottom: 12, color: cfg.color }}>
          {cfg.title}
        </h2>

        <p style={{ fontSize: 14.5, color: "var(--text-secondary)", lineHeight: 1.7, maxWidth: 420, margin: "0 auto 14px" }}>
          {error?.message || cfg.hint}
        </p>

        <p style={{ fontSize: 12.5, color: "var(--text-muted)", marginBottom: 28, lineHeight: 1.55 }}>
          {cfg.hint}
        </p>

        {/* Last URL attempted */}
        {lastUrl && (
          <div style={{
            fontFamily: "var(--font-mono)", fontSize: 12,
            color: "var(--purple-soft)",
            background: "var(--purple-bg)",
            border: "1px solid var(--purple-border)",
            borderRadius: 8, padding: "8px 14px", marginBottom: 24,
            display: "inline-block", wordBreak: "break-all",
          }}>
            {lastUrl}
          </div>
        )}

        {/* Actions */}
        <div style={{ display: "flex", gap: 12, justifyContent: "center", flexWrap: "wrap" }}>
          <button type="button" className="btn-primary" onClick={onReset} style={{ gap: 8 }}>
            <RefreshCw size={15} />
            Try Another Repo
          </button>
          {showTokenCta && (
            <button type="button" className="btn-ghost" onClick={onOpenTokenSettings} style={{ gap: 8 }}>
              <Key size={15} />
              API Token Settings
            </button>
          )}
        </div>

        {/* Example repos */}
        <div style={{ marginTop: 28, paddingTop: 20, borderTop: "1px solid var(--border)" }}>
          <p style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 12 }}>
            Try one of these popular repos:
          </p>
          <div style={{ display: "flex", gap: 8, justifyContent: "center", flexWrap: "wrap" }}>
            {["facebook/react", "vercel/next.js", "microsoft/vscode", "tailwindlabs/tailwindcss"].map(r => (
              <button key={r}
                type="button"
                onClick={() => { onReset(); }}
                style={{
                  background: "var(--bg-base)", border: "1px solid var(--purple-border)",
                  borderRadius: 100, padding: "5px 14px",
                  fontSize: 12, color: "var(--text-secondary)",
                  cursor: "pointer", fontFamily: "var(--font-mono)",
                  transition: "all 0.2s",
                }}
                onMouseEnter={e => { e.currentTarget.style.borderColor = "var(--gold-border)"; e.currentTarget.style.color = "var(--gold)"; }}
                onMouseLeave={e => { e.currentTarget.style.borderColor = "var(--purple-border)"; e.currentTarget.style.color = "var(--text-secondary)"; }}
              >
                {r}
              </button>
            ))}
          </div>
        </div>
      </div>
    </motion.div>
  );
}
