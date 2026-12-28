import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { AnimatePresence, MotionConfig, motion } from "framer-motion";
import Navbar from "./components/Navbar";
import HeroSection from "./components/HeroSection";
import LoadingScreen from "./components/LoadingScreen";
import OnboardingGuide from "./components/OnboardingGuide";
import {
  parseGitHubUrl,
  analyzeRepo,
  fetchCommitActivity,
  fetchMaintenanceDetails,
  createRequestBudget,
  getLatestRateLimit,
  isRateLimitBlocked,
  GHError,
} from "./services/githubApi";
import { buildAnalysis } from "./services/repoInsights";
import { computeInitialVulnerabilityScan, scanDependenciesWithOsv } from "./services/osvApi";
import { computeInitialScorecardState, fetchOpenSSFScorecard } from "./services/scorecardApi";
import { createScanId } from "./services/historyDiff";
import {
  clearRepoHistory,
  deleteHistorySnapshot,
  listRepoSnapshots,
  saveHistorySnapshot,
} from "./services/historyDb";
import {
  deleteAccountData,
  deleteServerRepoHistory,
  fetchAuthSession,
  fetchServerRepoHistory,
  logoutAuthSession,
  runServerPrivateAnalyze,
  updatePrivacyPreferences,
} from "./services/authApi";

const Dashboard = lazy(() => import("./components/Dashboard"));
const ErrorScreen = lazy(() => import("./components/ErrorScreen"));
const AuthConsentModal = lazy(() => import("./components/AuthConsentModal"));
const FixSuggestionModal = lazy(() => import("./components/FixSuggestionModal"));

// App state machine: "idle" | "loading" | "results" | "error"
function formatRetryTiming(rateLimit) {
  if (!rateLimit) return "";
  const waitSecs =
    typeof rateLimit.retryAfterSeconds === "number" && Number.isFinite(rateLimit.retryAfterSeconds)
      ? rateLimit.retryAfterSeconds
      : null;
  const mins =
    rateLimit.remaining === 0 &&
    typeof rateLimit.resetAtMs === "number" &&
    Number.isFinite(rateLimit.resetAtMs)
      ? Math.max(1, Math.ceil((rateLimit.resetAtMs - Date.now()) / 60000))
      : null;

  if (waitSecs !== null && mins !== null) {
    return `Wait at least ${waitSecs}s (quota resets in about ${mins} min${mins > 1 ? "s" : ""}).`;
  }
  if (waitSecs !== null) {
    return `Wait at least ${waitSecs}s before retrying.`;
  }
  if (mins !== null) {
    return `Quota resets in about ${mins} min${mins > 1 ? "s" : ""}.`;
  }
  return "";
}

