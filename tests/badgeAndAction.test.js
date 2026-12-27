import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createBadgeHandler } from "../api/badge.ts";
import { runLocalActionCheck } from "../scripts/repomedicActionRunner.mjs";
import { buildPublicBadgeCacheKey } from "../src/lib/badges/svgBadge.ts";
import { InMemoryPhase4Store } from "../src/lib/db/repositories.ts";
import { InMemoryRedisStore } from "../src/lib/protection/redisProtection.ts";

function makeBadgeReqRes(url) {
  const req = new EventEmitter();
  req.method = "GET";
  req.url = url;
  req.headers = {};
  const res = {
    statusCode: 200,
    headers: {},
    bodyText: "",
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(txt) {
      this.bodyText = txt || "";
    },
  };
  return { req, res };
}

describe("Phase 6 M6.4 SVG Badges & M6.6 Reusable GitHub Action", () => {
  it("renders deterministic SVG badges, caches public repos, handles partial/unmeasured states, and hides private/unknown repos identically", async () => {
    const store = new InMemoryPhase4Store();
    const redis = new InMemoryRedisStore();
    const handler = createBadgeHandler({ store, redis });

    // 1. Unknown repository -> neutral Unavailable SVG & no-store
    const unk = makeBadgeReqRes("/api/badge?owner=nobody&repo=missing.svg");
    await handler(unk.req, unk.res);
    expect(unk.res.statusCode).toBe(200);
    expect(unk.res.headers["cache-control"]).toContain("no-store");
    expect(unk.res.bodyText).toContain("Unavailable");

    // 2. Private repository with finalized score -> IDENTICAL neutral non-disclosing SVG & zero secret/score leak!
    const privRepo = await store.upsertRepository({
      githubRepoId: 2001,
      owner: "secret-org",
      name: "vault",
      isPrivate: true,
    });
    const privRun = await store.acquireOrReuseAnalysisRun({
      repositoryId: privRepo.id,
      commitSha: "aaaa1111",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      isPrivate: true,
      triggeredByUserId: "user-1",
    });
    await store.finalizeAnalysisRun({
      runId: privRun.run.id,
      status: "completed",
      healthScore: 95,
      riskScore: 5,
      securityScore: 99,
      metricsJson: {},
      partialReasons: [],
      symbols: [],
      findingsList: [],
    });

    const privBadge = makeBadgeReqRes("/api/badge?owner=secret-org&repo=vault.svg");
    await handler(privBadge.req, privBadge.res);
    expect(privBadge.res.statusCode).toBe(200);
    expect(privBadge.res.headers["cache-control"]).toContain("no-store");
    expect(privBadge.res.bodyText).toBe(unk.res.bodyText);
    expect(privBadge.res.bodyText).not.toContain("95");
    expect(await redis.get(buildPublicBadgeCacheKey("secret-org", "vault", "health"))).toBeNull();

    // 3. Public finalized partial repo -> cached 1h SVG showing explicit `(partial)` + unmeasured risk
    const pubRepo = await store.upsertRepository({
      githubRepoId: 3001,
      owner: "oss-org",
      name: "widget",
      isPrivate: false,
    });
    const pubRun = await store.acquireOrReuseAnalysisRun({
      repositoryId: pubRepo.id,
      commitSha: "bbbb2222",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      isPrivate: false,
    });
    await store.finalizeAnalysisRun({
      runId: pubRun.run.id,
      status: "partial",
      healthScore: 76,
      riskScore: null,
      securityScore: 88,
      metricsJson: {},
      partialReasons: ["truncated_file_tree"],
      symbols: [],
      findingsList: [],
    });

    const pubHealth = makeBadgeReqRes("/api/badge?owner=oss-org&repo=widget.svg");
    await handler(pubHealth.req, pubHealth.res);
    expect(pubHealth.res.statusCode).toBe(200);
    expect(pubHealth.res.headers["cache-control"]).toContain("max-age=3600");
    expect(pubHealth.res.bodyText).toContain("76/100 (partial)");
    expect(await redis.get(buildPublicBadgeCacheKey("oss-org", "widget", "health"))).toContain("76/100");

    const pubUnmeasuredRisk = makeBadgeReqRes("/api/badge?owner=oss-org&repo=widget.svg&metric=risk");
    await handler(pubUnmeasuredRisk.req, pubUnmeasuredRisk.res);
    expect(pubUnmeasuredRisk.res.bodyText).toContain("Unmeasured");
    expect(pubUnmeasuredRisk.res.bodyText).not.toContain("0/100");

    // 4. Flipping repository private invalidates previously cached badge immediately
    await store.upsertRepository({
      githubRepoId: 3001,
      owner: "oss-org",
      name: "widget",
      isPrivate: true,
    });
    const afterFlip = makeBadgeReqRes("/api/badge?owner=oss-org&repo=widget.svg");
    await handler(afterFlip.req, afterFlip.res);
    expect(afterFlip.res.bodyText).toContain("Unavailable");
    expect(await redis.get(buildPublicBadgeCacheKey("oss-org", "widget", "health"))).toBeNull();
  });

  it("executes reusable GitHub Action runner locally on workspace fixtures with zero source upload and masked annotations", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repomedic-action-test-"));
    const syntheticGhToken = "ghp_" + "ActionSecretToken9999999999999999";
    const remoteUploads = [];

    try {
      fs.writeFileSync(
        path.join(tmpDir, "config.js"),
        `const key = "${syntheticGhToken}";\nexport default key;\n`
      );
      fs.writeFileSync(
        path.join(tmpDir, "requirements.txt"),
        `requests==2.31.0\n`
      );

      const actionRes = await runLocalActionCheck({
        workspaceDir: tmpDir,
        silent: true,
        env: {
          GITHUB_REPOSITORY: "acme/ci-repo",
          GITHUB_SHA: "abcdef123456",
          REPOMEDIC_PR_NUMBER: "19",
          REPOMEDIC_FAIL_ON_SEVERITY: "HIGH",
        },
        githubToken: "ghs_ci_runner_token",
        scanOsvFn: async () => ({
          vulnerabilityScan: { status: "completed", queriedPackages: 1 },
          vulnerabilities: [
            {
              id: "GHSA-ci-test-1",
              ecosystem: "PyPI",
              package: "requests",
              installedVersion: "2.31.0",
              severity: "HIGH",
              fixedVersions: ["2.32.0"],
              summary: "Advisory in test fixture",
              sourceFiles: ["requirements.txt"],
              advisoryUrl: "https://osv.dev/vulnerability/GHSA-ci-test-1",
            },
          ],
        }),
        fetchFn: async (url, init = {}) => {
          const target = String(url);
          if (!target.startsWith("https://api.github.com/")) {
            remoteUploads.push(target);
          }
          if (target.includes("/issues/19/comments")) {
            return new Response(JSON.stringify((init.method || "GET") === "POST" ? { id: 1 } : []), {
              status: (init.method || "GET") === "POST" ? 201 : 200,
            });
          }
          return new Response("Not Found", { status: 404 });
        },
      });

      expect(actionRes.uploadedSourceToRemoteServer).toBe(false);
      expect(remoteUploads).toHaveLength(0);
      expect(actionRes.commentPosted).toBe(true);
      expect(actionRes.thresholdExceeded).toBe(true);
      expect(actionRes.annotations.some((a) => a.includes("::error") && a.includes("[STATIC]"))).toBe(true);
      expect(actionRes.annotations.some((a) => a.includes("[VERIFIED]") && a.includes("GHSA-ci-test-1"))).toBe(true);
      expect(actionRes.markdown).not.toContain(syntheticGhToken);
      expect(actionRes.annotations.join("\n")).not.toContain(syntheticGhToken);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
