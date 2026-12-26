import { lazy, Suspense } from "react";
import { motion } from "framer-motion";
import { RefreshCw, Download, Share2, CheckCircle2 } from "lucide-react";
import RepoHeader from "./RepoHeader";
import ScorePanel from "./ScorePanel";
import TechStack from "./TechStack";
import ArchitectureOverview from "./ArchitectureOverview";
import SmartSuggestions from "./SmartSuggestions";
import SecurityPanel from "./SecurityPanel";
import CommitActivity from "./CommitActivity";

const KnowledgeGraph = lazy(() => import("./KnowledgeGraph"));
const MaintenancePanel = lazy(() => import("./MaintenancePanel"));
const ScorecardPanel = lazy(() => import("./ScorecardPanel"));
const HistoryPanel = lazy(() => import("./HistoryPanel"));

function HistoryPanelFallback() {
  return (
    <div
      className="glass-card"
      style={{
        padding: "28px",
        marginBottom: 24,
        minHeight: 140,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
      }}
    >
      <div>
        <div style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700 }}>
          Local Scan History
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
          Loading browser scan history…
        </div>
      </div>
      <div className="skeleton" style={{ width: 140, height: 14 }} />
    </div>
  );
}

function ScorecardPanelFallback() {
  return (
    <div
      className="glass-card"
      style={{
        padding: "28px",
        marginBottom: 24,
        minHeight: 160,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
      }}
    >
      <div>
        <div style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700 }}>
          OpenSSF Scorecard
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
          Loading OpenSSF Scorecard panel…
        </div>
      </div>
      <div className="skeleton" style={{ width: 140, height: 14 }} />
    </div>
  );
}

function MaintenancePanelFallback() {
  return (
    <div
      className="glass-card"
      style={{
        padding: "28px",
        marginBottom: 24,
        minHeight: 220,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
      }}
    >
      <div>
        <div style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700 }}>
          Maintenance &amp; Contributor Health
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
          Loading maintenance diagnostics…
        </div>
      </div>
      <div className="skeleton" style={{ width: 140, height: 14 }} />
    </div>
  );
}

function KnowledgeGraphFallback() {
  return (
    <div
      className="glass-card"
      style={{
        padding: "24px 28px",
        marginBottom: 24,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
      }}
    >
      <div>
        <div style={{ fontFamily: "var(--font-head)", fontSize: 16, fontWeight: 700 }}>
          Knowledge Graph
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
          Loading interactive dependency map…
        </div>
      </div>
      <div className="skeleton" style={{ width: 120, height: 14 }} />
    </div>
  );
}

export default function Dashboard({
  data,
  isPrivate = false,
  historyState = null,
  activeScanId = null,
  onDeleteHistorySnapshot = null,
  onClearRepoHistory = null,
  onReset,
  onRetryCommitActivity,
  commitRetryState,
  onRetryOsvScan,
  onFetchMaintenanceMetrics,
  onRetryScorecard,
}) {
  function handleExport() {
    // Export clean version without circular refs
    const exportData = { ...data };
    delete exportData._raw;
    const json = JSON.stringify(exportData, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href = url;
    a.download = `repomedic-${data.repoName.replace("/", "-")}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const analyzedAt = data.analyzedAt
    ? new Date(data.analyzedAt).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.4 }}>
      <div className="container" style={{ paddingTop: 32, paddingBottom: 80 }}>

        {/* Toolbar */}
        <motion.div
          initial={{ opacity: 0, y: -12 }}
          animate={{ opacity: 1, y: 0 }}
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 24, flexWrap: "wrap", gap: 12 }}
        >
          <div>
            <div style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase", marginBottom: 4, display: "flex", alignItems: "center", gap: 6 }}>
              <CheckCircle2 size={12} color="var(--neon-green)" />
              Analysis Complete
              {analyzedAt && <span style={{ color: "var(--text-muted)" }}>· {analyzedAt}</span>}
            </div>
            <h1 style={{ fontFamily: "var(--font-head)", fontSize: 24, fontWeight: 800, margin: 0 }}>
              Repository Dashboard
            </h1>
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="btn-ghost" onClick={handleExport} style={{ fontSize: 13 }}>
              <Download size={14} />
              Export JSON
            </button>
            <button className="btn-ghost" style={{ fontSize: 13 }}
              onClick={() => navigator.clipboard?.writeText(data.repoUrl)}
            >
              <Share2 size={14} />
              Copy URL
            </button>
            <button className="btn-primary" onClick={onReset} style={{ fontSize: 13, padding: "9px 18px" }}>
              <RefreshCw size={14} />
              New Analysis
            </button>
          </div>
        </motion.div>

        {/* Live GitHub metadata badge */}
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.15 }}
          style={{
            display: "inline-flex", alignItems: "center", gap: 8,
            padding: "7px 16px", borderRadius: 100,
            background: "var(--purple-bg)",
            border: "1px solid var(--purple-border)",
            marginBottom: 20, fontSize: 12, color: "var(--purple-light)", fontWeight: 600,
          }}
        >
          <span style={{ width: 6, height: 6, borderRadius: "50%", background: "var(--status-success)", display: "inline-block" }} />
          Live GitHub API metadata · Unmeasured diagnostics explicitly marked
        </motion.div>

        {/* Sections */}
        <RepoHeader data={data} />
        <ScorePanel data={data} />

        {/* Two-col row */}
        <div className="grid-2" style={{ marginBottom: 24 }}>
          <CommitActivity
            commitActivity={data.commitActivity}
            commitActivityStatus={data.commitActivityStatus}
            commitActivityDetail={data.commitActivityDetail}
            onRetry={onRetryCommitActivity}
            retrying={commitRetryState?.loading}
            retryMessage={commitRetryState?.message}
            retryError={commitRetryState?.error}
          />
          <SecurityPanel
            vulnerabilities={data.vulnerabilities}
            scanStatus={data.vulnerabilityScan?.status}
            vulnerabilityScan={data.vulnerabilityScan}
            dependencyInventory={data.dependencyInventory}
            onRetryScan={onRetryOsvScan}
          />
        </div>

        <Suspense fallback={data.scorecard ? <ScorecardPanelFallback /> : null}>
          <ScorecardPanel scorecard={data.scorecard} onRetry={onRetryScorecard} />
        </Suspense>

        <Suspense fallback={data.maintenanceMetrics ? <MaintenancePanelFallback /> : null}>
          <MaintenancePanel
            maintenanceMetrics={data.maintenanceMetrics}
            onFetchDetails={onFetchMaintenanceMetrics}
          />
        </Suspense>

        <TechStack techStack={data.techStack} />
        <ArchitectureOverview architecture={data.architecture} />
        <Suspense fallback={<KnowledgeGraphFallback />}>
          <KnowledgeGraph key={data.repoName || data.analyzedAt || "knowledge-graph"} data={data} />
        </Suspense>
        <SmartSuggestions suggestions={data.smartSuggestions} />

        {historyState && (
          <Suspense fallback={<HistoryPanelFallback />}>
            <HistoryPanel
              repoName={data.repoName}
              isPrivate={isPrivate}
              historyState={historyState}
              activeScanId={activeScanId}
              onDeleteSnapshot={onDeleteHistorySnapshot}
              onClearRepoHistory={onClearRepoHistory}
            />
          </Suspense>
        )}
      </div>
    </motion.div>
  );
}
