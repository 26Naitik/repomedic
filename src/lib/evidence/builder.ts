import {
  analyzeRepo,
  createRequestBudget,
  fetchMaintenanceDetails,
  GHError,
  parseGitHubUrl,
} from "../../services/githubApi.js";
import { scanDependenciesWithOsv } from "../../services/osvApi.js";
import { buildAnalysis } from "../../services/repoInsights.js";
import { fetchOpenSSFScorecard } from "../../services/scorecardApi.js";
import type { EvidenceBundle, EvidenceItem } from "../api/contracts.ts";

export interface BuildServerEvidenceDeps {
  analyzeRepoFn?: typeof analyzeRepo;
  scanOsvFn?: typeof scanDependenciesWithOsv;
  fetchScorecardFn?: typeof fetchOpenSSFScorecard;
  fetchMaintenanceFn?: typeof fetchMaintenanceDetails;
  buildAnalysisFn?: typeof buildAnalysis;
}

export class PrivateRepoForbiddenError extends Error {
  readonly code = "private_repo_unsupported";
  readonly status = 403;

  constructor(message = "Private repositories are excluded from server-side AI explanation.") {
    super(message);
    this.name = "PrivateRepoForbiddenError";
  }
}

export class InvalidRepoUrlError extends Error {
  readonly code = "invalid_repo_url";
  readonly status = 400;

  constructor(message = "Invalid GitHub repository URL or owner/repo identifier.") {
    super(message);
    this.name = "InvalidRepoUrlError";
  }
}

