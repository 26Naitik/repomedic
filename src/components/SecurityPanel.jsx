import { motion } from "framer-motion";
import { Shield, AlertTriangle, CheckCircle2 } from "lucide-react";

const SEVERITY_MAP = {
  CRITICAL: { color: "#E56B6F", bg: "rgba(229,107,111,0.12)", border: "rgba(229,107,111,0.26)", label: "Critical" },
  HIGH:     { color: "#E56B6F", bg: "rgba(229,107,111,0.1)",  border: "rgba(229,107,111,0.22)", label: "High"     },
  MEDIUM:   { color: "#F0A842", bg: "rgba(240,168,66,0.1)",   border: "rgba(240,168,66,0.24)",  label: "Medium"   },
  LOW:      { color: "#FFD43B", bg: "rgba(255,212,59,0.09)",  border: "rgba(255,212,59,0.22)",  label: "Low"      },
};

export default function SecurityPanel({ vulnerabilities = [], scanStatus = "not_scanned" }) {
  const safeVulns = Array.isArray(vulnerabilities) ? vulnerabilities : [];
  const isScanned = scanStatus === "scanned";
  const hasCritical = isScanned && safeVulns.some(v => v.severity === "CRITICAL" || v.severity === "HIGH");

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.5, delay: 0.2 }}
      className="glass-card"
      style={{ padding: "28px", marginBottom: 24 }}
    >
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 24, flexWrap: "wrap" }}>
        <div style={{
          width: 32, height: 32, borderRadius: 8,
          background: !isScanned
            ? "var(--purple-bg)"
            : hasCritical ? "rgba(229,107,111,0.12)" : "rgba(82,196,138,0.12)",
          border: !isScanned ? "1px solid var(--purple-border)" : "1px solid transparent",
          display: "flex", alignItems: "center", justifyContent: "center",
        }}>
          <Shield size={16} color={!isScanned ? "var(--purple-light)" : hasCritical ? "var(--neon-red)" : "var(--neon-green)"} />
        </div>
        <h3 style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700 }}>
          Dependency Vulnerabilities
        </h3>
        {!isScanned ? (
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
        ) : (
          <span className={`badge ${hasCritical ? "badge-red" : "badge-green"}`} style={{ marginLeft: "auto" }}>
            {safeVulns.length} CVE{safeVulns.length !== 1 ? "s" : ""} found
          </span>
        )}
      </div>

      {!isScanned ? (
        <div style={{ textAlign: "center", padding: "36px 16px" }}>
          <Shield size={44} color="var(--text-muted)" style={{ margin: "0 auto 12px", display: "block", opacity: 0.7 }} />
          <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-primary)", marginBottom: 6 }}>
            Dependency Vulnerabilities — Not scanned yet
          </div>
          <div style={{ fontSize: 13, color: "var(--text-muted)", lineHeight: 1.55, maxWidth: 380, margin: "0 auto" }}>
            Lockfiles and vulnerability advisories are not scanned in this version. Real OSV.dev advisory checks are planned for Phase 1.
          </div>
        </div>
      ) : safeVulns.length === 0 ? (
        <div style={{ textAlign: "center", padding: "40px 0" }}>
          <CheckCircle2 size={48} color="var(--neon-green)" style={{ margin: "0 auto 12px", display: "block" }} />
          <div style={{ fontSize: 16, fontWeight: 600, color: "var(--neon-green)", marginBottom: 6 }}>No known vulnerabilities found</div>
          <div style={{ fontSize: 13, color: "var(--text-muted)" }}>No matching advisories were reported for the scanned dependencies.</div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {safeVulns.map((vuln, i) => {
            const scheme = SEVERITY_MAP[vuln.severity] || SEVERITY_MAP.LOW;
            return (
              <motion.div
                key={vuln.id}
                initial={{ opacity: 0, x: -12 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: i * 0.08 + 0.2 }}
                style={{
                  display: "flex", alignItems: "flex-start", gap: 14,
                  padding: "14px 18px",
                  borderRadius: 12,
                  background: scheme.bg,
                  border: `1px solid ${scheme.border}`,
                }}
              >
                <AlertTriangle size={18} color={scheme.color} style={{ flexShrink: 0, marginTop: 2 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 5, flexWrap: "wrap" }}>
                    <span style={{
                      fontSize: 10, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase",
                      color: scheme.color, background: scheme.bg, border: `1px solid ${scheme.border}`,
                      padding: "1px 8px", borderRadius: 100,
                    }}>
                      {scheme.label}
                    </span>
                    <span style={{ fontFamily: "var(--font-mono)", fontSize: 12, color: scheme.color, fontWeight: 600 }}>
                      {vuln.id}
                    </span>
                    <span style={{
                      fontFamily: "var(--font-mono)", fontSize: 12,
                      color: "var(--text-muted)",
                      background: "rgba(255,255,255,0.05)",
                      border: "1px solid rgba(255,255,255,0.08)",
                      padding: "1px 8px", borderRadius: 100,
                    }}>
                      {vuln.package}
                    </span>
                  </div>
                  <div style={{ fontSize: 13.5, color: "var(--text-secondary)", lineHeight: 1.5, marginBottom: 6 }}>
                    {vuln.description}
                  </div>
                  <div style={{ fontSize: 12, color: "var(--neon-green)", display: "flex", alignItems: "center", gap: 4 }}>
                    <CheckCircle2 size={12} />
                    Fixed in v{vuln.fixed}
                  </div>
                </div>
              </motion.div>
            );
          })}
        </div>
      )}
    </motion.div>
  );
}
