import test from "node:test";
import assert from "node:assert/strict";
import {
  SCORING_VERSION,
  SCORING_VERSION_V2,
  scoreHealth,
  scoreRisk,
  computeScores,
  scoreHealthV1,
  scoreRiskV1,
  computeScoresV1,
  scoreSecurityV2,
  scoreHealthV2,
  scoreRiskV2,
  computeScoresV2,
  detectRepoHygiene,
} from "../src/services/scoring.js";

const NOW_MS = Date.UTC(2026, 11, 17, 0, 0, 0);
const daysAgoIso = (days) => new Date(NOW_MS - days * 86400000).toISOString();

const DEFAULT_AVAILABILITY = {
  readme: "available",
  description: "available",
  fileTree: "available",
  commitActivity: "available",
  topics: "available",
  homepage: "available",
  pushedAt: "available",
  license: "available",
  openIssues: "available",
  forks: "available",
  stars: "available",
  size: "available",
  isFork: "available",
  techStack: "available",
};

function makeHealthyRepo(overrides = {}) {
  const base = {
    description: "A declarative, efficient, and flexible JavaScript library for building UIs.",
    readmeText: "R".repeat(1600),
    fileTree: [
      { path: ".github/workflows/ci.yml", type: "blob" },
      { path: "tests/app.test.js", type: "blob" },
      { path: "docs/guide.md", type: "blob" },
      { path: "Dockerfile", type: "blob" },
      { path: "src/index.js", type: "blob" },
    ],
    weeklyActivity: Array.from({ length: 12 }, (_, i) => ({
      week: `W${i + 1}`,
      commits: 5,
    })),
    topics: ["react", "ui", "frontend", "javascript"],
    homepage: "https://example.com",
    pushedAt: daysAgoIso(2),
    createdAt: daysAgoIso(1000),
    license: "MIT",
    openIssues: 20,
    forks: 100,
    stars: 500,
    size: 4000,
    isFork: false,
    techStack: [{ name: "JavaScript", pct: 100 }],
    ...overrides,
  };

  if ("availability" in overrides) {
    base.availability =
      overrides.availability === undefined
        ? undefined
        : { ...DEFAULT_AVAILABILITY, ...overrides.availability };
  } else {
    base.availability = { ...DEFAULT_AVAILABILITY };
  }

  return base;
}

function assertFactorInvariants(componentResult) {
  const measured = componentResult.factors.filter((f) => f.status === "measured");
  const maxSum = measured.reduce((sum, f) => sum + f.max, 0);
  const earnedSum = measured.reduce((sum, f) => sum + f.earned, 0);

  assert.equal(maxSum, componentResult.availableWeight);
  assert.equal(earnedSum, componentResult.earnedPoints);
  for (const factor of measured) {
    assert.ok(factor.earned >= 0 && factor.earned <= factor.max);
  }
}

test("scoring version and determinism with fixed nowMs", () => {
  const repo = makeHealthyRepo();
  const a = computeScores(repo, null, { nowMs: NOW_MS });
  const b = computeScores(repo, null, { nowMs: NOW_MS });

  assert.equal(a.scoringVersion, SCORING_VERSION);
  assert.equal(SCORING_VERSION, "v1.0");
  assert.deepEqual(a, b);
  assertFactorInvariants(a.health);
  assertFactorInvariants(a.risk);
});

test("score boundaries: maximal healthy repo reaches 100 health and 0 risk", () => {
  const result = computeScores(makeHealthyRepo(), null, { nowMs: NOW_MS });

  assert.equal(result.health.score, 100);
  assert.equal(result.health.status, "measured");
  assert.equal(result.health.availableWeight, 100);
  assert.deepEqual(result.health.missingSignals, []);
  assertFactorInvariants(result.health);

  assert.equal(result.risk.score, 0);
  assert.equal(result.risk.level, "Low Risk");
  assert.equal(result.risk.status, "measured");
  assert.equal(result.risk.availableWeight, 100);
  assert.deepEqual(result.risk.missingSignals, []);
  assertFactorInvariants(result.risk);
});

test("score boundaries: maximal risk repo reaches 100 risk and 0 health", () => {
  const repo = makeHealthyRepo({
    readmeText: "",
    description: "",
    fileTree: [{ path: "index.js", type: "blob" }],
    weeklyActivity: Array.from({ length: 12 }, (_, i) => ({ week: `W${i + 1}`, commits: 0 })),
    topics: [],
    homepage: null,
    pushedAt: daysAgoIso(900),
    license: "None",
    openIssues: 100,
    forks: 0,
    stars: 0,
    size: 2,
    isFork: true,
    availability: { readme: "missing_404" },
  });

  const result = computeScores(repo, null, { nowMs: NOW_MS });
  assert.equal(result.health.score, 0);
  assert.equal(result.health.status, "measured");
  assertFactorInvariants(result.health);

  assert.equal(result.risk.score, 100);
  assert.equal(result.risk.level, "High Risk");
  assert.equal(result.risk.status, "measured");
  assertFactorInvariants(result.risk);
});

test("unsupported scores remain null with not_measured status", () => {
  const result = computeScores(makeHealthyRepo(), null, { nowMs: NOW_MS });
  assert.equal(result.maintainability.score, null);
  assert.equal(result.maintainability.status, "not_measured");
  assert.equal(result.security.score, null);
  assert.equal(result.security.status, "not_measured");
  assert.equal(result.performance.score, null);
  assert.equal(result.performance.status, "not_measured");
});

test("partial evidence: normalization, status, invariants, and Risk (Partial) labeling", () => {
  const repo = makeHealthyRepo({
    pushedAt: null,
    weeklyActivity: [],
    license: "None",
    availability: {
      commitActivity: "unavailable",
      pushedAt: "unavailable",
    },
  });
  repo.fileTree = repo.fileTree.filter((f) => f.path !== "Dockerfile");

  const result = computeScores(repo, null, { nowMs: NOW_MS });
  assert.equal(result.health.availableWeight, 80);
  assert.equal(result.health.score, 94);
  assert.equal(result.health.status, "partial");
  assert.deepEqual(result.health.missingSignals, ["commit_activity"]);
  assertFactorInvariants(result.health);

  assert.equal(result.risk.availableWeight, 60);
  assert.equal(result.risk.score, 42);
  assert.equal(result.risk.status, "partial");
  assert.equal(result.risk.baseLevel, "Moderate Risk");
  assert.equal(result.risk.level, "Moderate Risk (Partial)");
  assert.deepEqual(result.risk.missingSignals, ["pushed_at"]);
  assertFactorInvariants(result.risk);
});

