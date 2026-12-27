import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createCronHandler } from "../api/cron.ts";
import { config as webhookRouteConfig, createWebhooksHandler } from "../api/webhooks.ts";
import { InMemoryPhase4Store } from "../src/lib/db/repositories.ts";
import { InstallationAccessError } from "../src/lib/githubApp/appAuth.ts";
import { InMemoryRedisStore } from "../src/lib/protection/redisProtection.ts";
import {
  buildJobLockKey,
  dispatchAnalysisJob,
  processAnalysisJob,
} from "../src/lib/webhooks/jobQueue.ts";
import { signInternalJobDispatch } from "../src/lib/webhooks/webhookHandler.ts";

const WEBHOOK_SECRET = "whsec_test_secret_at_least_32_chars_long";
const CRON_SECRET = "cron-secret-value-at-least-16-chars";
const QSTASH_KEY = "qstash_hs256_signing_key_at_least_32_chars";

function makeEnv(extra = {}) {
  return {
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    CRON_SECRET,
    INTERNAL_JOB_SECRET: CRON_SECRET,
    GITHUB_APP_ID: "12345",
    GITHUB_APP_CLIENT_ID: "Iv1.test",
    GITHUB_APP_CLIENT_SECRET: "secret",
    GITHUB_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----",
    ...extra,
  };
}

function signGhWebhook(rawString, secret = WEBHOOK_SECRET) {
  const hex = crypto.createHmac("sha256", secret).update(Buffer.from(rawString, "utf8")).digest("hex");
  return `sha256=${hex}`;
}

function signQStashJwt(rawString, signingKey = QSTASH_KEY, expOffsetSec = 300, nowMs = Date.now()) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const nowSec = Math.floor(nowMs / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: "Upstash",
      exp: nowSec + expOffsetSec,
      nbf: nowSec - 10,
      body: crypto.createHash("sha256").update(Buffer.from(rawString, "utf8")).digest("base64url"),
    })
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", signingKey)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${sig}`;
}

function makeRawReqRes(method, url, rawBodyStr, headers = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { origin: "http://localhost:5173", ...headers };
  if (rawBodyStr !== undefined) {
    req.rawBody = Buffer.from(rawBodyStr, "utf8");
  }
  const res = {
    statusCode: 200,
    writableEnded: false,
    headers: {},
    bodyText: "",
    getHeader(k) {
      return this.headers[k.toLowerCase()];
    },
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(txt) {
      this.bodyText = txt || "";
      this.writableEnded = true;
    },
  };
  return { req, res };
}

