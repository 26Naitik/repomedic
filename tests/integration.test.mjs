import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeRepo,
  fetchCommitActivity,
  fetchMaintenanceDetails,
  classifyGitHubError,
  clearEtagCache,
  createRequestBudget,
  GHError,
} from "../src/services/githubApi.js";
import { analyzeArchitecture, buildAnalysis } from "../src/services/repoInsights.js";
import { detectRepoHygiene } from "../src/services/scoring.js";
import { clearOsvCache, scanDependenciesWithOsv } from "../src/services/osvApi.js";
import { clearScorecardCache, fetchOpenSSFScorecard } from "../src/services/scorecardApi.js";

const NOW_MS = Date.UTC(2026, 11, 17, 12, 0, 0);
const daysAgoIso = (days) => new Date(NOW_MS - days * 86400000).toISOString();

function jsonResponse(status, body, headerMap = {}) {
  const normalized = new Map(
    Object.entries(headerMap).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    headers: {
      get(name) {
        return normalized.get(String(name).toLowerCase()) ?? null;
      },
    },
    async json() {
      if (status === 204) {
        throw new SyntaxError("Unexpected end of JSON input");
      }
      return body;
    },
    async text() {
      if (status === 204 || body === null || body === undefined) return "";
      return typeof body === "string" ? body : JSON.stringify(body);
    },
  };
}

function makeBaseRepoPayload(overrides = {}) {
  return {
    full_name: "acme/widget",
    html_url: "https://github.com/acme/widget",
    description: "A well-tested widget library for modern web applications.",
    stargazers_count: 150,
    forks_count: 25,
    open_issues_count: 10,
    watchers_count: 12,
    subscribers_count: 12,
    language: "JavaScript",
    license: { spdx_id: "MIT", name: "MIT License" },
    private: false,
    fork: false,
    created_at: daysAgoIso(400),
    updated_at: daysAgoIso(1),
    pushed_at: daysAgoIso(2),
    default_branch: "main",
    size: 2400,
    topics: ["javascript", "widget", "ui", "frontend"],
    homepage: "https://widget.example.com",
    owner: {
      login: "acme",
      avatar_url: "https://avatars.githubusercontent.com/u/1",
      type: "Organization",
    },
    ...overrides,
  };
}

async function withMockedFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => handler(String(url), init);
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function makeStandardRouter(overrides = {}) {
  const routes = {
    repo: jsonResponse(200, makeBaseRepoPayload()),
    languages: jsonResponse(200, { JavaScript: 8000, CSS: 2000 }),
    contributors: jsonResponse(200, [{ login: "alice", contributions: 20 }]),
    commits: jsonResponse(200, [{ sha: "abcdef1234567" }]),
    activity: jsonResponse(
      200,
      Array.from({ length: 12 }, (_, i) => ({ week: i + 1, total: 5 }))
    ),
    readme: jsonResponse(200, {
      content: Buffer.from("R".repeat(1600), "utf8").toString("base64"),
    }),
    tree: jsonResponse(200, {
      truncated: false,
      tree: [
        { path: ".github/workflows/ci.yml", type: "blob" },
        { path: "tests/widget.test.js", type: "blob" },
        { path: "docs/README.md", type: "blob" },
        { path: "src/index.js", type: "blob" },
      ],
    }),
    ...overrides,
  };

  return (url) => {
    if (url.endsWith("/languages")) return routes.languages;
    if (url.includes("/contributors")) return routes.contributors;
    if (url.includes("/commits?")) return routes.commits;
    if (url.endsWith("/stats/commit_activity")) return routes.activity;
    if (url.endsWith("/readme")) return routes.readme;
    if (url.includes("/git/trees/")) return routes.tree;
    return routes.repo;
  };
}

test("analyzeRepo populates availability metadata for a healthy HTTP 200 repository", async () => {
  const raw = await withMockedFetch(makeStandardRouter(), () => analyzeRepo("acme", "widget"));

  assert.equal(raw.availability.readme, "available");
  assert.equal(raw.availability.fileTree, "available");
  assert.equal(raw.availability.commitActivity, "available");
  assert.equal(raw.availability.techStack, "available");
  assert.equal(raw.availability.description, "available");
  assert.equal(raw.availability.license, "available");
  assert.equal(raw.availability.topics, "available");
  assert.equal(raw.availability.homepage, "available");
  assert.equal(raw.availability.stars, "available");
  assert.equal(raw.availability.forks, "available");
  assert.equal(raw.availability.openIssues, "available");
  assert.equal(raw.availability.size, "available");
  assert.equal(raw.availability.isFork, "available");
  assert.equal(raw.availability.pushedAt, "available");
  assert.equal(raw.weeklyActivity.length, 12);
  assert.equal(raw.fileTree.length, 4);
});