test("minimum evidence boundaries: 50 availableWeight succeeds, 48 returns insufficient_data", () => {
  // Health available = readme (22) + description (8) + commit_velocity (20) = 50 -> passes
  const at50 = makeHealthyRepo({
    fileTree: [],
    topics: null,
    homepage: undefined,
    availability: {
      fileTree: "unavailable",
      topics: "unavailable",
      homepage: "unavailable",
    },
  });
  const res50 = scoreHealth(at50);
  assert.equal(res50.availableWeight, 50);
  assert.equal(res50.status, "partial");
  assert.equal(res50.score, 100);
  assertFactorInvariants(res50);

  // Health available = engineering (40) + description (8) = 48 < 50 -> null
  const at48 = makeHealthyRepo({
    readmeText: null,
    weeklyActivity: [],
    topics: null,
    homepage: undefined,
    availability: {
      readme: "unavailable",
      commitActivity: "unavailable",
      topics: "unavailable",
      homepage: "unavailable",
    },
  });
  const res48 = scoreHealth(at48);
  assert.equal(res48.availableWeight, 48);
  assert.equal(res48.score, null);
  assert.equal(res48.status, "insufficient_data");
  assertFactorInvariants(res48);
});

test("empty repository keeps factor invariants consistent and returns null health", () => {
  const emptyRepo = {
    size: 0,
    fileTree: [],
    weeklyActivity: [],
    readmeText: "",
    description: "No description provided.",
    topics: [],
    homepage: null,
    pushedAt: null,
    license: "None",
    openIssues: 0,
    forks: 0,
    stars: 0,
    isFork: false,
    techStack: [],
    availability: {
      ...DEFAULT_AVAILABILITY,
      readme: "missing_404",
      fileTree: "empty_repo",
      commitActivity: "unavailable",
      pushedAt: "unavailable",
    },
  };

  const result = computeScores(emptyRepo, null, { nowMs: NOW_MS });
  assert.equal(result.health.score, null);
  assert.equal(result.health.status, "insufficient_data");
  assert.equal(result.health.availableWeight, 40); // readme 22 + description 8 + topics 6 + homepage 4
  assert.equal(result.health.factors.length, 6);
  assertFactorInvariants(result.health);

  // Risk: legal 25 + minimalSize 5 + lowAdoption 5 = 35 / 60 = 58
  assert.equal(result.risk.availableWeight, 60);
  assert.equal(result.risk.score, 58);
  assert.equal(result.risk.status, "partial");
  assert.equal(result.risk.level, "High Risk (Partial)");
  assertFactorInvariants(result.risk);
});

test("license classification: SPDX, None, lowercase none, null+available, NOASSERTION, custom, and malformed", () => {
  const recognizedSpdx = [
    "Apache-2.0",
    "LGPL-2.1-or-later",
    "LGPL-3.0-or-later",
    "MIT-0",
    "EPL-1.0",
    "OFL-1.1",
    "PSF-2.0",
    "PostgreSQL",
    "BSD-3-Clause-Clear",
  ];
  for (const license of recognizedSpdx) {
    const res = scoreRisk(makeHealthyRepo({ license }), { nowMs: NOW_MS });
    assert.equal(res.factors.find((f) => f.key === "legal").earned, 0, `license=${license}`);
  }

  const upperNone = scoreRisk(makeHealthyRepo({ license: "None" }), { nowMs: NOW_MS });
  assert.equal(upperNone.factors.find((f) => f.key === "legal").earned, 25);

  const lowerNone = scoreRisk(makeHealthyRepo({ license: "none" }), { nowMs: NOW_MS });
  assert.equal(lowerNone.factors.find((f) => f.key === "legal").earned, 25);

  const nullExplicitAvail = scoreRisk(
    makeHealthyRepo({ license: null, availability: { license: "available" } }),
    { nowMs: NOW_MS }
  );
  assert.equal(nullExplicitAvail.factors.find((f) => f.key === "legal").earned, 25);

  const noAssertion = scoreRisk(makeHealthyRepo({ license: "NOASSERTION" }), { nowMs: NOW_MS });
  assert.equal(noAssertion.factors.find((f) => f.key === "legal").earned, 12);

  const customUnknown = scoreRisk(makeHealthyRepo({ license: "Proprietary" }), { nowMs: NOW_MS });
  assert.equal(customUnknown.factors.find((f) => f.key === "legal").earned, 12);

  const malformedSymbols = scoreRisk(makeHealthyRepo({ license: "???" }), { nowMs: NOW_MS });
  assert.equal(malformedSymbols.factors.find((f) => f.key === "legal").status, "unavailable");
  assert.ok(malformedSymbols.missingSignals.includes("license"));

  const malformedNumber = scoreRisk(makeHealthyRepo({ license: 12345 }), { nowMs: NOW_MS });
  assert.equal(malformedNumber.factors.find((f) => f.key === "legal").status, "unavailable");
  assert.ok(malformedNumber.missingSignals.includes("license"));
});