export default function App() {
  const [state, setState]       = useState("idle");
  const [repoUrl, setRepoUrl]   = useState("");
  const [rawData, setRawData]   = useState(null);
  const [analysis, setAnalysis] = useState(null);
  const [error, setError]       = useState(null);
  const [loadingStep, setLoadingStep] = useState(0);
  const [commitRetryState, setCommitRetryState] = useState({ loading: false, message: null, error: null });
  const [isTokenModalOpen, setIsTokenModalOpen] = useState(false);
  const [activeScanId, setActiveScanId] = useState(null);
  const [historyState, setHistoryState] = useState({
    status: "idle",
    snapshots: [],
    corruptedCount: 0,
    error: null,
  });
  const [explainState, setExplainState] = useState({
    status: "idle",
    mode: "fast",
    data: null,
    error: null,
  });
  const [staticIndexState, setStaticIndexState] = useState({
    status: "idle",
    error: null,
  });
  const [askState, setAskState] = useState({
    status: "idle",
    sessionId: null,
    sessionToken: null,
    turnCount: 0,
    maxTurns: 12,
    tokensUsed: 0,
    maxSessionTokens: 30_000,
    messages: [],
    error: null,
  });
  const [triageByEvidenceId, setTriageByEvidenceId] = useState({});
  const [isAccountModalOpen, setIsAccountModalOpen] = useState(false);
  const [authState, setAuthState] = useState({
    authenticated: false,
    githubAppConfigured: false,
    user: null,
    installations: [],
    installUrl: null,
  });
  const [serverHistoryState, setServerHistoryState] = useState({
    status: "idle",
    data: null,
    error: null,
  });
  const [fixByEvidenceId, setFixByEvidenceId] = useState({});
  const [fixModalState, setFixModalState] = useState({
    isOpen: false,
    status: "idle",
    suggestion: null,
    canOpenPr: false,
    missingWritePermissions: false,
    installUrl: null,
    error: null,
  });
  const scanGenerationRef = useRef(0);
  const activeScanIdRef = useRef(null);
  const historyQueueRef = useRef(Promise.resolve());
  const analyzeAbortRef = useRef(null);
  const commitRetryAbortRef = useRef(null);
  const commitRetryInFlightRef = useRef(false);
  const osvAbortRef = useRef(null);
  const maintenanceAbortRef = useRef(null);
  const scorecardAbortRef = useRef(null);
  const explainAbortRef = useRef(null);
  const staticIndexAbortRef = useRef(null);
  const askAbortRef = useRef(null);
  const triageAbortMapRef = useRef(new Map());
  const fixSuggestAbortRef = useRef(null);
  const fixPrAbortRef = useRef(null);
  const fixStatusAbortRef = useRef(null);
  const rawDataRef = useRef(null);

  useEffect(() => {
    let mounted = true;
    fetchAuthSession()
      .then((sessionData) => {
        if (mounted && sessionData && typeof sessionData === "object") {
          setAuthState({
            authenticated: Boolean(sessionData.authenticated),
            githubAppConfigured: Boolean(sessionData.githubAppConfigured),
            user: sessionData.user || null,
            installations: Array.isArray(sessionData.installations) ? sessionData.installations : [],
            installUrl: sessionData.installUrl || null,
          });
        }
      })
      .catch(() => {});

    const triageAborts = triageAbortMapRef.current;
    return () => {
      mounted = false;
      analyzeAbortRef.current?.abort();
      commitRetryAbortRef.current?.abort();
      osvAbortRef.current?.abort();
      maintenanceAbortRef.current?.abort();
      scorecardAbortRef.current?.abort();
      explainAbortRef.current?.abort();
      staticIndexAbortRef.current?.abort();
      askAbortRef.current?.abort();
      fixSuggestAbortRef.current?.abort();
      fixPrAbortRef.current?.abort();
      fixStatusAbortRef.current?.abort();
      for (const ctrl of triageAborts.values()) {
        ctrl.abort();
      }
      triageAborts.clear();
    };
  }, []);

  function enqueueHistoryWork(taskFn) {
    const wrapped = async () => {
      try {
        await taskFn();
      } catch {
        // Keep history queue alive cleanly without unhandled rejections or deadlocks
      }
    };
    historyQueueRef.current = historyQueueRef.current.then(wrapped, wrapped);
    return historyQueueRef.current;
  }

  function queueHistoryUpsert(analysisObj, rawObj, generation, scanId) {
    if (!analysisObj || !scanId) return;
    const isPrivateRepo = Boolean(rawObj?.isPrivate || analysisObj?.isPrivate);
    enqueueHistoryWork(async () => {
      if (generation !== scanGenerationRef.current || scanId !== activeScanIdRef.current) {
        return;
      }
      if (isPrivateRepo) {
        setHistoryState({ status: "skipped_private", snapshots: [], corruptedCount: 0, error: null });
        return;
      }
      const saveRes = await saveHistorySnapshot(analysisObj, {
        scanId,
        isPrivate: false,
        analyzedAtMs: rawObj?.fetchedAtMs,
      });
      if (generation !== scanGenerationRef.current || scanId !== activeScanIdRef.current) {
        return;
      }
      const listRes = await listRepoSnapshots(analysisObj.repoName, { activeScanId: scanId });
      if (generation !== scanGenerationRef.current || scanId !== activeScanIdRef.current) {
        return;
      }
      if (saveRes.status === "unsupported" || listRes.status === "unsupported") {
        setHistoryState({ status: "unsupported", snapshots: [], corruptedCount: 0, error: null });
        return;
      }
      if (saveRes.status === "quota_exceeded" || saveRes.status === "error") {
        setHistoryState({
          status: saveRes.status,
          snapshots: listRes.snapshots || [],
          corruptedCount: listRes.corruptedCount || 0,
          error: saveRes.error || null,
        });
        return;
      }
      setHistoryState(listRes);
    });
  }

  async function runProgressiveOsvScan(targetInventory, generation, { emitScanningState = true } = {}) {
    osvAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    osvAbortRef.current = controller;

    const scannableCount = targetInventory?.scannableDependencies?.length ?? 0;
    const baseScan = computeInitialVulnerabilityScan(targetInventory);
    if (scannableCount === 0) return;

    if (emitScanningState) {
      const scanningState = {
        ...baseScan,
        status: "scanning",
        source: "osv.dev",
        message: `Scanning ${scannableCount} exact lockfile dependencies via OSV.dev…`,
      };

      const currentRaw = rawDataRef.current;
      if (currentRaw && generation === scanGenerationRef.current) {
        const nextRaw = {
          ...currentRaw,
          vulnerabilities: [],
          vulnerabilityScan: scanningState,
        };
        rawDataRef.current = nextRaw;
        setRawData(nextRaw);
        const rebuildNowMs =
          nextRaw.maintenanceDetails?.fetchedAtMs ?? nextRaw.fetchedAtMs;
        setAnalysis(buildAnalysis(nextRaw, { nowMs: rebuildNowMs }));
      }
    }

    try {
      const osvResult = await scanDependenciesWithOsv(targetInventory, {
        signal: controller?.signal || null,
      });
      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }
      const latestRaw = rawDataRef.current;
      if (!latestRaw) return;
      const updatedRaw = {
        ...latestRaw,
        vulnerabilities: osvResult.vulnerabilities,
        vulnerabilityScan: osvResult.vulnerabilityScan,
      };
      rawDataRef.current = updatedRaw;
      setRawData(updatedRaw);
      const rebuildNowMs =
        updatedRaw.maintenanceDetails?.fetchedAtMs ?? updatedRaw.fetchedAtMs;
      const nextAnalysis = buildAnalysis(updatedRaw, { nowMs: rebuildNowMs });
      setAnalysis(nextAnalysis);
      queueHistoryUpsert(nextAnalysis, updatedRaw, generation, activeScanIdRef.current);
    } catch (err) {
      if (err?.name === "AbortError" || controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }
      const latestRaw = rawDataRef.current;
      if (!latestRaw) return;
      const failedRaw = {
        ...latestRaw,
        vulnerabilities: [],
        vulnerabilityScan: {
          ...baseScan,
          status: "failed",
          reason: "osv_request_failed",
          source: "osv.dev",
          scannedAt: new Date().toISOString(),
          message: "OSV vulnerability scan failed unexpectedly.",
        },
      };
      rawDataRef.current = failedRaw;
      setRawData(failedRaw);
      const rebuildNowMs =
        failedRaw.maintenanceDetails?.fetchedAtMs ?? failedRaw.fetchedAtMs;
      const failedAnalysis = buildAnalysis(failedRaw, { nowMs: rebuildNowMs });
      setAnalysis(failedAnalysis);
      queueHistoryUpsert(failedAnalysis, failedRaw, generation, activeScanIdRef.current);
    }
  }

  async function runProgressiveScorecardFetch(
    owner,
    repo,
    { isPrivate = false, bypassCache = false } = {},
    generation,
    { emitLoadingState = true } = {}
  ) {
    scorecardAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    scorecardAbortRef.current = controller;

    if (emitLoadingState) {
      const currentRaw = rawDataRef.current;
      if (currentRaw && generation === scanGenerationRef.current) {
        const loadingRaw = {
          ...currentRaw,
          scorecard: {
            ...computeInitialScorecardState({ isPrivate }),
            status: isPrivate ? "not_scored" : "loading",
            message: isPrivate
              ? "OpenSSF Scorecard lookup skipped for private repository."
              : "Fetching OpenSSF Scorecard evaluation…",
          },
        };
        rawDataRef.current = loadingRaw;
        setRawData(loadingRaw);
        const rebuildNowMs =
          loadingRaw.maintenanceDetails?.fetchedAtMs ?? loadingRaw.fetchedAtMs;
        setAnalysis(buildAnalysis(loadingRaw, { nowMs: rebuildNowMs }));
      }
    }

    try {
      const scorecardResult = await fetchOpenSSFScorecard(owner, repo, {
        isPrivate,
        bypassCache,
        signal: controller?.signal || null,
      });

      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }
      const latestRaw = rawDataRef.current;
      if (!latestRaw) return;
      const updatedRaw = {
        ...latestRaw,
        scorecard: scorecardResult,
      };
      rawDataRef.current = updatedRaw;
      setRawData(updatedRaw);
      const rebuildNowMs =
        updatedRaw.maintenanceDetails?.fetchedAtMs ?? updatedRaw.fetchedAtMs;
      const nextAnalysis = buildAnalysis(updatedRaw, { nowMs: rebuildNowMs });
      setAnalysis(nextAnalysis);
      queueHistoryUpsert(nextAnalysis, updatedRaw, generation, activeScanIdRef.current);
    } catch (err) {
      if (
        err?.name === "AbortError" ||
        controller?.signal?.aborted ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      const latestRaw = rawDataRef.current;
      if (!latestRaw) return;
      const failedRaw = {
        ...latestRaw,
        scorecard: {
          ...computeInitialScorecardState({ isPrivate }),
          status: "unavailable",
          reason: "network_error",
          message: "OpenSSF Scorecard lookup failed unexpectedly.",
          fetchedAt: new Date().toISOString(),
        },
      };
      rawDataRef.current = failedRaw;
      setRawData(failedRaw);
      const rebuildNowMs =
        failedRaw.maintenanceDetails?.fetchedAtMs ?? failedRaw.fetchedAtMs;
      const failedAnalysis = buildAnalysis(failedRaw, { nowMs: rebuildNowMs });
      setAnalysis(failedAnalysis);
      queueHistoryUpsert(failedAnalysis, failedRaw, generation, activeScanIdRef.current);
    }
  }

  function hasServerRepoPermissions(snapshot) {
    if (!snapshot?.isPrivate) return { canStatic: true, canAi: !authState.user?.deterministicOnly };
    if (!authState.authenticated || !snapshot?.owner || !snapshot?.repo) {
      return { canStatic: false, canAi: false };
    }
    const lowerOwner = snapshot.owner.toLowerCase();
    const lowerRepo = snapshot.repo.toLowerCase();
    const authorized = authState.installations.some(
      (inst) =>
        !inst.suspended &&
        !inst.revoked &&
        Array.isArray(inst.repositories) &&
        inst.repositories.some((r) => r.owner === lowerOwner && r.name === lowerRepo)
    );
    return {
      canStatic: authorized,
      canAi: authorized && Boolean(authState.user?.aiCodeConsent) && !authState.user?.deterministicOnly,
    };
  }

  async function refreshServerHistory(owner, repo, generation) {
    if (!authState.authenticated || !owner || !repo) return;
    setServerHistoryState((prev) => ({ ...prev, status: "loading", error: null }));
    try {
      const data = await fetchServerRepoHistory(owner, repo);
      if (generation !== scanGenerationRef.current) return;
      setServerHistoryState({ status: "ready", data, error: null });
    } catch (err) {
      if (generation !== scanGenerationRef.current) return;
      setServerHistoryState({
        status: "error",
        data: null,
        error: err?.message || "Failed to load server history.",
      });
    }
  }

  async function handleUpdatePrivacyPreferences(patch) {
    const updated = await updatePrivacyPreferences(patch);
    setAuthState((prev) => ({
      ...prev,
      user: prev.user ? { ...prev.user, ...updated } : prev.user,
    }));
  }

  async function handleLogoutAuth() {
    fixSuggestAbortRef.current?.abort();
    fixSuggestAbortRef.current = null;
    fixPrAbortRef.current?.abort();
    fixPrAbortRef.current = null;
    fixStatusAbortRef.current?.abort();
    fixStatusAbortRef.current = null;
    await logoutAuthSession();
    setAuthState((prev) => ({
      ...prev,
      authenticated: false,
      oauthWriteReady: false,
      user: null,
      installations: [],
    }));
    setFixByEvidenceId({});
    setFixModalState({
      isOpen: false,
      status: "idle",
      suggestion: null,
      canOpenPr: false,
      missingWritePermissions: false,
      installUrl: null,
      error: null,
    });
    setServerHistoryState({ status: "idle", data: null, error: null });
  }

  async function handleDeleteAccount() {
    fixSuggestAbortRef.current?.abort();
    fixSuggestAbortRef.current = null;
    fixPrAbortRef.current?.abort();
    fixPrAbortRef.current = null;
    fixStatusAbortRef.current?.abort();
    fixStatusAbortRef.current = null;
    await deleteAccountData();
    setAuthState((prev) => ({
      ...prev,
      authenticated: false,
      oauthWriteReady: false,
      user: null,
      installations: [],
    }));
    setFixByEvidenceId({});
    setFixModalState({
      isOpen: false,
      status: "idle",
      suggestion: null,
      canOpenPr: false,
      missingWritePermissions: false,
      installUrl: null,
      error: null,
    });
    setServerHistoryState({ status: "idle", data: null, error: null });
    if (rawDataRef.current?.isPrivate) {
      handleReset();
    }
  }

  async function handleDeleteServerHistory() {
    const snapshot = rawDataRef.current || rawData;
    if (!snapshot?.owner || !snapshot?.repo) return;
    try {
      await deleteServerRepoHistory(snapshot.owner, snapshot.repo);
      setServerHistoryState({
        status: "ready",
        data: { snapshots: [], trends: [], latestDiff: null },
        error: null,
      });
    } catch (err) {
      setServerHistoryState((prev) => ({
        ...prev,
        status: "error",
        error: err?.message || "Failed to delete server repository history.",
      }));
    }
  }

  async function handleAnalyze(url) {
    analyzeAbortRef.current?.abort();
    commitRetryAbortRef.current?.abort();
    commitRetryAbortRef.current = null;
    osvAbortRef.current?.abort();
    maintenanceAbortRef.current?.abort();
    scorecardAbortRef.current?.abort();
    explainAbortRef.current?.abort();
    staticIndexAbortRef.current?.abort();
    askAbortRef.current?.abort();
    fixSuggestAbortRef.current?.abort();
    fixSuggestAbortRef.current = null;
    fixPrAbortRef.current?.abort();
    fixPrAbortRef.current = null;
    fixStatusAbortRef.current?.abort();
    fixStatusAbortRef.current = null;
    for (const ctrl of triageAbortMapRef.current.values()) {
      ctrl.abort();
    }
    triageAbortMapRef.current.clear();
    commitRetryInFlightRef.current = false;
    const generation = ++scanGenerationRef.current;

    const parsed = parseGitHubUrl(url);
    if (!parsed) {
      setError({ type: "invalid_url", message: "Could not parse a GitHub repository from that URL. Make sure it looks like: https://github.com/owner/repo" });
      setState("error");
      return;
    }

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    analyzeAbortRef.current = controller;

    setRepoUrl(url);
    activeScanIdRef.current = null;
    setActiveScanId(null);
    setHistoryState({ status: "loading", snapshots: [], corruptedCount: 0, error: null });
    setExplainState({ status: "idle", mode: "fast", data: null, error: null });
    setStaticIndexState({ status: "idle", error: null });
    setAskState({
      status: "idle",
      sessionId: null,
      sessionToken: null,
      turnCount: 0,
      maxTurns: 12,
      tokensUsed: 0,
      maxSessionTokens: 30_000,
      messages: [],
      error: null,
    });
    setTriageByEvidenceId({});
    setFixByEvidenceId({});
    setFixModalState({
      isOpen: false,
      status: "idle",
      suggestion: null,
      canOpenPr: false,
      missingWritePermissions: false,
      installUrl: null,
      error: null,
    });
    setServerHistoryState({ status: "idle", data: null, error: null });
    rawDataRef.current = null;
    setRawData(null);
    setAnalysis(null);
    setState("loading");
    setLoadingStep(0);
    setError(null);
    setCommitRetryState({ loading: false, message: null, error: null });

    try {
      // Simulate step progression while real fetch runs
      const stepTimers = [400, 1000, 1800, 2600, 3400].map((delay, i) =>
        setTimeout(() => setLoadingStep(i + 1), delay)
      );

      let raw;
      try {
        raw = await analyzeRepo(parsed.owner, parsed.repo, {
          signal: controller?.signal || null,
        });
      } finally {
        stepTimers.forEach(clearTimeout);
      }

      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) return;
      setLoadingStep(6);

      // Short pause so final "diagnostic assessments" step shows
      await new Promise(r => setTimeout(r, 600));
      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) return;
      setLoadingStep(7);
      await new Promise(r => setTimeout(r, 400));
      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) return;

      const hasScannableDeps = (raw.dependencyInventory?.scannableDependencies?.length ?? 0) > 0;
      const initialScan = computeInitialVulnerabilityScan(raw.dependencyInventory);
      const initialScorecard = raw.isPrivate
        ? computeInitialScorecardState({ isPrivate: true })
        : {
            ...computeInitialScorecardState({ isPrivate: false }),
            status: "loading",
            message: "Fetching OpenSSF Scorecard evaluation…",
          };
      const initialRaw = {
        ...raw,
        ...(hasScannableDeps
          ? {
              vulnerabilities: [],
              vulnerabilityScan: {
                ...initialScan,
                status: "scanning",
                source: "osv.dev",
                message: `Scanning ${raw.dependencyInventory.scannableDependencies.length} exact lockfile dependencies via OSV.dev…`,
              },
            }
          : {}),
        scorecard: initialScorecard,
      };

      const scanId = createScanId(raw.repoName, raw.fetchedAtMs, generation);
      activeScanIdRef.current = scanId;
      setActiveScanId(scanId);

      const result = buildAnalysis(initialRaw, { nowMs: initialRaw.fetchedAtMs });
      rawDataRef.current = initialRaw;
      setRawData(initialRaw);
      setAnalysis(result);
      setState("results");
      queueHistoryUpsert(result, initialRaw, generation, scanId);
      if (authState.authenticated) {
        void refreshServerHistory(parsed.owner, parsed.repo, generation);
        const fixStatusController =
          typeof AbortController !== "undefined" ? new AbortController() : null;
        fixStatusAbortRef.current = fixStatusController;
        void import("./services/fixApi")
          .then(({ fetchFixStatus }) => {
            if (
              fixStatusController?.signal?.aborted ||
              fixStatusAbortRef.current !== fixStatusController ||
              generation !== scanGenerationRef.current
            ) {
              return null;
            }
            return fetchFixStatus(url, { signal: fixStatusController?.signal || null });
          })
          .then((res) => {
            if (
              !res ||
              fixStatusController?.signal?.aborted ||
              fixStatusAbortRef.current !== fixStatusController ||
              generation !== scanGenerationRef.current
            ) {
              return;
            }
            const nextMap = {};
            for (const item of res?.suggestions || []) {
              if (item?.evidenceId && !nextMap[item.evidenceId]) nextMap[item.evidenceId] = item;
            }
            setFixByEvidenceId(nextMap);
          })
          .catch(() => {});
      }

      if (hasScannableDeps) {
        void runProgressiveOsvScan(raw.dependencyInventory, generation, { emitScanningState: false });
      }
      if (!raw.isPrivate) {
        void runProgressiveScorecardFetch(
          parsed.owner,
          parsed.repo,
          { isPrivate: false },
          generation,
          { emitLoadingState: false }
        );
      }

    } catch (err) {
      if (err?.name === "AbortError" || controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }

      // If client-side public GitHub probe returns 404/403 while user is signed in with GitHub App,
      // attempt server-side authorized private repository deterministic scan cleanly.
      if (
        authState.authenticated &&
        err instanceof GHError &&
        (err.status === 404 || err.status === 403 || err.code === "private_repo_unsupported")
      ) {
        try {
          const srv = await runServerPrivateAnalyze({
            repoUrl: url,
            deterministicOnly: Boolean(authState.user?.deterministicOnly),
            disableOsv: !authState.user?.osvLookupConsent,
            saveHistory: true,
            signal: controller?.signal || null,
          });
          if (controller?.signal?.aborted || generation !== scanGenerationRef.current) return;
          const srvAnalysis = srv.analysis;
          const srvRaw = {
            owner: parsed.owner,
            repo: parsed.repo,
            repoName: srvAnalysis.repoName,
            repoUrl: srvAnalysis.repoUrl,
            lastCommitSha: srvAnalysis.lastCommitSha,
            isPrivate: Boolean(srvAnalysis.isPrivate),
            serverBacked: true,
            fetchedAtMs: Date.now(),
          };
          rawDataRef.current = srvRaw;
          setRawData(srvRaw);
          setAnalysis(srvAnalysis);
          setState("results");
          setHistoryState({ status: "skipped_private", snapshots: [], corruptedCount: 0, error: null });
          void refreshServerHistory(parsed.owner, parsed.repo, generation);
          return;
        } catch (srvErr) {
          if (srvErr?.name === "AbortError") return;
          setError({
            type: srvErr?.code === "installation_suspended" || srvErr?.code === "installation_revoked" ? "forbidden" : "unknown",
            message: srvErr?.message || "Private repository authorization or analysis failed.",
          });
          setState("error");
          return;
        }
      }
      let type = "unknown";
      let message = "An unexpected error occurred. Please try again.";

      if (err instanceof GHError) {
        if (err.code === "not_found" || err.status === 404) {
          type = "not_found";
          message = "Repository not found. Double-check the URL — it must be a public repository.";
        } else if (err.code === "timeout") {
          type = "timeout";
          message = err.message || "GitHub API request timed out. Please try again.";
        } else if (err.code === "unauthorized" || err.status === 401) {
          type = "unauthorized";
          message = "GitHub rejected authentication (401). Check or clear your Personal Access Token in API settings.";
        } else if (err.code === "rate_limit" || err.code === "secondary_rate_limit" || err.code === "rate_limit_unknown" || err.code === "forbidden") {
          const timing = formatRetryTiming(err.rateLimit);
          if (err.code === "rate_limit") {
            type = "rate_limit";
            message = timing
              ? `GitHub primary API rate limit reached. ${timing} Or add a Personal Access Token.`
              : "GitHub primary API rate limit reached (60 requests/hour unauthenticated). Wait for reset or add a Personal Access Token.";
          } else if (err.code === "secondary_rate_limit") {
            type = "secondary_rate_limit";
            message = timing
              ? `GitHub secondary rate limit triggered. ${timing}`
              : "GitHub secondary rate limit triggered. Please pause briefly and try again.";
          } else if (err.code === "rate_limit_unknown") {
            type = "rate_limit_unknown";
            message = timing
              ? `GitHub rate limit reached. ${timing} Or add a Personal Access Token.`
              : "GitHub rate limit reached. Please wait before retrying, or add a Personal Access Token.";
          } else {
            type = "forbidden";
            message = timing
              ? `Access denied by GitHub (403 Forbidden): ${err.message}. ${timing}`
              : `Access denied by GitHub (403 Forbidden): ${err.message}`;
          }
        } else if (err.code === "server_error" || err.status >= 500) {
          type = "server_error";
          message = `GitHub's servers returned an error (${err.status}). Try again in a moment.`;
        } else {
          message = `GitHub API error (${err.status}): ${err.message}`;
        }
      } else if (!navigator.onLine) {
        type = "offline";
        message = "You appear to be offline. Check your internet connection and try again.";
      }

      setError({ type, message, raw: err.message });
      setState("error");
    }
  }

  async function handleRetryCommitActivity() {
    const snapshot = rawDataRef.current || rawData;
    if (!snapshot || snapshot.serverBacked || commitRetryInFlightRef.current || commitRetryState.loading) return;

    const currentRateLimit = getLatestRateLimit();
    if (isRateLimitBlocked(currentRateLimit)) {
      const timing = formatRetryTiming(currentRateLimit);
      setCommitRetryState({
        loading: false,
        message: null,
        error: timing
          ? `GitHub API rate limit exhausted. ${timing}`
          : "GitHub API rate limit exhausted (0 remaining). Wait for reset or add a Personal Access Token.",
      });
      return;
    }

    commitRetryAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    commitRetryAbortRef.current = controller;
    commitRetryInFlightRef.current = true;
    const generation = scanGenerationRef.current;
    setCommitRetryState({ loading: true, message: null, error: null });

    try {
      const res = await fetchCommitActivity(snapshot.owner, snapshot.repo, {
        signal: controller?.signal || null,
        budget: createRequestBudget(1),
      });
      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) return;
      const latest = rawDataRef.current || snapshot;
      const updatedRaw = {
        ...latest,
        weeklyActivity: res.weeklyActivity,
        commitActivityStatus: res.commitActivityStatus,
        commitActivityDetail: res.commitActivityDetail,
        commitActivitySkipReason: res.skippedByBudget ? res.skipReason || "budget_exhausted" : null,
        availability: {
          ...latest.availability,
          commitActivity: res.commitActivityAvailability,
        },
      };
      rawDataRef.current = updatedRaw;
      setRawData(updatedRaw);
      const rebuildNowMs =
        updatedRaw.maintenanceDetails?.fetchedAtMs ?? updatedRaw.fetchedAtMs;
      const nextAnalysis = buildAnalysis(updatedRaw, { nowMs: rebuildNowMs });
      setAnalysis(nextAnalysis);
      queueHistoryUpsert(nextAnalysis, updatedRaw, generation, activeScanIdRef.current);
      if (res.skippedByBudget) {
        setCommitRetryState({
          loading: false,
          message: null,
          error: "Commit stats retry skipped because GitHub rate-limit quota is exhausted.",
        });
      } else if (res.commitActivityDetail === "computing_202") {
        setCommitRetryState({
          loading: false,
          message: "GitHub is still computing commit stats (202). Try again in a few seconds.",
          error: null,
        });
      } else {
        setCommitRetryState({ loading: false, message: null, error: null });
      }
    } catch (err) {
      if (err?.name === "AbortError" || controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }
      const msg =
        err instanceof GHError
          ? err.code === "rate_limit" || err.code === "secondary_rate_limit" || err.code === "rate_limit_unknown"
            ? "Rate limit reached while retrying commit stats. Please wait before trying again."
            : err.code === "timeout"
              ? "Commit stats request timed out. Please try again."
              : `Could not refresh commit stats (HTTP ${err.status}): ${err.message}`
          : "Network error while retrying commit stats.";
      setCommitRetryState({ loading: false, message: null, error: msg });
    } finally {
      if (commitRetryAbortRef.current === controller) {
        commitRetryInFlightRef.current = false;
      }
    }
  }

  function handleRetryOsvScan() {
    const snapshot = rawDataRef.current || rawData;
    if (!snapshot?.dependencyInventory || snapshot.serverBacked) return;
    if (snapshot.vulnerabilityScan?.status === "scanning") return;
    void runProgressiveOsvScan(snapshot.dependencyInventory, scanGenerationRef.current);
  }

  function handleRetryScorecard() {
    const snapshot = rawDataRef.current || rawData;
    if (!snapshot?.owner || !snapshot?.repo || snapshot.serverBacked) return;
    if (snapshot.scorecard?.status === "loading") return;
    void runProgressiveScorecardFetch(
      snapshot.owner,
      snapshot.repo,
      { isPrivate: Boolean(snapshot.isPrivate), bypassCache: true },
      scanGenerationRef.current
    );
  }

  async function handleFetchMaintenanceMetrics() {
    const snapshot = rawDataRef.current || rawData;
    if (!snapshot?.owner || !snapshot?.repo || snapshot.serverBacked) return;
    if (snapshot.maintenanceDetails?.detailsStatus === "loading") return;

    maintenanceAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    maintenanceAbortRef.current = controller;
    const generation = scanGenerationRef.current;

    const loadingRaw = {
      ...snapshot,
      maintenanceDetails: {
        ...(snapshot.maintenanceDetails || {}),
        detailsStatus: "loading",
        detailsError: null,
      },
    };
    rawDataRef.current = loadingRaw;
    setRawData(loadingRaw);
    setAnalysis(buildAnalysis(loadingRaw, { nowMs: loadingRaw.fetchedAtMs }));

    try {
      const details = await fetchMaintenanceDetails(snapshot.owner, snapshot.repo, {
        isPrivate: Boolean(snapshot.isPrivate),
        openIssues: snapshot.openIssues,
        openIssuesAvailable: snapshot.availability?.openIssues === "available",
        signal: controller?.signal || null,
      });

      if (controller?.signal?.aborted || generation !== scanGenerationRef.current || !rawDataRef.current) {
        return;
      }

      const currentRaw = rawDataRef.current;
      const updatedRaw = {
        ...currentRaw,
        maintenanceDetails: details,
      };
      rawDataRef.current = updatedRaw;
      setRawData(updatedRaw);
      const nextAnalysis = buildAnalysis(updatedRaw, { nowMs: details.fetchedAtMs ?? updatedRaw.fetchedAtMs });
      setAnalysis(nextAnalysis);
      queueHistoryUpsert(nextAnalysis, updatedRaw, generation, activeScanIdRef.current);
    } catch (err) {
      if (err?.name === "AbortError" || controller?.signal?.aborted) return;
      if (generation !== scanGenerationRef.current || !rawDataRef.current) return;

      const currentRaw = rawDataRef.current;
      const failedRaw = {
        ...currentRaw,
        maintenanceDetails: {
          detailsStatus: "failed",
          detailsError: err?.message || "Failed to fetch maintenance metrics.",
          fetchedAtMs: Date.now(),
          endpoints: {},
          budget: null,
        },
      };
      rawDataRef.current = failedRaw;
      setRawData(failedRaw);
      const failedAnalysis = buildAnalysis(failedRaw, { nowMs: failedRaw.maintenanceDetails.fetchedAtMs });
      setAnalysis(failedAnalysis);
      queueHistoryUpsert(failedAnalysis, failedRaw, generation, activeScanIdRef.current);
    }
  }

  function runHistoryMutation(mutateFn, defaultErrorMessage, { invalidateActive = false } = {}) {
    const repoName = rawDataRef.current?.repoName || analysis?.repoName;
    const generation = scanGenerationRef.current;
    if (invalidateActive) {
      activeScanIdRef.current = null;
      setActiveScanId(null);
    }
    if (!repoName) return Promise.resolve();

    return enqueueHistoryWork(async () => {
      try {
        const opRes = await mutateFn(repoName);
        if (generation !== scanGenerationRef.current) return;
        if (opRes?.status === "unsupported") {
          setHistoryState({ status: "unsupported", snapshots: [], corruptedCount: 0, error: null });
          return;
        }
        if (
          opRes?.status === "error" ||
          opRes?.status === "invalid_id" ||
          opRes?.status === "invalid_repo"
        ) {
          setHistoryState((prev) => ({
            status: "error",
            snapshots: Array.isArray(prev?.snapshots) ? prev.snapshots : [],
            corruptedCount: prev?.corruptedCount || 0,
            error: opRes.error || defaultErrorMessage,
          }));
          return;
        }
        const listRes = await listRepoSnapshots(repoName, { activeScanId: activeScanIdRef.current });
        if (generation === scanGenerationRef.current) {
          setHistoryState(listRes);
        }
      } catch (err) {
        if (generation !== scanGenerationRef.current) return;
        setHistoryState((prev) => ({
          status: "error",
          snapshots: Array.isArray(prev?.snapshots) ? prev.snapshots : [],
          corruptedCount: prev?.corruptedCount || 0,
          error: err?.message || defaultErrorMessage,
        }));
      }
    });
  }

  function handleDeleteHistorySnapshot(snapshotId) {
    return runHistoryMutation(
      () => deleteHistorySnapshot(snapshotId),
      "Failed to delete snapshot.",
      { invalidateActive: Boolean(snapshotId && snapshotId === activeScanIdRef.current) }
    );
  }

  function handleClearRepoHistory() {
    if (!(rawDataRef.current?.repoName || analysis?.repoName)) return Promise.resolve();
    return runHistoryMutation(
      (repoName) => clearRepoHistory(repoName),
      "Failed to clear repository history.",
      { invalidateActive: true }
    );
  }

  async function handleGenerateExplain(mode = "fast", { bypassCache = false } = {}) {
    const snapshot = rawDataRef.current || rawData;
    const targetUrl = snapshot?.repoUrl || repoUrl;
    if (!targetUrl || !hasServerRepoPermissions(snapshot).canAi) return;

    explainAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    explainAbortRef.current = controller;
    const generation = scanGenerationRef.current;

    setExplainState((prev) => ({
      ...prev,
      status: "loading",
      mode,
      error: null,
    }));

    let ExplainApiErrorClass = null;
    try {
      const explainMod = await import("./services/explainApi");
      ExplainApiErrorClass = explainMod.ExplainApiError;
      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }
      const result = await explainMod.requestRepoExplain({
        repoUrl: targetUrl,
        mode,
        bypassCache,
        signal: controller?.signal || null,
      });
      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }
      setExplainState({
        status: "ready",
        mode,
        data: result,
        error: null,
      });
    } catch (err) {
      if (
        err?.name === "AbortError" ||
        controller?.signal?.aborted ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      const message =
        ExplainApiErrorClass && err instanceof ExplainApiErrorClass
          ? err.message
          : "Unable to generate AI explanation right now.";
      setExplainState((prev) => ({
        ...prev,
        status: "error",
        mode,
        error: message,
      }));
    }
  }

  async function handleRunStaticIndex({ bypassCache = false } = {}) {
    const snapshot = rawDataRef.current || rawData;
    const targetUrl = snapshot?.repoUrl || repoUrl;
    if (!targetUrl || !hasServerRepoPermissions(snapshot).canStatic) return;
    if (staticIndexState.status === "loading") return;

    staticIndexAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    staticIndexAbortRef.current = controller;
    const generation = scanGenerationRef.current;

    setStaticIndexState({ status: "loading", error: null });

    let IndexApiErrorClass = null;
    try {
      const indexMod = await import("./services/indexApi");
      IndexApiErrorClass = indexMod.IndexApiError;
      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }
      const staticIndex = await indexMod.requestStaticCodeIndex({
        repoUrl: targetUrl,
        commitSha: snapshot?.lastCommitSha || undefined,
        bypassCache,
        signal: controller?.signal || null,
      });

      if (
        controller?.signal?.aborted ||
        generation !== scanGenerationRef.current ||
        !rawDataRef.current
      ) {
        return;
      }

      const currentRaw = rawDataRef.current;
      const updatedRaw = {
        ...currentRaw,
        staticCodeIndex: staticIndex,
      };
      rawDataRef.current = updatedRaw;
      setRawData(updatedRaw);
      const rebuildNowMs =
        updatedRaw.maintenanceDetails?.fetchedAtMs ?? updatedRaw.fetchedAtMs;
      setAnalysis(buildAnalysis(updatedRaw, { nowMs: rebuildNowMs }));
      setStaticIndexState({ status: "ready", error: null });
    } catch (err) {
      if (
        err?.name === "AbortError" ||
        controller?.signal?.aborted ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      const message =
        IndexApiErrorClass && err instanceof IndexApiErrorClass
          ? err.message
          : "Unable to run AST code indexing right now.";
      setStaticIndexState({ status: "error", error: message });
    }
  }

  function handleResetAskSession() {
    askAbortRef.current?.abort();
    setAskState({
      status: "idle",
      sessionId: null,
      sessionToken: null,
      turnCount: 0,
      maxTurns: 12,
      tokensUsed: 0,
      maxSessionTokens: 30_000,
      messages: [],
      error: null,
    });
  }

  async function handleSendAskQuestion(questionText, { mode = "fast" } = {}) {
    const snapshot = rawDataRef.current || rawData;
    const targetUrl = snapshot?.repoUrl || repoUrl;
    if (!targetUrl || !hasServerRepoPermissions(snapshot).canAi) return;
    if (askState.status === "loading") return;

    askAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    askAbortRef.current = controller;
    const generation = scanGenerationRef.current;

    setAskState((prev) => ({
      ...prev,
      status: "loading",
      error: null,
      messages: [...prev.messages, { role: "user", content: questionText }],
    }));

    const depSummary = snapshot?.dependencyInventory
      ? {
          ecosystems: snapshot.dependencyInventory.ecosystems || [],
          totalDependencies: snapshot.dependencyInventory.totalDependencies || 0,
          directCount: snapshot.dependencyInventory.directCount || 0,
          packages: (snapshot.dependencyInventory.scannableDependencies || [])
            .slice(0, 150)
            .map((d) => ({
              name: d.name,
              version: d.version,
              ecosystem: d.ecosystem,
              direct: Boolean(d.direct),
            })),
        }
      : undefined;

    let AskApiErrorClass = null;
    try {
      const askMod = await import("./services/askApi");
      AskApiErrorClass = askMod.AskApiError;
      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }
      const result = await askMod.requestAskRepoMedic({
        repoUrl: targetUrl,
        question: questionText,
        commitSha: snapshot?.staticCodeIndex?.resolvedCommitSha || snapshot?.lastCommitSha || undefined,
        sessionId: askState.sessionId || undefined,
        sessionToken: askState.sessionToken || undefined,
        mode,
        findingsSnapshot: snapshot?.staticCodeIndex?.findings || undefined,
        dependencySummary: depSummary,
        signal: controller?.signal || null,
      });

      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }

      setAskState((prev) => ({
        status: "ready",
        sessionId: result.sessionId || prev.sessionId,
        sessionToken: result.sessionToken || prev.sessionToken,
        turnCount: Number(result.turnCount) || prev.turnCount + 1,
        maxTurns: Number(result.maxTurns) || prev.maxTurns,
        tokensUsed: Number(result.sessionTokensUsed) || prev.tokensUsed,
        maxSessionTokens: Number(result.maxSessionTokens) || prev.maxSessionTokens,
        messages: [
          ...prev.messages,
          {
            role: "assistant",
            content: result.answer,
            citations: result.citations || [],
            meta: {
              confidence: result.confidence,
              insufficientEvidence: Boolean(result.insufficientEvidence),
              fallbackReason: result.fallbackReason || null,
              toolCallsUsed: result.toolCallsUsed ?? 0,
              resolvedCommitSha: result.resolvedCommitSha || null,
            },
          },
        ],
        error: null,
      }));
    } catch (err) {
      if (
        err?.name === "AbortError" ||
        controller?.signal?.aborted ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      const message =
        AskApiErrorClass && err instanceof AskApiErrorClass
          ? err.message
          : "Unable to get a cited response right now.";
      setAskState((prev) => ({
        ...prev,
        status: "error",
        error: message,
      }));
    }
  }

  async function handleTriageFinding(finding, { bypassCache = false } = {}) {
    const snapshot = rawDataRef.current || rawData;
    const targetUrl = snapshot?.repoUrl || repoUrl;
    if (!targetUrl || !hasServerRepoPermissions(snapshot).canAi || !finding?.id) return;

    const prevCtrl = triageAbortMapRef.current.get(finding.id);
    prevCtrl?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    if (controller) triageAbortMapRef.current.set(finding.id, controller);
    const generation = scanGenerationRef.current;

    setTriageByEvidenceId((prev) => ({
      ...prev,
      [finding.id]: {
        status: "loading",
        data: prev[finding.id]?.data || null,
        error: null,
      },
    }));

    let TriageApiErrorClass = null;
    try {
      const triageMod = await import("./services/triageApi");
      TriageApiErrorClass = triageMod.TriageApiError;
      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }
      const result = await triageMod.requestFindingTriage({
        repoUrl: targetUrl,
        evidenceId: finding.id,
        commitSha: snapshot?.staticCodeIndex?.resolvedCommitSha || snapshot?.lastCommitSha || undefined,
        finding,
        bypassCache,
        signal: controller?.signal || null,
      });

      if (controller?.signal?.aborted || generation !== scanGenerationRef.current) {
        return;
      }

      setTriageByEvidenceId((prev) => ({
        ...prev,
        [finding.id]: {
          status: "ready",
          data: result,
          error: null,
        },
      }));
    } catch (err) {
      if (
        err?.name === "AbortError" ||
        controller?.signal?.aborted ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      const message =
        TriageApiErrorClass && err instanceof TriageApiErrorClass
          ? err.message
          : "Unable to run AI triage right now.";
      setTriageByEvidenceId((prev) => ({
        ...prev,
        [finding.id]: {
          status: "error",
          data: prev[finding.id]?.data || null,
          error: message,
        },
      }));
    } finally {
      if (triageAbortMapRef.current.get(finding.id) === controller) {
        triageAbortMapRef.current.delete(finding.id);
      }
    }
  }

  async function handleSuggestDependencyFix(vuln) {
    const snapshot = rawDataRef.current || rawData;
    const targetUrl = snapshot?.repoUrl || repoUrl;
    const sourceFile = Array.isArray(vuln?.sourceFiles) ? vuln.sourceFiles[0] : null;
    if (!targetUrl || !sourceFile || !vuln?.id || !vuln?.package) return;

    const evidenceId = `${vuln.id}::${vuln.ecosystem || "PyPI"}::${vuln.package}@${vuln.installedVersion || ""}`;
    const existing = fixByEvidenceId[evidenceId];
    if (existing?.prNumber) {
      setFixModalState({
        isOpen: true,
        status: "ready",
        suggestion: existing,
        canOpenPr: true,
        missingWritePermissions: false,
        installUrl: null,
        error: null,
      });
      return;
    }

    fixSuggestAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    fixSuggestAbortRef.current = controller;
    const generation = scanGenerationRef.current;

    setFixModalState({
      isOpen: true,
      status: "loading_suggest",
      suggestion: null,
      canOpenPr: false,
      missingWritePermissions: false,
      installUrl: null,
      error: null,
    });

    let FixApiErrorClass = null;
    try {
      const fixMod = await import("./services/fixApi");
      FixApiErrorClass = fixMod.FixApiError;
      if (
        controller?.signal?.aborted ||
        fixSuggestAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      const res = await fixMod.requestFixSuggestion(
        {
          repoUrl: targetUrl,
          findingKind: "osv_upgrade",
          evidenceId,
          filePath: sourceFile,
          advisoryId: vuln.id,
          ecosystem: vuln.ecosystem,
          packageName: vuln.package,
          baseCommitSha: snapshot?.lastCommitSha || undefined,
        },
        { signal: controller?.signal || null }
      );
      if (
        controller?.signal?.aborted ||
        fixSuggestAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      setFixByEvidenceId((prev) => ({ ...prev, [res.suggestion.evidenceId]: res.suggestion }));
      setFixModalState({
        isOpen: true,
        status: "ready",
        suggestion: res.suggestion,
        canOpenPr: res.canOpenPr,
        missingWritePermissions: res.missingWritePermissions,
        installUrl: res.installUrl || null,
        error: null,
      });
    } catch (err) {
      if (
        err?.name === "AbortError" ||
        controller?.signal?.aborted ||
        fixSuggestAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      setFixModalState({
        isOpen: true,
        status: "error",
        suggestion: null,
        canOpenPr: false,
        missingWritePermissions: false,
        installUrl: null,
        error:
          FixApiErrorClass && err instanceof FixApiErrorClass
            ? err.message
            : "Unable to generate dependency upgrade fix.",
      });
    } finally {
      if (fixSuggestAbortRef.current === controller) {
        fixSuggestAbortRef.current = null;
      }
    }
  }

  async function handleSuggestSecretFix(finding) {
    const snapshot = rawDataRef.current || rawData;
    const targetUrl = snapshot?.repoUrl || repoUrl;
    if (!targetUrl || !finding?.id || !finding?.filePath) return;

    const existing = fixByEvidenceId[finding.id];
    if (existing?.prNumber) {
      setFixModalState({
        isOpen: true,
        status: "ready",
        suggestion: existing,
        canOpenPr: true,
        missingWritePermissions: false,
        installUrl: null,
        error: null,
      });
      return;
    }

    fixSuggestAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    fixSuggestAbortRef.current = controller;
    const generation = scanGenerationRef.current;

    setFixModalState({
      isOpen: true,
      status: "loading_suggest",
      suggestion: null,
      canOpenPr: false,
      missingWritePermissions: false,
      installUrl: null,
      error: null,
    });

    let FixApiErrorClass = null;
    try {
      const fixMod = await import("./services/fixApi");
      FixApiErrorClass = fixMod.FixApiError;
      if (
        controller?.signal?.aborted ||
        fixSuggestAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      const res = await fixMod.requestFixSuggestion(
        {
          repoUrl: targetUrl,
          findingKind: "secret_env_extract",
          evidenceId: finding.id,
          filePath: finding.filePath,
          ruleId: finding.ruleId,
          startLine: finding.startLine,
          endLine: finding.endLine,
          baseCommitSha:
            snapshot?.staticCodeIndex?.resolvedCommitSha || snapshot?.lastCommitSha || undefined,
        },
        { signal: controller?.signal || null }
      );
      if (
        controller?.signal?.aborted ||
        fixSuggestAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      setFixByEvidenceId((prev) => ({ ...prev, [res.suggestion.evidenceId]: res.suggestion }));
      setFixModalState({
        isOpen: true,
        status: "ready",
        suggestion: res.suggestion,
        canOpenPr: res.canOpenPr,
        missingWritePermissions: res.missingWritePermissions,
        installUrl: res.installUrl || null,
        error: null,
      });
    } catch (err) {
      if (
        err?.name === "AbortError" ||
        controller?.signal?.aborted ||
        fixSuggestAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      setFixModalState({
        isOpen: true,
        status: "error",
        suggestion: null,
        canOpenPr: false,
        missingWritePermissions: false,
        installUrl: null,
        error:
          FixApiErrorClass && err instanceof FixApiErrorClass
            ? err.message
            : "Unable to generate secret remediation diff.",
      });
    } finally {
      if (fixSuggestAbortRef.current === controller) {
        fixSuggestAbortRef.current = null;
      }
    }
  }

  async function handleOpenFixPr(suggestion) {
    if (!suggestion?.id) return;
    fixPrAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    fixPrAbortRef.current = controller;
    const generation = scanGenerationRef.current;

    setFixModalState((prev) => ({ ...prev, status: "opening_pr", error: null }));
    let FixApiErrorClass = null;
    try {
      const fixMod = await import("./services/fixApi");
      FixApiErrorClass = fixMod.FixApiError;
      if (
        controller?.signal?.aborted ||
        fixPrAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      const res = await fixMod.requestOpenFixPr(
        {
          suggestionId: suggestion.id,
          confirmCreatePr: true,
          expectedBaseSha: suggestion.baseCommitSha,
        },
        { signal: controller?.signal || null }
      );
      if (
        controller?.signal?.aborted ||
        fixPrAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      setFixByEvidenceId((prev) => ({ ...prev, [res.suggestion.evidenceId]: res.suggestion }));
      setFixModalState((prev) => ({
        ...prev,
        status: "ready",
        suggestion: res.suggestion,
        error: null,
      }));
    } catch (err) {
      if (
        err?.name === "AbortError" ||
        controller?.signal?.aborted ||
        fixPrAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      setFixModalState((prev) => ({
        ...prev,
        status: "error",
        error:
          FixApiErrorClass && err instanceof FixApiErrorClass
            ? err.message
            : "Unable to open fix Pull Request.",
      }));
    } finally {
      if (fixPrAbortRef.current === controller) {
        fixPrAbortRef.current = null;
      }
    }
  }

  async function handleSyncFixStatus(suggestion) {
    const snapshot = rawDataRef.current || rawData;
    const targetUrl = snapshot?.repoUrl || repoUrl;
    if (!targetUrl) return;
    fixStatusAbortRef.current?.abort();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    fixStatusAbortRef.current = controller;
    const generation = scanGenerationRef.current;

    setFixModalState((prev) => ({ ...prev, status: "syncing", error: null }));
    let FixApiErrorClass = null;
    try {
      const fixMod = await import("./services/fixApi");
      FixApiErrorClass = fixMod.FixApiError;
      if (
        controller?.signal?.aborted ||
        fixStatusAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      const res = await fixMod.syncFixStatus(
        { repoUrl: targetUrl, suggestionId: suggestion?.id },
        { signal: controller?.signal || null }
      );
      if (
        controller?.signal?.aborted ||
        fixStatusAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      const nextMap = {};
      for (const item of res.suggestions || []) {
        if (!nextMap[item.evidenceId]) nextMap[item.evidenceId] = item;
      }
      setFixByEvidenceId((prev) => ({ ...prev, ...nextMap }));
      const matched =
        (res.suggestions || []).find((s) => s.id === suggestion?.id) || suggestion;
      setFixModalState((prev) => ({
        ...prev,
        status: "ready",
        suggestion: matched,
        error: null,
      }));
    } catch (err) {
      if (
        err?.name === "AbortError" ||
        controller?.signal?.aborted ||
        fixStatusAbortRef.current !== controller ||
        generation !== scanGenerationRef.current
      ) {
        return;
      }
      setFixModalState((prev) => ({
        ...prev,
        status: "error",
        error:
          FixApiErrorClass && err instanceof FixApiErrorClass
            ? err.message
            : "Unable to refresh PR/CI status.",
      }));
    } finally {
      if (fixStatusAbortRef.current === controller) {
        fixStatusAbortRef.current = null;
      }
    }
  }

  function handleReset() {
    analyzeAbortRef.current?.abort();
    commitRetryAbortRef.current?.abort();
    commitRetryAbortRef.current = null;
    osvAbortRef.current?.abort();
    maintenanceAbortRef.current?.abort();
    scorecardAbortRef.current?.abort();
    explainAbortRef.current?.abort();
    staticIndexAbortRef.current?.abort();
    askAbortRef.current?.abort();
    fixSuggestAbortRef.current?.abort();
    fixSuggestAbortRef.current = null;
    fixPrAbortRef.current?.abort();
    fixPrAbortRef.current = null;
    fixStatusAbortRef.current?.abort();
    fixStatusAbortRef.current = null;
    for (const ctrl of triageAbortMapRef.current.values()) {
      ctrl.abort();
    }
    triageAbortMapRef.current.clear();
    commitRetryInFlightRef.current = false;
    scanGenerationRef.current += 1;
    activeScanIdRef.current = null;
    setActiveScanId(null);
    setHistoryState({ status: "idle", snapshots: [], corruptedCount: 0, error: null });
    setExplainState({ status: "idle", mode: "fast", data: null, error: null });
    setStaticIndexState({ status: "idle", error: null });
    setAskState({
      status: "idle",
      sessionId: null,
      sessionToken: null,
      turnCount: 0,
      maxTurns: 12,
      tokensUsed: 0,
      maxSessionTokens: 30_000,
      messages: [],
      error: null,
    });
    setTriageByEvidenceId({});
    setFixByEvidenceId({});
    setFixModalState({
      isOpen: false,
      status: "idle",
      suggestion: null,
      canOpenPr: false,
      missingWritePermissions: false,
      installUrl: null,
      error: null,
    });
    setServerHistoryState({ status: "idle", data: null, error: null });
    rawDataRef.current = null;
    setState("idle");
    setRepoUrl("");
    setRawData(null);
    setAnalysis(null);
    setError(null);
    setLoadingStep(0);
    setCommitRetryState({ loading: false, message: null, error: null });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  return (
    <MotionConfig reducedMotion="user">
      <div style={{ minHeight: "100vh", background: "var(--bg-base)", position: "relative", display: "flex", flexDirection: "column" }}>
        {/* Ambient background layers */}
        <div className="orb orb-amber" aria-hidden="true" />
        <div className="orb orb-smoke" aria-hidden="true" />
        {state !== "idle" && <div className="orb orb-spot" aria-hidden="true" />}

        <Navbar
          onReset={handleReset}
          hasResults={state === "results"}
          tokenModalOpen={isTokenModalOpen}
          onOpenTokenModal={() => setIsTokenModalOpen(true)}
          onCloseTokenModal={() => setIsTokenModalOpen(false)}
          authState={authState}
          onOpenAccountModal={() => setIsAccountModalOpen(true)}
        />

        {isAccountModalOpen && (
          <Suspense fallback={null}>
            <AuthConsentModal
              isOpen={isAccountModalOpen}
              onClose={() => setIsAccountModalOpen(false)}
              authState={authState}
              onUpdatePreferences={handleUpdatePrivacyPreferences}
              onLogout={handleLogoutAuth}
              onDeleteAccount={handleDeleteAccount}
              onSelectPrivateRepo={(privateUrl) => handleAnalyze(privateUrl)}
            />
          </Suspense>
        )}

        {fixModalState.isOpen && (
          <Suspense fallback={null}>
            <FixSuggestionModal
              isOpen={fixModalState.isOpen}
              onClose={() => setFixModalState((prev) => ({ ...prev, isOpen: false }))}
              fixModalState={fixModalState}
              onOpenFixPr={handleOpenFixPr}
              onSyncFixStatus={handleSyncFixStatus}
            />
          </Suspense>
        )}

        <main style={{ flex: 1 }}>
          <AnimatePresence mode="wait" initial={false}>
            {state === "idle" && (
              <motion.div
                key="idle"
                initial={false}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0, y: -12 }}
                transition={{ duration: 0.2 }}
              >
                <HeroSection onAnalyze={handleAnalyze} />
                <div className="container" style={{ paddingBottom: 80 }}>
                  <OnboardingGuide />
                  <FeatureGrid />
                </div>
              </motion.div>
            )}

            {state === "loading" && (
              <motion.div key="loading"
                initial={{ opacity: 0 }} animate={{ opacity: 1 }}
                exit={{ opacity: 0 }} transition={{ duration: 0.25 }}
              >
                <LoadingScreen repoUrl={repoUrl} currentStep={loadingStep} />
              </motion.div>
            )}

            {state === "results" && analysis && (
              <motion.div key="results"
                initial={{ opacity: 0 }} animate={{ opacity: 1 }}
                transition={{ duration: 0.3 }}
              >
                <Suspense fallback={<LoadingScreen repoUrl={repoUrl} currentStep={3} />}>
                  <Dashboard
                    data={analysis}
                    isPrivate={Boolean(rawData?.isPrivate)}
                    historyState={historyState}
                    activeScanId={activeScanId}
                    onDeleteHistorySnapshot={handleDeleteHistorySnapshot}
                    onClearRepoHistory={handleClearRepoHistory}
                    onReset={handleReset}
                    onRetryCommitActivity={rawData?.serverBacked ? null : handleRetryCommitActivity}
                    commitRetryState={commitRetryState}
                    onRetryOsvScan={rawData?.serverBacked ? null : handleRetryOsvScan}
                    onFetchMaintenanceMetrics={rawData?.serverBacked ? null : handleFetchMaintenanceMetrics}
                    onRetryScorecard={rawData?.serverBacked ? null : handleRetryScorecard}
                  explainState={explainState}
                  onGenerateExplain={handleGenerateExplain}
                  staticIndexState={staticIndexState}
                  onRunStaticIndex={handleRunStaticIndex}
                  askState={askState}
                  onSendAskQuestion={handleSendAskQuestion}
                  onResetAskSession={handleResetAskSession}
                  triageByEvidenceId={triageByEvidenceId}
                  onTriageFinding={handleTriageFinding}
                  authState={authState}
                  onOpenConsentModal={() => setIsAccountModalOpen(true)}
                  serverHistoryState={serverHistoryState}
                  onRefreshServerHistory={() =>
                    refreshServerHistory(
                      (rawDataRef.current || rawData)?.owner,
                      (rawDataRef.current || rawData)?.repo,
                      scanGenerationRef.current
                    )
                  }
                    onDeleteServerHistory={handleDeleteServerHistory}
                    fixByEvidenceId={fixByEvidenceId}
                    onSuggestDependencyFix={handleSuggestDependencyFix}
                    onSuggestSecretFix={handleSuggestSecretFix}
                  />
                </Suspense>
              </motion.div>
            )}

            {state === "error" && (
              <motion.div key="error"
                initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }} transition={{ duration: 0.25 }}
              >
                <Suspense fallback={null}>
                  <ErrorScreen
                    error={error}
                    onReset={handleReset}
                    lastUrl={repoUrl}
                    onOpenTokenSettings={() => setIsTokenModalOpen(true)}
                  />
                </Suspense>
              </motion.div>
            )}
          </AnimatePresence>
        </main>

        <Footer />
      </div>
    </MotionConfig>
  );
}

// ── Feature grid ────────────────────────────────────────────────────────────
const FEATURES = [
  { icon: "🔬", title: "Real GitHub Data",       desc: "Fetches live repo metadata, languages, contributors, commit history, and file tree via the GitHub public API." },
  { icon: "🛡️", title: "Repository Signals",     desc: "Inspects repository structure, licensing, issue backlog, and maintenance activity from public GitHub metadata." },
  { icon: "⚡", title: "Smart Diagnostics",       desc: "Context-aware suggestions derived from repository structure — CI/CD pipelines, documentation, test directories, and activity." },
  { icon: "📐", title: "Architecture Map",        desc: "Detects monorepos, test suites, CI pipelines, Docker configs, and directory patterns automatically." },
  { icon: "❤️", title: "Health Score",           desc: "Composite score calculated from stars, recency, license, issues, topics, and community activity signals." },
  { icon: "📦", title: "Instant Analysis",        desc: "Parallel API calls and client-side processing mean you get a full diagnosis in seconds, no backend needed." },
];

function FeatureGrid() {
  return (
    <section style={{ marginTop: 24 }}>
      <div style={{ textAlign: "center", marginBottom: 40 }}>
        <h2 style={{ fontFamily: "var(--font-head)", fontSize: "clamp(24px, 4vw, 36px)", fontWeight: 800, marginBottom: 12 }}>
          Everything you need to ship{" "}
          <span className="gradient-text">healthier code</span>
        </h2>
        <p style={{ fontSize: 16, color: "var(--text-secondary)", maxWidth: 520, margin: "0 auto" }}>
          Real GitHub data. Smart diagnostic metrics. Beautifully packaged for open-source analysis.
        </p>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))", gap: 16 }}>
        {FEATURES.map((f) => (
          <div
            key={f.title}
            className="glass-card"
            style={{ padding: "24px" }}
          >
            <div style={{
              width: 44, height: 44, borderRadius: 12,
              background: "var(--purple-bg)",
              border: "1px solid var(--purple-border)",
              display: "flex", alignItems: "center", justifyContent: "center",
              fontSize: 20, marginBottom: 14,
            }}>
              {f.icon}
            </div>
            <h3 style={{ fontFamily: "var(--font-head)", fontSize: 16, fontWeight: 700, marginBottom: 8, color: "var(--text-primary)" }}>
              {f.title}
            </h3>
            <p style={{ fontSize: 13.5, color: "var(--text-secondary)", lineHeight: 1.6 }}>{f.desc}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

// ── Footer ──────────────────────────────────────────────────────────────────
function Footer() {
  return (
    <footer style={{ borderTop: "1px solid var(--purple-border)", padding: "28px 0", background: "rgba(20, 21, 25, 0.86)", marginTop: "auto" }}>
      <div className="container" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <div style={{ fontFamily: "var(--font-head)", fontWeight: 800, fontSize: 15, color: "var(--gold)" }}>
            RepoMedic
          </div>
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>— Repository Health Dashboard</span>
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
          Uses GitHub REST API · Rate limits can be expanded via Personal Access Token · © {new Date().getFullYear()}
        </div>
      </div>
    </footer>
  );
}
