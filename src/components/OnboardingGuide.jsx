import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { BookOpen, X } from "lucide-react";

const STEPS = [
  {
    step: 1,
    title: "Paste any GitHub URL",
    description: "Copy the full URL of any public GitHub repository — e.g. https://github.com/facebook/react. Private repos require OAuth (coming soon).",
    icon: "🔗",
  },
  {
    step: 2,
    title: "Click 'Analyze'",
    description: "RepoMedic fetches repository metadata, parses the file tree, detects language breakdowns, and runs dependency checks — all in under 10 seconds.",
    icon: "⚡",
  },
  {
    step: 3,
    title: "Review your dashboard",
    description: "Your results dashboard shows a Risk Score, Health Metrics, Tech Stack fingerprint, Architecture map, and prioritized Smart Suggestions.",
    icon: "📊",
  },
  {
    step: 4,
    title: "Act on recommendations",
    description: "Each suggestion includes effort vs. impact ratings and a detailed description. Filter by priority to focus on what matters most.",
    icon: "🚀",
  },
];

export default function OnboardingGuide() {
  const [visible, setVisible] = useState(true);
  const [activeStep, setActiveStep] = useState(0);

  if (!visible) return null;

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0, y: 30 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -20 }}
        transition={{ duration: 0.5 }}
        style={{
          position: "relative",
          borderRadius: 20,
          overflow: "hidden",
          background: "linear-gradient(145deg, rgba(28, 29, 36, 0.96) 0%, rgba(24, 26, 33, 0.98) 100%)",
          border: "1px solid var(--purple-border)",
          boxShadow: "var(--shadow-card)",
          padding: "28px 28px",
          marginBottom: 40,
        }}
      >
        {/* BG glow */}
        <div style={{
          position: "absolute", right: -60, top: -60,
          width: 300, height: 300,
          background: "radial-gradient(circle, rgba(142,122,168,0.16) 0%, transparent 72%)",
          pointerEvents: "none",
        }} />

        {/* Close button */}
        <button
          type="button"
          onClick={() => setVisible(false)}
          style={{
            position: "absolute", top: 16, right: 16,
            background: "rgba(255,255,255,0.04)", border: "1px solid var(--border)",
            borderRadius: 8, width: 28, height: 28,
            display: "flex", alignItems: "center", justifyContent: "center",
            cursor: "pointer", color: "var(--text-muted)",
            transition: "all 0.2s",
          }}
          onMouseEnter={e => { e.currentTarget.style.background = "var(--purple-bg)"; e.currentTarget.style.color = "var(--text-primary)"; }}
          onMouseLeave={e => { e.currentTarget.style.background = "rgba(255,255,255,0.04)"; e.currentTarget.style.color = "var(--text-muted)"; }}
          aria-label="Dismiss onboarding guide"
        >
          <X size={14} />
        </button>

        {/* Header */}
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 24 }}>
          <div style={{
            width: 34, height: 34, borderRadius: 9,
            background: "var(--purple-bg)",
            border: "1px solid var(--purple-border)",
            display: "flex", alignItems: "center", justifyContent: "center",
          }}>
            <BookOpen size={16} color="var(--purple-soft)" />
          </div>
          <div>
            <h3 style={{ fontFamily: "var(--font-head)", fontSize: 17, fontWeight: 700, lineHeight: 1 }}>
              Getting Started with RepoMedic
            </h3>
            <p style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>4-step quick guide</p>
          </div>
        </div>

        {/* Steps */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
          {STEPS.map((s, i) => (
            <motion.div
              key={s.step}
              initial={{ opacity: 0, y: 16 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: i * 0.1 }}
              onClick={() => setActiveStep(i)}
              style={{
                padding: "16px",
                borderRadius: 14,
                background: activeStep === i ? "rgba(142,122,168,0.12)" : "rgba(20,21,25,0.55)",
                border: `1px solid ${activeStep === i ? "var(--gold-border)" : "var(--border)"}`,
                cursor: "pointer",
                transition: "all 0.2s",
              }}
              whileHover={{ scale: 1.01 }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
                <div style={{
                  width: 28, height: 28, borderRadius: 8, fontSize: 14,
                  background: activeStep === i ? "var(--gold-bg)" : "rgba(255,255,255,0.05)",
                  display: "flex", alignItems: "center", justifyContent: "center",
                }}>
                  {s.icon}
                </div>
                <div style={{
                  width: 22, height: 22, borderRadius: "50%", fontSize: 11, fontWeight: 800,
                  background: activeStep === i ? "var(--gold)" : "rgba(255,255,255,0.08)",
                  color: activeStep === i ? "var(--gold-ink)" : "var(--text-muted)",
                  display: "flex", alignItems: "center", justifyContent: "center",
                  marginLeft: "auto",
                }}>
                  {s.step}
                </div>
              </div>
              <div style={{ fontFamily: "var(--font-head)", fontSize: 14, fontWeight: 600, color: activeStep === i ? "var(--text-primary)" : "var(--text-secondary)", marginBottom: 6, lineHeight: 1.3 }}>
                {s.title}
              </div>
              <AnimatePresence>
                {activeStep === i && (
                  <motion.p
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    exit={{ opacity: 0, height: 0 }}
                    style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.6, margin: 0 }}
                  >
                    {s.description}
                  </motion.p>
                )}
              </AnimatePresence>
            </motion.div>
          ))}
        </div>
      </motion.div>
    </AnimatePresence>
  );
}
