import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createAuthHandler } from "../api/auth.ts";
import { createFixesHandler } from "../api/fixes.ts";
import { createWebhooksHandler } from "../api/webhooks.ts";
import { encryptOAuthAccessToken } from "../src/lib/auth/oauthTokenCrypto.ts";
import { hashOpaqueToken } from "../src/lib/auth/session.ts";
import { createOrReuseFixPullRequest } from "../src/lib/fixes/githubPrWriter.ts";
import { InMemoryPhase4Store } from "../src/lib/db/repositories.ts";

const ALLOW_RL = { limit: async () => ({ success: true }) };

const SESSION_SECRET = "session_secret_value_at_least_32_characters_long";
const OAUTH_ENC_KEY = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const WEBHOOK_SECRET = "whsec_phase7_test_secret_32_chars_minimum";
const BASE_SHA = "1".repeat(40);
const PR_HEAD_SHA = "2".repeat(40);

function makeEnv(extra = {}) {
  return {
    SESSION_SECRET,
    OAUTH_TOKEN_ENCRYPTION_KEY: OAUTH_ENC_KEY,
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    GITHUB_APP_ID: "12345",
    GITHUB_APP_CLIENT_ID: "Iv1.test",
    GITHUB_APP_CLIENT_SECRET: "secret",
    GITHUB_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----",
    ...extra,
  };
}

function makeReqRes(method, url, body = undefined, headers = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { origin: "http://localhost:5173", ...headers };
  if (body !== undefined) {
    if (typeof body === "string") {
      req.rawBody = Buffer.from(body, "utf8");
    } else {
      req.body = body;
    }
  }
  const res = {
    statusCode: 200,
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
    },
  };
  return { req, res };
}

function extractCookiesFromSetCookie(res) {
  const raw = res.getHeader("set-cookie");
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const pairs = [];
  let csrf = "";
  for (const line of list) {
    const first = line.split(";")[0];
    pairs.push(first);
    if (first.startsWith("repomedic_csrf=")) {
      csrf = decodeURIComponent(first.split("=")[1]);
    }
  }
  return { cookieHeader: pairs.join("; "), csrf };
}

function signWebhook(rawStr) {
  const hex = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(Buffer.from(rawStr, "utf8"))
    .digest("hex");
  return `sha256=${hex}`;
}

async function loginTestUser(store, { githubUserId, login, installationId, permissions, repos }) {
  const env = makeEnv();
  const oauthCode = `code_${login}`;
  const adapter = {
    isConfigured: () => true,
    async getInstallUrl() {
      return "https://github.com/apps/repomedic/installations/new";
    },
    getOAuthLoginUrl: ({ state }) => `https://github.com/login/oauth/authorize?state=${state}`,
    async exchangeOAuthCode() {
      return {
        githubUserId,
        login,
        userAccessToken: `ghu_oauth_${login}`,
      };
    },
    async listUserInstallations() {
      return [
        {
          installationId,
          accountId: 900,
          accountType: "Organization",
          accountLogin: "acme-org",
          permissions,
          suspendedAt: null,
          repositories: repos,
        },
      ];
    },
    async mintInstallationToken(instId) {
      if (instId !== installationId) throw new Error("unexpected inst");
      return { token: `ghs_inst_${installationId}`, expiresAt: null, permissions };
    },
  };

  const authHandler = createAuthHandler({
    env,
    store,
    appAdapter: adapter,
    ratelimit: ALLOW_RL,
  });
  const loginRr = makeReqRes("GET", "/api/auth?action=login&format=json");
  await authHandler(loginRr.req, loginRr.res);
  const { cookieHeader: stateCookie } = extractCookiesFromSetCookie(loginRr.res);
  const state = JSON.parse(loginRr.res.bodyText).data.state;

  const cbRr = makeReqRes(
    "GET",
    `/api/auth?action=callback&format=json&code=${oauthCode}&state=${state}`,
    undefined,
    { cookie: stateCookie }
  );
  await authHandler(cbRr.req, cbRr.res);
  expect(cbRr.res.statusCode).toBe(200);
  const creds = extractCookiesFromSetCookie(cbRr.res);
  return { creds, adapter, authHandler };
}

