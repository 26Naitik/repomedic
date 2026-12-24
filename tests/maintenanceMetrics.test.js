import { describe, expect, it } from "vitest";
import {
  MAINTENANCE_REQUEST_BUDGET,
  STALE_THRESHOLD_DAYS,
  computeMedian,
  calcContributorConcentration,
  calcIssueCloseLatency,
  calcStaleIssueRatio,
  calcPullRequestMetrics,
  calcReleaseCadence,
  calcCommunityProfile,
  buildMaintenanceMetrics,
} from "../src/services/maintenanceMetrics.js";

const NOW_MS = Date.parse("2026-06-01T00:00:00.000Z");

describe("computeMedian", () => {
  it("computes deterministic odd and even medians ignoring non-finite or negative values", () => {
    expect(computeMedian([])).toBeNull();
    expect(computeMedian([-5, NaN, Infinity, "10"])).toBeNull();
    expect(computeMedian([12.34, 2, 100])).toBe(12.3);
    expect(computeMedian([10, 20, 30, 40])).toBe(25);
  });
});

describe("calcContributorConcentration", () => {
  it("computes VERIFIED lifetime and sampled recent concentration when <= 100 contributors", () => {
    const res = calcContributorConcentration({
      contributorsAvailable: true,
      contributorsPaginated: false,
      contributorList: [
        { login: "alice", contributions: 60 },
        { login: "bob", contributions: 25 },
        { login: "carol", contributions: 10 },
        { login: "dave", contributions: 5 },
      ],
      commitsAvailable: true,
      recentCommits: [
        { author: { login: "alice" } },
        { author: { login: "alice" } },
        { author: { login: "bob" } },
        { commit: { author: { email: "carol@example.com", name: "Carol" } } },
      ],
    });

    expect(res.status).toBe("available");
    expect(res.evidenceLevel).toBe("VERIFIED");
    expect(res.lifetime.status).toBe("available");
    expect(res.lifetime.contributorCount).toBe(4);
    expect(res.lifetime.totalContributions).toBe(100);
    expect(res.lifetime.top1SharePct).toBe(60);
    expect(res.lifetime.top3SharePct).toBe(95);
    expect(res.lifetime.busFactor50).toBe(1);

    expect(res.recentSample.status).toBe("available");
    expect(res.recentSample.evidenceLevel).toBe("sampled");
    expect(res.recentSample.sampleSize).toBe(4);
    expect(res.recentSample.uniqueAuthors).toBe(3);
    expect(res.recentSample.top1SharePct).toBe(50);
    expect(res.recentSample.busFactor50).toBe(1);
  });

  it("marks lifetime concentration unavailable when paginated (>100 contributors) while preserving recent commit sample", () => {
    const res = calcContributorConcentration({
      contributorsAvailable: true,
      contributorsPaginated: true,
      contributorList: [{ login: "alice", contributions: 500 }],
      commitsAvailable: true,
      recentCommits: [{ author: { login: "alice" } }, { author: { login: "bob" } }],
    });

    expect(res.lifetime.status).toBe("unavailable");
    expect(res.lifetime.reason).toBe("truncated_over_100");
    expect(res.lifetime.busFactor50).toBeNull();
    expect(res.recentSample.status).toBe("available");
    expect(res.recentSample.busFactor50).toBe(1);
  });

  it("returns unavailable/null cleanly when contributions sum to zero or invalid (no divide-by-zero)", () => {
    const res = calcContributorConcentration({
      contributorsAvailable: true,
      contributorsPaginated: false,
      contributorList: [
        { login: "alice", contributions: 0 },
        { login: "bob", contributions: -2 },
        { login: "carol", contributions: NaN },
      ],
      commitsAvailable: true,
      recentCommits: [],
    });

    expect(res.lifetime.status).toBe("unavailable");
    expect(res.lifetime.reason).toBe("no_contributions");
    expect(res.lifetime.top1SharePct).toBeNull();
    expect(res.lifetime.top3SharePct).toBeNull();
    expect(res.lifetime.busFactor50).toBeNull();
    expect(res.recentSample.status).toBe("unavailable");
    expect(res.recentSample.reason).toBe("no_commits");
  });
});