test("analyzeRepo commit activity: HTTP 200 [] is available; 202, 204, malformed, and 500 are unavailable", async () => {
  const okEmpty = await withMockedFetch(
    makeStandardRouter({ activity: jsonResponse(200, []) }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(okEmpty.availability.commitActivity, "available");
  assert.deepEqual(okEmpty.weeklyActivity, []);

  const malformed = await withMockedFetch(
    makeStandardRouter({ activity: jsonResponse(200, [{ total: 5 }, { total: null }]) }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(malformed.availability.commitActivity, "unavailable");
  assert.deepEqual(malformed.weeklyActivity, []);

  const http202 = await withMockedFetch(
    makeStandardRouter({ activity: jsonResponse(202, {}) }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(http202.availability.commitActivity, "unavailable");

  const http204 = await withMockedFetch(
    makeStandardRouter({ activity: jsonResponse(204, null) }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(http204.availability.commitActivity, "unavailable");

  const http500 = await withMockedFetch(
    makeStandardRouter({ activity: jsonResponse(500, { message: "Server error" }) }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(http500.availability.commitActivity, "unavailable");
});

test("analyzeRepo fileTree: 409/non-truncated empty is empty_repo; 404 even with size=0 is unavailable", async () => {
  const empty409 = await withMockedFetch(
    makeStandardRouter({
      repo: jsonResponse(200, makeBaseRepoPayload({ size: 0, pushed_at: null })),
      tree: jsonResponse(409, { message: "Git Repository is empty." }),
    }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(empty409.availability.fileTree, "empty_repo");

  const empty200 = await withMockedFetch(
    makeStandardRouter({
      tree: jsonResponse(200, { truncated: false, tree: [] }),
    }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(empty200.availability.fileTree, "empty_repo");

  // Ambiguous 404 must NEVER infer empty_repo even when size === 0
  const err404ZeroSize = await withMockedFetch(
    makeStandardRouter({
      repo: jsonResponse(200, makeBaseRepoPayload({ size: 0 })),
      tree: jsonResponse(404, { message: "Not Found" }),
    }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(err404ZeroSize.availability.fileTree, "unavailable");

  const err500Tree = await withMockedFetch(
    makeStandardRouter({
      tree: jsonResponse(500, { message: "Internal Error" }),
    }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(err500Tree.availability.fileTree, "unavailable");
});

test("analyzeRepo distinguishes README 404 vs 500, missing vs null license, and languages failure", async () => {
  const missingReadme = await withMockedFetch(
    makeStandardRouter({ readme: jsonResponse(404, { message: "Not Found" }) }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(missingReadme.availability.readme, "missing_404");

  const failedReadme = await withMockedFetch(
    makeStandardRouter({ readme: jsonResponse(500, { message: "Server Error" }) }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(failedReadme.availability.readme, "unavailable");

  const badBase64Readme = await withMockedFetch(
    makeStandardRouter({ readme: jsonResponse(200, { content: "%%%not-base64%%%" }) }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(badBase64Readme.availability.readme, "unavailable");

  const nullVsUndefinedFields = await withMockedFetch(
    makeStandardRouter({
      repo: jsonResponse(
        200,
        makeBaseRepoPayload({
          license: null,
          description: null,
          homepage: null,
          topics: [],
        })
      ),
      languages: jsonResponse(500, { message: "Server Error" }),
    }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(nullVsUndefinedFields.license, "None");
  assert.equal(nullVsUndefinedFields.availability.license, "available");
  assert.equal(nullVsUndefinedFields.availability.description, "available");
  assert.equal(nullVsUndefinedFields.availability.homepage, "available");
  assert.equal(nullVsUndefinedFields.availability.topics, "available");
  assert.equal(nullVsUndefinedFields.availability.techStack, "unavailable");
});

test("buildAnalysis preserves v1.0 compatibility while defaulting to deterministic v2.0", async () => {
  const raw = await withMockedFetch(makeStandardRouter(), () => analyzeRepo("acme", "widget"));
  const v1A = buildAnalysis(raw, { nowMs: NOW_MS, scoringVersion: "v1.0" });
  const v1B = buildAnalysis(raw, { nowMs: NOW_MS, scoringVersion: "v1.0" });

  assert.deepEqual(v1A, v1B);
  assert.equal(v1A.scoringVersion, "v1.0");
  assert.equal(v1A.analyzedAt, new Date(NOW_MS).toISOString());
  assert.equal(v1A.healthScore, 95);
  assert.equal(v1A.riskScore, 0);
  assert.equal(v1A.riskLevel, "Low Risk");
  assert.equal(v1A.maintainabilityScore, null);
  assert.equal(v1A.securityScore, null);
  assert.equal(v1A.performanceScore, null);
  assert.equal(v1A.scoreStatus.health, "measured");
  assert.equal(v1A.scoreStatus.risk, "measured");
  assert.equal(v1A.scoreDetails.health.factors.length, 6);
  assert.equal(v1A.scoreDetails.risk.factors.length, 6);

  // Default buildAnalysis switches to v2.0 cleanly
  const defaultCall = buildAnalysis(raw, { nowMs: NOW_MS });
  assert.equal(defaultCall.scoringVersion, "v2.0");
  assert.equal(typeof defaultCall.healthScore, "number");
  assert.equal(defaultCall.securityScore, null);
  assert.equal(defaultCall.scoreStatus.security, "not_measured");
  assert.equal(defaultCall.vulnerabilityScan.status, "not_scanned");
  assert.deepEqual(defaultCall.vulnerabilities, []);

  // Verify Export JSON shape (stripping _raw)
  const exported = { ...defaultCall };
  delete exported._raw;
  const serialized = JSON.stringify(exported);
  assert.equal(/CVE-2024|CVE-2023/.test(serialized), false);
  assert.ok(serialized.includes('"scoringVersion":"v2.0"'));
});

test("buildAnalysis propagates partial and empty_repo states end-to-end", async () => {
  const partialRaw = await withMockedFetch(
    makeStandardRouter({
      repo: jsonResponse(200, makeBaseRepoPayload({ license: null, pushed_at: daysAgoIso(400) })),
      activity: jsonResponse(202, {}),
      readme: jsonResponse(500, { message: "Upstream error" }),
    }),
    () => analyzeRepo("acme", "widget")
  );
  const partial = buildAnalysis(partialRaw, { nowMs: NOW_MS });
  assert.equal(partial.scoringVersion, "v2.0");
  assert.equal(partial.scoreStatus.health, "partial");
  assert.ok(partial.scoreDetails.health.missingSignals.includes("commit_activity"));
  assert.ok(partial.scoreDetails.health.missingSignals.includes("readme"));
  assert.equal(partial.commitActivityStatus, "unavailable");
  assert.equal(partial.scoreStatus.risk, "partial");
  assert.match(partial.riskLevel, /Risk \(Partial\)/);

  const emptyRaw = await withMockedFetch(
    makeStandardRouter({
      repo: jsonResponse(
        200,
        makeBaseRepoPayload({
          size: 0,
          license: null,
          pushed_at: null,
          open_issues_count: 0,
          forks_count: 0,
          stargazers_count: 0,
          topics: [],
          homepage: null,
          description: null,
        })
      ),
      tree: jsonResponse(409, { message: "Git Repository is empty." }),
      activity: jsonResponse(204, null),
      readme: jsonResponse(404, { message: "Not Found" }),
    }),
    () => analyzeRepo("acme", "widget")
  );
  const emptyAnalysis = buildAnalysis(emptyRaw, { nowMs: NOW_MS });
  assert.equal(emptyAnalysis.healthScore, null);
  assert.equal(emptyAnalysis.scoreStatus.health, "insufficient_data");
  assert.equal(emptyAnalysis.riskScore, null);
  assert.equal(emptyAnalysis.scoreStatus.risk, "insufficient_data");

  const emptyV1 = buildAnalysis(emptyRaw, { nowMs: NOW_MS, scoringVersion: "v1.0" });
  assert.equal(emptyV1.riskScore, 58);
  assert.equal(emptyV1.riskLevel, "High Risk (Partial)");
});

test("GitHub HTTP error classification and conflicting rate-limit precedence", async () => {
  const resetEpochSec = String(Math.floor((NOW_MS + 1800000) / 1000));

  const cases = [
    {
      name: "401 unauthorized",
      res: jsonResponse(401, { message: "Bad credentials" }),
      expectedCode: "unauthorized",
    },
    {
      name: "404 not_found",
      res: jsonResponse(404, { message: "Not Found" }),
      expectedCode: "not_found",
    },
    {
      name: "503 server_error",
      res: jsonResponse(503, { message: "Service Unavailable" }),
      expectedCode: "server_error",
    },
    {
      name: "403 primary rate limit via remaining=0 and generic message",
      res: jsonResponse(403, { message: "Forbidden" }, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-limit": "60",
        "x-ratelimit-reset": resetEpochSec,
      }),
      expectedCode: "rate_limit",
    },
    {
      name: "403 + remaining: 0 + retry-after without secondary message classifies as rate_limit and preserves both wait timers",
      res: jsonResponse(403, { message: "API rate limit exceeded" }, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": resetEpochSec,
        "retry-after": "60",
      }),
      expectedCode: "rate_limit",
      checkRateLimit: (rl) => {
        assert.equal(rl.remaining, 0);
        assert.equal(rl.retryAfterSeconds, 60);
        assert.equal(rl.resetAtMs, Number(resetEpochSec) * 1000);
      },
    },
    {
      name: "403 + remaining: 0 + explicit secondary-limit message classifies as secondary_rate_limit",
      res: jsonResponse(403, { message: "You have exceeded a secondary rate limit. Please wait a few minutes." }, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": resetEpochSec,
        "retry-after": "120",
      }),
      expectedCode: "secondary_rate_limit",
      checkRateLimit: (rl) => {
        assert.equal(rl.remaining, 0);
        assert.equal(rl.retryAfterSeconds, 120);
        assert.equal(rl.resetAtMs, Number(resetEpochSec) * 1000);
      },
    },
    {
      name: "403 + remaining > 0 + retry-after without secondary message classifies as forbidden while preserving retryAfterSeconds",
      res: jsonResponse(403, { message: "Forbidden" }, {
        "x-ratelimit-remaining": "55",
        "retry-after": "30",
      }),
      expectedCode: "forbidden",
      checkRateLimit: (rl) => {
        assert.equal(rl.remaining, 55);
        assert.equal(rl.retryAfterSeconds, 30);
      },
    },
    {
      name: "429 + remaining: 0 + no recognizable error message classifies as primary rate_limit and preserves resetAtMs",
      res: jsonResponse(429, { message: "Too Many Requests" }, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": resetEpochSec,
      }),
      expectedCode: "rate_limit",
      checkRateLimit: (rl) => {
        assert.equal(rl.remaining, 0);
        assert.equal(rl.resetAtMs, Number(resetEpochSec) * 1000);
      },
    },
    {
      name: "429 + remaining: 55 + no recognizable error message classifies as generic rate_limit_unknown (not secondary)",
      res: jsonResponse(429, { message: "Too Many Requests" }, {
        "x-ratelimit-remaining": "55",
        "retry-after": "45",
      }),
      expectedCode: "rate_limit_unknown",
      checkRateLimit: (rl) => {
        assert.equal(rl.remaining, 55);
        assert.equal(rl.retryAfterSeconds, 45);
      },
    },
    {
      name: "429 + remaining: 0 + explicit primary rate-limit message classifies as rate_limit",
      res: jsonResponse(429, { message: "API rate limit exceeded for 1.2.3.4" }, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": resetEpochSec,
      }),
      expectedCode: "rate_limit",
      checkRateLimit: (rl) => {
        assert.equal(rl.remaining, 0);
        assert.equal(rl.resetAtMs, Number(resetEpochSec) * 1000);
      },
    },
    {
      name: "429 + explicit secondary-limit message classifies as secondary_rate_limit",
      res: jsonResponse(429, { message: "You have exceeded a secondary rate limit." }, {
        "x-ratelimit-remaining": "55",
        "retry-after": "45",
      }),
      expectedCode: "secondary_rate_limit",
      checkRateLimit: (rl) => {
        assert.equal(rl.remaining, 55);
        assert.equal(rl.retryAfterSeconds, 45);
      },
    },
    {
      name: "403 with remaining=55 and secondary rate-limit message (no retry-after)",
      res: jsonResponse(403, { message: "You have exceeded a secondary rate limit." }, {
        "x-ratelimit-remaining": "55",
      }),
      expectedCode: "secondary_rate_limit",
    },
    {
      name: "403 + remaining: 55 + primary-limit wording without secondary wording classifies as rate_limit_unknown",
      res: jsonResponse(403, { message: "API rate limit exceeded" }, {
        "x-ratelimit-remaining": "55",
        "retry-after": "20",
      }),
      expectedCode: "rate_limit_unknown",
      checkRateLimit: (rl) => {
        assert.equal(rl.remaining, 55);
        assert.equal(rl.retryAfterSeconds, 20);
      },
    },
    {
      name: "403 with remaining=55 and integration denial -> forbidden",
      res: jsonResponse(403, { message: "Resource not accessible by integration" }, {
        "x-ratelimit-remaining": "55",
      }),
      expectedCode: "forbidden",
    },
    {
      name: "403 headerless fallback with primary wording -> rate_limit",
      res: jsonResponse(403, { message: "API rate limit exceeded for 1.2.3.4" }),
      expectedCode: "rate_limit",
    },
    {
      name: "403 headerless with generic block message -> forbidden",
      res: jsonResponse(403, { message: "Repository access blocked" }),
      expectedCode: "forbidden",
    },
  ];

  for (const tc of cases) {
    await assert.rejects(
      () => withMockedFetch(() => tc.res, () => analyzeRepo("acme", "widget")),
      (err) => {
        assert.ok(err instanceof GHError, tc.name);
        assert.equal(err.code, tc.expectedCode, tc.name);
        if (tc.checkRateLimit) tc.checkRateLimit(err.rateLimit);
        return true;
      }
    );
  }

  assert.equal(classifyGitHubError(422, "Validation Failed", {}), "http_error");
});

test("HTTP 202 commit activity performs 0 auto-retries and manual fetchCommitActivity performs 1 request", async () => {
  let activityCalls = 0;
  const router = makeStandardRouter();

  const raw = await withMockedFetch(
    (url) => {
      if (url.endsWith("/stats/commit_activity")) {
        activityCalls += 1;
        return jsonResponse(202, null);
      }
      return router(url);
    },
    () => analyzeRepo("acme", "widget")
  );

  assert.equal(activityCalls, 1);
  assert.equal(raw.commitActivityStatus, "unavailable");
  assert.equal(raw.commitActivityDetail, "computing_202");
  assert.equal(raw.availability.commitActivity, "unavailable");

  const initialAnalysis = buildAnalysis(raw, { nowMs: NOW_MS });
  assert.equal(initialAnalysis.commitActivityStatus, "unavailable");
  assert.equal(initialAnalysis.commitActivityDetail, "computing_202");
  assert.equal(initialAnalysis.scoreStatus.health, "partial");

  // Manual retry makes exactly 1 request and upgrades analysis on HTTP 200
  let retryCalls = 0;
  const retryRes = await withMockedFetch(
    (url) => {
      assert.ok(url.endsWith("/stats/commit_activity"));
      retryCalls += 1;
      return jsonResponse(200, Array.from({ length: 12 }, (_, i) => ({ week: i + 1, total: 4 })));
    },
    () => fetchCommitActivity("acme", "widget")
  );

  assert.equal(retryCalls, 1);
  assert.equal(retryRes.commitActivityStatus, "available");
  assert.equal(retryRes.commitActivityDetail, "available");
  assert.equal(retryRes.commitActivityAvailability, "available");

  const mergedRaw = {
    ...raw,
    weeklyActivity: retryRes.weeklyActivity,
    commitActivityStatus: retryRes.commitActivityStatus,
    commitActivityDetail: retryRes.commitActivityDetail,
    availability: { ...raw.availability, commitActivity: retryRes.commitActivityAvailability },
  };
  const refreshedAnalysis = buildAnalysis(mergedRaw, { nowMs: NOW_MS });
  assert.equal(refreshedAnalysis.commitActivityStatus, "available");
  assert.equal(refreshedAnalysis.commitActivityDetail, "available");
  assert.equal(refreshedAnalysis.scoreStatus.health, "measured");

  // Valid empty HTTP 200 [] keeps commitActivityStatus === "available"
  const emptyOkRaw = await withMockedFetch(
    makeStandardRouter({ activity: jsonResponse(200, []) }),
    () => analyzeRepo("acme", "widget")
  );
  const emptyOkAnalysis = buildAnalysis(emptyOkRaw, { nowMs: NOW_MS });
  assert.equal(emptyOkAnalysis.commitActivityStatus, "available");
  assert.equal(emptyOkAnalysis.commitActivityDetail, "available");
  assert.equal(emptyOkAnalysis.scoreStatus.health, "measured");
});

test("Git tree state distinguishes complete, truncated, and unavailable across API and buildAnalysis", async () => {
  const completeRaw = await withMockedFetch(makeStandardRouter(), () => analyzeRepo("acme", "widget"));
  assert.equal(completeRaw.fileTreeState, "complete");
  assert.equal(completeRaw.fileTreeTruncated, false);
  const completeAnalysis = buildAnalysis(completeRaw, { nowMs: NOW_MS });
  assert.equal(completeAnalysis.fileTreeState, "complete");
  assert.equal(completeAnalysis.codeMetrics.status.totalFiles, "complete");
  assert.equal(completeAnalysis.codeMetrics.totalFiles, 4);

  const truncatedRaw = await withMockedFetch(
    makeStandardRouter({
      tree: jsonResponse(200, {
        truncated: true,
        tree: [
          { path: "src/a.js", type: "blob" },
          { path: "src/b.js", type: "blob" },
        ],
      }),
    }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(truncatedRaw.fileTreeState, "truncated");
  assert.equal(truncatedRaw.fileTreeTruncated, true);
  const truncatedAnalysis = buildAnalysis(truncatedRaw, { nowMs: NOW_MS });
  assert.equal(truncatedAnalysis.fileTreeState, "truncated");
  assert.equal(truncatedAnalysis.fileTreeTruncated, true);
  assert.equal(truncatedAnalysis.codeMetrics.status.totalFiles, "truncated");
  assert.equal(truncatedAnalysis.codeMetrics.totalFilesTruncated, true);
  assert.equal(truncatedAnalysis.architecture.isTruncated, true);

  const unavailableRaw = await withMockedFetch(
    makeStandardRouter({ tree: jsonResponse(500, { message: "Server error" }) }),
    () => analyzeRepo("acme", "widget")
  );
  assert.equal(unavailableRaw.fileTreeState, "unavailable");
  assert.notEqual(unavailableRaw.fileTreeState, "complete");
  const unavailableAnalysis = buildAnalysis(unavailableRaw, { nowMs: NOW_MS });
  assert.equal(unavailableAnalysis.fileTreeState, "unavailable");
  assert.equal(unavailableAnalysis.codeMetrics.status.totalFiles, "unavailable");
  assert.equal(unavailableAnalysis.codeMetrics.totalFiles, null);
});

test("analyzeArchitecture and detectRepoHygiene stay strictly in parity", () => {
  const sampleTree = [
    { path: "./latest/index.js", type: "blob" },
    { path: "src\\spectrum.js", type: "blob" },
    { path: "README.test.md", type: "blob" },
    { path: "vitest.config.ts", type: "blob" },
    { path: "tests/README.md", type: "blob" },
    { path: "tests/fixtures/sample.json", type: "blob" },
    { path: ".github\\workflows\\ci.yaml", type: "blob" },
  ];

  const hygiene = detectRepoHygiene(sampleTree);
  const arch = analyzeArchitecture(sampleTree, { fileTreeState: "complete" }, NOW_MS);

  assert.equal(arch.hasTests, hygiene.hasTests);
  assert.equal(arch.hasTestConfig, hygiene.hasTestConfig);
  assert.equal(arch.hasCI, hygiene.hasCI);
  assert.equal(arch.hasDocs, hygiene.hasDocs);
  assert.equal(arch.hasDocker, hygiene.hasDocker);
  assert.equal(arch.hasTests, false);
  assert.equal(arch.hasTestConfig, true);
  assert.equal(arch.hasCI, true);
});

test("M1.8a preserves full commit SHA, accurate contributor availability, request budget, and ETag 304 handling", async () => {
  clearEtagCache();
  try {
    const fullSha = "f".repeat(40);
    let repoHits = 0;

    const raw1 = await withMockedFetch(
      (url) => {
        if (url.endsWith("/repos/acme/widget")) {
          repoHits += 1;
          return jsonResponse(200, makeBaseRepoPayload({ subscribers_count: 500 }), {
            etag: '"v1-repo"',
            "x-ratelimit-limit": "60",
            "x-ratelimit-remaining": "55",
          });
        }
        if (url.includes("/commits?")) {
          return jsonResponse(200, [{ sha: fullSha }]);
        }
        if (url.includes("/contributors")) {
          return jsonResponse(200, [
            { login: "alice", contributions: 20 },
            { login: "bob", contributions: 10 },
          ]);
        }
        return makeStandardRouter()(url);
      },
      () => analyzeRepo("acme", "widget")
    );

    assert.equal(repoHits, 1);
    assert.equal(raw1.lastCommitSha, fullSha);
    assert.equal(raw1.totalContributors, 2);
    assert.equal(raw1.availability.contributors, "available");
    assert.equal(raw1.requestBudget.used, 7);
    assert.equal(raw1.requestBudget.remaining, 1);

    // Verify 304 Not Modified reuses cached repo metadata without error
    let conditionalIfNoneMatch = null;
    const raw2 = await withMockedFetch(
      (url, init = {}) => {
        if (url.endsWith("/repos/acme/widget")) {
          conditionalIfNoneMatch = init?.headers?.["If-None-Match"] || null;
          return jsonResponse(304, null, {
            "x-ratelimit-limit": "60",
            "x-ratelimit-remaining": "55",
          });
        }
        return makeStandardRouter({
          commits: jsonResponse(200, [{ sha: fullSha }]),
          contributors: jsonResponse(204, null),
        })(url);
      },
      () => analyzeRepo("acme", "widget", { requestBudget: 7 })
    );

    assert.equal(conditionalIfNoneMatch, '"v1-repo"');
    assert.equal(raw2.repoName, "acme/widget");
    assert.equal(raw2.requestBudget.cacheHits304, 1);
    // 204 contributors must be unavailable (null), never 500 subscribers_count
    assert.equal(raw2.totalContributors, null);
    assert.equal(raw2.availability.contributors, "unavailable");

    const analysis2 = buildAnalysis(raw2, { nowMs: NOW_MS });
    assert.equal(analysis2.lastCommitSha, fullSha);
    assert.equal(analysis2.contributors, null);
    assert.equal(analysis2.contributorsStatus, "unavailable");
    assert.equal(analysis2.requestBudget.cacheHits304, 1);

    // Regression: rel="last" page=1 + reused quota-exhausted budget
    clearEtagCache();
    let fetchCount = 0;
    const page1Raw = await withMockedFetch(
      (url) => {
        fetchCount += 1;
        if (url.includes("/contributors")) {
          return jsonResponse(
            200,
            [{ login: "alice", contributions: 15 }, { login: "bob", contributions: 5 }],
            { link: '<https://api.github.com/repos/acme/widget/contributors?per_page=5&anon=1&page=1>; rel="last"' }
          );
        }
        return makeStandardRouter()(url);
      },
      () => analyzeRepo("acme", "widget")
    );
    assert.equal(page1Raw.totalContributors, 2);
    assert.equal(page1Raw.contributorCountDetail, "exact");

    const countBefore = fetchCount;
    const exhaustedQuotaBudget = createRequestBudget(8);
    exhaustedQuotaBudget.markQuotaExhausted();

    const retrySkipped = await withMockedFetch(
      (url) => {
        fetchCount += 1;
        return makeStandardRouter()(url);
      },
      () => fetchCommitActivity("acme", "widget", { budget: exhaustedQuotaBudget })
    );
    assert.equal(fetchCount, countBefore);
    assert.equal(retrySkipped.skippedByBudget, true);
    assert.equal(retrySkipped.skipReason, "rate_limit_exhausted");
    assert.equal(retrySkipped.commitActivityStatus, "unavailable");

    // M1.1 integration check: raw lockfiles fetched via SHA without consuming API budget
    clearEtagCache();
    let apiCalls = 0;
    const rawLockRes = await withMockedFetch(
      (url) => {
        if (url.startsWith("https://raw.githubusercontent.com/")) {
          if (url.endsWith(`/acme/widget/${fullSha}/package-lock.json`)) {
            return jsonResponse(200, {
              lockfileVersion: 3,
              packages: {
                "": { dependencies: { lodash: "^4.17.21" } },
                "node_modules/lodash": { version: "4.17.21" },
              },
            });
          }
          return jsonResponse(404, "Not Found");
        }
        apiCalls += 1;
        if (url.includes("/commits?")) {
          return jsonResponse(200, [{ sha: fullSha }]);
        }
        if (url.includes("/git/trees/")) {
          return jsonResponse(200, {
            truncated: false,
            tree: [
              { path: "package-lock.json", type: "blob", size: 120 },
              { path: "src/index.js", type: "blob", size: 40 },
            ],
          });
        }
        return makeStandardRouter()(url);
      },
      () => analyzeRepo("acme", "widget")
    );
    assert.equal(apiCalls, 7);
    assert.equal(rawLockRes.requestBudget.used, 7);
    assert.equal(rawLockRes.dependencyInventory.status, "parsed");
    assert.equal(rawLockRes.dependencyInventory.scannableDependencies.length, 1);
    const analysisWithLockfiles = buildAnalysis(rawLockRes, { nowMs: NOW_MS });
    assert.equal(analysisWithLockfiles.vulnerabilityScan.status, "not_scanned");
    assert.equal(analysisWithLockfiles.dependencyInventory.scannableDependencies[0].name, "lodash");

    // M1.2 end-to-end integration: OSV scan updates analysis without mutating GitHub budget or scoring v1
    clearOsvCache();
    const osvRes = await withMockedFetch(
      (url) => {
        if (url === "https://api.osv.dev/v1/querybatch") {
          return jsonResponse(200, {
            results: [{ vulns: [{ id: "GHSA-node-int-1", modified: "2026-05-01T00:00:00Z" }] }],
          });
        }
        if (url === "https://api.osv.dev/v1/vulns/GHSA-node-int-1") {
          return jsonResponse(200, {
            id: "GHSA-node-int-1",
            aliases: ["CVE-2026-0001"],
            summary: "Verified integration advisory",
            database_specific: { severity: "HIGH" },
            affected: [
              {
                package: { ecosystem: "npm", name: "lodash" },
                ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.22" }] }],
              },
            ],
          });
        }
        return makeStandardRouter()(url);
      },
      () => scanDependenciesWithOsv(rawLockRes.dependencyInventory, { nowMs: NOW_MS })
    );

    assert.equal(osvRes.vulnerabilityScan.status, "completed");
    assert.equal(osvRes.vulnerabilities.length, 1);
    const analysisWithOsv = buildAnalysis(
      {
        ...rawLockRes,
        vulnerabilities: osvRes.vulnerabilities,
        vulnerabilityScan: osvRes.vulnerabilityScan,
      },
      { nowMs: NOW_MS }
    );
    assert.equal(analysisWithOsv.vulnerabilityScan.status, "completed");
    assert.equal(analysisWithOsv.vulnerabilities[0].cveIds[0], "CVE-2026-0001");
    assert.equal(analysisWithOsv.scoringVersion, "v2.0");
    assert.equal(typeof analysisWithOsv.securityScore, "number");
    assert.ok(analysisWithOsv.securityScore < 100);
    assert.equal(analysisWithOsv.scoreStatus.security, "partial");
    assert.equal(analysisWithOsv.requestBudget.used, 7);
    assert.equal(analysisWithOsv.lastCommitSha, fullSha);

    // M1.3 integration: initial concentration + on-demand maintenance details (budget <= 5) + deterministic buildAnalysis
    assert.equal(analysisWithOsv.maintenanceMetrics.status, "initial");
    assert.equal(analysisWithOsv.maintenanceMetrics.contributorConcentration.lifetime.status, "available");
    assert.equal(analysisWithOsv.maintenanceMetrics.issueFirstResponseLatency.status, "unavailable");
    assert.equal(
      analysisWithOsv.maintenanceMetrics.issueFirstResponseLatency.reason,
      "requires_per_item_comment_fetches"
    );

    let maintCalls = 0;
    const maintDetails = await withMockedFetch(
      (url) => {
        maintCalls += 1;
        if (url.includes("/pulls?")) {
          return jsonResponse(200, [
            { created_at: "2026-05-01T00:00:00Z", merged_at: "2026-05-01T04:00:00Z" },
            { created_at: "2026-05-02T00:00:00Z", merged_at: null },
          ]);
        }
        if (url.includes("/issues?") && url.includes("state=closed")) {
          return jsonResponse(200, [
            { created_at: "2026-05-01T00:00:00Z", closed_at: "2026-05-01T06:00:00Z" },
          ]);
        }
        if (url.includes("/issues?") && url.includes("state=open")) {
          return jsonResponse(200, [
            { id: 1, updated_at: "2026-01-01T00:00:00Z" },
            { id: 2, updated_at: "2026-05-10T00:00:00Z" },
          ]);
        }
        if (url.includes("/releases?")) {
          return jsonResponse(200, [
            { tag_name: "v1.0.0", draft: false, published_at: "2026-05-01T00:00:00Z" },
          ]);
        }
        if (url.includes("/community/profile")) {
          return jsonResponse(200, { health_percentage: 92, files: { readme: {}, license: {} } });
        }
        return jsonResponse(404, { message: "Not Found" });
      },
      () =>
        fetchMaintenanceDetails("acme", "widget", {
          nowMs: NOW_MS,
          openIssues: 2,
          openIssuesAvailable: true,
        })
    );

    assert.equal(maintCalls, 5);
    assert.equal(maintDetails.detailsStatus, "completed");
    const analysisWithMaint = buildAnalysis(
      { ...rawLockRes, maintenanceDetails: maintDetails },
      { nowMs: NOW_MS }
    );
    assert.equal(analysisWithMaint.maintenanceMetrics.status, "partial");
    assert.equal(analysisWithMaint.maintenanceMetrics.pullRequestMetrics.mergeRatePct, 50);
    assert.equal(analysisWithMaint.maintenanceMetrics.staleIssueRatio.sampleSize, 2);
    assert.equal(analysisWithMaint.maintenanceMetrics.staleIssueRatio.isLimitedEvidence, true);
    assert.equal(analysisWithMaint.maintenanceMetrics.communityProfile.healthPercentage, 92);
    assert.equal(analysisWithMaint.scoringVersion, "v2.0");
    assert.equal(analysisWithMaint.scoreDetails.health.eligibleMaxWeight, 100);

    // M1.4 & M1.5 integration: OpenSSF Scorecard + OSV combine into full v2.0 Security Score
    clearScorecardCache();
    const scRes = await withMockedFetch(
      (url) => {
        if (url === "https://api.securityscorecards.dev/projects/github.com/acme/widget") {
          return jsonResponse(200, {
            date: "2026-12-21",
            repo: { name: "github.com/acme/widget", commit: fullSha },
            scorecard: { version: "v5.1.0" },
            score: 8.1,
            checks: [
              { name: "Maintained", score: 9, reason: "Active maintenance" },
              { name: "Branch-Protection", score: -1, reason: "Token lacks permission" },
            ],
          });
        }
        return makeStandardRouter()(url);
      },
      () => fetchOpenSSFScorecard("acme", "widget", { nowMs: NOW_MS })
    );
    assert.equal(scRes.status, "partial");
    assert.equal(scRes.score, 8.1);
    const analysisWithScorecard = buildAnalysis(
      {
        ...rawLockRes,
        vulnerabilities: osvRes.vulnerabilities,
        vulnerabilityScan: osvRes.vulnerabilityScan,
        maintenanceDetails: maintDetails,
        scorecard: scRes,
      },
      { nowMs: NOW_MS }
    );
    assert.equal(analysisWithScorecard.scorecard.status, "partial");
    assert.equal(analysisWithScorecard.scorecard.inconclusiveChecks, 1);
    assert.equal(analysisWithScorecard.scoringVersion, "v2.0");
    assert.equal(typeof analysisWithScorecard.securityScore, "number");
    assert.equal(analysisWithScorecard.scoreDetails.security.availableWeight, 100);
    assert.equal(analysisWithScorecard.maintenanceMetrics.communityProfile.healthPercentage, 92);
    clearScorecardCache();
    clearOsvCache();
  } finally {
    clearEtagCache();
  }
});