/** Neutralize control characters and markdown/prompt delimiter tricks in untrusted repo text. */
function sanitizeUntrustedSnippet(text: string, maxLen: number): string {
  if (!text) return "";
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/```/g, "'''")
    .replace(/<\s*\/?\s*(system|assistant|user|instruction|prompt)[^>]*>/gi, "[redacted-tag]")
    .slice(0, maxLen)
    .trim();
}

export async function buildServerEvidenceBundle(
  repoUrl: string,
  options: {
    githubToken?: string | null;
    allowPrivateAuthorized?: boolean;
    allowOsvLookup?: boolean;
    allowScorecard?: boolean;
    signal?: AbortSignal;
    nowMs?: number;
    deps?: BuildServerEvidenceDeps;
  } = {}
): Promise<{
  bundle: EvidenceBundle;
  analysis: Record<string, any>;
}> {
  const parsed = parseGitHubUrl(repoUrl);
  if (!parsed) {
    throw new InvalidRepoUrlError();
  }

  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  const analyzeFn = options.deps?.analyzeRepoFn || analyzeRepo;
  const osvFn = options.deps?.scanOsvFn || scanDependenciesWithOsv;
  const scorecardFn = options.deps?.fetchScorecardFn || fetchOpenSSFScorecard;
  const maintenanceFn = options.deps?.fetchMaintenanceFn || fetchMaintenanceDetails;
  const analyzeResultsFn = options.deps?.buildAnalysisFn || buildAnalysis;

  const authToken =
    typeof options.githubToken === "string" && options.githubToken.trim()
      ? options.githubToken.trim()
      : null;

  const coreBudget = createRequestBudget(8);

  let rawData: Record<string, any>;
  try {
    rawData = await analyzeFn(parsed.owner, parsed.repo, {
      authToken,
      bypassEtagCache: true,
      skipRateLimitPublish: true,
      rejectPrivate: !options.allowPrivateAuthorized,
      budget: coreBudget,
      signal: options.signal,
      nowMs,
    });
  } catch (err) {
    if (err instanceof GHError && err.code === "private_repo_unsupported") {
      throw new PrivateRepoForbiddenError();
    }
    throw err;
  }

  // Defense-in-depth private repository check when private access is NOT authorized
  if (rawData?.isPrivate === true && !options.allowPrivateAuthorized) {
    throw new PrivateRepoForbiddenError();
  }

  const repoIsPrivate = rawData?.isPrivate === true;
  const allowOsvLookup = options.allowOsvLookup !== false;
  const allowScorecard = options.allowScorecard !== false && !repoIsPrivate;

  const maintenanceBudget = createRequestBudget(5);
  const coreQuotaExhausted = rawData?.requestBudget?.quotaExhausted === true;

  const [osvSettled, scorecardSettled, maintenanceSettled] = await Promise.allSettled([
    allowOsvLookup
      ? osvFn(rawData.dependencyInventory, {
          signal: options.signal,
          nowMs,
        })
      : Promise.resolve({
          vulnerabilityScan: {
            status: "disabled_by_privacy_policy",
            reason: "osv_lookup_opted_out",
            source: "osv.dev",
            evidenceLevel: null,
            queriedPackages: 0,
            unpinnedPackages: rawData.dependencyInventory?.unpinnedCount ?? 0,
            vulnerablePackagesCount: 0,
            advisoryCount: 0,
            message:
              "OSV package lookup skipped because dependency metadata sharing is opted out.",
          },
          vulnerabilities: [],
        }),
    allowScorecard
      ? scorecardFn(parsed.owner, parsed.repo, {
          isPrivate: false,
          signal: options.signal,
          nowMs,
        })
      : Promise.resolve({
          status: "not_scored",
          reason: "private_repo_skipped",
          evidenceLevel: null,
          score: null,
          evaluatedChecks: 0,
          inconclusiveChecks: 0,
          totalChecks: 0,
          checks: [],
          message: "OpenSSF Scorecard is skipped for private repositories.",
        }),
    coreQuotaExhausted
      ? Promise.resolve({
          detailsStatus: "failed",
          detailsError: "Skipped maintenance fetches because core GitHub analysis exhausted rate-limit quota.",
          endpoints: {},
        })
      : maintenanceFn(parsed.owner, parsed.repo, {
          authToken,
          bypassEtagCache: true,
          skipRateLimitPublish: true,
          isPrivate: repoIsPrivate,
          openIssues: rawData.openIssues,
          openIssuesAvailable: rawData.availability?.openIssues === "available",
          budget: maintenanceBudget,
          signal: options.signal,
          nowMs,
        }),
  ]);

  const osvPayload =
    osvSettled.status === "fulfilled" && osvSettled.value
      ? osvSettled.value
      : {
          vulnerabilityScan: {
            status: "failed",
            reason: "osv_request_failed",
            source: "osv.dev",
            evidenceLevel: null,
            queriedPackages: 0,
            unpinnedPackages: rawData.dependencyInventory?.unpinnedCount ?? 0,
            vulnerablePackagesCount: 0,
            advisoryCount: 0,
            message: "OSV vulnerability lookup failed on server.",
          },
          vulnerabilities: [],
        };

  const scorecardPayload =
    scorecardSettled.status === "fulfilled" && scorecardSettled.value
      ? scorecardSettled.value
      : {
          status: "unavailable",
          reason: "scorecard_request_failed",
          evidenceLevel: null,
          score: null,
          evaluatedChecks: 0,
          inconclusiveChecks: 0,
          totalChecks: 0,
          checks: [],
          message: "OpenSSF Scorecard lookup failed on server.",
        };

  const maintenanceDetails =
    maintenanceSettled.status === "fulfilled" ? maintenanceSettled.value : null;

  const analysis = analyzeResultsFn(
    {
      ...rawData,
      vulnerabilityScan: osvPayload.vulnerabilityScan,
      vulnerabilities: osvPayload.vulnerabilities,
      scorecard: scorecardPayload,
      maintenanceDetails,
    },
    { nowMs }
  );

  const bundle = createEvidenceBundleFromAnalysis(analysis, rawData, nowMs);
  return { bundle, analysis };
}

export function createEvidenceBundleFromAnalysis(
  analysis: Record<string, any>,
  rawData: Record<string, any> = {},
  nowMs = Date.now()
): EvidenceBundle {
  const repoName = String(analysis.repoName || `${rawData.owner}/${rawData.repo}`);
  const repoKey = repoName.toLowerCase();
  const evidenceItems: EvidenceItem[] = [];
  const dataCoverageNotes: string[] = [];

  // 1. Repository overview
  evidenceItems.push({
    id: "repo_meta",
    category: "repo",
    label: "Repository Metadata",
    summary: `Repo ${repoName} (${analysis.language || "Unknown"}), stars=${analysis.stars ?? "unavailable"}, openIssues=${analysis.openIssues ?? "unavailable"}, license=${analysis.license || "None"}.`,
    evidenceLevel: "VERIFIED",
    relatedPaths: [],
  });

  // 2. Deterministic Scoring v2 factors
  evidenceItems.push({
    id: "score_health",
    category: "score",
    label: `Deterministic Health Score (v${analysis.scoringVersion || "2.0"})`,
    summary:
      typeof analysis.healthScore === "number"
        ? `Health score ${analysis.healthScore}/100 (status: ${analysis.scoreStatus?.health || "unknown"}, coverage=${analysis.scoreDetails?.health?.coveragePct ?? "n/a"}%).`
        : `Health score unavailable (status: ${analysis.scoreStatus?.health || "unavailable"}).`,
    evidenceLevel: "STATIC",
    relatedPaths: [],
  });

  evidenceItems.push({
    id: "score_risk",
    category: "score",
    label: `Deterministic Risk Score (v${analysis.scoringVersion || "2.0"})`,
    summary:
      typeof analysis.riskScore === "number"
        ? `Risk score ${analysis.riskScore}/100 (level: ${analysis.riskLevel || "unknown"}, confidence=${analysis.scoreDetails?.risk?.confidencePct ?? "n/a"}%).`
        : `Risk score unavailable (status: ${analysis.scoreStatus?.risk || "unavailable"}).`,
    evidenceLevel: "STATIC",
    relatedPaths: [],
  });

  evidenceItems.push({
    id: "score_security",
    category: "score",
    label: "Deterministic Security Score",
    summary:
      typeof analysis.securityScore === "number"
        ? `Security score ${analysis.securityScore}/100 (status: ${analysis.scoreStatus?.security || "unknown"}).`
        : `Security score unmeasured/unavailable (status: ${analysis.scoreStatus?.security || "unavailable"}).`,
    evidenceLevel: "STATIC",
    relatedPaths: [],
  });

  // 3. OSV vulnerability scan + top verified findings (max 15)
  const vulnScan = analysis.vulnerabilityScan || {};
  const vulns: Array<Record<string, any>> = Array.isArray(analysis.vulnerabilities)
    ? analysis.vulnerabilities
    : [];
  const knownAdvisorySet = new Set<string>();
  const knownPackageSet = new Set<string>();

  if (Array.isArray(analysis.dependencyInventory?.dependencies)) {
    for (const dep of analysis.dependencyInventory.dependencies) {
      if (typeof dep?.name === "string" && dep.name.trim()) {
        knownPackageSet.add(dep.name.trim());
      }
    }
  }

  evidenceItems.push({
    id: "vuln_scan_status",
    category: "vulnerability",
    label: "OSV Vulnerability Scan Status",
    summary: `Scan status=${vulnScan.status || "unavailable"}, queriedPackages=${vulnScan.queriedPackages ?? 0}, unpinnedPackages=${vulnScan.unpinnedPackages ?? 0}, advisoryCount=${vulnScan.advisoryCount ?? vulns.length}.`,
    evidenceLevel: vulnScan.status === "completed" || vulnScan.status === "partial" ? "VERIFIED" : "STATIC",
    relatedPaths: [],
  });
  if (vulnScan.status && vulnScan.status !== "completed") {
    dataCoverageNotes.push(`OSV vulnerability scan status: ${vulnScan.status}${vulnScan.reason ? ` (${vulnScan.reason})` : ""}.`);
  }

  vulns.slice(0, 15).forEach((v, idx) => {
    const advisoryId = typeof v.id === "string" ? v.id : "";
    if (advisoryId) knownAdvisorySet.add(advisoryId);
    for (const alias of [...(v.cveIds || []), ...(v.ghsaIds || [])]) {
      if (typeof alias === "string" && alias.trim()) {
        knownAdvisorySet.add(alias.trim());
      }
    }
    if (typeof v.package === "string" && v.package.trim()) {
      knownPackageSet.add(v.package.trim());
    }
    const fixedText =
      Array.isArray(v.fixedVersions) && v.fixedVersions.length > 0
        ? `fixed in ${v.fixedVersions.slice(0, 3).join(", ")}`
        : "no fixed version reported";
    const directText = v.isDirect === true ? "direct" : v.isDirect === false ? "transitive" : "unknown scope";
    evidenceItems.push({
      id: `vuln_${idx + 1}`,
      category: "vulnerability",
      label: `${advisoryId || "Advisory"} (${v.severity || "UNKNOWN"})`,
      summary: `${advisoryId} in ${v.package}@${v.installedVersion} (${directText}, ${v.ecosystem}): severity=${v.severity}, ${fixedText}.`,
      evidenceLevel: "VERIFIED",
      relatedPaths: Array.isArray(v.sourceFiles) ? v.sourceFiles.filter((s) => typeof s === "string") : [],
      advisoryId: advisoryId || null,
      advisorySeverity: typeof v.severity === "string" ? v.severity.toUpperCase() : null,
      packageName: typeof v.package === "string" ? v.package : null,
    });
  });

  // Ensure remaining advisories beyond 15 are still allowed in knownAdvisoryIds if mentioned
  for (const v of vulns.slice(15)) {
    if (typeof v?.id === "string") knownAdvisorySet.add(v.id);
    for (const alias of [...(v.cveIds || []), ...(v.ghsaIds || [])]) {
      if (typeof alias === "string" && alias.trim()) knownAdvisorySet.add(alias.trim());
    }
  }

  // 4. OpenSSF Scorecard
  const sc = analysis.scorecard || {};
  evidenceItems.push({
    id: "scorecard_overall",
    category: "scorecard",
    label: "OpenSSF Scorecard",
    summary:
      typeof sc.score === "number"
        ? `Scorecard ${sc.score}/10 (status=${sc.status}, evaluatedChecks=${sc.evaluatedChecks ?? 0}, inconclusive=${sc.inconclusiveChecks ?? 0}, date=${sc.date || "unknown"}).`
        : `Scorecard status=${sc.status || "not_scored"} (${sc.reason || sc.message || "unavailable"}).`,
    evidenceLevel: sc.status === "verified" || sc.status === "partial" ? "VERIFIED" : "STATIC",
    relatedPaths: [],
  });

  if (Array.isArray(sc.checks)) {
    // Include lowest-scoring verified checks plus up to 6 key checks
    const sortedChecks = [...sc.checks]
      .filter((c) => typeof c?.name === "string")
      .sort((a, b) => (a.score ?? 99) - (b.score ?? 99))
      .slice(0, 8);
    for (const chk of sortedChecks) {
      const slug = chk.name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
      evidenceItems.push({
        id: `scorecard_${slug}`,
        category: "scorecard",
        label: `Scorecard: ${chk.name}`,
        summary:
          chk.status === "verified" && typeof chk.score === "number"
            ? `${chk.name}: ${chk.score}/10${chk.reason ? ` — ${chk.reason.slice(0, 180)}` : ""}.`
            : `${chk.name}: inconclusive (${chk.reason || "unable to evaluate"}).`,
        evidenceLevel: chk.status === "verified" ? "VERIFIED" : "STATIC",
        relatedPaths: [],
      });
    }
  }

  // 5. Maintenance metrics
  const maint = analysis.maintenanceMetrics || {};
  const busFactor = maint.contributorConcentration;
  if (busFactor) {
    evidenceItems.push({
      id: "maint_bus_factor",
      category: "maintenance",
      label: "Contributor Concentration & Bus Factor",
      summary: `Bus factor status=${busFactor.status}, busFactor50=${busFactor.busFactor50 ?? "unavailable"}, topContributorSharePct=${busFactor.topContributorSharePct ?? "unavailable"}.`,
      evidenceLevel: busFactor.status === "available" ? "VERIFIED" : "STATIC",
      relatedPaths: [],
    });
  }

  const prMetrics = maint.pullRequestMetrics;
  if (prMetrics) {
    evidenceItems.push({
      id: "maint_pr",
      category: "maintenance",
      label: "Pull Request Merge Latency & Rate",
      summary: `PR metrics status=${prMetrics.status}, mergeRatePct=${prMetrics.mergeRatePct ?? "unavailable"}, medianMergeHours=${prMetrics.medianMergeHours ?? "unavailable"}, sampleSize=${prMetrics.sampleSize ?? 0}.`,
      evidenceLevel: prMetrics.status === "available" || prMetrics.status === "partial" ? "VERIFIED" : "STATIC",
      relatedPaths: [],
    });
  }

  const staleMetrics = maint.staleIssueRatio;
  if (staleMetrics) {
    evidenceItems.push({
      id: "maint_stale_issues",
      category: "maintenance",
      label: "Stale Open Issue Sample",
      summary: `Stale issue sample status=${staleMetrics.status}, staleRatioPct=${staleMetrics.staleRatioPct ?? "unavailable"}, validSample=${staleMetrics.sampleSize ?? 0}, limitedEvidence=${Boolean(staleMetrics.limitedEvidence)}.`,
      evidenceLevel: "STATIC",
      relatedPaths: [],
    });
  }

  const releaseMetrics = maint.releaseCadence;
  if (releaseMetrics) {
    evidenceItems.push({
      id: "maint_releases",
      category: "maintenance",
      label: "Release Cadence",
      summary: `Releases status=${releaseMetrics.status}, releasesLast90d=${releaseMetrics.releasesLast90d ?? "unavailable"}, daysSinceLastRelease=${releaseMetrics.daysSinceLastRelease ?? "unavailable"}.`,
      evidenceLevel: releaseMetrics.status === "available" ? "VERIFIED" : "STATIC",
      relatedPaths: [],
    });
  }

  const community = maint.communityProfile;
  if (community) {
    evidenceItems.push({
      id: "maint_community",
      category: "maintenance",
      label: "Community Health Files",
      summary: `Community profile status=${community.status}, healthPercentage=${community.healthPercentage ?? "unavailable"}, contributing=${Boolean(community.files?.contributing)}, codeOfConduct=${Boolean(community.files?.codeOfConduct)}.`,
      evidenceLevel: community.status === "available" ? "VERIFIED" : "STATIC",
      relatedPaths: [],
    });
  }

  // 6. Architecture & Dependency Inventory
  const arch = analysis.architecture || {};
  const knownPathSet = new Set<string>();
  if (Array.isArray(rawData.fileTree)) {
    for (const node of rawData.fileTree) {
      if (typeof node?.path === "string" && node.path.trim()) {
        knownPathSet.add(node.path.trim());
      }
    }
  }
  const archPaths = [
    ...(Array.isArray(arch.entryPoints) ? arch.entryPoints : []),
    ...(Array.isArray(arch.ciFiles) ? arch.ciFiles : []),
    ...(Array.isArray(arch.testFiles) ? arch.testFiles : []),
  ]
    .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    .slice(0, 15);
  for (const p of archPaths) knownPathSet.add(p);

  evidenceItems.push({
    id: "arch_overview",
    category: "architecture",
    label: "Repository Structure & Tooling",
    summary: `fileTreeState=${arch.fileTreeState || "unavailable"}, totalFiles=${arch.totalFiles ?? 0}, hasTests=${Boolean(arch.hasTests)} (${arch.testFileCount ?? 0} test files), hasCiCd=${Boolean(arch.hasCiCd)} (${(arch.ciFiles || []).length} CI files), frameworks=${(arch.detectedFrameworks || []).join(", ") || "none detected"}.`,
    evidenceLevel: arch.fileTreeState === "complete" ? "VERIFIED" : "HEURISTIC",
    relatedPaths: archPaths,
  });

  if (arch.fileTreeState !== "complete") {
    dataCoverageNotes.push(`File tree state is ${arch.fileTreeState || "unavailable"} (truncated/incomplete tree limits file-level precision).`);
  }

  const depInv = analysis.dependencyInventory || rawData.dependencyInventory || {};
  const lockfiles = Array.isArray(depInv.lockfiles) ? depInv.lockfiles.map((l: any) => l.path).filter(Boolean) : [];
  for (const lf of lockfiles) knownPathSet.add(lf);

  evidenceItems.push({
    id: "dep_inventory",
    category: "dependency",
    label: "Dependency Lockfile Inventory",
    summary: `Inventory status=${depInv.status || "unavailable"}, lockfiles=${lockfiles.join(", ") || "none"}, pinnedCount=${depInv.pinnedCount ?? 0}, unpinnedCount=${depInv.unpinnedCount ?? 0}.`,
    evidenceLevel: depInv.status === "available" || depInv.status === "partial" ? "VERIFIED" : "STATIC",
    relatedPaths: lockfiles,
  });

  const readmeExcerpt = sanitizeUntrustedSnippet(rawData.readmeText || "", 1500);

  return {
    repoKey,
    repoName,
    repoUrl: String(analysis.repoUrl || `https://github.com/${repoName}`),
    defaultBranch: typeof analysis.defaultBranch === "string" ? analysis.defaultBranch : null,
    resolvedCommitSha:
      typeof analysis.lastCommitSha === "string" && analysis.lastCommitSha.trim()
        ? analysis.lastCommitSha.trim()
        : null,
    scoringVersion: String(analysis.scoringVersion || "2.0"),
    isPrivate: Boolean(rawData?.isPrivate === true || analysis?.isPrivate === true),
    analyzedAt: new Date(nowMs).toISOString(),
    summaryMetrics: {
      healthScore: typeof analysis.healthScore === "number" ? analysis.healthScore : null,
      riskScore: typeof analysis.riskScore === "number" ? analysis.riskScore : null,
      riskLevel: typeof analysis.riskLevel === "string" ? analysis.riskLevel : null,
      securityScore: typeof analysis.securityScore === "number" ? analysis.securityScore : null,
      maintainabilityScore:
        typeof analysis.maintainabilityScore === "number" ? analysis.maintainabilityScore : null,
      performanceScore: typeof analysis.performanceScore === "number" ? analysis.performanceScore : null,
      vulnerabilityCount: vulns.length,
      scorecardScore: typeof sc.score === "number" ? sc.score : null,
      scorecardStatus: String(sc.status || "not_scored"),
      maintenanceStatus: String(maint.status || "initial"),
      fileTreeState: String(arch.fileTreeState || "unavailable"),
    },
    evidenceItems,
    knownAdvisoryIds: Array.from(knownAdvisorySet),
    knownRepoPaths: Array.from(knownPathSet).slice(0, 5000),
    knownPackages: Array.from(knownPackageSet).slice(0, 500),
    readmeExcerpt,
    dataCoverageNotes,
  };
}
