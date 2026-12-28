import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import { RefreshCw, Download, Share2, CheckCircle2, FileText, Copy, Check, AlertCircle } from "lucide-react";
import RepoHeader from "./RepoHeader";
import ScorePanel from "./ScorePanel";
import TechStack from "./TechStack";
import ArchitectureOverview from "./ArchitectureOverview";
import SmartSuggestions from "./SmartSuggestions";
import SecurityPanel from "./SecurityPanel";
import CommitActivity from "./CommitActivity";
import { formatMarkdownReport, getMarkdownFilename } from "../services/markdownExport";

const KnowledgeGraph = lazy(() => import("./KnowledgeGraph"));
const MaintenancePanel = lazy(() => import("./MaintenancePanel"));
const ScorecardPanel = lazy(() => import("./ScorecardPanel"));
const HistoryPanel = lazy(() => import("./HistoryPanel"));
const ExplainPlanPanel = lazy(() => import("./ExplainPlanPanel"));
const StaticIndexPanel = lazy(() => import("./StaticIndexPanel"));
const AskRepoMedicPanel = lazy(() => import("./AskRepoMedicPanel"));
const ServerHistoryPanel = lazy(() => import("./ServerHistoryPanel"));

function StaticIndexFallback() {
  return (
    <div
      className="glass-card"
      style={{
        padding: "24px 28px",
        marginBottom: 24,
        minHeight: 120,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
      }}
    >
      <div>
        <div style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700 }}>
          AST Code Index &amp; Static Scanner
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
          Loading static code index panel…
        </div>
      </div>
      <div className="skeleton" style={{ width: 140, height: 14 }} />
    </div>
  );
}

function ExplainPlanFallback() {
  return (
    <div
      className="glass-card"
      style={{
        padding: "24px 28px",
        marginBottom: 24,
        minHeight: 120,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
      }}
    >
      <div>
        <div style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700 }}>
          Explain &amp; Remediation Plan
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
          Loading grounded AI analysis panel…
        </div>
      </div>
      <div className="skeleton" style={{ width: 140, height: 14 }} />
    </div>
  );
}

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

function AskRepoMedicFallback() {
  return (
    <div
      className="glass-card"
      style={{
        padding: "24px 28px",
        marginBottom: 24,
        minHeight: 120,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
      }}
    >
      <div>
        <div style={{ fontFamily: "var(--font-head)", fontSize: 18, fontWeight: 700 }}>
          Ask RepoMedic (Cited Q&amp;A)
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
          Loading grounded repository Q&amp;A assistant…
        </div>
      </div>
      <div className="skeleton" style={{ width: 140, height: 14 }} />
    </div>
  );
}