describe("calcStaleIssueRatio", () => {
  it("enforces exact 90-day boundary, filters PRs, and discloses inspected/excluded/sample counts", () => {
    const dayMs = 86400000;
    const exactly90d = new Date(NOW_MS - STALE_THRESHOLD_DAYS * dayMs).toISOString();
    const over90d = new Date(NOW_MS - (STALE_THRESHOLD_DAYS * dayMs + 1000)).toISOString();
    const recent = new Date(NOW_MS - 10 * dayMs).toISOString();

    const items = [
      { id: 1, updated_at: over90d }, // stale non-PR
      { id: 2, updated_at: exactly90d }, // NOT stale (must be > 90d)
      { id: 3, updated_at: recent }, // NOT stale
      { id: 4, updated_at: over90d, pull_request: { url: "..." } }, // excluded PR
      { id: 5, updated_at: over90d }, // stale non-PR
      { id: 6, updated_at: recent }, // NOT stale
    ];

    const res = calcStaleIssueRatio(
      { status: "available", data: items, hasNext: true },
      NOW_MS,
      { openIssues: 80, openIssuesAvailable: true }
    );

    expect(res.status).toBe("partial");
    expect(res.evidenceLevel).toBe("sampled");
    expect(res.rawItemsInspected).toBe(6);
    expect(res.prItemsExcluded).toBe(1);
    expect(res.sampleSize).toBe(5);
    expect(res.staleCount).toBe(2);
    expect(res.staleRatioPct).toBe(40);
    expect(res.isLimitedEvidence).toBe(false);
    expect(res.isPartialSample).toBe(true);
  });

  it("flags small non-PR samples as limited evidence", () => {
    const oldIso = new Date(NOW_MS - 120 * 86400000).toISOString();
    const items = [
      { id: 1, updated_at: oldIso },
      { id: 2, updated_at: oldIso },
      ...Array.from({ length: 20 }, (_, i) => ({
        id: 10 + i,
        updated_at: oldIso,
        pull_request: { url: "https://example.com" },
      })),
    ];

    const res = calcStaleIssueRatio(
      { status: "available", data: items, hasNext: false },
      NOW_MS,
      { openIssues: 22, openIssuesAvailable: true }
    );

    expect(res.status).toBe("partial");
    expect(res.reason).toBe("limited_non_pr_sample");
    expect(res.rawItemsInspected).toBe(22);
    expect(res.prItemsExcluded).toBe(20);
    expect(res.sampleSize).toBe(2);
    expect(res.isLimitedEvidence).toBe(true);
  });

  it("returns all_sampled_items_were_prs when open issues page contains only PRs", () => {
    const res = calcStaleIssueRatio(
      { status: "available", data: [{ id: 1, updated_at: "2025-01-01T00:00:00Z", pull_request: {} }], hasNext: false },
      NOW_MS,
      { openIssues: 1, openIssuesAvailable: true }
    );

    expect(res.status).toBe("unavailable");
    expect(res.reason).toBe("all_sampled_items_were_prs");
    expect(res.rawItemsInspected).toBe(1);
    expect(res.prItemsExcluded).toBe(1);
    expect(res.sampleSize).toBe(0);
  });

  it("confirms 0% with VERIFIED evidence when openIssues is genuinely 0", () => {
    const res = calcStaleIssueRatio({ status: "not_requested" }, NOW_MS, {
      openIssues: 0,
      openIssuesAvailable: true,
    });
    expect(res.status).toBe("available");
    expect(res.reason).toBe("zero_open_issues_confirmed");
    expect(res.evidenceLevel).toBe("VERIFIED");
    expect(res.staleRatioPct).toBe(0);
  });

  it("throws deterministically if nowMs is missing or invalid when computing stale issues", () => {
    expect(() =>
      calcStaleIssueRatio({ status: "available", data: [] }, undefined)
    ).toThrow(TypeError);
  });
});

describe("calcPullRequestMetrics", () => {
  it("excludes invalid non-null merged_at and invalid created_at from both numerator and denominator", () => {
    const res = calcPullRequestMetrics({
      status: "available",
      hasNext: false,
      data: [
        { created_at: "2026-05-01T00:00:00Z", merged_at: "2026-05-01T04:00:00Z" }, // valid merged (4h)
        { created_at: "2026-05-02T00:00:00Z", merged_at: "2026-05-02T12:00:00Z" }, // valid merged (12h)
        { created_at: "2026-05-03T00:00:00Z", merged_at: null }, // valid closed-unmerged
        { created_at: "2026-05-04T00:00:00Z", merged_at: "not-a-date" }, // invalid non-null merged_at -> excluded
        { created_at: "2026-05-05T10:00:00Z", merged_at: "2026-05-05T08:00:00Z" }, // merged before created -> excluded
        { created_at: null, merged_at: "2026-05-06T00:00:00Z" }, // invalid created_at -> excluded
      ],
    });

    expect(res.status).toBe("available");
    expect(res.mergedCount).toBe(2);
    expect(res.closedUnmergedCount).toBe(1);
    expect(res.sampleSize).toBe(3);
    expect(res.excludedCount).toBe(3);
    expect(res.excludedReasons).toEqual({ invalidCreatedAt: 1, invalidMergedAt: 2 });
    expect(res.mergeRatePct).toBe(66.7);
    expect(res.medianMergeLatencyHours).toBe(8);
  });
});

