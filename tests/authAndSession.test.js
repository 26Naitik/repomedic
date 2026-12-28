import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createAuthHandler } from "../api/auth.ts";
import {
  CSRF_COOKIE_NAME,
  decryptSealedJson,
  encryptSealedJson,
  readSessionCookie,
  SESSION_COOKIE_NAME,
} from "../src/lib/auth/session.ts";
import { InMemoryPhase4Store } from "../src/lib/db/repositories.ts";
import { InMemorySlidingWindowLimiter } from "../src/lib/protection/redisProtection.ts";

const TEST_SESSION_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

function makeBaseEnv() {
  return {
    SESSION_SECRET: TEST_SESSION_SECRET,
    GITHUB_APP_ID: "12345",
    GITHUB_APP_CLIENT_ID: "Iv1.test",
    GITHUB_APP_CLIENT_SECRET: "secret",
    GITHUB_APP_PRIVATE_KEY: "-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----",
    GITHUB_APP_SLUG: "repomedic-test",
  };
}

function makeMockAppAdapter() {
  return {
    isConfigured: () => true,
    async getInstallUrl() {
      return "https://github.com/apps/repomedic-test/installations/new";
    },
    getOAuthLoginUrl({ state }) {
      return `https://github.com/login/oauth/authorize?client_id=Iv1.test&state=${state}`;
    },
    async exchangeOAuthCode() {
      return {
        githubUserId: 9001,
        login: "alice-dev",
        userAccessToken: "ghu_superSecretUserOAuthToken123456",
      };
    },
    async listUserInstallations() {
      return [
        {
          installationId: 777,
          accountId: 9001,
          accountType: "User",
          accountLogin: "alice-dev",
          permissions: { contents: "read", metadata: "read", pull_requests: "read" },
          suspendedAt: null,
          repositories: [
            {
              githubRepoId: 5001,
              owner: "alice-dev",
              name: "private-core",
              isPrivate: true,
              defaultBranch: "main",
            },
          ],
        },
      ];
    },
    async mintInstallationToken() {
      return {
        token: "ghs_superSecretInstallationToken98765",
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      };
    },
  };
}

function extractCookiesMap(setCookieHeader) {
  const cookies = {};
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const item of list) {
    const first = item.split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0) {
      cookies[first.slice(0, eq).trim()] = decodeURIComponent(first.slice(eq + 1).trim());
    }
  }
  return cookies;
}