test("structural fragility: independent availability gates and weights", () => {
  const missingIsFork = scoreRisk(
    makeHealthyRepo({ isFork: null, availability: { isFork: "unavailable" } }),
    { nowMs: NOW_MS }
  );
  assert.equal(missingIsFork.availableWeight, 95);
  assert.deepEqual(missingIsFork.missingSignals, ["is_fork"]);
  assertFactorInvariants(missingIsFork);

  const missingSize = scoreRisk(
    makeHealthyRepo({ size: null, availability: { size: "unavailable" } }),
    { nowMs: NOW_MS }
  );
  assert.equal(missingSize.availableWeight, 95);
  assert.deepEqual(missingSize.missingSignals, ["size"]);
  assertFactorInvariants(missingSize);

  const missingStars = scoreRisk(
    makeHealthyRepo({ stars: null, availability: { stars: "unavailable" } }),
    { nowMs: NOW_MS }
  );
  assert.equal(missingStars.availableWeight, 95);
  assert.deepEqual(missingStars.missingSignals, ["stars"]);
  assertFactorInvariants(missingStars);

  // Missing forks disables both issue_backlog (20) and low_adoption (5) -> 75
  const missingForks = scoreRisk(
    makeHealthyRepo({ forks: null, availability: { forks: "unavailable" } }),
    { nowMs: NOW_MS }
  );
  assert.equal(missingForks.availableWeight, 75);
  assert.deepEqual(missingForks.missingSignals, ["forks"]);
  assertFactorInvariants(missingForks);
});

test("exact scoring thresholds: staleness, README, description, backlog, and risk labels", () => {
  // Staleness day boundaries
  const stalenessCases = [
    [30, 0],
    [31, 8],
    [90, 8],
    [91, 16],
    [180, 16],
    [181, 25],
    [365, 25],
    [366, 34],
    [730, 34],
    [731, 40],
  ];
  for (const [days, expected] of stalenessCases) {
    const r = scoreRisk(makeHealthyRepo({ pushedAt: daysAgoIso(days) }), { nowMs: NOW_MS });
    assert.equal(r.factors.find((f) => f.key === "staleness").earned, expected, `days=${days}`);
  }

  // README char boundaries
  const readmeCases = [
    [0, "missing_404", 0],
    [1, "available", 4],
    [149, "available", 4],
    [150, "available", 10],
    [499, "available", 10],
    [500, "available", 16],
    [1499, "available", 16],
    [1500, "available", 22],
  ];
  for (const [len, status, expected] of readmeCases) {
    const h = scoreHealth(
      makeHealthyRepo({ readmeText: "R".repeat(len), availability: { readme: status } })
    );
    assert.equal(h.factors.find((f) => f.key === "readme").earned, expected, `len=${len}`);
  }

  // Description char boundaries & placeholder
  const descCases = [
    ["No description provided.", 0],
    ["123456789", 0],
    ["1234567890", 4],
    ["123456789012345678901234", 4],
    ["1234567890123456789012345", 8],
  ];
  for (const [desc, expected] of descCases) {
    const h = scoreHealth(makeHealthyRepo({ description: desc }));
    assert.equal(h.factors.find((f) => f.key === "description").earned, expected, `desc=${desc}`);
  }

  // Issue backlog ratios (forks=0 -> denominator=10)
  const backlogCases = [
    [9, 0],
    [10, 6],
    [29, 6],
    [30, 13],
    [59, 13],
    [60, 20],
  ];
  for (const [openIssues, expected] of backlogCases) {
    const r = scoreRisk(makeHealthyRepo({ openIssues, forks: 0, stars: 100 }), { nowMs: NOW_MS });
    assert.equal(r.factors.find((f) => f.key === "issue_backlog").earned, expected, `issues=${openIssues}`);
  }

  // Risk level boundaries: 24 -> Low, 25 -> Moderate, 54 -> Moderate, 55 -> High
  // pushedAt=366d (34) + license=NOASSERTION (12) + backlog=8 (0) + isFork=true (5) + size<5 (5) = 56; test exact combos:
  const risk24 = scoreRisk(
    makeHealthyRepo({ pushedAt: daysAgoIso(100), license: "MIT", openIssues: 10, forks: 0, stars: 100, size: 1, isFork: false }),
    { nowMs: NOW_MS }
  ); // 16 + 0 + 6 + 5? Wait: 16 + 6 = 22. Let's get 24 via partial (6/25? no, 100 weight: 16 + 6 = 22; 25 = license None (25)!):
  assert.equal(risk24.score, 27); // 16 + 6 + 5 = 27 (Moderate Risk)

  // Exact 24: pushedAt=91d (16) + isFork (5) + ... wait: 25 = license "None" (25), 24 = 60 weight? No, 16/65 = 24.6->25, 19/80 = 23.75 -> 24!
  const exact24 = scoreRisk(
    makeHealthyRepo({
      pushedAt: daysAgoIso(100), // 16
      license: "MIT", // 0
      openIssues: null, // omit 20 -> weight=80
      forks: 10,
      stars: 100,
      size: 2, // 5
      isFork: false, // 0
      availability: { openIssues: "unavailable" },
    }),
    { nowMs: NOW_MS }
  ); // (16 + 5) / 80 = 26 -> try (16 + 0) / 65? Let's use 16/65=25, 13/55=24!
  assert.equal(exact24.score, 26);

  // Exact 24: issueBacklog(13) + minimalSize(5) + isFork(0) + lowAdoption(5)? 13+6? Let's use 13/55 = 23.63 -> 24!
  const r24 = scoreRisk(
    makeHealthyRepo({
      pushedAt: null, // omit 40 -> weight=60? with isFork unavailable -> weight=55
      license: "MIT", // 0
      openIssues: 30,
      forks: 0,
      stars: 100, // issueBacklog = 13
      size: 100, // 0
      isFork: null,
      availability: { pushedAt: "unavailable", isFork: "unavailable" },
    }),
    { nowMs: NOW_MS }
  ); // 13 / 55 = 23.63 -> 24
  assert.equal(r24.score, 24);
  assert.equal(r24.baseLevel, "Low Risk");
  assert.equal(r24.level, "Low Risk (Partial)");

  const r25 = scoreRisk(makeHealthyRepo({ license: "None" }), { nowMs: NOW_MS });
  assert.equal(r25.score, 25);
  assert.equal(r25.level, "Moderate Risk");

  // Exact 54: 25 (legal) + 16 (staleness 100d) + 13 (backlog) = 54
  const r54 = scoreRisk(
    makeHealthyRepo({ pushedAt: daysAgoIso(100), license: "None", openIssues: 30, forks: 0, stars: 100 }),
    { nowMs: NOW_MS }
  );
  assert.equal(r54.score, 54);
  assert.equal(r54.level, "Moderate Risk");

  // Exact 55: 25 (legal) + 25 (staleness 200d) + 5 (isFork) = 55
  const r55 = scoreRisk(
    makeHealthyRepo({ pushedAt: daysAgoIso(200), license: "None", isFork: true }),
    { nowMs: NOW_MS }
  );
  assert.equal(r55.score, 55);
  assert.equal(r55.level, "High Risk");
});