function formatSkippedEndpoint(path) {
  if (typeof path !== "string") return "endpoint";
  if (path.includes("/git/trees/")) return "file tree";
  if (path.endsWith("/readme")) return "README";
  if (path.endsWith("/languages")) return "languages";
  if (path.endsWith("/stats/commit_activity")) return "commit stats";
  if (path.includes("/contributors")) return "contributors";
  if (path.includes("/commits")) return "recent commits";
  return path;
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
  explainState = null,
  onGenerateExplain = null,
  staticIndexState = null,
  onRunStaticIndex = null,
  askState = null,
  onSendAskQuestion = null,
  onResetAskSession = null,
  triageByEvidenceId = {},
  onTriageFinding = null,
  authState = null,
  onOpenConsentModal = null,
  serverHistoryState = null,
  onRefreshServerHistory = null,
  onDeleteServerHistory = null,
  fixByEvidenceId = {},
  onSuggestDependencyFix = null,
  onSuggestSecretFix = null,
}) {
  const repoParts = typeof data?.repoName === "string" ? data.repoName.toLowerCase().split("/") : [];
  const hasAuthorizedInstall = Boolean(
    authState?.authenticated &&
      Array.isArray(authState?.installations) &&
      authState.installations.some(
        (inst) =>
          !inst.suspended &&
          !inst.revoked &&
          Array.isArray(inst.repositories) &&
          inst.repositories.some(
            (r) => r.owner === repoParts[0] && r.name === repoParts[1]
          )
      )
  );
  const detOnlyActive = Boolean(authState?.user?.deterministicOnly);
  const canRunServerStatic = !isPrivate || hasAuthorizedInstall;
  const canRunAi = !isPrivate
    ? !detOnlyActive
    : Boolean(hasAuthorizedInstall && authState?.user?.aiCodeConsent && !detOnlyActive);
  const [mdCopyState, setMdCopyState] = useState({ status: "idle", message: null });
  const copyTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  function scheduleCopyReset() {
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setMdCopyState({ status: "idle", message: null });
    }, 2500);
  }

  function handleExport() {
    // Export clean version without circular refs
    const exportData = { ...data };
    delete exportData._raw;
    const json = JSON.stringify(exportData, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url  = URL.createObjectURL(blob);
    try {
      const a = document.createElement("a");
      a.href = url;
      a.download = `repomedic-${data.repoName.replace("/", "-")}.json`;
      a.click();
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function handleExportMarkdown() {
    const markdown = formatMarkdownReport(data, { isPrivate, triageByEvidenceId });
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement("a");
      a.href = url;
      a.download = getMarkdownFilename(data?.repoName);
      a.click();
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function handleCopyMarkdown() {
    const markdown = formatMarkdownReport(data, { isPrivate, triageByEvidenceId });
    if (typeof navigator === "undefined" || !navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      setMdCopyState({ status: "error", message: "Clipboard unavailable" });
      scheduleCopyReset();
      return;
    }
    try {
      await navigator.clipboard.writeText(markdown);
      setMdCopyState({ status: "copied", message: "Copied Markdown" });
    } catch {
      setMdCopyState({ status: "error", message: "Copy failed" });
    }
    scheduleCopyReset();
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
            <button type="button" className="btn-ghost" onClick={handleExportMarkdown} style={{ fontSize: 13 }}>
              <FileText size={14} />
              Export Markdown
            </button>
            <button type="button" className="btn-ghost" onClick={handleCopyMarkdown} style={{ fontSize: 13 }}>
              {mdCopyState.status === "copied" ? (
                <Check size={14} color="var(--status-success)" />
              ) : mdCopyState.status === "error" ? (
                <AlertCircle size={14} color="var(--status-danger)" />
              ) : (
                <Copy size={14} />
              )}
              {mdCopyState.message || "Copy Markdown"}
            </button>
            <button type="button" className="btn-ghost" onClick={handleExport} style={{ fontSize: 13 }}>
              <Download size={14} />
              Export JSON
            </button>
            <button type="button" className="btn-ghost" style={{ fontSize: 13 }}
              onClick={() => navigator.clipboard?.writeText(data.repoUrl)}
            >
              <Share2 size={14} />
              Copy URL
            </button>
            <button type="button" className="btn-primary" onClick={onReset} style={{ fontSize: 13, padding: "9px 18px" }}>
              <RefreshCw size={14} />
              New Analysis
            </button>
          </div>
        </motion.div>

        {/* Live GitHub metadata + API request budget strip */}
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.15 }}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
            marginBottom: 20,
          }}
        >
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 8,
              padding: "7px 16px",
              borderRadius: 100,
              background: "var(--purple-bg)",
              border: "1px solid var(--purple-border)",
              fontSize: 12,
              color: "var(--purple-light)",
              fontWeight: 600,
              maxWidth: "100%",
            }}
          >
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: "var(--status-success)", display: "inline-block", flexShrink: 0 }} />
            <span>Live GitHub API metadata · Unmeasured diagnostics explicitly marked</span>
          </div>

          {data.requestBudget && (
            <div
              aria-label="Initial scan API budget summary"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
                padding: "6px 14px",
                borderRadius: 100,
                background:
                  data.requestBudget.quotaExhausted || data.requestBudget.skippedCount > 0
                    ? "rgba(240,168,66,0.1)"
                    : "var(--bg-surface)",
                border:
                  data.requestBudget.quotaExhausted || data.requestBudget.skippedCount > 0
                    ? "1px solid rgba(240,168,66,0.3)"
                    : "1px solid var(--border)",
                fontSize: 11.5,
                fontFamily: "var(--font-mono)",
                color:
                  data.requestBudget.quotaExhausted || data.requestBudget.skippedCount > 0
                    ? "var(--status-warning)"
                    : "var(--text-secondary)",
                maxWidth: "100%",
              }}
            >
              <span>
                API Budget: {data.requestBudget.used}/{data.requestBudget.limit} GitHub calls
              </span>
              {data.requestBudget.cacheHits304 > 0 && (
                <span style={{ color: "var(--status-success)" }}>
                  · {data.requestBudget.cacheHits304} 304 cache hits
                </span>
              )}
              {data.requestBudget.skippedCount > 0 && (
                <span>
                  · {data.requestBudget.skippedCount} skipped (
                  {data.requestBudget.quotaExhausted ? "rate limit" : "budget cap"}:{" "}
                  {Array.isArray(data.requestBudget.skippedPaths)
                    ? data.requestBudget.skippedPaths
                        .map((item) => formatSkippedEndpoint(item.path))
                        .join(", ")
                    : "optional calls"}
                  )
                </span>
              )}
              <span style={{ color: "var(--text-muted)", fontFamily: "var(--font-sans)" }}>
                · OSV/Scorecard: 0 GitHub quota
              </span>
            </div>
          )}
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
            commitActivitySkipReason={data.commitActivitySkipReason}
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
            canSuggestFixes={hasAuthorizedInstall}
            fixByEvidenceId={fixByEvidenceId}
            onSuggestDependencyFix={onSuggestDependencyFix}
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
        <Suspense fallback={<StaticIndexFallback />}>
          <StaticIndexPanel
            repoName={data.repoName}
            isPrivate={isPrivate}
            allowServerAccess={canRunServerStatic}
            allowAiTriage={canRunAi}
            canSuggestFixes={hasAuthorizedInstall}
            staticCodeIndex={data.staticCodeIndex}
            indexState={staticIndexState || undefined}
            onRunStaticIndex={onRunStaticIndex}
            triageByEvidenceId={triageByEvidenceId}
            onTriageFinding={onTriageFinding}
            fixByEvidenceId={fixByEvidenceId}
            onSuggestSecretFix={onSuggestSecretFix}
          />
        </Suspense>
        <Suspense fallback={<KnowledgeGraphFallback />}>
          <KnowledgeGraph
            key={`${data.repoName || data.analyzedAt || "knowledge-graph"}-${data.staticCodeIndex ? `static-${data.staticCodeIndex.resolvedCommitSha || "head"}` : "heur"}`}
            data={data}
          />
        </Suspense>
        <SmartSuggestions suggestions={data.smartSuggestions} />

        <Suspense fallback={<ExplainPlanFallback />}>
          <ExplainPlanPanel
            repoName={data.repoName}
            isPrivate={isPrivate}
            allowAiAccess={canRunAi}
            onOpenConsentModal={onOpenConsentModal}
            explainState={explainState || undefined}
            onGenerateExplain={onGenerateExplain}
          />
        </Suspense>

        <Suspense fallback={<AskRepoMedicFallback />}>
          <AskRepoMedicPanel
            repoName={data.repoName}
            repoUrl={data.repoUrl}
            isPrivate={isPrivate}
            allowAiAccess={canRunAi}
            onOpenConsentModal={onOpenConsentModal}
            askState={askState || undefined}
            onSendQuestion={onSendAskQuestion}
            onResetSession={onResetAskSession}
          />
        </Suspense>

        {serverHistoryState && (authState?.authenticated || serverHistoryState?.data?.snapshots?.length > 0) && (
          <Suspense fallback={null}>
            <ServerHistoryPanel
              repoName={data.repoName}
              authenticated={Boolean(authState?.authenticated)}
              serverHistoryState={serverHistoryState}
              onRefreshHistory={onRefreshServerHistory}
              onDeleteServerHistory={onDeleteServerHistory}
            />
          </Suspense>
        )}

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