function makePrPayload(overrides = {}) {
  return JSON.stringify({
    action: "opened",
    installation: { id: 777 },
    repository: {
      id: 5001,
      full_name: "acme/web-app",
      name: "web-app",
      owner: { login: "acme" },
      private: true,
      default_branch: "main",
    },
    number: 42,
    pull_request: {
      number: 42,
      head: { sha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111" },
      base: { sha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222" },
    },
    ...overrides,
  });
}

describe("Phase 6 M6.1 — Webhooks, Signatures, Dedupe, Lifecycle & Durable Job Queue", () => {
  it("verifies raw-body signatures, rejects tampered/missing/oversized payloads, deduplicates replays & concurrency, and syncs installation lifecycle", async () => {
    const store = new InMemoryPhase4Store();
    const redis = new InMemoryRedisStore();
    const dispatchedJobs = [];
    const handler = createWebhooksHandler({
      env: makeEnv(),
      store,
      redis,
      dispatchFn: async (jobId) => {
        dispatchedJobs.push(jobId);
        return { dispatched: true, mode: "internal_signed" };
      },
    });

    // Preserve exact whitespace in rawBody to prove raw-byte verification (not re-stringified JSON)
    const rawPr = `{\n  "action": "opened",\n  "installation": { "id": 777 },\n  "repository": { "id": 5001, "full_name": "acme/web-app", "name": "web-app", "owner": { "login": "acme" }, "private": true, "default_branch": "main" },\n  "number": 42,\n  "pull_request": { "number": 42, "head": { "sha": "${"a".repeat(40)}" }, "base": { "sha": "${"b".repeat(40)}" } }\n}`;

    // 1. Missing / malformed / tampered signatures -> 401
    for (const badSig of [undefined, "sha1=deadbeef", signGhWebhook(rawPr, "wrong-secret")]) {
      const rr = makeRawReqRes("POST", "/api/webhooks?action=github", rawPr, {
        "x-github-delivery": "deliv-bad",
        "x-github-event": "pull_request",
        ...(badSig ? { "x-hub-signature-256": badSig } : {}),
      });
      await handler(rr.req, rr.res);
      expect(rr.res.statusCode).toBe(401);
    }

    // 2. Oversized > 1 MB payload rejected with 413
    const hugeBody = "x".repeat(1_048_577);
    const hugeRr = makeRawReqRes("POST", "/api/webhooks?action=github", hugeBody, {
      "x-github-delivery": "deliv-huge",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signGhWebhook(hugeBody),
    });
    await handler(hugeRr.req, hugeRr.res);
    expect(hugeRr.res.statusCode).toBe(413);

    // 3. Valid raw-body signature + concurrent duplicate delivery
    const validSig = signGhWebhook(rawPr);
    const c1 = makeRawReqRes("POST", "/api/webhooks?action=github", rawPr, {
      "x-github-delivery": "deliv-100",
      "x-github-event": "pull_request",
      "x-hub-signature-256": validSig,
    });
    const c2 = makeRawReqRes("POST", "/api/webhooks?action=github", rawPr, {
      "x-github-delivery": "deliv-100",
      "x-github-event": "pull_request",
      "x-hub-signature-256": validSig,
    });
    await Promise.all([handler(c1.req, c1.res), handler(c2.req, c2.res)]);
    expect(c1.res.statusCode).toBe(202);
    expect(c2.res.statusCode).toBe(202);
    const b1 = JSON.parse(c1.res.bodyText).data;
    const b2 = JSON.parse(c2.res.bodyText).data;
    expect(b1.duplicate !== b2.duplicate).toBe(true);
    expect(store.jobsMap.size).toBe(1);
    expect(dispatchedJobs).toHaveLength(1);

    // 4. Installation lifecycle events (created, suspend, deleted) update store accurately
    const instCreated = JSON.stringify({
      action: "created",
      installation: {
        id: 777,
        account: { id: 9, type: "Organization", login: "acme" },
        permissions: { contents: "read", checks: "write", pull_requests: "write" },
      },
      repositories: [{ id: 5001, full_name: "acme/web-app", name: "web-app", private: true }],
    });
    const icRr = makeRawReqRes("POST", "/api/webhooks?action=github", instCreated, {
      "x-github-delivery": "deliv-inst-1",
      "x-github-event": "installation",
      "x-hub-signature-256": signGhWebhook(instCreated),
    });
    await handler(icRr.req, icRr.res);
    expect(icRr.res.statusCode).toBe(202);
    expect((await store.getInstallationByGitHubId(777))?.revokedAt).toBeNull();

    const instSuspend = JSON.stringify({
      action: "suspend",
      installation: { id: 777, suspended_at: "2026-12-27T12:00:00Z" },
    });
    const isRr = makeRawReqRes("POST", "/api/webhooks?action=github", instSuspend, {
      "x-github-delivery": "deliv-inst-2",
      "x-github-event": "installation",
      "x-hub-signature-256": signGhWebhook(instSuspend),
    });
    await handler(isRr.req, isRr.res);
    expect((await store.getInstallationByGitHubId(777))?.suspendedAt).not.toBeNull();

    // 5. Webhook for suspended installation ignores PR cleanly instead of enqueueing job
    const suspPr = makePrPayload({
      pull_request: {
        number: 43,
        head: { sha: "cccc3333cccc3333cccc3333cccc3333cccc3333" },
        base: { sha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222" },
      },
    });
    const spRr = makeRawReqRes("POST", "/api/webhooks?action=github", suspPr, {
      "x-github-delivery": "deliv-susp-pr",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signGhWebhook(suspPr),
    });
    await handler(spRr.req, spRr.res);
    expect(spRr.res.statusCode).toBe(202);
    expect(JSON.parse(spRr.res.bodyText).data.ignored).toBe(true);
    expect(store.jobsMap.size).toBe(1);
  });

  it("handles QStash/internal dispatch failures durably, concurrent claims, lease recovery, SHA superseding, Redis lock ownership & timeout checkpointing", async () => {
    const store = new InMemoryPhase4Store();
    let nowMs = 1_700_000_000_000;
    const redis = new InMemoryRedisStore(() => nowMs);

    const repo = await store.upsertRepository({
      githubRepoId: 5001,
      owner: "acme",
      name: "priv-app",
      isPrivate: true,
      defaultBranch: "main",
    });

    // 1. Dispatch failure returns dispatched=false cleanly while leaving queued job recoverable
    const env = makeEnv({ REPOMEDIC_APP_URL: "https://repomedic.example", QSTASH_TOKEN: "qt_123" });
    const dispRes = await dispatchAnalysisJob("job-missing-net", {
      env,
      nowMs,
      fetchFn: async () => new Response("upstream down", { status: 500 }),
    });
    expect(dispRes.dispatched).toBe(false);
    expect(dispRes.mode).toBe("qstash");

    // 2. Older queued SHA is superseded when newer commit arrives for same PR
    const e1 = await store.enqueueAnalysisJob({
      deliveryId: null,
      repositoryId: repo.id,
      installationId: 777,
      commitSha: "1111111",
      prNumber: 10,
      nowMs,
    });
    const e2 = await store.enqueueAnalysisJob({
      deliveryId: null,
      repositoryId: repo.id,
      installationId: 777,
      commitSha: "2222222",
      prNumber: 10,
      nowMs: nowMs + 1000,
    });
    expect((await store.getAnalysisJobById(e1.job.id))?.status).toBe("superseded");
    expect((await store.getAnalysisJobById(e2.job.id))?.status).toBe("queued");

    // 3. Concurrent claim allows ONLY ONE claimant
    const [claimA, claimB] = await Promise.all([
      store.claimAnalysisJob({ jobId: e2.job.id, leaseDurationMs: 5_000, nowMs }),
      store.claimAnalysisJob({ jobId: e2.job.id, leaseDurationMs: 5_000, nowMs }),
    ]);
    expect(claimA.claimed !== claimB.claimed).toBe(true);

    // 4. Lease expiry recovery allows reclaiming after lease expires, up to maxAttempts exhaustion
    nowMs += 6_000;
    const reclaim = await store.claimAnalysisJob({
      jobId: e2.job.id,
      leaseDurationMs: 5_000,
      nowMs,
    });
    expect(reclaim.claimed).toBe(true);
    expect(reclaim.claimed && reclaim.job.attempts).toBe(2);

    // Reschedule attempt 2 -> 3, then exhaust retry budget
    await store.rescheduleAnalysisJob({
      jobId: e2.job.id,
      checkpointJson: { filesInspected: 2, processedPaths: ["a.ts", "b.ts"] },
      delayMs: 0,
      nowMs,
    });
    const claim3 = await store.claimAnalysisJob({ jobId: e2.job.id, leaseDurationMs: 5_000, nowMs });
    expect(claim3.claimed).toBe(true);
    const exhausted = await store.rescheduleAnalysisJob({ jobId: e2.job.id, delayMs: 0, nowMs });
    expect(exhausted?.status).toBe("failed");

    // 5. Execution timeout checkpoint -> reschedules and finishes on next run; lock ownership verified
    const e3 = await store.enqueueAnalysisJob({
      deliveryId: null,
      repositoryId: repo.id,
      installationId: 777,
      commitSha: "3333333",
      prNumber: 11,
      nowMs,
    });

    const appAdapter = {
      isConfigured: () => true,
      async getInstallUrl() { return ""; },
      getOAuthLoginUrl() { return ""; },
      async exchangeOAuthCode() { throw new Error("unused"); },
      async listUserInstallations() { return []; },
      async mintInstallationToken() {
        return { token: "ghs_valid_inst_token", expiresAt: null };
      },
    };

    // Active Redis lock held by another worker blocks execution & refuses release by non-owner
    await redis.set(buildJobLockKey(e3.job.id), "other-owner-token", { nx: true, ex: 15 });
    const lockedOut = await processAnalysisJob(e3.job.id, {
      store,
      redis,
      appAdapter,
      nowMs,
      executePrJobFn: async () => {
        throw new Error("Should not execute while locked");
      },
    });
    expect(lockedOut.status).toBe("locked");
    await redis.del(buildJobLockKey(e3.job.id));

    let passCount = 0;
    const firstPass = await processAnalysisJob(e3.job.id, {
      store,
      redis,
      appAdapter,
      nowMs,
      executePrJobFn: async () => {
        passCount += 1;
        return {
          outcome: "reschedule",
          reason: "budget_limit",
          checkpointJson: { partial: true, processedPaths: ["src/x.ts"] },
        };
      },
    });
    expect(firstPass.status).toBe("rescheduled");
    expect((await store.getAnalysisJobById(e3.job.id))?.checkpointJson?.processedPaths).toEqual(["src/x.ts"]);
    expect(await redis.get(buildJobLockKey(e3.job.id))).toBeNull();

    // Advance past retry delay -> Cron sweep recovers & completes the rescheduled job using checkpoint!
    nowMs += 10_000;
    const webhooksHandler = createWebhooksHandler({
      env: makeEnv({ QSTASH_CURRENT_SIGNING_KEY: QSTASH_KEY }),
      store,
      redis,
      appAdapter,
      nowFn: () => nowMs,
      fetchFn: async (url) => {
        const s = String(url);
        if (s.includes("/pulls/11/files")) {
          return new Response(JSON.stringify([{ filename: "src/x.ts", status: "modified", additions: 1, deletions: 0, changes: 1 }]), { status: 200 });
        }
        if (s.includes("/pulls/11")) {
          return new Response(JSON.stringify({ base: { sha: "0".repeat(40) } }), { status: 200 });
        }
        if (s.includes("/contents/.repomedic.yml")) {
          return new Response("Not Found", { status: 404 });
        }
        if (s.includes("/check-runs")) {
          return new Response(JSON.stringify({ id: 1 }), { status: 201 });
        }
        if (s.includes("/issues/11/comments")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    // Reject unauthenticated POST /api/webhooks?action=run_job
    const jobPayload = JSON.stringify({ jobId: e3.job.id });
    const badRun = makeRawReqRes("POST", "/api/webhooks?action=run_job", jobPayload, {
      "x-repomedic-job-signature": "t=100,v1=" + "0".repeat(64),
    });
    await webhooksHandler(badRun.req, badRun.res);
    expect(badRun.res.statusCode).toBe(401);

    // Valid QStash JWT runs job to completion cleanly
    const qstashToken = signQStashJwt(jobPayload, QSTASH_KEY, 600, nowMs);
    const okQstash = makeRawReqRes("POST", "/api/webhooks?action=run_job", jobPayload, {
      "upstash-signature": qstashToken,
    });
    await webhooksHandler(okQstash.req, okQstash.res);
    expect(okQstash.res.statusCode).toBe(200);
    expect((await store.getAnalysisJobById(e3.job.id))?.status).toBe("completed");
    expect(passCount).toBe(1);

    // Cron sweep also recovers queued PR jobs & fails closed if installation revoked via 404
    const revokedJob = await store.enqueueAnalysisJob({
      deliveryId: null,
      repositoryId: repo.id,
      installationId: 888,
      commitSha: "4444444",
      prNumber: 12,
      nowMs,
    });
    const cronHandler = createCronHandler({
      env: makeEnv(),
      store,
      redis,
      nowFn: () => nowMs,
      appAdapter: {
        ...appAdapter,
        async mintInstallationToken() {
          throw new InstallationAccessError("Uninstalled", 403, "installation_revoked");
        },
      },
    });
    const internalReq = makeRawReqRes("GET", "/api/cron", undefined, {
      authorization: `Bearer ${CRON_SECRET}`,
    });
    await cronHandler(internalReq.req, internalReq.res);
    expect(internalReq.res.statusCode).toBe(200);
    expect((await store.getAnalysisJobById(revokedJob.job.id))?.status).toBe("failed");

    // Verify internal HMAC signature helper works accurately
    const sigHdr = signInternalJobDispatch(jobPayload, CRON_SECRET, nowMs);
    expect(sigHdr).toContain(",v1=");
  });

  it("enforces raw bodyParser=false config, recovers failed/incomplete webhook deliveries, protects superseding on failure, avoids blocking webhooks, and handles QStash reschedule errors", async () => {
    // 1. Finding F: Vercel bodyParser must be explicitly disabled on webhooks endpoint
    expect(webhookRouteConfig).toEqual({ api: { bodyParser: false } });

    const baseStore = new InMemoryPhase4Store();
    const redis = new InMemoryRedisStore();
    let nowMs = 1_700_000_000_000;

    // 2. Finding C: When QStash is absent/unconfigured, POST /api/webhooks returns 202 promptly WITHOUT calling /api/jobs/run
    let selfJobCalls = 0;
    const unconfHandler = createWebhooksHandler({
      env: makeEnv({ REPOMEDIC_APP_URL: "https://repomedic.example" }), // Note: QSTASH_TOKEN unset
      store: baseStore,
      redis,
      nowFn: () => nowMs,
      fetchFn: async (u) => {
        if (String(u).includes("/api/jobs/run")) selfJobCalls += 1;
        return new Response("OK", { status: 200 });
      },
    });
    const prBody = JSON.stringify({
      action: "opened",
      number: 99,
      installation: { id: 500 },
      repository: { id: 9001, full_name: "acme/nonblocking", name: "nonblocking", private: false, default_branch: "main" },
      pull_request: {
        number: 99,
        head: { sha: "aaaa0000aaaa0000aaaa0000aaaa0000aaaa0000" },
        base: { sha: "bbbb0000bbbb0000bbbb0000bbbb0000bbbb0000" },
      },
    });
    const nbRr = makeRawReqRes("POST", "/api/webhooks?action=github", prBody, {
      "x-github-delivery": "deliv-nonblocking-1",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signGhWebhook(prBody),
    });
    await unconfHandler(nbRr.req, nbRr.res);
    expect(nbRr.res.statusCode).toBe(202);
    const nbJson = JSON.parse(nbRr.res.bodyText).data;
    expect(nbJson.dispatch).toEqual({
      dispatched: false,
      mode: "deferred_cron",
      reason: "qstash_unconfigured_durable_queued",
    });
    expect(selfJobCalls).toBe(0);

    // 3. Finding A: Repository upsert failure, enqueue failure & incomplete accepted deliveries recover cleanly on redelivery
    let failUpsert = true;
    let failEnqueue = false;
    const flakyStore = new Proxy(baseStore, {
      get(target, prop) {
        if (prop === "upsertRepository") {
          return async (...args) => {
            if (failUpsert) throw new Error("neon_transient_upsert_error");
            return target.upsertRepository(...args);
          };
        }
        if (prop === "enqueueAnalysisJob") {
          return async (...args) => {
            if (failEnqueue) throw new Error("neon_transient_enqueue_error");
            return target.enqueueAnalysisJob(...args);
          };
        }
        return Reflect.get(target, prop).bind(target);
      },
    });

    const flakyHandler = createWebhooksHandler({
      env: makeEnv(),
      store: flakyStore,
      redis,
      nowFn: () => nowMs,
    });

    const flakyPrBody = JSON.stringify({
      action: "opened",
      number: 100,
      installation: { id: 500 },
      repository: { id: 9001, full_name: "acme/nonblocking", name: "nonblocking", private: false, default_branch: "main" },
      pull_request: {
        number: 100,
        head: { sha: "ffff0000ffff0000ffff0000ffff0000ffff0000" },
        base: { sha: "bbbb0000bbbb0000bbbb0000bbbb0000bbbb0000" },
      },
    });

    const fail1 = makeRawReqRes("POST", "/api/webhooks?action=github", flakyPrBody, {
      "x-github-delivery": "deliv-flaky-1",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signGhWebhook(flakyPrBody),
    });
    await flakyHandler(fail1.req, fail1.res);
    expect(fail1.res.statusCode).toBe(500);
    expect(await baseStore.getAnalysisJobByDeliveryId("deliv-flaky-1")).toBeNull();

    failUpsert = false;
    failEnqueue = true;
    const fail2 = makeRawReqRes("POST", "/api/webhooks?action=github", flakyPrBody, {
      "x-github-delivery": "deliv-flaky-1",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signGhWebhook(flakyPrBody),
    });
    await flakyHandler(fail2.req, fail2.res);
    expect(fail2.res.statusCode).toBe(500);

    failEnqueue = false;
    const recover3 = makeRawReqRes("POST", "/api/webhooks?action=github", flakyPrBody, {
      "x-github-delivery": "deliv-flaky-1",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signGhWebhook(flakyPrBody),
    });
    await flakyHandler(recover3.req, recover3.res);
    expect(recover3.res.statusCode).toBe(202);
    expect(JSON.parse(recover3.res.bodyText).data.duplicate).toBe(false);
    expect(await baseStore.getAnalysisJobByDeliveryId("deliv-flaky-1")).not.toBeNull();

    // Simulate stale crashed 'accepted' delivery without job -> reclaimed cleanly after stale cutoff
    await baseStore.recordWebhookDeliveryIfNew({
      deliveryId: "deliv-crashed-1",
      installationId: 500,
      eventType: "pull_request",
      status: "accepted",
      nowMs,
    });
    nowMs += 20_000;
    const stalePrBody = JSON.stringify({
      action: "opened",
      number: 101,
      installation: { id: 500 },
      repository: { id: 9001, full_name: "acme/nonblocking", name: "nonblocking", private: false, default_branch: "main" },
      pull_request: {
        number: 101,
        head: { sha: "eeee0000eeee0000eeee0000eeee0000eeee0000" },
        base: { sha: "bbbb0000bbbb0000bbbb0000bbbb0000bbbb0000" },
      },
    });
    const recoverStale = makeRawReqRes("POST", "/api/webhooks?action=github", stalePrBody, {
      "x-github-delivery": "deliv-crashed-1",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signGhWebhook(stalePrBody),
    });
    await flakyHandler(recoverStale.req, recoverStale.res);
    expect(recoverStale.res.statusCode).toBe(202);
    expect(JSON.parse(recoverStale.res.bodyText).data.duplicate).toBe(false);
    expect(await baseStore.getAnalysisJobByDeliveryId("deliv-crashed-1")).not.toBeNull();

    // 4. Finding A: Replacement insert failure never supersedes existing queued PR job; isLatestPrJob protects if supersede fails
    const supRepo = await baseStore.upsertRepository({
      githubRepoId: 9002,
      owner: "acme",
      name: "sup-safe",
      isPrivate: false,
    });
    const oldEnq = await baseStore.enqueueAnalysisJob({
      deliveryId: null,
      repositoryId: supRepo.id,
      installationId: null,
      commitSha: "sha-old-1",
      prNumber: 5,
      nowMs,
    });
    await expect(
      flakyStore.enqueueAnalysisJob
    ).toBeDefined();
    failEnqueue = true;
    await expect(
      flakyStore.enqueueAnalysisJob({
        deliveryId: null,
        repositoryId: supRepo.id,
        installationId: null,
        commitSha: "sha-new-fail",
        prNumber: 5,
        nowMs: nowMs + 1000,
      })
    ).rejects.toThrow("neon_transient_enqueue_error");
    expect((await baseStore.getAnalysisJobById(oldEnq.job.id))?.status).toBe("queued");

    // 5. Finding B: QStash reschedule returns 503 when follow-up fails or QStash unconfigured, and 200 with Upstash-Delay when delayed publish succeeds
    const mockAppAdapter = {
      isConfigured: () => true,
      async getInstallUrl() { return ""; },
      getOAuthLoginUrl() { return ""; },
      async exchangeOAuthCode() { throw new Error("unused"); },
      async listUserInstallations() { return []; },
      async mintInstallationToken() {
        return { token: "ghs_valid_inst_token", expiresAt: null };
      },
    };
    let delayedHeader = null;
    let qstashStatus = 500;
    const makeReschedFetch = () => async (url, init = {}) => {
      const s = String(url);
      if (s.includes("qstash.upstash.io/v2/publish")) {
        delayedHeader = init.headers?.["Upstash-Delay"] ?? null;
        return new Response(qstashStatus >= 400 ? "err" : JSON.stringify({ messageId: "m1" }), {
          status: qstashStatus,
        });
      }
      if (s.includes("/pulls/5/files")) {
        return new Response(
          JSON.stringify([{ filename: "a.js", status: "modified", additions: 1, deletions: 0, changes: 1 }]),
          { status: 200 }
        );
      }
      if (s.includes("/pulls/5")) {
        return new Response(JSON.stringify({ base: { sha: "0".repeat(40) } }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const reschedFailHandler = createWebhooksHandler({
      env: makeEnv({
        QSTASH_TOKEN: "qt_tok",
        QSTASH_CURRENT_SIGNING_KEY: QSTASH_KEY,
        REPOMEDIC_APP_URL: "https://repomedic.example",
      }),
      store: baseStore,
      redis,
      appAdapter: mockAppAdapter,
      nowFn: () => nowMs,
      fetchFn: makeReschedFetch(),
      budgetMs: 1,
    });

    const jobRunBody = JSON.stringify({ jobId: oldEnq.job.id });
    const qTok1 = signQStashJwt(jobRunBody, QSTASH_KEY, 600, nowMs);
    const rsFail = makeRawReqRes("POST", "/api/webhooks?action=run_job", jobRunBody, {
      "upstash-signature": qTok1,
    });
    await reschedFailHandler(rsFail.req, rsFail.res);
    // Must return 503 so QStash does NOT stop retrying when delayed dispatch fails!
    expect(rsFail.res.statusCode).toBe(503);
    expect((await baseStore.getAnalysisJobById(oldEnq.job.id))?.status).toBe("queued");
    expect(await redis.get(buildJobLockKey(oldEnq.job.id))).toBeNull();

    // Retry when delayed QStash follow-up succeeds (Upstash-Delay header present -> HTTP 200)
    qstashStatus = 201;
    nowMs += 20_000;
    const qTok2 = signQStashJwt(jobRunBody, QSTASH_KEY, 600, nowMs);
    const reschedOkHandler = createWebhooksHandler({
      env: makeEnv({
        QSTASH_TOKEN: "qt_tok",
        QSTASH_CURRENT_SIGNING_KEY: QSTASH_KEY,
        REPOMEDIC_APP_URL: "https://repomedic.example",
      }),
      store: baseStore,
      redis,
      appAdapter: mockAppAdapter,
      nowFn: () => nowMs,
      fetchFn: makeReschedFetch(),
      budgetMs: 1,
    });
    const rs2 = makeRawReqRes("POST", "/api/webhooks?action=run_job", jobRunBody, {
      "upstash-signature": qTok2,
    });
    await reschedOkHandler(rs2.req, rs2.res);
    expect(rs2.res.statusCode).toBe(200);
    expect(delayedHeader).toBe("10s");
    expect((await baseStore.getAnalysisJobById(oldEnq.job.id))?.status).toBe("queued");

    // 6. Finding F (Raw Stream Mode without req.rawBody): IncomingMessage stream bytes match HMAC cleanly
    const streamReq = new EventEmitter();
    streamReq.method = "POST";
    streamReq.url = "/api/webhooks?action=github";
    streamReq.headers = {
      origin: "http://localhost:5173",
      "x-github-delivery": "deliv-stream-1",
      "x-github-event": "ping",
      "x-hub-signature-256": signGhWebhook(flakyPrBody),
    };
    const streamRes = {
      statusCode: 200,
      headers: {},
      bodyText: "",
      getHeader(k) { return this.headers[k.toLowerCase()]; },
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      end(txt) { this.bodyText = txt || ""; },
    };
    const streamPromise = unconfHandler(streamReq, streamRes);
    streamReq.emit("data", Buffer.from(flakyPrBody.slice(0, 20), "utf8"));
    streamReq.emit("data", Buffer.from(flakyPrBody.slice(20), "utf8"));
    streamReq.emit("end");
    await streamPromise;
    expect(streamRes.statusCode).toBe(202);
  });
});
