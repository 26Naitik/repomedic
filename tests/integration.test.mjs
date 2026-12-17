import test from "node:test";
import assert from "node:assert/strict";
import { analyzeRepo } from "../src/services/githubApi.js";
import { buildAnalysis } from "../src/services/repoInsights.js";

const NOW_MS = Date.UTC(2026, 11, 17, 12, 0, 0);
const daysAgoIso = (days) => new Date(NOW_MS - days * 86400000).toISOString();

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `HTTP ${status}`,
    async json() {
      if (status === 204) {
        throw new SyntaxError("Unexpected end of JSON input");
      }
      return body;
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
  globalThis.fetch = async (url) => handler(String(url));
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

test("buildAnalysis integrates Scoring v1 deterministically with injected nowMs and Export JSON compatibility", async () => {
  const raw = await withMockedFetch(makeStandardRouter(), () => analyzeRepo("acme", "widget"));
  const a = buildAnalysis(raw, { nowMs: NOW_MS });
  const b = buildAnalysis(raw, { nowMs: NOW_MS });

  assert.deepEqual(a, b);
  assert.equal(a.scoringVersion, "v1.0");
  assert.equal(a.analyzedAt, new Date(NOW_MS).toISOString());
  assert.equal(a.healthScore, 95);
  assert.equal(a.riskScore, 0);
  assert.equal(a.riskLevel, "Low Risk");
  assert.equal(a.maintainabilityScore, null);
  assert.equal(a.securityScore, null);
  assert.equal(a.performanceScore, null);
  assert.equal(a.scoreStatus.health, "measured");
  assert.equal(a.scoreStatus.risk, "measured");
  assert.equal(a.scoreDetails.health.factors.length, 6);
  assert.equal(a.scoreDetails.risk.factors.length, 6);
  assert.equal(a.vulnerabilityScan.status, "not_scanned");
  assert.deepEqual(a.vulnerabilities, []);

  // Verify default options call without nowMs works cleanly
  const defaultCall = buildAnalysis(raw);
  assert.equal(defaultCall.scoringVersion, "v1.0");
  assert.equal(typeof defaultCall.healthScore, "number");

  // Verify Export JSON shape (stripping _raw)
  const exported = { ...a };
  delete exported._raw;
  const serialized = JSON.stringify(exported);
  assert.equal(/CVE-2024|CVE-2023/.test(serialized), false);
  assert.ok(serialized.includes('"scoringVersion":"v1.0"'));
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
  assert.equal(partial.scoreStatus.health, "partial");
  assert.ok(partial.scoreDetails.health.missingSignals.includes("commit_activity"));
  assert.ok(partial.scoreDetails.health.missingSignals.includes("readme"));
  assert.equal(partial.commitActivityStatus, "unavailable");
  assert.equal(partial.scoreStatus.risk, "measured");
  assert.equal(partial.riskLevel, "High Risk");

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
  assert.equal(emptyAnalysis.riskScore, 58);
  assert.equal(emptyAnalysis.scoreStatus.risk, "partial");
  assert.equal(emptyAnalysis.riskLevel, "High Risk (Partial)");
});
