import { describe, expect, it } from "vitest";
import {
  MAX_EXPORTED_VULNERABILITIES,
  escapeMarkdownTableCell,
  escapeMarkdownText,
  formatMarkdownLink,
  formatMarkdownReport,
  getMarkdownFilename,
  sanitizeMarkdownUrl,
} from "../src/services/markdownExport.js";

function makeFullAnalysis(overrides = {}) {
  return {
    repoName: "acme/widget",
    repoUrl: "https://github.com/acme/widget",
    description: "Reliable open-source widget library.",
    readmeSummary: "Widget provides fast UI primitives.",
    defaultBranch: "main",
    lastCommitSha: "a".repeat(40),
    analyzedAt: "2026-12-26T10:00:00.000Z",
    fileTreeState: "complete",
    stars: 420,
    forks: 55,
    openIssues: 12,
    watchers: 420,
    contributors: 18,
    contributorsStatus: "available",
    contributorCountDetail: "exact",
    license: "MIT",
    language: "TypeScript",
    homepage: "https://widget.acme.dev",
    topics: ["typescript", "ui"],
    scoringVersion: "v2.0",
    healthScore: 88,
    riskScore: 16,
    riskLevel: "Low Risk",
    securityScore: 91,
    maintainabilityScore: null,
    performanceScore: null,
    onboardingComplexity: 2,
    scoreStatus: {
      health: "measured",
      risk: "measured",
      security: "measured",
      maintainability: "not_measured",
      performance: "not_measured",
    },
    scoreDetails: {
      health: {
        score: 88,
        status: "measured",
        earnedPoints: 66,
        availableWeight: 75,
        eligibleMaxWeight: 75,
        maxWeight: 100,
        optionalRequested: false,
        confidencePct: 100,
        confidenceLabel: "High",
        confidencePenalties: [],
        factors: [
          {
            key: "repo_freshness",
            label: "Activity Freshness",
            source: "github",
            evidenceLevel: "VERIFIED",
            earned: 15,
            max: 15,
            status: "measured",
            reason: "Pushed within last 7 days",
          },
        ],
      },
      risk: {
        score: 16,
        status: "measured",
        earnedPoints: 16,
        availableWeight: 100,
        eligibleMaxWeight: 100,
        maxWeight: 100,
        confidencePct: 100,
        confidenceLabel: "High",
        confidencePenalties: [],
        factors: [
          {
            key: "osv_risk",
            label: "Dependency CVE Exposure",
            source: "osv",
            evidenceLevel: "VERIFIED",
            earned: 4,
            max: 25,
            status: "measured",
            reason: "1 medium vulnerability detected",
          },
        ],
      },
      security: {
        score: 91,
        status: "measured",
        earnedPoints: 91,
        availableWeight: 100,
        eligibleMaxWeight: 100,
        maxWeight: 100,
        confidencePct: 100,
        confidenceLabel: "High",
        confidencePenalties: [],
        factors: [
          {
            key: "osv_vulnerabilities",
            label: "Dependency Vulnerabilities",
            source: "osv",
            evidenceLevel: "VERIFIED",
            earned: 53,
            max: 60,
            status: "measured",
            reason: "1 advisory across 20 queried packages",
          },
        ],
      },
      maintainability: {
        score: null,
        status: "not_measured",
        reason: "Maintainability requires static AST analysis (Phase 3).",
      },
      performance: {
        score: null,
        status: "not_measured",
        reason: "Runtime performance cannot be measured statically.",
      },
    },
    dependencyInventory: {
      status: "parsed",
      summary: { totalLockfilesDetected: 1, totalLockfilesParsed: 1, totalScannable: 20, totalUnpinned: 0 },
    },
    vulnerabilityScan: {
      status: "completed",
      evidenceLevel: "VERIFIED",
      queriedPackages: 20,
      unpinnedPackages: 0,
      vulnerablePackagesCount: 1,
      advisoryCount: 1,
      message: "Found 1 OSV advisory across 1 of 20 exact dependencies.",
    },
    vulnerabilities: [
      {
        id: "GHSA-aaaa-bbbb-cccc",
        cveIds: ["CVE-2026-0001"],
        ghsaIds: ["GHSA-aaaa-bbbb-cccc"],
        ecosystem: "npm",
        package: "ms",
        installedVersion: "2.1.2",
        isDirect: true,
        severity: "MEDIUM",
        cvssScore: 5.3,
        fixedVersions: ["2.1.3"],
        advisoryUrl: "https://osv.dev/vulnerability/GHSA-aaaa-bbbb-cccc",
        detailStatus: "loaded",
        evidenceLevel: "VERIFIED",
      },
    ],
    scorecard: {
      status: "completed",
      evidenceLevel: "VERIFIED",
      score: 8.2,
      evaluatedChecks: 9,
      inconclusiveChecks: 1,
      totalChecks: 10,
      date: "2026-12-20",
      indexedCommit: "b".repeat(40),
      checks: [
        {
          name: "Code-Review",
          score: 9,
          status: "verified",
          evidenceLevel: "VERIFIED",
          reason: "All commits reviewed",
          documentationUrl: "https://securityscorecards.dev/checks/#code-review",
        },
        {
          name: "Fuzzing",
          score: null,
          rawScore: -1,
          status: "inconclusive",
          evidenceLevel: null,
          reason: "Check inconclusive (-1)",
        },
      ],
    },
    maintenanceMetrics: {
      status: "completed",
      detailsStatus: "completed",
      contributorConcentration: {
        lifetime: { status: "available", busFactor50: 3, top1SharePct: 38, contributorCount: 18 },
        recentSample: { status: "unavailable" },
      },
      pullRequestMetrics: {
        status: "available",
        evidenceLevel: "sampled",
        mergeRatePct: 82.5,
        medianMergeLatencyHours: 14.2,
        sampleSize: 40,
        excludedCount: 1,
      },
      issueCloseLatency: {
        status: "available",
        evidenceLevel: "sampled",
        medianHours: 36,
        sampleSize: 25,
      },
      staleIssueRatio: {
        status: "partial",
        evidenceLevel: "sampled",
        staleRatioPct: 20,
        staleCount: 1,
        sampleSize: 5,
        rawItemsInspected: 25,
        isLimitedEvidence: true,
      },
      releaseCadence: {
        status: "available",
        evidenceLevel: "sampled",
        releaseCount: 6,
        latestReleaseTag: "v1.4.0",
        medianCadenceDays: 30,
      },
      communityProfile: {
        status: "available",
        evidenceLevel: "VERIFIED",
        healthPercentage: 100,
      },
      issueFirstResponseLatency: {
        status: "unavailable",
        reason: "requires_per_item_comment_fetches",
      },
      prFirstResponseLatency: {
        status: "unavailable",
        reason: "requires_per_item_comment_fetches",
      },
    },
    architecture: {
      type: "Single Package",
      pattern: "Component-driven",
      isTruncated: false,
      hasTests: true,
      hasTestConfig: true,
      hasCI: true,
      hasDocs: true,
      hasDocker: false,
      strengths: ["Automated CI/CD pipeline detected"],
      concerns: ["No Docker config"],
    },
    techStack: [{ name: "TypeScript", pct: 95 }],
    codeMetrics: {
      totalFiles: 42,
      totalLines: "8K",
      status: { totalFiles: "complete", totalLines: "heuristic" },
    },
    commitActivityStatus: "available",
    commitActivityDetail: "available",
    commitActivity: [{ week: 1, total: 5 }],
    smartSuggestions: [
      { priority: "MEDIUM", title: "Containerize with Docker", description: "Add Dockerfile for reproducible builds." },
    ],
    ...overrides,
  };
}

