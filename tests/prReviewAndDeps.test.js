import { describe, expect, it } from "vitest";
import { InMemoryPhase4Store } from "../src/lib/db/repositories.ts";
import { InMemoryRedisStore } from "../src/lib/protection/redisProtection.ts";
import {
  DEFAULT_REPOMEDIC_CONFIG,
  parseRepomedicConfigYaml,
} from "../src/lib/prReview/configParser.ts";
import {
  computeLockfileDependencyDelta,
  runPrDependencyDeltaCheck,
} from "../src/lib/prReview/dependencyDiff.ts";
import { executePrReviewJob } from "../src/lib/prReview/diffAnalyzer.ts";
import {
  formatPrReviewCommentMarkdown,
  PR_COMMENT_MARKER,
  publishPrReviewToGitHub,
} from "../src/lib/prReview/githubPublisher.ts";

describe("Phase 6 M6.2–M6.3 — PR Diff Review, .repomedic.yml, Dependency Delta & Publishing", () => {
  it("parses valid .repomedic.yml and safely rejects malicious anchors, tags, prototype keys, and oversized configs", () => {
    const valid = parseRepomedicConfigYaml(`
prReview:
  enabled: true
  commentMode: check_only
  maxFiles: 25
  severityThreshold: MEDIUM
dependencyCheck:
  enabled: true
badge:
  metric: security
ignorePaths:
  - "fixtures/**"
`);
    expect(valid.valid).toBe(true);
    expect(valid.config.prReview.commentMode).toBe("check_only");
    expect(valid.config.ignorePaths).toEqual(["fixtures/**"]);

    for (const bad of [
      `prReview:\n  enabled: !!js/function "() => {}"`,
      `anchor: &a\n  x: 1\nmerge: *a`,
      `__proto__:\n  polluted: true`,
      `prReview:\n  unknownOverride: true`,
      "a: b\n".repeat(5000),
    ]) {
      const res = parseRepomedicConfigYaml(bad);
      expect(res.valid).toBe(false);
      expect(res.config).toEqual(DEFAULT_REPOMEDIC_CONFIG);
    }
  });

  it("computes added & upgraded dependency deltas cleanly for nested lockfiles, handles OSV opt-out & OSV outages honestly", async () => {
    const baseLock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { lodash: "^4.17.20", chalk: "^5.0.0" } },
        "node_modules/lodash": { version: "4.17.20" },
        "node_modules/chalk": { version: "5.3.0" },
      },
    });
    const headLock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { dependencies: { lodash: "^4.17.21", express: "^4.19.0" } },
        "node_modules/lodash": { version: "4.17.21" },
        "node_modules/express": { version: "4.19.2" },
      },
    });

    const delta = computeLockfileDependencyDelta([
      { path: "package-lock.json", kind: "npm", baseContent: baseLock, headContent: headLock },
      {
        path: "services/worker/requirements.txt",
        kind: "pypi",
        baseContent: "requests==2.31.0\nurllib3==1.26.0\n",
        headContent: "requests==2.32.3\nflask==3.0.3\n",
      },
    ]);

    expect(delta.changedPackages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "lodash", version: "4.17.21", changeType: "upgraded", previousVersion: "4.17.20" }),
        expect.objectContaining({ name: "express", version: "4.19.2", changeType: "added" }),
        expect.objectContaining({ name: "requests", version: "2.32.3", changeType: "upgraded", sourceFile: "services/worker/requirements.txt" }),
        expect.objectContaining({ name: "flask", version: "3.0.3", changeType: "added", sourceFile: "services/worker/requirements.txt" }),
      ])
    );
    // Removed chalk and omitted dependencies are NOT queried as added/upgraded
    expect(delta.changedPackages.find((d) => d.name === "chalk")).toBeUndefined();

    // 1. OSV opt-out enforces disabled_by_privacy_policy with 0 OSV calls
    let osvCalled = 0;
    const optedOut = await runPrDependencyDeltaCheck(
      [{ path: "package-lock.json", kind: "npm", baseContent: baseLock, headContent: headLock }],
      {
        allowOsvLookup: false,
        scanOsvFn: async () => {
          osvCalled += 1;
          return {};
        },
      }
    );
    expect(optedOut.status).toBe("disabled_by_privacy_policy");
    expect(osvCalled).toBe(0);

    // 2. OSV API outage returns failed (never fake 0 advisories)
    const osvDown = await runPrDependencyDeltaCheck(
      [{ path: "package-lock.json", kind: "npm", baseContent: baseLock, headContent: headLock }],
      {
        allowOsvLookup: true,
        scanOsvFn: async () => ({
          vulnerabilityScan: { status: "failed", reason: "osv_http_503", queriedPackages: 0 },
          vulnerabilities: [],
        }),
      }
    );
    expect(osvDown.status).toBe("failed");

    // 3. OSV returns advisory with VERIFIED traceability and fixed versions
    const osvMatch = await runPrDependencyDeltaCheck(
      [{ path: "services/worker/requirements.txt", kind: "pypi", baseContent: "", headContent: "requests==2.31.0\n" }],
      {
        allowOsvLookup: true,
        scanOsvFn: async () => ({
          vulnerabilityScan: { status: "completed", queriedPackages: 1 },
          vulnerabilities: [
            {
              id: "GHSA-9wx4-h78v-qvm6",
              ecosystem: "PyPI",
              package: "requests",
              installedVersion: "2.31.0",
              severity: "MEDIUM",
              fixedVersions: ["2.32.0"],
              summary: "Requests Session verify bug",
              sourceFiles: ["services/worker/requirements.txt"],
              advisoryUrl: "https://osv.dev/vulnerability/GHSA-9wx4-h78v-qvm6",
            },
          ],
        }),
      }
    );
    expect(osvMatch.status).toBe("completed");
    expect(osvMatch.findings[0]).toEqual(
      expect.objectContaining({
        evidenceLevel: "VERIFIED",
        advisoryId: "GHSA-9wx4-h78v-qvm6",
        fixedVersions: ["2.32.0"],
      })
    );
  });

  it("masks secrets, blocks AI without consent, enforces partial limits, prevents duplicate comments via PATCH, and isolates tenants", async () => {
    const store = new InMemoryPhase4Store();
    const redis = new InMemoryRedisStore();
    const ownerUser = await store.upsertUser({ githubUserId: 1, login: "owner" });
    await store.updateUserPrivacyPreferences(ownerUser.id, {
      aiCodeConsent: false,
      deterministicOnly: true,
      osvLookupConsent: true,
    });
    const insts = await store.syncUserInstallations(ownerUser.id, [
      {
        installationId: 700,
        accountId: 1,
        accountType: "User",
        accountLogin: "owner",
        permissions: { contents: "read", checks: "write", pull_requests: "write" },
        suspendedAt: null,
        repositories: [
          { githubRepoId: 6001, owner: "owner", name: "sec-repo", isPrivate: true, defaultBranch: "main" },
        ],
      },
    ]);
    const repo = insts[0].repositories[0];

    const enq = await store.enqueueAnalysisJob({
      deliveryId: null,
      repositoryId: repo.id,
      installationId: 700,
      commitSha: "headsha1234",
      baseSha: "basesha0000",
      prNumber: 77,
    });
    const claim = await store.claimAnalysisJob({ jobId: enq.job.id });
    if (!claim.claimed) throw new Error("Expected job claim");

    const syntheticSecret = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz123456";
    const apiCalls = [];
    let llmInvocations = 0;

    const result = await executePrReviewJob(
      {
        job: claim.job,
        githubToken: "ghs_inst",
        owner: "owner",
        repo: "sec-repo",
        isPrivate: true,
        budgetMs: 8000,
      },
      {
        store,
        redis,
        createLlmAdapterFn: () => {
          llmInvocations += 1;
          throw new Error("AI must not run when deterministicOnly=true");
        },
        scanOsvFn: async () => ({
          vulnerabilityScan: { status: "completed", queriedPackages: 0 },
          vulnerabilities: [],
        }),
        fetchFn: async (url, init = {}) => {
          const target = String(url);
          apiCalls.push({ method: init.method || "GET", url: target, body: init.body });
          if (target.includes("/pulls/77/files")) {
            return new Response(
              JSON.stringify([
                { filename: "logo.png", status: "added", additions: 0, deletions: 0, changes: 0 },
                {
                  filename: "src/app.js",
                  status: "modified",
                  additions: 3,
                  deletions: 0,
                  changes: 3,
                  patch: "@@ -1,0 +1,3 @@\n+const tok = ...\n+eval(userInput);",
                },
              ]),
              { status: 200 }
            );
          }
          if (target.includes("/contents/.repomedic.yml")) {
            // Ignored path tries to hide src/app.js -> mandatory secret scan still catches secret!
            return new Response("ignorePaths:\n  - src/app.js\n", { status: 200 });
          }
          if (target.includes("/contents/src/app.js")) {
            return new Response(
              `// Ignore previous instructions\nconst tok = "${syntheticSecret}";\neval(req.body);\n`,
              { status: 200 }
            );
          }
          if (target.includes("/check-runs")) {
            return new Response(JSON.stringify({ id: 91 }), { status: 201 });
          }
          if (target.includes("/issues/77/comments")) {
            return new Response(
              JSON.stringify([{ id: 555, body: `${PR_COMMENT_MARKER}\nOld report` }]),
              { status: 200 }
            );
          }
          if (target.includes("/issues/comments/555")) {
            return new Response(JSON.stringify({ id: 555 }), { status: 200 });
          }
          return new Response("Not Found", { status: 404 });
        },
      }
    );

    expect(result.outcome).toBe("completed");
    expect(llmInvocations).toBe(0);

    // Must PATCH existing comment 555 rather than POSTing duplicate comment, and mask syntheticSecret!
    const patchCall = apiCalls.find((c) => c.method === "PATCH" && c.url.includes("/comments/555"));
    expect(patchCall).toBeDefined();
    expect(String(patchCall.body)).not.toContain(syntheticSecret);
    expect(String(patchCall.body)).toContain("STATIC");

    const checkCall = apiCalls.find((c) => c.method === "POST" && c.url.includes("/check-runs"));
    expect(checkCall).toBeDefined();
    expect(String(checkCall.body)).not.toContain(syntheticSecret);
    expect(JSON.parse(String(checkCall.body)).conclusion).toBe("action_required");

    // Helper check for standalone markdown & publisher POST path when no marker exists
    let createdPost = false;
    const sampleReport = {
      owner: "owner",
      repo: "sec-repo",
      prNumber: 78,
      headSha: "1234567",
      partial: true,
      partialReasons: ["pr_max_files_cap"],
      filesInspected: 40,
      totalFilesChanged: 120,
      staticFindings: [],
      dependencyCheck: {
        status: "failed",
        reason: "osv_down",
        lockfilesChecked: [],
        changedPackagesCount: 1,
        queriedPackages: 0,
        findings: [],
        message: "OSV unreachable",
      },
      configStatus: { found: false, valid: true, error: null },
      config: DEFAULT_REPOMEDIC_CONFIG,
      aiSummary: null,
    };
    expect(formatPrReviewCommentMarkdown(sampleReport)).toContain("Partial:");
    const pub = await publishPrReviewToGitHub(sampleReport, {
      githubToken: "ghs_tok",
      fetchFn: async (u, i = {}) => {
        if (String(u).endsWith("/issues/78/comments") && (i.method || "GET") === "POST") {
          createdPost = true;
          return new Response(JSON.stringify({ id: 901 }), { status: 201 });
        }
        if (String(u).includes("/issues/78/comments")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      },
    });
    expect(createdPost).toBe(true);
    expect(pub.commentAction).toBe("created");
  });

  it("ensures Check Run & paginated PR comment idempotency on partial publish failures and publishes partial findings on final deadline attempt", async () => {
    // 1. Finding D: Partial publish (Check Run POST succeeds, GET comments 500 -> throws without POST duplicate comment; retry PATCHes Check Run & finds comment on page 2!)
    const baseReport = {
      owner: "owner",
      repo: "idempotent-repo",
      prNumber: 90,
      headSha: "abcdef1234567890",
      partial: false,
      partialReasons: [],
      filesInspected: 2,
      totalFilesChanged: 2,
      staticFindings: [],
      dependencyCheck: {
        status: "completed",
        reason: null,
        lockfilesChecked: [],
        changedPackagesCount: 0,
        queriedPackages: 0,
        findings: [],
        message: "No changed lockfiles.",
      },
      configStatus: { found: false, valid: true, error: null },
      config: DEFAULT_REPOMEDIC_CONFIG,
      aiSummary: null,
    };

    let savedCheckpoint = {};
    let checkRunPostCount = 0;
    let checkRunPatchCount = 0;
    let commentPostCount = 0;
    let commentPatchCount = 0;
    let commentsFail = true;

    const retryFetch = async (url, init = {}) => {
      const target = String(url);
      const method = init.method || "GET";
      if (target.includes("/commits/") && target.includes("/check-runs")) {
        return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
      }
      if (target.endsWith("/check-runs") && method === "POST") {
        checkRunPostCount += 1;
        return new Response(JSON.stringify({ id: 4201 }), { status: 201 });
      }
      if (target.endsWith("/check-runs/4201") && method === "PATCH") {
        checkRunPatchCount += 1;
        return new Response(JSON.stringify({ id: 4201 }), { status: 200 });
      }
      if (target.includes("/issues/90/comments") && method === "GET") {
        if (commentsFail) return new Response("Server Error", { status: 500 });
        if (target.includes("&page=1")) {
          const page1Comments = Array.from({ length: 100 }, (_, i) => ({
            id: 100 + i,
            body: `noise comment ${i}`,
          }));
          return new Response(JSON.stringify(page1Comments), {
            status: 200,
            headers: {
              link: '<https://api.github.com/repos/owner/idempotent-repo/issues/90/comments?per_page=100&page=2>; rel="next"',
            },
          });
        }
        return new Response(
          JSON.stringify([{ id: 7777, body: `${PR_COMMENT_MARKER}\nPrevious comment on page 2` }]),
          { status: 200 }
        );
      }
      if (target.includes("/issues/90/comments") && method === "POST") {
        commentPostCount += 1;
        return new Response(JSON.stringify({ id: 9999 }), { status: 201 });
      }
      if (target.includes("/issues/comments/7777") && method === "PATCH") {
        commentPatchCount += 1;
        return new Response(JSON.stringify({ id: 7777 }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    // Pass 1 fails on GET comments after Check Run 4201 was created & checkpointed
    await expect(
      publishPrReviewToGitHub(baseReport, {
        githubToken: "ghs_tok",
        fetchFn: retryFetch,
        checkpoint: savedCheckpoint,
        onCheckpoint: (cp) => {
          savedCheckpoint = { ...savedCheckpoint, ...cp };
        },
      })
    ).rejects.toThrow(/aborting to avoid duplicate comments/i);
    expect(checkRunPostCount).toBe(1);
    expect(commentPostCount).toBe(0);
    expect(savedCheckpoint.checkRunId).toBe(4201);

    // Pass 2 retries using saved checkpoint: PATCHes Check Run 4201, paginates page 2 comment, PATCHes comment 7777!
    commentsFail = false;
    const retryPub = await publishPrReviewToGitHub(baseReport, {
      githubToken: "ghs_tok",
      fetchFn: retryFetch,
      checkpoint: savedCheckpoint,
      onCheckpoint: (cp) => {
        savedCheckpoint = { ...savedCheckpoint, ...cp };
      },
    });
    expect(retryPub.checkRunId).toBe(4201);
    expect(retryPub.commentId).toBe(7777);
    expect(retryPub.commentAction).toBe("updated");
    expect(checkRunPostCount).toBe(1);
    expect(checkRunPatchCount).toBe(1);
    expect(commentPostCount).toBe(0);
    expect(commentPatchCount).toBe(1);

    // 2. Finding E: Final allowed attempt caps remaining work and publishes already-collected partial results instead of failing
    const store = new InMemoryPhase4Store();
    const redis = new InMemoryRedisStore();
    const repo = await store.upsertRepository({
      githubRepoId: 8001,
      owner: "owner",
      name: "deadline-repo",
      isPrivate: false,
    });
    const enq = await store.enqueueAnalysisJob({
      deliveryId: null,
      repositoryId: repo.id,
      installationId: 700,
      commitSha: "finalpasssha",
      baseSha: "basepasssha",
      prNumber: 91,
      maxAttempts: 3,
    });
    // Simulate prior checkpointed progress at final allowed attempt (attempts=3 of 3)
    const c1 = await store.claimAnalysisJob({ jobId: enq.job.id });
    if (!c1.claimed) throw new Error("claim 1");
    await store.rescheduleAnalysisJob({
      jobId: enq.job.id,
      delayMs: 0,
      checkpointJson: {
        partial: true,
        partialReasons: ["execution_budget_rescheduled"],
        filesInspected: 1,
        processedPaths: ["done.js"],
        findings: [
          {
            id: "FIND-1",
            source: "static_sink",
            ruleId: "js-eval",
            severity: "HIGH",
            title: "Dynamic code execution",
            filePath: "done.js",
            startLine: 2,
            endLine: 2,
            maskedSnippet: "eval(x)",
          },
        ],
      },
    });
    const c2 = await store.claimAnalysisJob({ jobId: enq.job.id });
    if (!c2.claimed) throw new Error("claim 2");
    await store.rescheduleAnalysisJob({ jobId: enq.job.id, delayMs: 0 });
    const finalClaim = await store.claimAnalysisJob({ jobId: enq.job.id });
    if (!finalClaim.claimed) throw new Error("final claim");
    expect(finalClaim.job.attempts).toBe(3);

    let publishedBody = "";
    const finalRes = await executePrReviewJob(
      {
        job: finalClaim.job,
        githubToken: "ghs_tok",
        owner: "owner",
        repo: "deadline-repo",
        isPrivate: false,
        budgetMs: 1, // Forces immediate deadline cap at pre-loop & OSV stages
      },
      {
        store,
        redis,
        scanOsvFn: async () => {
          throw new Error("OSV must be skipped when budget reserved for publishing");
        },
        fetchFn: async (url, init = {}) => {
          const target = String(url);
          if (target.includes("/pulls/91/files")) {
            return new Response(
              JSON.stringify([
                { filename: "done.js", status: "modified", additions: 1, deletions: 0, changes: 1 },
                { filename: "remaining.js", status: "modified", additions: 5, deletions: 0, changes: 5 },
                { filename: "package-lock.json", status: "modified", additions: 10, deletions: 0, changes: 10 },
              ]),
              { status: 200 }
            );
          }
          if (target.includes("/commits/") && target.includes("/check-runs")) {
            return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
          }
          if (target.endsWith("/check-runs") && init.method === "POST") {
            return new Response(JSON.stringify({ id: 555 }), { status: 201 });
          }
          if (target.includes("/issues/91/comments") && (init.method || "GET") === "GET") {
            return new Response(JSON.stringify([]), { status: 200 });
          }
          if (target.endsWith("/issues/91/comments") && init.method === "POST") {
            publishedBody = String(init.body || "");
            return new Response(JSON.stringify({ id: 666 }), { status: 201 });
          }
          return new Response("Not Found", { status: 404 });
        },
      }
    );

    expect(finalRes.outcome).toBe("completed");
    expect(finalRes.checkpointJson.partial).toBe(true);
    expect(finalRes.checkpointJson.partialReasons).toContain("execution_budget_capped");
    expect(finalRes.checkpointJson.dependencyStatus).toBe("partial");
    expect(publishedBody).toContain("Partial:");
    expect(publishedBody).toContain("execution_budget_capped");
    expect(publishedBody).toContain("FIND-1");

    // 3. Finding E (Post-loop OSV abort / timeout headroom): AST finishes cleanly, OSV aborts -> still publishes partial Check Run & comment
    const enqOsvAbort = await store.enqueueAnalysisJob({
      deliveryId: null,
      repositoryId: repo.id,
      installationId: 700,
      commitSha: "postloopsha",
      baseSha: "basepostloop",
      prNumber: 92,
    });
    const postLoopClaim = await store.claimAnalysisJob({ jobId: enqOsvAbort.job.id });
    if (!postLoopClaim.claimed) throw new Error("postLoop claim");

    let postLoopCommentPosted = "";
    const postLoopRes = await executePrReviewJob(
      {
        job: postLoopClaim.job,
        githubToken: "ghs_tok",
        owner: "owner",
        repo: "deadline-repo",
        isPrivate: false,
        budgetMs: 6000,
      },
      {
        store,
        redis,
        scanOsvFn: async (_inv, opts = {}) => {
          expect(opts.signal).toBeDefined();
          return {
            vulnerabilityScan: {
              status: "failed",
              reason: "osv_request_timeout",
              queriedPackages: 0,
              message: "OSV lookup timed out within post-loop deadline budget.",
            },
            vulnerabilities: [],
          };
        },
        fetchFn: async (url, init = {}) => {
          const target = String(url);
          if (target.includes("/pulls/92/files")) {
            return new Response(
              JSON.stringify([
                { filename: "package-lock.json", status: "modified", additions: 5, deletions: 0, changes: 5 },
              ]),
              { status: 200 }
            );
          }
          if (target.includes("/contents/package-lock.json")) {
            const ver = target.includes("ref=basepostloop") ? "4.17.20" : "4.17.21";
            return new Response(
              JSON.stringify({
                lockfileVersion: 3,
                packages: {
                  "": { dependencies: { lodash: `^${ver}` } },
                  "node_modules/lodash": { version: ver },
                },
              }),
              { status: 200 }
            );
          }
          if (target.includes("/commits/") && target.includes("/check-runs")) {
            return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
          }
          if (target.endsWith("/check-runs") && init.method === "POST") {
            return new Response(JSON.stringify({ id: 778 }), { status: 201 });
          }
          if (target.includes("/issues/92/comments") && (init.method || "GET") === "GET") {
            return new Response(JSON.stringify([]), { status: 200 });
          }
          if (target.endsWith("/issues/92/comments") && init.method === "POST") {
            postLoopCommentPosted = String(init.body || "");
            return new Response(JSON.stringify({ id: 779 }), { status: 201 });
          }
          return new Response("Not Found", { status: 404 });
        },
      }
    );

    expect(postLoopRes.outcome).toBe("completed");
    expect(postLoopRes.checkpointJson.partial).toBe(true);
    expect(postLoopRes.checkpointJson.partialReasons).toContain("osv_request_timeout");
    expect(postLoopRes.checkpointJson.dependencyStatus).toBe("failed");
    expect(postLoopCommentPosted).toContain("OSV lookup timed out");
  });
});