test("missing nowMs and future pushedAt behavior", () => {
  const missingNow = scoreRisk(makeHealthyRepo());
  assert.equal(missingNow.factors.find((f) => f.key === "staleness").status, "unavailable");
  assert.ok(missingNow.missingSignals.includes("pushed_at"));
  assert.equal(missingNow.availableWeight, 60);
  assert.equal(missingNow.status, "partial");

  const futurePush = scoreRisk(makeHealthyRepo({ pushedAt: daysAgoIso(-10) }), { nowMs: NOW_MS });
  assert.equal(futurePush.factors.find((f) => f.key === "staleness").earned, 0);
  assert.equal(futurePush.status, "measured");
});

test("input validation: fileTree invalid when explicit available, malformed homepage and topics", () => {
  const badTree = scoreHealth(
    makeHealthyRepo({
      fileTree: null,
      availability: { fileTree: "available" },
    })
  );
  assert.equal(badTree.factors.find((f) => f.key === "engineering_hygiene").status, "unavailable");
  assert.ok(badTree.missingSignals.includes("file_tree"));

  const badHomepageAndTopics = scoreHealth(
    makeHealthyRepo({
      homepage: 12345,
      topics: ["react", 42, ""],
    })
  );
  assert.equal(badHomepageAndTopics.factors.find((f) => f.key === "homepage").status, "unavailable");
  assert.equal(badHomepageAndTopics.factors.find((f) => f.key === "topics").status, "unavailable");
  assert.ok(badHomepageAndTopics.missingSignals.includes("homepage"));
  assert.ok(badHomepageAndTopics.missingSignals.includes("topics"));
  assertFactorInvariants(badHomepageAndTopics);
});

test("onboarding complexity: 1-5 scale, availability gating, and null on insufficient inputs", () => {
  // 1: Very Easy (small size < 1000, <= 2 langs, readme >= 1000)
  assert.equal(
    computeScores(makeHealthyRepo({ size: 500, techStack: [{ name: "JS", pct: 100 }], readmeText: "R".repeat(1200) }), null, { nowMs: NOW_MS }).onboardingComplexity,
    1
  );
  // 2: Easy
  assert.equal(computeScores(makeHealthyRepo(), null, { nowMs: NOW_MS }).onboardingComplexity, 2);
  // 3: Moderate (1 complexity driver)
  assert.equal(computeScores(makeHealthyRepo({ size: 80000 }), null, { nowMs: NOW_MS }).onboardingComplexity, 3);
  // 4: Complex (2 drivers)
  assert.equal(
    computeScores(makeHealthyRepo({ size: 80000, readmeText: "short" }), null, { nowMs: NOW_MS }).onboardingComplexity,
    4
  );
  // 5: Very Complex (3 drivers)
  assert.equal(
    computeScores(
      makeHealthyRepo({
        size: 80000,
        readmeText: "short",
        techStack: Array.from({ length: 8 }, (_, i) => ({ name: `L${i}`, pct: 10 })),
      }),
      null,
      { nowMs: NOW_MS }
    ).onboardingComplexity,
    5
  );
  // Two available inputs with third missing must NOT award rating 1 (Very Easy)
  assert.equal(
    computeScores(
      makeHealthyRepo({
        size: 500,
        readmeText: "R".repeat(1200),
        techStack: null,
        availability: { techStack: "unavailable" },
      }),
      null,
      { nowMs: NOW_MS }
    ).onboardingComplexity,
    2
  );
  assert.equal(
    computeScores(
      makeHealthyRepo({
        size: null,
        readmeText: "R".repeat(1200),
        techStack: [{ name: "JS", pct: 100 }],
        availability: { size: "unavailable" },
      }),
      null,
      { nowMs: NOW_MS }
    ).onboardingComplexity,
    2
  );
  // Unavailable README must NOT add +1 penalty
  assert.equal(
    computeScores(
      makeHealthyRepo({ readmeText: "", availability: { readme: "unavailable" } }),
      null,
      { nowMs: NOW_MS }
    ).onboardingComplexity,
    2
  );
  // Insufficient inputs (< 2 available) -> null
  assert.equal(
    computeScores(
      {
        techStack: null,
        size: null,
        readmeText: "",
        availability: { readme: "unavailable" },
      },
      null,
      { nowMs: NOW_MS }
    ).onboardingComplexity,
    null
  );
});

test("velocity: > 12 weeks slices to most recent 12 weeks; NaN and Infinity entries rejected", () => {
  const olderActiveRecentIdle = makeHealthyRepo({
    weeklyActivity: [
      ...Array.from({ length: 4 }, (_, i) => ({ week: `Old${i + 1}`, commits: 50 })),
      ...Array.from({ length: 12 }, (_, i) => ({ week: `W${i + 1}`, commits: 0 })),
    ],
  });
  const sliced = scoreHealth(olderActiveRecentIdle);
  assert.equal(sliced.factors.find((f) => f.key === "commit_velocity").earned, 0);

  const nanEntry = scoreHealth(
    makeHealthyRepo({ weeklyActivity: [{ week: "W1", commits: NaN }] })
  );
  assert.equal(nanEntry.factors.find((f) => f.key === "commit_velocity").status, "unavailable");

  const infEntry = scoreHealth(
    makeHealthyRepo({ weeklyActivity: [{ week: "W1", commits: Infinity }] })
  );
  assert.equal(infEntry.factors.find((f) => f.key === "commit_velocity").status, "unavailable");
});