describe("markdownExport (M1.7)", () => {
  it("generates complete v2.0 Markdown report with scores, confidence, OSV, Scorecard (-1 preserved), Maintenance, and evidence legend", () => {
    const md = formatMarkdownReport(makeFullAnalysis());

    expect(md).toContain("# RepoMedic Diagnostic Report — acme/widget");
    expect(md).toContain("a".repeat(40));
    expect(md).toContain("88 / 100");
    expect(md).toContain("75/75");
    expect(md).toContain("100% (High)");
    expect(md).toContain("| Maintainability | Not measured | not_measured |");
    expect(md).toContain("| Performance | Not measured | not_measured |");
    expect(md).toContain("GHSA-aaaa-bbbb-cccc");
    expect(md).toContain("MEDIUM (5.3)");
    expect(md).toContain("Inconclusive (-1)");
    expect(md).not.toContain("| Fuzzing | 0 / 10 |");
    expect(md).toContain("| Issue First-Response Latency | Unavailable | unavailable | requires_per_item_comment_fetches |");
    expect(md).toContain("limited evidence");
    expect(md).toContain("## Evidence Levels Legend");
  });

  it("preserves missing, failed, computing_202, scanning, truncated, and insufficient_data states without inventing zeros", () => {
    const incomplete = makeFullAnalysis({
      healthScore: null,
      riskScore: null,
      riskLevel: "Insufficient Data",
      securityScore: null,
      onboardingComplexity: null,
      fileTreeState: "truncated",
      commitActivityStatus: "unavailable",
      commitActivityDetail: "computing_202",
      commitActivity: [],
      scoreStatus: { health: "insufficient_data", risk: "insufficient_data", security: "not_measured" },
      scoreDetails: {
        health: {
          score: null,
          status: "insufficient_data",
          availableWeight: 35,
          eligibleMaxWeight: 75,
          confidencePct: 47,
          confidenceLabel: "Low",
          confidencePenalties: ["File tree truncated by GitHub"],
          reason: "Available evidence weight (35/75 eligible) is below minimum threshold (38).",
          factors: [{ key: "freshness", label: "Freshness", source: "github", earned: null, max: 15, status: "unavailable", reason: "Repository timestamp missing" }],
        },
        risk: { score: null, status: "insufficient_data", availableWeight: 20, eligibleMaxWeight: 100 },
        security: { score: null, status: "not_measured", isUpdating: true, availableWeight: 0, eligibleMaxWeight: 100 },
      },
      vulnerabilityScan: { status: "scanning", queriedPackages: 0, unpinnedPackages: 0, message: "Scanning 12 deps..." },
      vulnerabilities: [],
      scorecard: { status: "loading", score: null, message: "Fetching Scorecard..." },
      maintenanceMetrics: {
        status: "initial",
        detailsStatus: "not_requested",
        contributorConcentration: { lifetime: { status: "unavailable", reason: "truncated_over_100" }, recentSample: { status: "unavailable" } },
        issueFirstResponseLatency: { status: "unavailable", reason: "requires_per_item_comment_fetches" },
        prFirstResponseLatency: { status: "unavailable", reason: "requires_per_item_comment_fetches" },
      },
    });

    const md = formatMarkdownReport(incomplete);
    expect(md).toContain("Incomplete Scan Notice");
    expect(md).toContain("Truncated Git Tree Disclosure");
    expect(md).toContain("Insufficient data");
    expect(md).toContain("`scanning`");
    expect(md).toContain("`loading`");
    expect(md).toContain("- **Commit Activity (`computing_202`):** Unavailable");
    expect(md).toContain("Vulnerability findings are not listed because the OSV scan has not completed cleanly.");
    expect(md).not.toContain("0 known OSV advisories matched");
    expect(escapeMarkdownText("_italic_ **bold** not_measured")).toBe("\\_italic\\_ \\*\\*bold\\*\\* not_measured");
  });

  it("caps exported OSV vulnerabilities at 50, sorts severity + direct priority first, and discloses omitted count", () => {
    const manyVulns = [];
    for (let i = 1; i <= 54; i += 1) {
      manyVulns.push({
        id: `CVE-2026-${String(i).padStart(4, "0")}`,
        ecosystem: "npm",
        package: `pkg-${String(i).padStart(2, "0")}`,
        installedVersion: "1.0.0",
        isDirect: false,
        severity: "LOW",
        fixedVersions: ["1.0.1"],
      });
    }
    // Insert a late CRITICAL direct vulnerability that must rise to top
    manyVulns.push({
      id: "CVE-2026-9999",
      ecosystem: "npm",
      package: "zz-critical-direct",
      installedVersion: "2.0.0",
      isDirect: true,
      severity: "CRITICAL",
      cvssScore: 9.8,
      fixedVersions: ["2.0.1"],
    });

    const md = formatMarkdownReport(
      makeFullAnalysis({
        vulnerabilities: manyVulns,
        vulnerabilityScan: { status: "completed", queriedPackages: 100, unpinnedPackages: 0, advisoryCount: 55 },
      })
    );

    expect(md).toContain("CVE-2026-9999");
    expect(md).toContain("CRITICAL (9.8)");
    expect(md).toContain(`Showing top **${MAX_EXPORTED_VULNERABILITIES}** of **55** OSV advisories`);
    expect(md).toContain("**5** additional advisory/advisories omitted");
    // Transitive LOW #54 gets sorted out of top 50 (1 CRITICAL + 49 lowest numbered pkgs 01..49 = 50)
    expect(md).not.toContain("CVE-2026-0054");
  });

  it("sanitizes untrusted Markdown, table cells, HTML tags, URLs, and never leaks secrets or raw blobs", () => {
    expect(sanitizeMarkdownUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeMarkdownUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeMarkdownUrl("https://example.com/a(b) c")).toBe("https://example.com/a%28b%29%20c");
    expect(formatMarkdownLink("[click](evil)", "javascript:alert(1)")).toBe("\\[click\\](evil)");
    expect(escapeMarkdownTableCell("a | b\n# head <script>alert(1)</script>")).toBe(
      "a \\| b \\# head &lt;script&gt;alert(1)&lt;/script&gt;"
    );
    expect(escapeMarkdownText("- list item\n+ plus", { singleLine: false })).toContain("\\- list item");

    const hostile = makeFullAnalysis({
      repoName: "evil/repo|break",
      repoUrl: "javascript:alert(1)",
      homepage: "https://example.com/path(1)",
      description: "<script>alert(1)</script>\n| inject | col |\n# Injected Heading",
      readmeSummary: "<img src=x onerror=alert(1)> ![x](https://bad)",
      topics: ["`backtick`", "a|b"],
      vulnerabilities: [
        {
          id: "GHSA-1111-2222-3333",
          ecosystem: "npm",
          package: "bad|pkg\n# row",
          installedVersion: "1.0.0",
          isDirect: true,
          severity: "HIGH",
          advisoryUrl: "javascript:alert('xss')",
        },
      ],
      // Ensure private/sensitive fields accidentally present on object are ignored cleanly
      _raw: { token: "ghp_SECRET_SHOULD_NEVER_EXPORT" },
      fileTree: [{ path: ".env.secret" }],
      readmeText: "RAW_README_SHOULD_NEVER_EXPORT",
      pat: "github_pat_FAKE_SECRET",
    });

    const md = formatMarkdownReport(hostile);
    expect(md).not.toContain("<script>");
    expect(md).not.toContain("<img ");
    expect(md).not.toContain("javascript:");
    expect(md).not.toContain("ghp_SECRET_SHOULD_NEVER_EXPORT");
    expect(md).not.toContain("github_pat_FAKE_SECRET");
    expect(md).not.toContain("RAW_README_SHOULD_NEVER_EXPORT");
    expect(md).not.toContain(".env.secret");
    expect(md).toContain("https://example.com/path%281%29");
    expect(md).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("marks private repositories as local-only and generates safe download filenames", () => {
    const md = formatMarkdownReport(
      makeFullAnalysis({
        scorecard: { status: "not_scored", reason: "private_repo_skipped", score: null, message: "Skipped private repo" },
      }),
      { isPrivate: true }
    );

    expect(md).toContain("Private Repository Warning (Local Export Only)");
    expect(md).toContain("Private Repository (Local Export Only)");
    expect(getMarkdownFilename("acme/widget")).toBe("repomedic-acme-widget.md");
    expect(getMarkdownFilename("../../bad path/repo?")).toBe("repomedic-bad-path-repo.md");
    expect(getMarkdownFilename("")).toBe("repomedic-report.md");
  });

  it("includes Phase 3 Static AST Code Index & masked scanner findings cleanly when present", () => {
    const md = formatMarkdownReport(
      makeFullAnalysis({
        staticCodeIndex: {
          partial: true,
          partialReasons: ["max_source_files_reached"],
          stats: {
            indexedFilesCount: 18,
            importEdgesCount: 24,
            unresolvedImportsCount: 2,
            deadModuleCount: 3,
            testToSourceMappedCount: 4,
            skippedSensitiveFilesCount: 1,
            skippedOversizedCount: 0,
            skippedBinaryCount: 2,
          },
          codeMetrics: {
            totalLines: 1450,
            avgFileSizeBytes: 980,
            avgComplexity: 2.8,
            maxComplexity: 11,
            todoCount: 5,
            todoDensityPer1kLoc: 3.45,
          },
          findings: [
            {
              id: "SEC-001",
              severity: "CRITICAL",
              ruleId: "SEC_GITHUB_TOKEN",
              filePath: "src/config.js",
              startLine: 12,
              title: "GitHub personal access or app token literal",
              maskedSnippet: "const k = 'ghp_****...9012'",
            },
          ],
        },
      })
    );

    expect(md).toContain("## Static AST Code Index & Security Scanner (`STATIC`)");
    expect(md).toContain("max_source_files_reached");
    expect(md).toContain("AST Import Edges: 24");
    expect(md).toContain("SEC-001");
    expect(md).toContain("SEC_GITHUB_TOKEN");
    expect(md).toContain("Sensitive files blocked: 1");
  });

  it("exports optional AI finding triage assessments strictly under AI_HYPOTHESIS and escapes Markdown injection", () => {
    const md = formatMarkdownReport(
      makeFullAnalysis({
        staticCodeIndex: {
          partial: false,
          partialReasons: [],
          stats: {
            indexedFilesCount: 5,
            importEdgesCount: 3,
            unresolvedImportsCount: 0,
            deadModuleCount: 0,
            testToSourceMappedCount: 1,
            skippedSensitiveFilesCount: 0,
            skippedOversizedCount: 0,
            skippedBinaryCount: 0,
          },
          codeMetrics: {
            totalLines: 200,
            avgFileSizeBytes: 500,
            avgComplexity: 1.5,
            maxComplexity: 3,
            todoCount: 0,
            todoDensityPer1kLoc: 0,
          },
          findings: [
            {
              id: "SEC-001",
              severity: "CRITICAL",
              ruleId: "SEC_GITHUB_TOKEN",
              filePath: "src/config.js",
              startLine: 12,
              title: "GitHub token literal",
              maskedSnippet: "const k = 'ghp_****...9012'",
            },
          ],
        },
      }),
      {
        triageByEvidenceId: {
          "SEC-001": {
            status: "ready",
            data: {
              verdict: "likely_true_positive",
              confidence: "high",
              rationale: "Confirmed credential literal | <script>alert(1)</script>",
            },
          },
        },
      }
    );

    expect(md).toContain("### AI Triage Assessments (`AI_HYPOTHESIS`)");
    expect(md).toContain("likely_true_positive");
    expect(md).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(md).toContain("AI_HYPOTHESIS");
  });
});