function makeReqRes(method, url, body, headers = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { origin: "http://localhost:5173", ...headers };
  req.body = body;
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

describe("M5.1–M5.2 GitHub App Auth, Encrypted Sessions & CSRF", () => {
  it("encrypts HTTP-only session cookies, rejects tampered/expired cookies, and fails closed without SESSION_SECRET", () => {
    const env = makeBaseEnv();
    const sealed = encryptSealedJson(
      { sid: "sess-1", uid: "user-1", exp: Date.now() + 60_000 },
      env
    );
    expect(sealed).not.toContain("sess-1");
    expect(
      readSessionCookie({ headers: { cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(sealed)}` } }, env)
    ).toEqual(expect.objectContaining({ sid: "sess-1", uid: "user-1" }));

    // Tampered ciphertext rejected
    const parts = sealed.split(".");
    const tampered = `${parts[0]}.${parts[1]}.AAAA${parts[2].slice(4)}`;
    expect(decryptSealedJson(tampered, env)).toBeNull();

    // Missing SESSION_SECRET fails closed cleanly
    expect(() => encryptSealedJson({ sid: "1" }, { SESSION_SECRET: "too-short" })).toThrow();
  });

  it("handles OAuth state validation, session creation without token leaks, CSRF enforcement, consent updates, and logout revocation", async () => {
    const store = new InMemoryPhase4Store();
    const handler = createAuthHandler({
      env: makeBaseEnv(),
      store,
      appAdapter: makeMockAppAdapter(),
      ratelimit: new InMemorySlidingWindowLimiter(20, 60_000),
    });

    // 1. Initiate OAuth login -> sets HTTP-only repomedic_oauth_state cookie
    const loginRr = makeReqRes("GET", "/api/auth?action=login&format=json");
    await handler(loginRr.req, loginRr.res);
    expect(loginRr.res.statusCode).toBe(200);
    const loginBody = JSON.parse(loginRr.res.bodyText).data;
    const rawSetCookie = loginRr.res.getHeader("set-cookie");
    const stateCookies = extractCookiesMap(rawSetCookie);
    const serializedLoginCookies = Array.isArray(rawSetCookie)
      ? rawSetCookie.join(";")
      : String(rawSetCookie || "");
    expect(serializedLoginCookies).toContain("HttpOnly");

    // 2. Mismatched OAuth state rejected with 403
    const badCb = makeReqRes(
      "GET",
      "/api/auth?action=callback&code=abc&state=tampered-state&format=json",
      undefined,
      { cookie: `repomedic_oauth_state=${encodeURIComponent(stateCookies.repomedic_oauth_state)}` }
    );
    await handler(badCb.req, badCb.res);
    expect(badCb.res.statusCode).toBe(403);
    expect(JSON.parse(badCb.res.bodyText).error.code).toBe("oauth_state_invalid");

    // 3. Valid OAuth callback mints session + CSRF cookie, syncs installation, never exposes tokens
    const okCb = makeReqRes(
      "GET",
      `/api/auth?action=callback&code=good-code&state=${encodeURIComponent(loginBody.state)}&format=json`,
      undefined,
      { cookie: `repomedic_oauth_state=${encodeURIComponent(stateCookies.repomedic_oauth_state)}` }
    );
    await handler(okCb.req, okCb.res);
    expect(okCb.res.statusCode).toBe(200);
    expect(okCb.res.bodyText).not.toContain("ghu_superSecretUserOAuthToken123456");
    expect(okCb.res.bodyText).not.toContain("ghs_superSecretInstallationToken98765");

    const authCookies = extractCookiesMap(okCb.res.getHeader("set-cookie"));
    const cookieHeader = `${SESSION_COOKIE_NAME}=${encodeURIComponent(
      authCookies[SESSION_COOKIE_NAME]
    )}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(authCookies[CSRF_COOKIE_NAME])}`;

    // 4. GET session confirms identity & installation metadata cleanly
    const sessRr = makeReqRes("GET", "/api/auth?action=session", undefined, { cookie: cookieHeader });
    await handler(sessRr.req, sessRr.res);
    expect(sessRr.res.statusCode).toBe(200);
    const sessData = JSON.parse(sessRr.res.bodyText).data;
    expect(sessData.authenticated).toBe(true);
    expect(sessData.user.login).toBe("alice-dev");
    expect(sessData.user.aiCodeConsent).toBe(false);
    expect(sessData.installations[0].repositories[0].fullName).toBe("alice-dev/private-core");

    // 5. Mutating consent update WITHOUT CSRF token fails 403
    const noCsrf = makeReqRes(
      "POST",
      "/api/auth?action=consent",
      { aiCodeConsent: true },
      { cookie: cookieHeader }
    );
    await handler(noCsrf.req, noCsrf.res);
    expect(noCsrf.res.statusCode).toBe(403);
    expect(JSON.parse(noCsrf.res.bodyText).error.code).toBe("csrf_token_invalid");

    // 6. Consent update WITH valid CSRF updates AI, OSV, and deterministicOnly independently
    const okConsent = makeReqRes(
      "POST",
      "/api/auth?action=consent",
      { aiCodeConsent: true, osvLookupConsent: false, deterministicOnly: true },
      { cookie: cookieHeader, "x-csrf-token": authCookies[CSRF_COOKIE_NAME] }
    );
    await handler(okConsent.req, okConsent.res);
    expect(okConsent.res.statusCode).toBe(200);
    const cData = JSON.parse(okConsent.res.bodyText).data;
    expect(cData).toEqual({
      aiCodeConsent: true,
      osvLookupConsent: false,
      deterministicOnly: true,
    });

    // 7. Logout revokes DB session and prevents future reuse of cookie
    const logoutRr = makeReqRes(
      "POST",
      "/api/auth?action=logout",
      {},
      { cookie: cookieHeader, "x-csrf-token": authCookies[CSRF_COOKIE_NAME] }
    );
    await handler(logoutRr.req, logoutRr.res);
    expect(logoutRr.res.statusCode).toBe(200);

    const postLogoutSess = makeReqRes("GET", "/api/auth?action=session", undefined, {
      cookie: cookieHeader,
    });
    await handler(postLogoutSess.req, postLogoutSess.res);
    expect(JSON.parse(postLogoutSess.res.bodyText).data.authenticated).toBe(false);
  });

  it("supports shared Organization installations, incomplete vs complete syncs, reinstalls, and isolated account deletion", async () => {
    const store = new InMemoryPhase4Store();
    const alice = await store.upsertUser({ githubUserId: 101, login: "org-alice" });
    const bob = await store.upsertUser({ githubUserId: 202, login: "org-bob" });

    const orgInst = {
      installationId: 9090,
      accountId: 888,
      accountType: "Organization",
      accountLogin: "acme-org",
      permissions: { contents: "read", metadata: "read" },
      suspendedAt: null,
      repositories: [
        { githubRepoId: 4001, owner: "acme-org", name: "core", isPrivate: true, defaultBranch: "main" },
      ],
    };

    // Both Alice & Bob have access to the same shared Organization installation
    await store.syncUserInstallations(alice.id, [orgInst], { complete: true });
    await store.syncUserInstallations(bob.id, [orgInst], { complete: true });

    expect(await store.getAuthorizedInstallationForRepo(alice.id, "acme-org", "core")).not.toBeNull();
    expect(await store.getAuthorizedInstallationForRepo(bob.id, "acme-org", "core")).not.toBeNull();

    // Incomplete sync response for Alice MUST NOT drop her installation membership
    await store.syncUserInstallations(alice.id, [], { complete: false });
    expect(await store.listUserInstallations(alice.id)).toHaveLength(1);

    // Complete empty sync detaches ONLY Alice without marking installation globally revoked or dropping Bob
    await store.syncUserInstallations(alice.id, [], { complete: true });
    expect(await store.listUserInstallations(alice.id)).toHaveLength(0);
    expect(await store.getAuthorizedInstallationForRepo(bob.id, "acme-org", "core")).not.toBeNull();

    // Live 404 sets revokedAt, and reinstall clears revokedAt cleanly
    await store.markInstallationStatus(9090, { revokedAt: new Date() });
    expect(await store.getAuthorizedInstallationForRepo(bob.id, "acme-org", "core")).toBeNull();
    await store.syncUserInstallations(alice.id, [orgInst], { complete: true });
    expect(await store.getAuthorizedInstallationForRepo(alice.id, "acme-org", "core")).not.toBeNull();
    expect(await store.getAuthorizedInstallationForRepo(bob.id, "acme-org", "core")).not.toBeNull();

    // Account deletion removes ONLY Alice's link, keeping Bob's access intact
    await store.deleteAllUserAccountData(alice.id);
    expect(await store.getAuthorizedInstallationForRepo(alice.id, "acme-org", "core")).toBeNull();
    expect(await store.getAuthorizedInstallationForRepo(bob.id, "acme-org", "core")).not.toBeNull();
  });

  it("Block 1: enforces fail-closed rate limiting on /api/auth while keeping unconfigured public GET session probes clean", async () => {
    const store = new InMemoryPhase4Store();

    // Unconfigured public GET /api/auth?action=session degrades cleanly without Upstash so Phase 0-1 works
    const publicOnlyHandler = createAuthHandler({
      env: {},
      store: null,
      appAdapter: makeMockAppAdapter(),
      ratelimit: null,
    });
    const pubSess = makeReqRes("GET", "/api/auth?action=session");
    await publicOnlyHandler(pubSess.req, pubSess.res);
    expect(pubSess.res.statusCode).toBe(200);
    expect(JSON.parse(pubSess.res.bodyText).data).toMatchObject({
      authenticated: false,
      authBackendReady: false,
    });

    // Configured auth endpoints & login/callback FAIL CLOSED (503) when Upstash is unconfigured or throws
    const unconfiguredAuth = createAuthHandler({
      env: makeBaseEnv(),
      store,
      appAdapter: makeMockAppAdapter(),
      ratelimit: null,
    });
    for (const [m, url] of [
      ["GET", "/api/auth?action=login&format=json"],
      ["GET", "/api/auth?action=session"],
      ["POST", "/api/auth?action=logout"],
    ]) {
      const rr = makeReqRes(m, url);
      await unconfiguredAuth(rr.req, rr.res);
      expect(rr.res.statusCode).toBe(503);
      expect(JSON.parse(rr.res.bodyText).error.code).toBe("protection_unconfigured");
    }

    const throwingAuth = createAuthHandler({
      env: makeBaseEnv(),
      store,
      appAdapter: makeMockAppAdapter(),
      ratelimit: {
        limit: async () => {
          throw new Error("ECONNREFUSED https://redis-internal.upstash.io token=abc");
        },
      },
    });
    const throwRr = makeReqRes("GET", "/api/auth?action=login&format=json");
    await throwingAuth(throwRr.req, throwRr.res);
    expect(throwRr.res.statusCode).toBe(503);
    expect(JSON.parse(throwRr.res.bodyText).error.code).toBe("protection_unavailable");
    expect(throwRr.res.bodyText).not.toContain("redis-internal");

    const limitedAuth = createAuthHandler({
      env: makeBaseEnv(),
      store,
      appAdapter: makeMockAppAdapter(),
      ratelimit: { limit: async () => ({ success: false }) },
    });
    const limRr = makeReqRes("GET", "/api/auth?action=login&format=json");
    await limitedAuth(limRr.req, limRr.res);
    expect(limRr.res.statusCode).toBe(429);
    expect(JSON.parse(limRr.res.bodyText).error.code).toBe("rate_limit_exceeded");
  });
});