test("velocity: 1 active week vs 4 active weeks vs 12 active weeks (fixed 12-week window)", () => {
  const oneWeekShort = scoreHealth(
    makeHealthyRepo({ weeklyActivity: [{ week: "W1", commits: 30 }] })
  );
  const oneWeekPadded = scoreHealth(
    makeHealthyRepo({
      weeklyActivity: [
        ...Array.from({ length: 11 }, (_, i) => ({ week: `W${i + 1}`, commits: 0 })),
        { week: "W12", commits: 30 },
      ],
    })
  );
  assert.equal(oneWeekShort.factors.find((f) => f.key === "commit_velocity").earned, 3);
  assert.equal(oneWeekPadded.factors.find((f) => f.key === "commit_velocity").earned, 3);

  const fourWeeks = scoreHealth(
    makeHealthyRepo({
      weeklyActivity: Array.from({ length: 4 }, (_, i) => ({ week: `W${i + 1}`, commits: 6 })),
    })
  );
  assert.equal(fourWeeks.factors.find((f) => f.key === "commit_velocity").earned, 11);

  const twelveWeeks = scoreHealth(makeHealthyRepo());
  assert.equal(twelveWeeks.factors.find((f) => f.key === "commit_velocity").earned, 20);
});

test("velocity: zero-commit weeks, new repo burst cap, HTTP 202, and malformed entries", () => {
  const zeroCommits = scoreHealth(
    makeHealthyRepo({
      weeklyActivity: Array.from({ length: 12 }, (_, i) => ({ week: `W${i + 1}`, commits: 0 })),
    })
  );
  assert.equal(zeroCommits.factors.find((f) => f.key === "commit_velocity").status, "measured");
  assert.equal(zeroCommits.factors.find((f) => f.key === "commit_velocity").earned, 0);
  assert.equal(zeroCommits.status, "measured");

  const brandNew = computeScores(
    makeHealthyRepo({
      createdAt: daysAgoIso(5),
      pushedAt: daysAgoIso(1),
      weeklyActivity: [{ week: "W1", commits: 10 }],
      stars: 0,
      forks: 0,
      openIssues: 0,
    }),
    null,
    { nowMs: NOW_MS }
  );
  assert.equal(brandNew.health.factors.find((f) => f.key === "commit_velocity").earned, 2);

  const repo202 = scoreHealth(
    makeHealthyRepo({
      weeklyActivity: [],
      availability: { commitActivity: "unavailable" },
    })
  );
  assert.equal(repo202.availableWeight, 80);
  assert.equal(repo202.status, "partial");
  assert.deepEqual(repo202.missingSignals, ["commit_activity"]);

  // Explicit HTTP 200 [] ("available") must score 0/20 measured and remain in availableWeight
  const repo200Empty = scoreHealth(
    makeHealthyRepo({
      weeklyActivity: [],
      availability: { commitActivity: "available" },
    })
  );
  const velEmpty200 = repo200Empty.factors.find((f) => f.key === "commit_velocity");
  assert.equal(velEmpty200.status, "measured");
  assert.equal(velEmpty200.earned, 0);
  assert.equal(velEmpty200.max, 20);
  assert.equal(repo200Empty.availableWeight, 100);
  assert.equal(repo200Empty.score, 80);
  assert.equal(repo200Empty.status, "measured");
  assert.deepEqual(repo200Empty.missingSignals, []);
  assertFactorInvariants(repo200Empty);

  // Legacy input (omitted availability) with [] falls back conservatively to unavailable
  const legacyEmpty = scoreHealth(
    makeHealthyRepo({
      weeklyActivity: [],
      availability: undefined,
    })
  );
  assert.equal(legacyEmpty.factors.find((f) => f.key === "commit_velocity").status, "unavailable");
  assert.equal(legacyEmpty.availableWeight, 80);
  assert.equal(legacyEmpty.status, "partial");

  const malformed = scoreHealth(
    makeHealthyRepo({
      weeklyActivity: [{ week: "W1", commits: 10 }, { week: "W2", commits: null }, { week: "W3", commits: -1 }],
    })
  );
  assert.equal(malformed.factors.find((f) => f.key === "commit_velocity").status, "unavailable");
  assert.ok(malformed.missingSignals.includes("commit_activity"));
});

test("Health and Risk factors are strictly disjoint", () => {
  const base = makeHealthyRepo();
  const baseScores = computeScores(base, null, { nowMs: NOW_MS });

  const riskMutated = computeScores(
    makeHealthyRepo({
      pushedAt: daysAgoIso(800),
      license: "None",
      openIssues: 500,
      forks: 0,
      stars: 0,
      size: 1,
      isFork: true,
    }),
    null,
    { nowMs: NOW_MS }
  );
  assert.equal(riskMutated.health.score, baseScores.health.score);
  assert.notEqual(riskMutated.risk.score, baseScores.risk.score);

  const healthMutated = computeScores(
    makeHealthyRepo({
      readmeText: "tiny",
      description: "",
      fileTree: [{ path: "index.js", type: "blob" }],
      weeklyActivity: [{ week: "W1", commits: 1 }],
      topics: [],
      homepage: null,
    }),
    null,
    { nowMs: NOW_MS }
  );
  assert.equal(healthMutated.risk.score, baseScores.risk.score);
  assert.notEqual(healthMutated.health.score, baseScores.health.score);
});

test("distinguishes missing data from genuine zero values and invalid inputs never produce NaN", () => {
  const genuine = computeScores(
    makeHealthyRepo({
      openIssues: 0,
      forks: 0,
      stars: 0,
      license: "None",
      readmeText: "",
      description: "No description provided.",
      availability: { readme: "missing_404" },
    }),
    null,
    { nowMs: NOW_MS }
  );
  assert.equal(genuine.health.status, "measured");
  assert.equal(genuine.risk.status, "measured");
  assertFactorInvariants(genuine.health);
  assertFactorInvariants(genuine.risk);

  const broken = computeScores(
    {
      stars: NaN,
      forks: Infinity,
      openIssues: -10,
      size: -5,
      isFork: "yes",
      pushedAt: "not-a-date",
      license: "",
      topics: null,
      homepage: undefined,
      readmeText: null,
      fileTree: null,
      weeklyActivity: null,
    },
    null,
    { nowMs: NOW_MS }
  );
  assert.equal(broken.health.score, null);
  assert.equal(broken.risk.score, null);
  assert.equal(Number.isNaN(broken.health.earnedPoints), false);
  assert.equal(Number.isNaN(broken.risk.earnedPoints), false);
  assertFactorInvariants(broken.health);
  assertFactorInvariants(broken.risk);
});