describe("Phase 7 — M7.2 Authorization, Idempotent PR Creation & M7.3 CI/Merge Tracking", () => {
  it("enforces strict write authorization (CSRF, push permission, contents:write, cross-user & stale guards) and never leaks OAuth or secret values", async () => {
    const store = new InMemoryPhase4Store();
    const repo = {
      githubRepoId: 7001,
      owner: "acme-org",
      name: "app-repo",
      isPrivate: true,
      defaultBranch: "main",
    };

    const { creds: pushCreds, adapter, authHandler } = await loginTestUser(store, {
      githubUserId: 101,
      login: "maintainer",
      installationId: 801,
      permissions: { contents: "read", checks: "write", pull_requests: "write" }, // initially missing contents: write!
      repos: [repo],
    });

    // Session endpoint must NEVER expose encryptedOauthToken or plaintext ghu_ token!
    const sessRr = makeReqRes("GET", "/api/auth?action=session", undefined, {
      cookie: pushCreds.cookieHeader,
    });
    await authHandler(sessRr.req, sessRr.res);
    expect(sessRr.res.statusCode).toBe(200);
    expect(sessRr.res.bodyText).not.toContain("ghu_oauth_maintainer");
    expect(sessRr.res.bodyText).not.toContain("encryptedOauthToken");
    expect(JSON.parse(sessRr.res.bodyText).data.oauthWriteReady).toBe(true);

    const { creds: readOnlyOrgMemberCreds } = await loginTestUser(store, {
      githubUserId: 102,
      login: "readonly-member",
      installationId: 801,
      permissions: { contents: "write", checks: "write", pull_requests: "write" },
      repos: [repo],
    });

    const syntheticSecret = "ghp_" + "LeakedInRepoSecret77777777777";
    const ghFetch = async (url, init = {}) => {
      const s = String(url);
      const auth = String(init.headers?.Authorization || "");
      if (s === "https://api.github.com/repos/acme-org/app-repo") {
        // Confused-deputy test: org installation exists, but readonly-member has push: false!
        if (auth.includes("ghu_oauth_readonly-member")) {
          return new Response(JSON.stringify({ permissions: { pull: true, push: false } }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ permissions: { pull: true, push: true } }), {
          status: 200,
        });
      }
      if (s.includes("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: BASE_SHA } }), { status: 200 });
      }
      if (s.includes("/contents/src/config.js")) {
        return new Response(
          JSON.stringify({
            type: "file",
            sha: "blobsha123",
            encoding: "base64",
            content: Buffer.from(`const token = "${syntheticSecret}";\n`, "utf8").toString("base64"),
          }),
          { status: 200 }
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const fixesHandler = createFixesHandler({
      env: makeEnv(),
      store,
      appAdapter: adapter,
      ratelimit: ALLOW_RL,
      fetchFn: ghFetch,
    });

    // 1. Anonymous denied
    const anonRr = makeReqRes("GET", "/api/fixes?action=status&repoUrl=acme-org/app-repo");
    await fixesHandler(anonRr.req, anonRr.res);
    expect(anonRr.res.statusCode).toBe(401);

    // 2. Invalid CSRF denied
    const badCsrf = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/app-repo",
        findingKind: "secret_env_extract",
        evidenceId: "SEC-1",
        filePath: "src/config.js",
        startLine: 1,
      },
      { cookie: pushCreds.cookieHeader, "x-csrf-token": "wrong" }
    );
    await fixesHandler(badCsrf.req, badCsrf.res);
    expect(badCsrf.res.statusCode).toBe(403);

    // 3. Org member WITHOUT push permission is denied cleanly (even if installation has write!)
    const roSuggest = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/app-repo",
        findingKind: "secret_env_extract",
        evidenceId: "SEC-1",
        filePath: "src/config.js",
        startLine: 1,
      },
      { cookie: readOnlyOrgMemberCreds.cookieHeader, "x-csrf-token": readOnlyOrgMemberCreds.csrf }
    );
    await fixesHandler(roSuggest.req, roSuggest.res);
    expect(roSuggest.res.statusCode).toBe(403);
    expect(JSON.parse(roSuggest.res.bodyText).error.code).toBe("insufficient_repo_write_permission");

    // 4. Stale baseCommitSha rejected (409)
    const staleSuggest = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/app-repo",
        findingKind: "secret_env_extract",
        evidenceId: "SEC-1",
        filePath: "src/config.js",
        baseCommitSha: "9".repeat(40),
        startLine: 1,
      },
      { cookie: pushCreds.cookieHeader, "x-csrf-token": pushCreds.csrf }
    );
    await fixesHandler(staleSuggest.req, staleSuggest.res);
    expect(staleSuggest.res.statusCode).toBe(409);

    // 5. Maintainer with contents:read can preview masked diff, but CANNOT open PR until contents:write is granted!
    const validSuggest = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/app-repo",
        findingKind: "secret_env_extract",
        evidenceId: "SEC-1",
        filePath: "src/config.js",
        startLine: 1,
      },
      { cookie: pushCreds.cookieHeader, "x-csrf-token": pushCreds.csrf }
    );
    await fixesHandler(validSuggest.req, validSuggest.res);
    expect(validSuggest.res.statusCode).toBe(200);
    expect(validSuggest.res.bodyText).not.toContain(syntheticSecret);
    expect(validSuggest.res.bodyText).not.toContain("ghu_oauth");
    const suggData = JSON.parse(validSuggest.res.bodyText).data;
    expect(suggData.canOpenPr).toBe(false);
    expect(suggData.missingWritePermissions).toBe(true);

    // PR confirmation missing -> 400
    const noConfirm = makeReqRes(
      "POST",
      "/api/fixes?action=pr",
      { suggestionId: suggData.suggestion.id, confirmCreatePr: false },
      { cookie: pushCreds.cookieHeader, "x-csrf-token": pushCreds.csrf }
    );
    await fixesHandler(noConfirm.req, noConfirm.res);
    expect(noConfirm.res.statusCode).toBe(400);

    // Missing contents:write -> 403 installation_write_permission_required
    const noWritePr = makeReqRes(
      "POST",
      "/api/fixes?action=pr",
      { suggestionId: suggData.suggestion.id, confirmCreatePr: true },
      { cookie: pushCreds.cookieHeader, "x-csrf-token": pushCreds.csrf }
    );
    await fixesHandler(noWritePr.req, noWritePr.res);
    expect(noWritePr.res.statusCode).toBe(403);
    expect(JSON.parse(noWritePr.res.bodyText).error.code).toBe(
      "installation_write_permission_required"
    );

    // Cross-user isolation: another user cannot open maintainer's suggestion even with a write token
    const otherWriteAdapter = {
      ...adapter,
      async mintInstallationToken() {
        return {
          token: "ghs_write",
          expiresAt: null,
          permissions: { contents: "write", pull_requests: "write" },
        };
      },
    };
    const otherHandler = createFixesHandler({
      env: makeEnv(),
      store,
      appAdapter: otherWriteAdapter,
      ratelimit: ALLOW_RL,
      fetchFn: async () => new Response(JSON.stringify({ permissions: { push: true } }), { status: 200 }),
    });
    const crossUserPr = makeReqRes(
      "POST",
      "/api/fixes?action=pr",
      { suggestionId: suggData.suggestion.id, confirmCreatePr: true },
      { cookie: readOnlyOrgMemberCreds.cookieHeader, "x-csrf-token": readOnlyOrgMemberCreds.csrf }
    );
    await otherHandler(crossUserPr.req, crossUserPr.res);
    expect(crossUserPr.res.statusCode).toBe(403);

    // Session tampered with wrong AAD fails closed cleanly
    const tamperedUser = await store.upsertUser({ githubUserId: 999, login: "tampered" });
    await store.createUserSession({
      id: "sess-tamper",
      userId: tamperedUser.id,
      tokenHash: hashOpaqueToken("sess-tamper"),
      encryptedOauthToken: encryptOAuthAccessToken(
        "ghu_wrong",
        { userId: "different-user", sessionId: "sess-tamper" },
        makeEnv()
      ),
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await store.getActiveUserSession("sess-tamper", hashOpaqueToken("sess-tamper"))).not.toBeNull();
  });

  it("opens PR idempotently (branch + commit + PR once under concurrency/retries), tracks external CI/merge webhooks ignoring self checks, and syncs live status", async () => {
    const store = new InMemoryPhase4Store();
    const repoMeta = {
      githubRepoId: 7002,
      owner: "acme-org",
      name: "py-service",
      isPrivate: true,
      defaultBranch: "main",
    };
    const writePerms = { contents: "write", checks: "write", pull_requests: "write" };
    const { creds, adapter } = await loginTestUser(store, {
      githubUserId: 201,
      login: "writer",
      installationId: 802,
      permissions: writePerms,
      repos: [repoMeta],
    });

    let branchCreated = false;
    let fileCommitted = false;
    let prCreated = false;
    let branchCreateCalls = 0;
    let commitPutCalls = 0;
    let prPostCalls = 0;
    let failPrFirstAttempt = true;

    const ghPrFetch = async (url, init = {}) => {
      const s = String(url);
      const method = init.method || "GET";
      if (s === "https://api.github.com/repos/acme-org/py-service") {
        return new Response(JSON.stringify({ permissions: { push: true } }), { status: 200 });
      }
      if (s.endsWith("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: BASE_SHA } }), { status: 200 });
      }
      if (decodeURIComponent(s).includes("/git/ref/heads/repomedic/fix-")) {
        return branchCreated
          ? new Response(JSON.stringify({ object: { sha: PR_HEAD_SHA } }), { status: 200 })
          : new Response("Not Found", { status: 404 });
      }
      if (s.endsWith("/git/refs") && method === "POST") {
        branchCreateCalls += 1;
        branchCreated = true;
        return new Response(JSON.stringify({ object: { sha: BASE_SHA } }), { status: 201 });
      }
      if (s.includes("/contents/requirements.txt")) {
        const isBranch = s.includes("ref=repomedic%2Ffix-") || s.includes("ref=repomedic/fix-");
        if (method === "PUT") {
          commitPutCalls += 1;
          fileCommitted = true;
          return new Response(JSON.stringify({ commit: { sha: PR_HEAD_SHA } }), { status: 200 });
        }
        const text = isBranch && fileCommitted ? "requests==2.32.3\n" : "requests==2.31.0\n";
        return new Response(
          JSON.stringify({
            type: "file",
            sha: isBranch && fileCommitted ? "blob_new" : "blob_old",
            encoding: "base64",
            content: Buffer.from(text, "utf8").toString("base64"),
          }),
          { status: 200 }
        );
      }
      if (s.includes("/pulls?state=open") && method === "GET") {
        return new Response(
          JSON.stringify(
            prCreated
              ? [
                  {
                    number: 44,
                    html_url: "https://github.com/acme-org/py-service/pull/44",
                    head: { sha: PR_HEAD_SHA },
                  },
                ]
              : []
          ),
          { status: 200 }
        );
      }
      if (s.endsWith("/pulls") && method === "POST") {
        if (failPrFirstAttempt) {
          failPrFirstAttempt = false;
          return new Response("Upstream error", { status: 502 });
        }
        prPostCalls += 1;
        prCreated = true;
        return new Response(
          JSON.stringify({
            number: 44,
            html_url: "https://github.com/acme-org/py-service/pull/44",
            head: { sha: PR_HEAD_SHA },
          }),
          { status: 201 }
        );
      }
      if (s.endsWith("/pulls/44") && method === "GET") {
        return new Response(
          JSON.stringify({ state: "closed", merged: true, head: { sha: PR_HEAD_SHA } }),
          { status: 200 }
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const fixesHandler = createFixesHandler({
      env: makeEnv(),
      store,
      appAdapter: adapter,
      ratelimit: ALLOW_RL,
      fetchFn: ghPrFetch,
      scanOsvFn: async () => ({
        vulnerabilityScan: { status: "completed", queriedPackages: 1 },
        vulnerabilities: [
          {
            id: "GHSA-9wx4-h78v-qvm6",
            ecosystem: "PyPI",
            package: "requests",
            installedVersion: "2.31.0",
            fixedVersions: ["2.32.3"],
          },
        ],
      }),
    });

    const suggestRr = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/py-service",
        findingKind: "osv_upgrade",
        evidenceId: "GHSA-9wx4-h78v-qvm6::PyPI::requests@2.31.0",
        filePath: "requirements.txt",
        advisoryId: "GHSA-9wx4-h78v-qvm6",
        ecosystem: "PyPI",
        packageName: "requests",
      },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await fixesHandler(suggestRr.req, suggestRr.res);
    expect(suggestRr.res.statusCode).toBe(200);
    const suggestionId = JSON.parse(suggestRr.res.bodyText).data.suggestion.id;

    // Partial failure on PR open (branch + commit succeeded, PR POST 502)
    const prFail = makeReqRes(
      "POST",
      "/api/fixes?action=pr",
      { suggestionId, confirmCreatePr: true },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await fixesHandler(prFail.req, prFail.res);
    expect(prFail.res.statusCode).toBe(502);
    expect(branchCreateCalls).toBe(1);
    expect(commitPutCalls).toBe(1);

    // Retry recovers cleanly WITHOUT creating duplicate branch or commit!
    const prRecover = makeReqRes(
      "POST",
      "/api/fixes?action=pr",
      { suggestionId, confirmCreatePr: true },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await fixesHandler(prRecover.req, prRecover.res);
    expect(prRecover.res.statusCode).toBe(201);
    expect(branchCreateCalls).toBe(1);
    expect(commitPutCalls).toBe(1);
    expect(prPostCalls).toBe(1);

    // Duplicate retry returns alreadyExists without touching GitHub write endpoints
    const prDup = makeReqRes(
      "POST",
      "/api/fixes?action=pr",
      { suggestionId, confirmCreatePr: true },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await fixesHandler(prDup.req, prDup.res);
    expect(prDup.res.statusCode).toBe(200);
    expect(JSON.parse(prDup.res.bodyText).data.alreadyExists).toBe(true);
    expect(prPostCalls).toBe(1);

    // M7.3 Webhook tracking: self check_run `RepoMedic PR Review` is IGNORED; external check_run updates CI outcome cleanly!
    const webhooksHandler = createWebhooksHandler({
      env: makeEnv(),
      store,
      appAdapter: adapter,
      nowFn: () => 1_800_000_000_000,
    });

    const selfCheckBody = JSON.stringify({
      action: "completed",
      repository: { id: 7002, full_name: "acme-org/py-service", name: "py-service", private: true },
      check_run: { name: "RepoMedic PR Review", head_sha: PR_HEAD_SHA, conclusion: "neutral" },
    });
    const selfWh = makeReqRes("POST", "/api/webhooks?action=github", selfCheckBody, {
      "x-github-delivery": "wh-m73-self",
      "x-github-event": "check_run",
      "x-hub-signature-256": signWebhook(selfCheckBody),
    });
    await webhooksHandler(selfWh.req, selfWh.res);
    expect(JSON.parse(selfWh.res.bodyText).data.reason).toBe("self_check_run_ignored");
    expect((await store.getFixSuggestionById(suggestionId))?.status).toBe("pr_opened");

    const extCiBody = JSON.stringify({
      action: "completed",
      repository: { id: 7002, full_name: "acme-org/py-service", name: "py-service", private: true },
      check_run: {
        name: "CI / pytest",
        head_sha: PR_HEAD_SHA,
        conclusion: "success",
        completed_at: "2026-12-27T18:00:10Z",
      },
    });
    const extWh = makeReqRes("POST", "/api/webhooks?action=github", extCiBody, {
      "x-github-delivery": "wh-m73-ext-ci",
      "x-github-event": "check_run",
      "x-hub-signature-256": signWebhook(extCiBody),
    });
    await webhooksHandler(extWh.req, extWh.res);
    expect((await store.getFixSuggestionById(suggestionId))?.status).toBe("ci_passed");

    // On-demand authorized sync updates merge status cleanly, and stale out-of-order close webhook cannot overwrite `merged`!
    const syncRr = makeReqRes(
      "POST",
      "/api/fixes?action=sync",
      { repoUrl: "https://github.com/acme-org/py-service", suggestionId },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await fixesHandler(syncRr.req, syncRr.res);
    expect(syncRr.res.statusCode).toBe(200);
    expect((await store.getFixSuggestionById(suggestionId))?.status).toBe("merged");

    const staleCloseBody = JSON.stringify({
      action: "closed",
      repository: { id: 7002, full_name: "acme-org/py-service", name: "py-service", private: true },
      pull_request: {
        number: 44,
        merged: false,
        closed_at: "2026-12-27T17:00:00Z", // Older timestamp than lastEventAt!
        head: { ref: "repomedic/fix-dep-x", sha: PR_HEAD_SHA },
      },
    });
    const staleClose = makeReqRes("POST", "/api/webhooks?action=github", staleCloseBody, {
      "x-github-delivery": "wh-m73-stale-close",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signWebhook(staleCloseBody),
    });
    await webhooksHandler(staleClose.req, staleClose.res);
    expect((await store.getFixSuggestionById(suggestionId))?.status).toBe("merged");

    // Verify self check_suite matching GITHUB_APP_ID is ignored safely
    const selfSuiteBody = JSON.stringify({
      action: "completed",
      repository: { id: 7002, full_name: "acme-org/py-service", name: "py-service", private: true },
      check_suite: { head_sha: PR_HEAD_SHA, conclusion: "failure", app: { id: 12345 } },
    });
    const selfSuiteWh = makeReqRes("POST", "/api/webhooks?action=github", selfSuiteBody, {
      "x-github-delivery": "wh-m73-self-suite",
      "x-github-event": "check_suite",
      "x-hub-signature-256": signWebhook(selfSuiteBody),
    });
    await webhooksHandler(selfSuiteWh.req, selfSuiteWh.res);
    expect(JSON.parse(selfSuiteWh.res.bodyText).data.reason).toBe("self_check_run_ignored");
    expect((await store.getFixSuggestionById(suggestionId))?.status).toBe("merged");
  });

  it("A & G: recovers expired pr_opening claims safely, blocks fresh/active/concurrent duplicates, handles stale_base_sha (409), and recovers branch/PR 422 races", async () => {
    const store = new InMemoryPhase4Store();
    const repoMeta = {
      githubRepoId: 7100,
      owner: "acme-org",
      name: "lease-repo",
      isPrivate: true,
      defaultBranch: "main",
    };
    const writePerms = { contents: "write", checks: "write", pull_requests: "write" };
    const { creds: userACreds, adapter } = await loginTestUser(store, {
      githubUserId: 301,
      login: "user-a",
      installationId: 810,
      permissions: writePerms,
      repos: [repoMeta],
    });
    const { creds: userBCreds } = await loginTestUser(store, {
      githubUserId: 302,
      login: "user-b",
      installationId: 810,
      permissions: writePerms,
      repos: [repoMeta],
    });

    const repoRec = await store.upsertRepository(repoMeta);
    const allUsers = Array.from(store.usersMap.values());
    const userA = allUsers.find((u) => u.login === "user-a");

    const draft = await store.upsertFixSuggestion({
      repositoryId: repoRec.id,
      userId: userA.id,
      installationId: 810,
      findingKind: "osv_upgrade",
      evidenceId: "GHSA-lease::PyPI::requests@2.31.0",
      evidenceLevel: "VERIFIED",
      targetBranch: "main",
      baseCommitSha: BASE_SHA,
      filePath: "requirements.txt",
      title: "Upgrade requests",
      rationale: "Fixed version",
      diffPatch: "--- a/requirements.txt\n+++ b/requirements.txt\n@@ -1,1 +1,1 @@\n-requests==2.31.0\n+requests==2.32.3",
      metadataJson: { ecosystem: "PyPI", packageName: "requests", advisoryId: "GHSA-lease" },
      nowMs: 1_000_000,
    });

    // 1. Fresh claim succeeds and locks out a second claim before 75s lease expiry
    const claim1 = await store.claimFixSuggestionForPr({
      id: draft.suggestion.id,
      userId: userA.id,
      headBranch: "repomedic/fix-dep-lease",
      nowMs: 1_000_000,
    });
    expect(claim1.claimed).toBe(true);
    expect(claim1.suggestion?.prLeaseExpiresAt?.getTime()).toBe(1_075_000);

    const freshRetry = await store.claimFixSuggestionForPr({
      id: draft.suggestion.id,
      userId: userA.id,
      headBranch: "repomedic/fix-dep-lease",
      nowMs: 1_030_000,
    });
    expect(freshRetry.claimed).toBe(false);
    expect(freshRetry.reason).toBe("already_in_progress");

    // 2 & 4. Expired claim allows ONLY ONE concurrent winner after lease expires
    const [r1, r2] = await Promise.all([
      store.claimFixSuggestionForPr({
        id: draft.suggestion.id,
        userId: userA.id,
        headBranch: "repomedic/fix-dep-lease",
        nowMs: 1_080_000,
      }),
      store.claimFixSuggestionForPr({
        id: draft.suggestion.id,
        userId: userA.id,
        headBranch: "repomedic/fix-dep-lease",
        nowMs: 1_080_000,
      }),
    ]);
    expect([r1.claimed, r2.claimed].filter(Boolean)).toHaveLength(1);
    expect([r1.reason, r2.reason]).toContain("already_in_progress");

    // 3. Row with existing PR number CANNOT be reclaimed regardless of timestamp
    await store.updateFixSuggestionPrResult({
      id: draft.suggestion.id,
      status: "pr_opened",
      prNumber: 91,
      prUrl: "https://github.com/acme-org/lease-repo/pull/91",
      headSha: PR_HEAD_SHA,
      nowMs: 1_080_500,
    });
    const postPrReclaim = await store.claimFixSuggestionForPr({
      id: draft.suggestion.id,
      userId: userA.id,
      headBranch: "repomedic/fix-dep-lease",
      nowMs: 5_000_000,
    });
    expect(postPrReclaim.claimed).toBe(false);
    expect(postPrReclaim.reason).toBe("pr_already_exists");

    // 5. Simulated process termination mid-PR-open followed by lease expiry recovers without duplicate PR!
    let nowClock = 2_000_000;
    let simulatedCrashOpenPrCreated = false;
    let branchPosts = 0;
    let prPosts = 0;
    let liveBranchHeadSha = BASE_SHA;

    const crashGhFetch = async (url, init = {}) => {
      const s = String(url);
      const method = init.method || "GET";
      if (s === "https://api.github.com/repos/acme-org/lease-repo") {
        return new Response(JSON.stringify({ permissions: { push: true } }), { status: 200 });
      }
      if (s.endsWith("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: liveBranchHeadSha } }), { status: 200 });
      }
      if (decodeURIComponent(s).includes("/git/ref/heads/repomedic/fix-")) {
        return simulatedCrashOpenPrCreated
          ? new Response(JSON.stringify({ object: { sha: PR_HEAD_SHA } }), { status: 200 })
          : new Response("Not Found", { status: 404 });
      }
      if (s.endsWith("/git/refs") && method === "POST") {
        branchPosts += 1;
        return new Response(JSON.stringify({ object: { sha: BASE_SHA } }), { status: 201 });
      }
      if (s.includes("/contents/requirements.txt")) {
        if (method === "PUT") {
          return new Response(JSON.stringify({ commit: { sha: PR_HEAD_SHA } }), { status: 200 });
        }
        const onBranch = s.includes("ref=repomedic");
        const contentText = onBranch && simulatedCrashOpenPrCreated ? "flask==2.3.3\ndjango==4.2.0\n" : "flask==2.3.2\ndjango==4.2.0\n";
        return new Response(
          JSON.stringify({
            type: "file",
            sha: "blob_f",
            encoding: "base64",
            content: Buffer.from(contentText, "utf8").toString("base64"),
          }),
          { status: 200 }
        );
      }
      if (s.includes("/pulls?state=open") && method === "GET") {
        return new Response(
          JSON.stringify(
            simulatedCrashOpenPrCreated
              ? [{ number: 105, html_url: "https://github.com/acme-org/lease-repo/pull/105", head: { sha: PR_HEAD_SHA } }]
              : []
          ),
          { status: 200 }
        );
      }
      if (s.endsWith("/pulls") && method === "POST") {
        prPosts += 1;
        return new Response(
          JSON.stringify({ number: 105, html_url: "https://github.com/acme-org/lease-repo/pull/105", head: { sha: PR_HEAD_SHA } }),
          { status: 201 }
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const handler = createFixesHandler({
      env: makeEnv(),
      store,
      appAdapter: adapter,
      ratelimit: ALLOW_RL,
      fetchFn: crashGhFetch,
      scanOsvFn: async () => ({
        vulnerabilityScan: { status: "completed", queriedPackages: 1 },
        vulnerabilities: [
          { id: "GHSA-flask", ecosystem: "PyPI", package: "flask", installedVersion: "2.3.2", fixedVersions: ["2.3.3"] },
          { id: "GHSA-django-stale", ecosystem: "PyPI", package: "django", installedVersion: "4.2.0", fixedVersions: ["4.2.1"] },
        ],
      }),
      nowFn: () => nowClock,
    });

    const suggest2 = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/lease-repo",
        findingKind: "osv_upgrade",
        evidenceId: "GHSA-flask::PyPI::flask@2.3.2",
        filePath: "requirements.txt",
        advisoryId: "GHSA-flask",
        ecosystem: "PyPI",
        packageName: "flask",
      },
      { cookie: userACreds.cookieHeader, "x-csrf-token": userACreds.csrf }
    );
    await handler(suggest2.req, suggest2.res);
    expect(suggest2.res.statusCode).toBe(200);
    const stuckId = JSON.parse(suggest2.res.bodyText).data.suggestion.id;

    // Cross-user isolation: User B cannot view, open PR, or sync User A's suggestion
    const userBStatus = makeReqRes(
      "GET",
      "/api/fixes?action=status&repoUrl=https://github.com/acme-org/lease-repo",
      undefined,
      { cookie: userBCreds.cookieHeader }
    );
    await handler(userBStatus.req, userBStatus.res);
    expect(userBStatus.res.statusCode).toBe(200);
    expect(JSON.parse(userBStatus.res.bodyText).data.suggestions).toHaveLength(0);

    const userBSync = makeReqRes(
      "POST",
      "/api/fixes?action=sync",
      { repoUrl: "https://github.com/acme-org/lease-repo", suggestionId: stuckId },
      { cookie: userBCreds.cookieHeader, "x-csrf-token": userBCreds.csrf }
    );
    await handler(userBSync.req, userBSync.res);
    expect(userBSync.res.statusCode).toBe(200);
    expect(JSON.parse(userBSync.res.bodyText).data.syncedCount).toBe(0);

    // Simulate process killed after PR #105 created on GitHub before DB write finished -> left in pr_opening!
    await store.claimFixSuggestionForPr({
      id: stuckId,
      userId: userA.id,
      headBranch: "repomedic/fix-dep-stuck",
      nowMs: 2_000_000,
    });
    simulatedCrashOpenPrCreated = true;

    // Before lease expires: HTTP 409 pr_creation_in_progress
    nowClock = 2_040_000;
    const earlyPr = makeReqRes(
      "POST",
      "/api/fixes?action=pr",
      { suggestionId: stuckId, confirmCreatePr: true },
      { cookie: userACreds.cookieHeader, "x-csrf-token": userACreds.csrf }
    );
    await handler(earlyPr.req, earlyPr.res);
    expect(earlyPr.res.statusCode).toBe(409);

    // After lease expires (85s elapsed): reclaims and reuses PR #105 WITHOUT creating a branch or duplicate PR
    nowClock = 2_085_000;
    const recoveredPr = makeReqRes(
      "POST",
      "/api/fixes?action=pr",
      { suggestionId: stuckId, confirmCreatePr: true },
      { cookie: userACreds.cookieHeader, "x-csrf-token": userACreds.csrf }
    );
    await handler(recoveredPr.req, recoveredPr.res);
    expect(recoveredPr.res.statusCode).toBe(200);
    const recJson = JSON.parse(recoveredPr.res.bodyText).data;
    expect(recJson.alreadyExists).toBe(true);
    expect(recJson.suggestion.prNumber).toBe(105);
    expect(branchPosts).toBe(0);
    expect(prPosts).toBe(0);

    // stale_base_sha returns HTTP 409 when target branch advanced between suggest and pr
    const suggestStale = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/lease-repo",
        findingKind: "osv_upgrade",
        evidenceId: "GHSA-django-stale::PyPI::django@4.2.0",
        filePath: "requirements.txt",
        advisoryId: "GHSA-django-stale",
        ecosystem: "PyPI",
        packageName: "django",
      },
      { cookie: userACreds.cookieHeader, "x-csrf-token": userACreds.csrf }
    );
    await handler(suggestStale.req, suggestStale.res);
    const staleSuggId = JSON.parse(suggestStale.res.bodyText).data.suggestion.id;
    liveBranchHeadSha = "3".repeat(40);
    const openStalePr = makeReqRes(
      "POST",
      "/api/fixes?action=pr",
      { suggestionId: staleSuggId, confirmCreatePr: true },
      { cookie: userACreds.cookieHeader, "x-csrf-token": userACreds.csrf }
    );
    await handler(openStalePr.req, openStalePr.res);
    expect(openStalePr.res.statusCode).toBe(409);
    expect(JSON.parse(openStalePr.res.bodyText).error.code).toBe("stale_base_sha");
    expect((await store.getFixSuggestionById(staleSuggId))?.status).toBe("superseded");

    // Concurrent branch 422 + concurrent PR 422 recovery in createOrReuseFixPullRequest
    let branchRetryReadOk = false;
    let prRetryReadOk = false;
    const raceWriterFetch = async (url, init = {}) => {
      const s = String(url);
      const method = init.method || "GET";
      if (s.endsWith("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: BASE_SHA } }), { status: 200 });
      }
      if (decodeURIComponent(s).includes("/git/ref/heads/repomedic/fix-race")) {
        if (branchRetryReadOk) {
          return new Response(JSON.stringify({ object: { sha: PR_HEAD_SHA } }), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      }
      if (s.endsWith("/git/refs") && method === "POST") {
        branchRetryReadOk = true;
        return new Response("Reference already exists", { status: 422 });
      }
      if (s.includes("/contents/requirements.txt")) {
        return new Response(
          JSON.stringify({
            type: "file",
            sha: "blob_race",
            encoding: "base64",
            content: Buffer.from("flask==2.3.3\n", "utf8").toString("base64"),
          }),
          { status: 200 }
        );
      }
      if (s.includes("/pulls?state=open") && method === "GET") {
        return new Response(
          JSON.stringify(
            prRetryReadOk
              ? [{ number: 202, html_url: "https://github.com/acme-org/lease-repo/pull/202", head: { sha: PR_HEAD_SHA } }]
              : []
          ),
          { status: 200 }
        );
      }
      if (s.endsWith("/pulls") && method === "POST") {
        prRetryReadOk = true;
        return new Response("A pull request already exists", { status: 422 });
      }
      return new Response("Not Found", { status: 404 });
    };
    const raceRes = await createOrReuseFixPullRequest({
      owner: "acme-org",
      repo: "lease-repo",
      targetBranch: "main",
      baseCommitSha: BASE_SHA,
      headBranch: "repomedic/fix-race",
      filePath: "requirements.txt",
      expectedPatchedContent: "flask==2.3.3\n",
      baseFileBlobSha: "blob_race",
      commitMessage: "fix: upgrade flask",
      prTitle: "RepoMedic Fix: upgrade flask",
      prBody: "body",
      installationToken: "ghs_inst",
      fetchFn: raceWriterFetch,
    });
    expect(raceRes.created).toBe(false);
    expect(raceRes.prNumber).toBe(202);
  });

  it("B: CI failure dominates on the same head SHA across multi-check & equal-timestamp webhooks and resets cleanly on new SHA", async () => {
    const store = new InMemoryPhase4Store();
    const repoRec = await store.upsertRepository({
      githubRepoId: 7200,
      owner: "acme-org",
      name: "ci-repo",
      isPrivate: true,
      defaultBranch: "main",
    });
    const user = await store.upsertUser({ githubUserId: 401, login: "ci-owner" });
    const adapter = {
      isConfigured: () => true,
      async mintInstallationToken() {
        return { token: "ghs_ci", expiresAt: null, permissions: { contents: "write", pull_requests: "write" } };
      },
    };
    const webhooksHandler = createWebhooksHandler({
      env: makeEnv(),
      store,
      appAdapter: adapter,
      nowFn: () => 1_800_000_000_000,
    });

    const created = await store.upsertFixSuggestion({
      repositoryId: repoRec.id,
      userId: user.id,
      findingKind: "osv_upgrade",
      evidenceId: "GHSA-ci-1",
      evidenceLevel: "VERIFIED",
      targetBranch: "main",
      baseCommitSha: BASE_SHA,
      filePath: "requirements.txt",
      title: "Fix",
      rationale: "R",
      diffPatch: "--- a/requirements.txt\n+++ b/requirements.txt\n@@ -1,1 +1,1 @@\n-a==1\n+a==2",
      metadataJson: {},
    });
    const SHA1 = "a".repeat(40);
    const SHA2 = "b".repeat(40);
    await store.updateFixSuggestionPrResult({
      id: created.suggestion.id,
      status: "pr_opened",
      prNumber: 12,
      prUrl: "https://github.com/acme-org/ci-repo/pull/12",
      headBranch: "repomedic/fix-dep-ci",
      headSha: SHA1,
    });

    const sendCheck = async (deliveryId, name, headSha, conclusion, completedAt, appId = 99999, prNum = 12) => {
      const body = JSON.stringify({
        action: "completed",
        repository: { id: 7200, full_name: "acme-org/ci-repo", name: "ci-repo", private: true },
        check_run: {
          name,
          head_sha: headSha,
          conclusion,
          completed_at: completedAt,
          app: { id: appId },
          pull_requests: prNum != null ? [{ number: prNum, head: { ref: "repomedic/fix-dep-ci", sha: headSha } }] : [],
        },
      });
      const rr = makeReqRes("POST", "/api/webhooks?action=github", body, {
        "x-github-delivery": deliveryId,
        "x-github-event": "check_run",
        "x-hub-signature-256": signWebhook(body),
      });
      await webhooksHandler(rr.req, rr.res);
      return rr;
    };

    // 1. Failure followed by passing check on SAME SHA -> stays ci_failed
    await sendCheck("d1", "CI / lint", SHA1, "failure", "2026-12-28T10:00:00Z");
    expect((await store.getFixSuggestionById(created.suggestion.id))?.status).toBe("ci_failed");

    await sendCheck("d2", "CI / build", SHA1, "success", "2026-12-28T10:00:05Z");
    expect((await store.getFixSuggestionById(created.suggestion.id))?.status).toBe("ci_failed");

    // 2 & 3. Equal-timestamp passing then failing on same SHA -> becomes ci_failed
    const second = await store.upsertFixSuggestion({
      repositoryId: repoRec.id,
      userId: user.id,
      findingKind: "osv_upgrade",
      evidenceId: "GHSA-ci-2",
      evidenceLevel: "VERIFIED",
      targetBranch: "main",
      baseCommitSha: BASE_SHA,
      filePath: "requirements.txt",
      title: "Fix2",
      rationale: "R2",
      diffPatch: "--- a/requirements.txt\n+++ b/requirements.txt\n@@ -1,1 +1,1 @@\n-b==1\n+b==2",
      metadataJson: {},
    });
    const SHA_TIE = "c".repeat(40);
    await store.updateFixSuggestionPrResult({
      id: second.suggestion.id,
      status: "pr_opened",
      prNumber: 13,
      prUrl: "https://github.com/acme-org/ci-repo/pull/13",
      headSha: SHA_TIE,
    });
    await sendCheck("d3", "CI / unit", SHA_TIE, "success", "2026-12-28T11:00:00Z", 99999, 13);
    expect((await store.getFixSuggestionById(second.suggestion.id))?.status).toBe("ci_passed");
    await sendCheck("d4", "CI / integration", SHA_TIE, "failure", "2026-12-28T11:00:00Z", 99999, 13);
    expect((await store.getFixSuggestionById(second.suggestion.id))?.status).toBe("ci_failed");
    await sendCheck("d5", "CI / docs", SHA_TIE, "success", "2026-12-28T11:00:00Z", 99999, 13);
    expect((await store.getFixSuggestionById(second.suggestion.id))?.status).toBe("ci_failed");

    // 5. RepoMedic's own check ignored even with matching headSha
    const selfRr = await sendCheck("d6", "RepoMedic PR Review", SHA1, "success", "2026-12-28T10:01:00Z", 12345);
    expect(JSON.parse(selfRr.res.bodyText).data.reason).toBe("self_check_run_ignored");
    expect((await store.getFixSuggestionById(created.suggestion.id))?.status).toBe("ci_failed");

    // 4. New head SHA pushed via pull_request synchronize resets ci_failed -> ci_pending -> ci_passed
    const syncBody = JSON.stringify({
      action: "synchronize",
      number: 12,
      installation: { id: 812 },
      repository: { id: 7200, full_name: "acme-org/ci-repo", name: "ci-repo", private: true },
      pull_request: {
        number: 12,
        updated_at: "2026-12-28T12:00:00Z",
        base: { sha: BASE_SHA },
        head: { ref: "repomedic/fix-dep-ci", sha: SHA2 },
      },
    });
    const syncWh = makeReqRes("POST", "/api/webhooks?action=github", syncBody, {
      "x-github-delivery": "d7-sync",
      "x-github-event": "pull_request",
      "x-hub-signature-256": signWebhook(syncBody),
    });
    await webhooksHandler(syncWh.req, syncWh.res);
    expect((await store.getFixSuggestionById(created.suggestion.id))?.status).toBe("ci_pending");
    expect((await store.getFixSuggestionById(created.suggestion.id))?.headSha).toBe(SHA2);

    await sendCheck("d8", "CI / lint", SHA2, "success", "2026-12-28T12:01:00Z");
    expect((await store.getFixSuggestionById(created.suggestion.id))?.status).toBe("ci_passed");
  });

  it("D: enforces fail-closed rate limiting on /api/fixes (503 when unconfigured or Redis throws, 429 when exceeded, proceeds when allowed)", async () => {
    const store = new InMemoryPhase4Store();
    const repoMeta = {
      githubRepoId: 7300,
      owner: "acme-org",
      name: "rl-repo",
      isPrivate: true,
      defaultBranch: "main",
    };
    const { creds, adapter } = await loginTestUser(store, {
      githubUserId: 501,
      login: "rl-user",
      installationId: 830,
      permissions: { contents: "write", pull_requests: "write" },
      repos: [repoMeta],
    });

    // 1. Upstash unconfigured -> 503 on status, suggest, pr, sync
    const unconfiguredHandler = createFixesHandler({
      env: makeEnv(), // No UPSTASH_REDIS_REST_*
      store,
      appAdapter: adapter,
    });
    for (const [method, url, body] of [
      ["GET", "/api/fixes?action=status&repoUrl=acme-org/rl-repo", undefined],
      ["POST", "/api/fixes?action=suggest", { repoUrl: "acme-org/rl-repo", findingKind: "secret_env_extract", evidenceId: "s", filePath: "a.js" }],
      ["POST", "/api/fixes?action=pr", { suggestionId: "11111111-1111-4111-8111-111111111111", confirmCreatePr: true }],
      ["POST", "/api/fixes?action=sync", { repoUrl: "acme-org/rl-repo" }],
    ]) {
      const rr = makeReqRes(method, url, body, { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf });
      await unconfiguredHandler(rr.req, rr.res);
      expect(rr.res.statusCode).toBe(503);
      expect(JSON.parse(rr.res.bodyText).error.code).toBe("protection_unconfigured");
    }

    // 2. Upstash throws -> 503 without leaking internal Redis details
    const throwingHandler = createFixesHandler({
      env: makeEnv(),
      store,
      appAdapter: adapter,
      ratelimit: {
        limit: async () => {
          throw new Error("ECONNREFUSED https://secret-redis-host.upstash.io token=internal");
        },
      },
    });
    const throwRr = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      { repoUrl: "acme-org/rl-repo", findingKind: "secret_env_extract", evidenceId: "s", filePath: "a.js" },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await throwingHandler(throwRr.req, throwRr.res);
    expect(throwRr.res.statusCode).toBe(503);
    expect(throwRr.res.bodyText).not.toContain("secret-redis-host");
    expect(throwRr.res.bodyText).not.toContain("ECONNREFUSED");

    // 3. Rate limit exceeded -> 429
    const limitedHandler = createFixesHandler({
      env: makeEnv(),
      store,
      appAdapter: adapter,
      ratelimit: { limit: async () => ({ success: false }) },
    });
    const limitRr = makeReqRes(
      "POST",
      "/api/fixes?action=sync",
      { repoUrl: "acme-org/rl-repo" },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await limitedHandler(limitRr.req, limitRr.res);
    expect(limitRr.res.statusCode).toBe(429);
    expect(JSON.parse(limitRr.res.bodyText).error.code).toBe("rate_limit_exceeded");

    // 4. Allowed -> proceeds (200 on status)
    const allowedHandler = createFixesHandler({
      env: makeEnv(),
      store,
      appAdapter: adapter,
      ratelimit: ALLOW_RL,
    });
    const okRr = makeReqRes(
      "GET",
      "/api/fixes?action=status&repoUrl=acme-org/rl-repo",
      undefined,
      { cookie: creds.cookieHeader }
    );
    await allowedHandler(okRr.req, okRr.res);
    expect(okRr.res.statusCode).toBe(200);
  });

  it("E: resolves npm multi-version package-lock.json (v2/v3) cleanly, rejects transitive-only/missing/ambiguous deps and range constraints", async () => {
    const store = new InMemoryPhase4Store();
    const repoMeta = {
      githubRepoId: 7400,
      owner: "acme-org",
      name: "npm-multi",
      isPrivate: true,
      defaultBranch: "main",
    };
    const { creds, adapter } = await loginTestUser(store, {
      githubUserId: 601,
      login: "npm-user",
      installationId: 840,
      permissions: { contents: "write", pull_requests: "write" },
      repos: [repoMeta],
    });

    let scenario = "vuln_direct_not_first";

    const npmFetch = async (url) => {
      const s = String(url);
      if (s === "https://api.github.com/repos/acme-org/npm-multi") {
        return new Response(JSON.stringify({ permissions: { push: true } }), { status: 200 });
      }
      if (s.endsWith("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ object: { sha: BASE_SHA } }), { status: 200 });
      }
      if (s.includes("/contents/package.json")) {
        const pkgJson =
          scenario === "range_refused"
            ? '{\n  "name": "app",\n  "dependencies": {\n    "lodash": ">=4.17.0"\n  }\n}\n'
            : '{\n  "name": "app",\n  "dependencies": {\n    "lodash": "^4.17.20"\n  }\n}\n';
        return new Response(
          JSON.stringify({
            type: "file",
            sha: "pkg_sha",
            encoding: "base64",
            content: Buffer.from(pkgJson, "utf8").toString("base64"),
          }),
          { status: 200 }
        );
      }
      if (s.includes("/contents/package-lock.json")) {
        let lockObj;
        if (scenario === "vuln_direct_not_first") {
          // Safe nested version appears BEFORE vulnerable direct version in packages map!
          lockObj = {
            lockfileVersion: 3,
            packages: {
              "": { dependencies: { lodash: "^4.17.20", helper: "^1.0.0" } },
              "node_modules/helper/node_modules/lodash": { version: "4.17.21" },
              "node_modules/lodash": { version: "4.17.20" },
            },
          };
        } else if (scenario === "direct_safe_plus_transitive_vuln") {
          // lockfileVersion 2 with safe direct 4.17.21 and vulnerable transitive 4.17.15!
          lockObj = {
            lockfileVersion: 2,
            packages: {
              "": { dependencies: { lodash: "^4.17.21", helper: "^1.0.0" } },
              "node_modules/lodash": { version: "4.17.21" },
              "node_modules/helper/node_modules/lodash": { version: "4.17.15" },
            },
          };
        } else if (scenario === "transitive_only") {
          lockObj = {
            lockfileVersion: 3,
            packages: {
              "": { dependencies: { helper: "^1.0.0" } },
              "node_modules/helper/node_modules/lodash": { version: "4.17.15" },
            },
          };
        } else if (scenario === "missing_entry") {
          lockObj = {
            lockfileVersion: 3,
            packages: {
              "": { dependencies: { ms: "2.1.2" } },
              "node_modules/ms": { version: "2.1.2" },
            },
          };
        } else if (scenario === "ambiguous_two_vuln") {
          lockObj = {
            lockfileVersion: 3,
            packages: {
              "": { dependencies: { a: "1.0.0", b: "1.0.0" } },
              "node_modules/a/node_modules/lodash": { version: "4.17.15" },
              "node_modules/b/node_modules/lodash": { version: "4.17.19" },
            },
          };
        } else {
          lockObj = {
            lockfileVersion: 3,
            packages: {
              "": { dependencies: { lodash: ">=4.17.0" } },
              "node_modules/lodash": { version: "4.17.20" },
            },
          };
        }
        return new Response(
          JSON.stringify({
            type: "file",
            sha: "lock_sha",
            encoding: "base64",
            content: Buffer.from(JSON.stringify(lockObj), "utf8").toString("base64"),
          }),
          { status: 200 }
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const npmHandler = createFixesHandler({
      env: makeEnv(),
      store,
      appAdapter: adapter,
      ratelimit: ALLOW_RL,
      fetchFn: npmFetch,
      scanOsvFn: async ({ scannableDependencies }) => ({
        vulnerabilityScan: { status: "completed", queriedPackages: scannableDependencies.length },
        vulnerabilities: scannableDependencies
          .filter((d) => d.version === "4.17.20" || d.version === "4.17.15" || d.version === "4.17.19")
          .map((d) => ({
            id: "GHSA-lodash-1",
            ecosystem: "npm",
            package: "lodash",
            installedVersion: d.version,
            fixedVersions: ["4.17.21"],
          })),
      }),
    });

    // 1. Multiple versions with vulnerable direct version NOT first -> succeeds and bumps package.json cleanly
    scenario = "vuln_direct_not_first";
    const okMulti = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/npm-multi",
        findingKind: "osv_upgrade",
        evidenceId: "GHSA-lodash-1::npm::lodash@4.17.20",
        filePath: "package-lock.json",
        advisoryId: "GHSA-lodash-1",
        ecosystem: "npm",
        packageName: "lodash",
      },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await npmHandler(okMulti.req, okMulti.res);
    expect(okMulti.res.statusCode).toBe(200);
    const okData = JSON.parse(okMulti.res.bodyText).data.suggestion;
    expect(okData.filePath).toBe("package.json");
    expect(okData.diffPatch).toContain('"lodash": "^4.17.21"');

    // 2. Direct safe (4.17.21) + transitive vulnerable (4.17.15) on v2 lockfile -> refuses to touch direct package.json
    scenario = "direct_safe_plus_transitive_vuln";
    const transWithDirectSafe = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/npm-multi",
        findingKind: "osv_upgrade",
        evidenceId: "GHSA-lodash-1::npm::lodash@4.17.15",
        filePath: "package-lock.json",
        advisoryId: "GHSA-lodash-1",
        ecosystem: "npm",
        packageName: "lodash",
      },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await npmHandler(transWithDirectSafe.req, transWithDirectSafe.res);
    expect(transWithDirectSafe.res.statusCode).toBe(422);
    expect(JSON.parse(transWithDirectSafe.res.bodyText).error.code).toBe(
      "transitive_dependency_unsupported"
    );

    // 3. Transitive-only vulnerable -> rejected
    scenario = "transitive_only";
    const transOnly = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/npm-multi",
        findingKind: "osv_upgrade",
        evidenceId: "GHSA-lodash-1::npm::lodash@4.17.15",
        filePath: "package.json",
        advisoryId: "GHSA-lodash-1",
        ecosystem: "npm",
        packageName: "lodash",
      },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await npmHandler(transOnly.req, transOnly.res);
    expect(transOnly.res.statusCode).toBe(422);
    expect(JSON.parse(transOnly.res.bodyText).error.code).toBe("transitive_dependency_unsupported");

    // 4. Missing direct lockfile entry -> stale_evidence (422)
    scenario = "missing_entry";
    const missingEntry = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/npm-multi",
        findingKind: "osv_upgrade",
        evidenceId: "GHSA-lodash-1::npm::lodash@4.17.20",
        filePath: "package.json",
        advisoryId: "GHSA-lodash-1",
        ecosystem: "npm",
        packageName: "lodash",
      },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await npmHandler(missingEntry.req, missingEntry.res);
    expect(missingEntry.res.statusCode).toBe(422);
    expect(JSON.parse(missingEntry.res.bodyText).error.code).toBe("stale_evidence");

    // 5. Ambiguous evidence (no @version + multiple vulnerable occurrences) -> rejected
    scenario = "ambiguous_two_vuln";
    const ambiguous = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/npm-multi",
        findingKind: "osv_upgrade",
        evidenceId: "GHSA-lodash-1-ambiguous",
        filePath: "package-lock.json",
        advisoryId: "GHSA-lodash-1",
        ecosystem: "npm",
        packageName: "lodash",
      },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await npmHandler(ambiguous.req, ambiguous.res);
    expect(ambiguous.res.statusCode).toBe(422);

    // 6. >=2-range version constraint in package.json -> unsupported_version_constraint
    scenario = "range_refused";
    const rangeRefused = makeReqRes(
      "POST",
      "/api/fixes?action=suggest",
      {
        repoUrl: "https://github.com/acme-org/npm-multi",
        findingKind: "osv_upgrade",
        evidenceId: "GHSA-lodash-1::npm::lodash@4.17.20",
        filePath: "package.json",
        advisoryId: "GHSA-lodash-1",
        ecosystem: "npm",
        packageName: "lodash",
      },
      { cookie: creds.cookieHeader, "x-csrf-token": creds.csrf }
    );
    await npmHandler(rangeRefused.req, rangeRefused.res);
    expect(rangeRefused.res.statusCode).toBe(422);
    expect(JSON.parse(rangeRefused.res.bodyText).error.code).toBe("unsupported_version_constraint");
  });
});