describe("calcIssueCloseLatency, calcReleaseCadence, calcCommunityProfile", () => {
  it("excludes PR items from closed issue latency calculation", () => {
    const res = calcIssueCloseLatency({
      status: "available",
      hasNext: false,
      data: [
        { created_at: "2026-05-01T00:00:00Z", closed_at: "2026-05-01T06:00:00Z" },
        { created_at: "2026-05-01T00:00:00Z", closed_at: "2026-05-01T18:00:00Z" },
        { created_at: "2026-05-01T00:00:00Z", closed_at: "2026-05-02T00:00:00Z", pull_request: {} },
      ],
    });

    expect(res.status).toBe("available");
    expect(res.sampleSize).toBe(2);
    expect(res.rawItemsInspected).toBe(3);
    expect(res.prItemsExcluded).toBe(1);
    expect(res.medianHours).toBe(12);
  });

  it("excludes drafts, sorts releases descending, and computes cadence & days since last release", () => {
    const res = calcReleaseCadence(
      {
        status: "available",
        hasNext: false,
        data: [
          { tag_name: "v1.0.0", draft: false, prerelease: false, published_at: "2026-05-01T00:00:00Z" },
          { tag_name: "v2.0.0-rc1", draft: false, prerelease: true, published_at: "2026-05-21T00:00:00Z" },
          { tag_name: "v1.5.0", draft: false, prerelease: false, published_at: "2026-05-11T00:00:00Z" },
          { tag_name: "v9.9.9-draft", draft: true, prerelease: false, published_at: "2026-05-30T00:00:00Z" },
        ],
      },
      NOW_MS
    );

    expect(res.releaseCount).toBe(3);
    expect(res.latestReleaseTag).toBe("v2.0.0-rc1");
    expect(res.includesPrereleases).toBe(true);
    expect(res.daysSinceLastRelease).toBe(11);
    expect(res.medianCadenceDays).toBe(10);
  });

  it("maps community profile 404 strictly to unavailable and 200 to VERIFIED", () => {
    const missing = calcCommunityProfile({ status: "unavailable", reason: "not_applicable_404" });
    expect(missing.status).toBe("unavailable");
    expect(missing.healthPercentage).toBeNull();

    const present = calcCommunityProfile({
      status: "available",
      data: {
        health_percentage: 87,
        files: { readme: {}, license: {}, contributing: null, code_of_conduct: {} },
      },
    });
    expect(present.status).toBe("available");
    expect(present.evidenceLevel).toBe("VERIFIED");
    expect(present.healthPercentage).toBe(87);
    expect(present.files.readme).toBe(true);
    expect(present.files.contributing).toBe(false);
  });
});

describe("buildMaintenanceMetrics", () => {
  it("keeps first-response latencies permanently unavailable and requires explicit nowMs", () => {
    expect(MAINTENANCE_REQUEST_BUDGET).toBe(5);
    expect(() => buildMaintenanceMetrics({}, undefined)).toThrow(TypeError);

    const out = buildMaintenanceMetrics(
      {
        contributorList: [{ login: "dev", contributions: 10 }],
        availability: { contributors: "available", recentCommits: "available" },
        recentCommits: [{ author: { login: "dev" } }],
      },
      NOW_MS
    );

    expect(out.status).toBe("initial");
    expect(out.detailsStatus).toBe("not_requested");
    expect(out.computedAt).toBe(new Date(NOW_MS).toISOString());
    expect(out.issueFirstResponseLatency).toEqual(
      expect.objectContaining({ status: "unavailable", reason: "requires_per_item_comment_fetches" })
    );
    expect(out.prFirstResponseLatency).toEqual(
      expect.objectContaining({ status: "unavailable", reason: "requires_per_item_comment_fetches" })
    );
  });
});