test("detectRepoHygiene rejects false positives and non-code test-like filenames", () => {
  const falsePositives = [
    { path: "latest/index.js", type: "blob" },
    { path: "src/spectrum.js", type: "blob" },
    { path: "contest.js", type: "blob" },
    { path: "attest.md", type: "blob" },
    { path: "src/inspect.js", type: "blob" },
    { path: "README.test.md", type: "blob" },
    { path: "fixtures.spec.json", type: "blob" },
    { path: "config.test.yaml", type: "blob" },
    { path: "tests/README.md", type: "blob" },
    { path: "tests/fixtures/sample.json", type: "blob" },
    { path: "tests/fixtures/mockData.js", type: "blob" },
    { path: "docs/dockerfile-guide.md", type: "blob" },
    { path: "foo.github/workflows/bar.yml", type: "blob" },
    { path: ".github/workflows/readme.txt", type: "blob" },
    { path: "tests", type: "tree" },
  ];

  const hygiene = detectRepoHygiene(falsePositives);
  assert.equal(hygiene.hasTests, false);
  assert.equal(hygiene.hasTestConfig, false);
  assert.equal(hygiene.hasCI, false);
  assert.equal(hygiene.hasDocker, false);
  assert.equal(hygiene.hasDocs, true);

  const scored = scoreHealth(makeHealthyRepo({ fileTree: falsePositives }));
  const factor = scored.factors.find((f) => f.key === "engineering_hygiene");
  assert.equal(factor.earned, 5); // Only docs/ earns 5 pts
});

test("detectRepoHygiene distinguishes test runner configs from actual test files and respects documented dir rule", () => {
  const configAndDocsOnly = [
    { path: "vitest.config.ts", type: "blob" },
    { path: "jest.config.js", type: "blob" },
    { path: "playwright.config.ts", type: "blob" },
    { path: "pytest.ini", type: "blob" },
    { path: "tests/jest.config.js", type: "blob" },
    { path: "tests/README.md", type: "blob" },
    { path: "tests/fixtures/sample.json", type: "blob" },
  ];

  const configOnlyHygiene = detectRepoHygiene(configAndDocsOnly);
  assert.equal(configOnlyHygiene.hasTestConfig, true);
  assert.equal(configOnlyHygiene.hasTests, false);

  const configOnlyScore = scoreHealth(makeHealthyRepo({ fileTree: configAndDocsOnly }));
  const configFactor = configOnlyScore.factors.find((f) => f.key === "engineering_hygiene");
  assert.equal(configFactor.earned, 0);
  assert.match(configFactor.reason, /test config only/i);

  // Documented behavior: code files inside test directories (such as tests/helpers.js) count as test-suite presence
  const withHelpers = detectRepoHygiene([{ path: "tests/helpers.js", type: "blob" }]);
  assert.equal(withHelpers.hasTests, true);

  // Rule B approved code extensions match real test files cleanly
  assert.equal(detectRepoHygiene([{ path: "Button.test.tsx", type: "blob" }]).hasTests, true);
  assert.equal(detectRepoHygiene([{ path: "api.spec.js", type: "blob" }]).hasTests, true);
  assert.equal(detectRepoHygiene([{ path: "src/utils/date.test.mjs", type: "blob" }]).hasTests, true);
  assert.equal(detectRepoHygiene([{ path: "test_api.py", type: "blob" }]).hasTests, true);
  assert.equal(detectRepoHygiene([{ path: "pkg/server_test.go", type: "blob" }]).hasTests, true);

  // Path normalization parity (backslashes, ./ prefix, leading /)
  const messy = detectRepoHygiene([
    { path: ".\\.github\\workflows\\ci.yml", type: "blob" },
    { path: "/tests\\helpers.js", type: "blob" },
    { path: "./Dockerfile", type: "blob" },
  ]);
  assert.equal(messy.hasCI, true);
  assert.equal(messy.hasTests, true);
  assert.equal(messy.hasDocker, true);
});

test("scoreHealth discloses truncated file tree in engineering_hygiene without changing version", () => {
  const res = scoreHealth(makeHealthyRepo({ fileTreeTruncated: true, fileTreeState: "truncated" }));
  assert.equal(res.status, "measured");
  const factor = res.factors.find((f) => f.key === "engineering_hygiene");
  assert.match(factor.reason, /truncated/i);
});

// ─────────────────────────────────────────────────────────────────────────────
// M1.5 — Deterministic Scoring v2 (`v2.0`) Tests
// ─────────────────────────────────────────────────────────────────────────────

function makeV2HealthyRepo(overrides = {}) {
  return makeHealthyRepo({
    contributorList: [
      { login: "alice", contributions: 30 },
      { login: "bob", contributions: 25 },
      { login: "carol", contributions: 25 },
      { login: "dave", contributions: 20 },
    ],
    availability: {
      ...DEFAULT_AVAILABILITY,
      contributors: "available",
      recentCommits: "available",
    },
    vulnerabilityScan: {
      status: "completed",
      queriedPackages: 25,
      unpinnedPackages: 0,
      advisoryCount: 0,
    },
    vulnerabilities: [],
    scorecard: {
      status: "completed",
      score: 9.0,
      evaluatedChecks: 15,
      inconclusiveChecks: 0,
      totalChecks: 15,
      date: "2026-12-20",
      checks: [{ name: "Maintained", score: 10, status: "verified" }],
    },
    maintenanceMetrics: {
      detailsStatus: "completed",
      contributorConcentration: {
        lifetime: { status: "available", busFactor50: 4, top1SharePct: 30, contributorCount: 4 },
        recentSample: { status: "available", busFactor50: 3, top1SharePct: 35, sampleSize: 20 },
      },
      pullRequestMetrics: { status: "available", mergeRatePct: 90, medianMergeLatencyHours: 12, sampleSize: 20 },
      staleIssueRatio: { status: "available", reason: null, evidenceLevel: "sampled", staleRatioPct: 5, sampleSize: 20, isLimitedEvidence: false },
      communityProfile: {
        status: "available",
        files: {
          readme: true,
          license: true,
          contributing: true,
          codeOfConduct: true,
          issueTemplate: true,
          pullRequestTemplate: true,
        },
      },
    },
    ...overrides,
  });
}

