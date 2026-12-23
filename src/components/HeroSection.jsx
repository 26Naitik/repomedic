import { useState, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Link2, ArrowRight, Sparkles, AlertCircle } from "lucide-react";

const EXAMPLE_REPOS = [
  "https://github.com/vercel/next.js",
  "https://github.com/facebook/react",
  "https://github.com/microsoft/vscode",
  "https://github.com/tailwindlabs/tailwindcss",
];

export default function HeroSection({ onAnalyze }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const inputRef = useRef(null);

  function handleSubmit(e) {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) { setError("Please enter a GitHub repository URL."); return; }
    if (!trimmed.includes("github.com")) { setError("URL must be a valid GitHub repository link."); return; }
    setError("");
    onAnalyze(trimmed);
  }

  function selectExample(exUrl) {
    setUrl(exUrl);
    setError("");
    inputRef.current?.focus();
  }

  return (
    <section style={{ position: "relative", overflow: "hidden", paddingTop: 72, paddingBottom: 88 }}>
      {/* Subtle architectural Charcoal hairline grid */}
      <div style={{
        position: "absolute", inset: 0, zIndex: 0,
        backgroundImage: "linear-gradient(to right, rgba(142,122,168,0.05) 1px, transparent 1px), linear-gradient(to bottom, rgba(142,122,168,0.05) 1px, transparent 1px)",
        backgroundSize: "48px 48px",
        maskImage: "radial-gradient(ellipse at 50% 35%, black 25%, transparent 78%)",
        WebkitMaskImage: "radial-gradient(ellipse at 50% 35%, black 25%, transparent 78%)",
      }} />

      {/* Dusty Purple ambient aura */}
      <div style={{
        position: "absolute",
        top: "38%", left: "50%",
        transform: "translate(-50%, -60%)",
        width: 720, height: 480,
        background: "radial-gradient(ellipse, rgba(142,122,168,0.16) 0%, transparent 70%)",
        zIndex: 0, pointerEvents: "none",
      }} />

      <div className="container" style={{ position: "relative", zIndex: 1, textAlign: "center" }}>
        {/* Pill badge */}
        <motion.div
          initial={{ opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.1, duration: 0.45 }}
          style={{ display: "flex", justifyContent: "center", marginBottom: 28 }}
        >
          <div className="badge badge-purple" style={{ fontSize: 12, padding: "6px 16px", gap: 6, textTransform: "none", letterSpacing: "0.02em" }}>
            <Sparkles size={13} color="var(--gold)" />
            Smart Repository Intelligence
          </div>
        </motion.div>

        {/* Headline */}
        <motion.h1
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.18, duration: 0.55 }}
          style={{ fontFamily: "var(--font-head)", fontSize: "clamp(38px, 6.5vw, 68px)", fontWeight: 800, letterSpacing: "-1.8px", lineHeight: 1.06, marginBottom: 20 }}
        >
          Analyze Any{" "}
          <span className="gradient-text">GitHub Repository</span>
          <br />
          Instantly
        </motion.h1>

        {/* Subhead */}
        <motion.p
          initial={{ opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.3, duration: 0.45 }}
          style={{ fontSize: "clamp(15.5px, 2vw, 18.5px)", color: "var(--text-secondary)", maxWidth: 620, margin: "0 auto 40px", lineHeight: 1.65 }}
        >
          Drop any public GitHub URL or type <code style={{ color: "var(--gold)", background: "var(--purple-bg)", border: "1px solid var(--purple-border)", padding: "1px 7px", borderRadius: 6, fontSize: "0.9em" }}>owner/repo</code>. Get an instant health report — risk scores,
          architecture &amp; activity signals, technology stack breakdown, and actionable diagnostics.
        </motion.p>

        {/* Input form */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.4, duration: 0.45 }}
          style={{ maxWidth: 680, margin: "0 auto" }}
        >
          <form onSubmit={handleSubmit}>
            <div
              className="hero-search-box"
              style={{
                border: `1px solid ${error ? "rgba(229,107,111,0.55)" : "var(--purple-border)"}`,
                boxShadow: error ? "0 0 0 3px rgba(229,107,111,0.14)" : "0 18px 42px rgba(0,0,0,0.42)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10, flex: 1, paddingLeft: 12, minWidth: 0 }}>
                <Link2 size={18} color="var(--purple-soft)" style={{ flexShrink: 0 }} />
                <input
                  ref={inputRef}
                  type="text"
                  value={url}
                  onChange={e => { setUrl(e.target.value); setError(""); }}
                  placeholder="https://github.com/owner/repository"
                  style={{
                    flex: 1, background: "none", border: "none", outline: "none",
                    fontFamily: "var(--font-mono)", fontSize: 14,
                    color: "var(--text-primary)",
                    caretColor: "var(--gold)",
                    minWidth: 0,
                    padding: "6px 0",
                  }}
                  aria-label="GitHub repository URL"
                  id="repo-url-input"
                />
              </div>
              <button type="submit" className="btn-primary" style={{ flexShrink: 0, padding: "11px 22px" }}>
                Analyze
                <ArrowRight size={16} />
              </button>
            </div>

            <AnimatePresence>
              {error && (
                <motion.p
                  initial={{ opacity: 0, y: -5 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  style={{ marginTop: 10, color: "var(--neon-red)", fontSize: 13, display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}
                >
                  <AlertCircle size={13} /> {error}
                </motion.p>
              )}
            </AnimatePresence>
          </form>

          {/* Example repos */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.7 }}
            style={{ marginTop: 20, display: "flex", alignItems: "center", justifyContent: "center", gap: 8, flexWrap: "wrap" }}
          >
            <span style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 500 }}>Try:</span>
            {EXAMPLE_REPOS.map(repo => {
              const name = repo.replace("https://github.com/", "");
              return (
                <button
                  key={repo}
                  type="button"
                  onClick={() => selectExample(repo)}
                  style={{
                    background: "var(--bg-surface)", border: "1px solid var(--purple-border)",
                    borderRadius: 100, padding: "5px 13px",
                    fontSize: 12, color: "var(--text-secondary)",
                    cursor: "pointer", fontFamily: "var(--font-mono)",
                    transition: "all 0.2s",
                  }}
                  onMouseEnter={e => { e.currentTarget.style.borderColor = "var(--gold-border)"; e.currentTarget.style.color = "var(--gold)"; e.currentTarget.style.background = "var(--gold-bg)"; }}
                  onMouseLeave={e => { e.currentTarget.style.borderColor = "var(--purple-border)"; e.currentTarget.style.color = "var(--text-secondary)"; e.currentTarget.style.background = "var(--bg-surface)"; }}
                >
                  {name}
                </button>
              );
            })}
          </motion.div>
        </motion.div>

        {/* Floating Mascot Illustration */}
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: [0, -6, 0] }}
          transition={{
            opacity: { duration: 0.55, delay: 0.55 },
            y: { repeat: Infinity, duration: 4.5, ease: "easeInOut" }
          }}
          style={{ display: "flex", justifyContent: "center", marginTop: 44, marginBottom: 8 }}
        >
          <div style={{
            padding: 6,
            borderRadius: 24,
            background: "linear-gradient(145deg, rgba(142,122,168,0.22), rgba(255,212,59,0.12))",
            boxShadow: "0 20px 44px rgba(0,0,0,0.45)",
          }}>
            <img
              src="/medic_robot.png"
              alt="RepoMedic Mascot"
              style={{
                display: "block",
                width: "100%",
                maxWidth: 190,
                height: "auto",
                borderRadius: 19,
                border: "1px solid rgba(255,255,255,0.08)",
              }}
            />
          </div>
        </motion.div>

        {/* Stats row */}
        <motion.div
          initial={{ opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.75, duration: 0.45 }}
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
            gap: 12,
            maxWidth: 680,
            margin: "52px auto 0",
          }}
        >
          {[
            { value: "50K+",   label: "Repos Analyzed" },
            { value: "99.2%",  label: "Accuracy Rate" },
            { value: "<6s",    label: "Analysis Time" },
            { value: "12K+",   label: "Devs Trust Us" },
          ].map(stat => (
            <div
              key={stat.value}
              style={{
                textAlign: "center",
                padding: "14px 12px",
                borderRadius: 14,
                background: "var(--bg-surface)",
                border: "1px solid var(--border)",
              }}
            >
              <div style={{ fontFamily: "var(--font-head)", fontSize: 24, fontWeight: 800, color: "var(--gold)" }}>
                {stat.value}
              </div>
              <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4, fontWeight: 500 }}>{stat.label}</div>
            </div>
          ))}
        </motion.div>
      </div>
    </section>
  );
}