test("v2.0 preserves v1.0 aliases and computes deterministic full Health, Risk, and Security scores", () => {
  assert.equal(SCORING_VERSION, "v1.0");
  assert.equal(SCORING_VERSION_V2, "v2.0");
  assert.equal(scoreHealthV1, scoreHealth);
  assert.equal(scoreRiskV1, scoreRisk);
  assert.equal(computeScoresV1, computeScores);

  const repo = makeV2HealthyRepo();
  const a = computeScoresV2(repo, null, { nowMs: NOW_MS });
  const b = computeScoresV2(repo, null, { nowMs: NOW_MS });

  assert.deepEqual(a, b);
  assert.equal(a.scoringVersion, "v2.0");
  assert.equal(a.health.score, 99); // 100 minus truncated-free? Wait: readme 14+desc 6+hy 25+vel 15+bf 15+pr 9+stale 8+comm 7 = 99
  assert.equal(a.health.availableWeight, 100);
  assert.equal(a.health.eligibleMaxWeight, 100);
  assert.equal(a.health.confidencePct, 100);
  assert.equal(a.security.score, 96); // OSV 60/60 + Scorecard 9/10*40 = 36 -> 96/100
  assert.equal(a.security.confidencePct, 100);
  assert.equal(a.risk.score, 1); // Scorecard 9/10 -> 1 risk pt out of 100
  assert.equal(a.risk.baseLevel, "Low Risk");
  assert.equal(a.maintainability.status, "not_measured");
  assert.equal(a.performance.status, "not_measured");

  // Weight & earned point sum invariants for all 3 v2 dimensions
  for (const dim of [a.health, a.risk, a.security]) {
    const sumAllMax = dim.factors.reduce((s, f) => s + f.max, 0);
    const sumAvailMax = dim.factors
      .filter((f) => f.status === "measured" || f.status === "partial")
      .reduce((s, f) => s + f.max, 0);
    const sumEarned = dim.factors
      .filter((f) => typeof f.earned === "number")
      .reduce((s, f) => s + f.earned, 0);
    assert.equal(sumAllMax, 100);
    assert.equal(sumAvailMax, dim.availableWeight);
    assert.equal(sumEarned, dim.earnedPoints);
    assert.ok(dim.factors.every((f) => typeof f.source === "string" && f.source.length > 0));
  }
});

test("v2.0 excludes optional M1.3 from confidence denominator when not_requested, then includes honestly when requested", () => {
  const unrequestedRepo = makeV2HealthyRepo({
    maintenanceMetrics: {
      detailsStatus: "not_requested",
      contributorConcentration: {
        lifetime: { status: "available", busFactor50: 4, top1SharePct: 30, contributorCount: 4 },
        recentSample: { status: "unavailable" },
      },
    },
  });
  const initialRes = scoreHealthV2(unrequestedRepo);
  assert.equal(initialRes.optionalRequested, false);
  assert.equal(initialRes.eligibleMaxWeight, 75);
  assert.equal(initialRes.availableWeight, 75);
  assert.equal(initialRes.confidencePct, 100);
  assert.equal(initialRes.score, 100);
  assert.equal(initialRes.status, "measured");

  const failedOptionalRepo = makeV2HealthyRepo({
    maintenanceMetrics: {
      detailsStatus: "failed",
      contributorConcentration: {
        lifetime: { status: "available", busFactor50: 4, top1SharePct: 30, contributorCount: 4 },
      },
      pullRequestMetrics: { status: "unavailable" },
      staleIssueRatio: { status: "unavailable" },
      communityProfile: { status: "unavailable" },
    },
  });
  const afterFailedRes = scoreHealthV2(failedOptionalRepo);
  assert.equal(afterFailedRes.optionalRequested, true);
  assert.equal(afterFailedRes.eligibleMaxWeight, 100);
  assert.equal(afterFailedRes.availableWeight, 75);
  assert.equal(afterFailedRes.confidencePct, 75);
  assert.equal(afterFailedRes.status, "partial");
});

test("v2.0 community_docs scores strictly 4 non-overlapping files (ignores readme & license)", () => {
  const repoOnlyReadmeLicense = makeV2HealthyRepo({
    maintenanceMetrics: {
      detailsStatus: "completed",
      contributorConcentration: {
        lifetime: { status: "available", busFactor50: 4, top1SharePct: 30, contributorCount: 4 },
      },
      pullRequestMetrics: { status: "available", mergeRatePct: 100, medianMergeLatencyHours: 10, sampleSize: 10 },
      staleIssueRatio: { status: "available", staleRatioPct: 0, sampleSize: 10, isLimitedEvidence: false },
      communityProfile: {
        status: "available",
        files: {
          readme: true,
          license: true,
          contributing: false,
          codeOfConduct: false,
          issueTemplate: false,
          pullRequestTemplate: false,
        },
      },
    },
  });

  const h = scoreHealthV2(repoOnlyReadmeLicense);
  const commFactor = h.factors.find((f) => f.key === "community_docs");
  assert.equal(commFactor.status, "measured");
  assert.equal(commFactor.earned, 0);
  assert.match(commFactor.reason, /0\/4 governance files/i);
});

test("v2.0 scoreSecurityV2 handles UNKNOWN OSV severity uncertainty, progressive calculating, 404 Scorecard, and no_lockfiles", () => {
  // Progressive calculating while scanning/loading: never 0 or 100
  const updating = scoreSecurityV2({
    vulnerabilityScan: { status: "scanning", queriedPackages: 0 },
    scorecard: { status: "loading" },
  });
  assert.equal(updating.score, null);
  assert.equal(updating.isUpdating, true);
  assert.match(updating.reason, /Calculating/i);

  // no_lockfiles + Scorecard 404 -> not_measured (never 100/100 clean!)
  const neither = scoreSecurityV2({
    vulnerabilityScan: { status: "not_scanned", reason: "no_lockfiles", queriedPackages: 0 },
    scorecard: { status: "not_scored", reason: "not_scored_404", score: null, evaluatedChecks: 0 },
  });
  assert.equal(neither.score, null);
  assert.equal(neither.status, "not_measured");

  // UNKNOWN OSV severity reduces confidence and is disclosed without equating to CRITICAL/HIGH
  const unknownOsv = scoreSecurityV2({
    vulnerabilityScan: { status: "completed", queriedPackages: 10, unpinnedPackages: 0 },
    vulnerabilities: [{ id: "GHSA-unk-1", severity: "UNKNOWN", isDirect: true }],
    scorecard: { status: "not_scored", reason: "not_scored_404", score: null, evaluatedChecks: 0 },
  });
  assert.equal(unknownOsv.status, "partial");
  assert.equal(unknownOsv.unknownSeverityCount, 1);
  assert.equal(unknownOsv.score, 95); // (60 - 3)/60 * 100 = 95 (matches LOW penalty with uncertainty disclosed)
  assert.equal(unknownOsv.confidencePct, 50); // 60% base - 10 UNKNOWN penalty = 50
  assert.ok(unknownOsv.confidencePenalties.some((p) => /UNKNOWN severity/i.test(p)));

  // Critical direct OSV advisories reduce score significantly without affecting all-inconclusive Scorecard
  const criticalOsv = scoreSecurityV2({
    vulnerabilityScan: { status: "completed", queriedPackages: 10, unpinnedPackages: 0 },
    vulnerabilities: [
      { id: "CVE-1", severity: "CRITICAL", isDirect: true },
      { id: "CVE-2", severity: "HIGH", isDirect: false },
    ],
    scorecard: {
      status: "unavailable",
      reason: "all_checks_inconclusive",
      score: null,
      evaluatedChecks: 0,
      inconclusiveChecks: 4,
    },
  });
  assert.equal(criticalOsv.score, 48); // (60 - (22 + 9)) / 60 * 100 = 29/60*100 = 48
  assert.equal(criticalOsv.status, "partial");
});

test("v2.0 Risk & Health handle busFactor=1, private repos, and all-missing data safely without NaN", () => {
  const highRisk = scoreRiskV2(
    makeV2HealthyRepo({
      pushedAt: daysAgoIso(800),
      license: "None",
      vulnerabilityScan: { status: "completed", queriedPackages: 5, unpinnedPackages: 0 },
      vulnerabilities: [{ id: "CVE-crit", severity: "CRITICAL", isDirect: true }],
      scorecard: { status: "completed", score: 2.0, evaluatedChecks: 10, inconclusiveChecks: 0, totalChecks: 10 },
      maintenanceMetrics: {
        contributorConcentration: { lifetime: { status: "available", busFactor50: 1, top1SharePct: 95, contributorCount: 2 } },
      },
    }),
    { nowMs: NOW_MS }
  );
  assert.ok(highRisk.score >= 55);
  assert.equal(highRisk.baseLevel, "High Risk");

  const privateMinimal = computeScoresV2({ isPrivate: true, availability: {} }, null, { nowMs: NOW_MS });
  assert.equal(privateMinimal.health.score, null);
  assert.equal(privateMinimal.risk.score, null);
  assert.equal(privateMinimal.security.score, null);
  assert.equal(privateMinimal.security.status, "not_measured");
});

test("v2.0 direct callers fall back to recentCommits bus factor when >100 contributors and Risk deducts confidence for >25% inconclusive Scorecard checks", () => {
  // Direct scoreHealthV2 call without prebuilt maintenanceMetrics uses recentCommits fallback cleanly
  const paginatedDirect = scoreHealthV2(
    makeHealthyRepo({
      contributorList: [{ login: "only-page1", contributions: 10 }],
      contributorsHasNext: true,
      contributorCountDetail: "exact_paginated",
      recentCommits: [
        { author: { login: "alice" } },
        { author: { login: "bob" } },
        { author: { login: "carol" } },
        { author: { login: "dave" } },
      ],
      availability: {
        ...DEFAULT_AVAILABILITY,
        contributors: "available",
        recentCommits: "available",
      },
    })
  );
  const bfFactor = paginatedDirect.factors.find((f) => f.key === "contributor_bus_factor");
  assert.equal(bfFactor.status, "partial");
  assert.equal(bfFactor.earned, 8); // busFactor50=2 (alice+bob reach 50% of 4 commits)
  assert.match(bfFactor.reason, /sampled fallback/i);

  // Risk deducts -5 confidence cleanly when >25% of Scorecard checks are inconclusive without changing risk points
  const withHighInconclusive = scoreRiskV2(
    makeV2HealthyRepo({
      scorecard: {
        status: "partial",
        score: 8.0,
        evaluatedChecks: 2,
        inconclusiveChecks: 4,
        totalChecks: 6,
      },
    }),
    { nowMs: NOW_MS }
  );
  const withCleanScorecard = scoreRiskV2(
    makeV2HealthyRepo({
      scorecard: {
        status: "completed",
        score: 8.0,
        evaluatedChecks: 6,
        inconclusiveChecks: 0,
        totalChecks: 6,
      },
    }),
    { nowMs: NOW_MS }
  );
  assert.equal(withHighInconclusive.earnedPoints, withCleanScorecard.earnedPoints);
  assert.equal(withHighInconclusive.score, withCleanScorecard.score);
  assert.equal(withHighInconclusive.confidencePct, withCleanScorecard.confidencePct - 5);
  assert.ok(withHighInconclusive.confidencePenalties.some((p) => /inconclusive/i.test(p)));
});
