import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SCORECARD_RESPONSE_BYTES,
  clearScorecardCache,
  computeInitialScorecardState,
  fetchOpenSSFScorecard,
  getScorecardCacheSize,
  normalizeScorecardPayload,
} from "../src/services/scorecardApi.js";

const NOW_MS = Date.parse("2026-12-24T10:00:00.000Z");

const VALID_SCORECARD_FIXTURE = {
  date: "2026-12-20",
  repo: {
    name: "github.com/facebook/react",
    commit: "1f472856403063f5d7b5394206c71c4c13636f4d",
  },
  scorecard: {
    version: "v5.1.0",
    commit: "f3765d4531613919c5338434a39f401f90b16e49",
  },
  score: 8.4,
  checks: [
    {
      name: "Maintained",
      score: 10,
      reason: "30 commit(s) and 20 issue activity found in the last 90 days",
      details: null,
      documentation: {
        short: "Determines if project is maintained",
        url: "https://github.com/ossf/scorecard/blob/main/docs/checks.md#maintained",
      },
    },
    {
      name: "Dangerous-Workflow",
      score: 10,
      reason: "no dangerous workflow patterns detected",
      details: [],
      documentation: {
        url: "https://github.com/ossf/scorecard/blob/main/docs/checks.md#dangerous-workflow",
      },
    },
  ],
};

function makeJsonResponse(status, body, headers = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => {
        const target = String(name).toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === target) return String(v);
        }
        return null;
      },
    },
    text: async () => raw,
    json: async () => JSON.parse(raw),
  };
}

afterEach(() => {
  clearScorecardCache();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("normalizeScorecardPayload & URL sanitization", () => {
  it("marks complete HTTP 200 payload as VERIFIED and sanitizes non-HTTP documentation URLs", () => {
    const payload = structuredClone(VALID_SCORECARD_FIXTURE);
    payload.checks.push({
      name: "Token-Permissions",
      score: 0,
      reason: "write-all permissions found",
      details: ["Warn: topLevel permissions set to write-all"],
      documentation: {
        url: "javascript:alert(1)",
      },
    });

    const out = normalizeScorecardPayload(payload, { fetchedAt: "2026-12-24T10:00:00.000Z" });
    expect(out.status).toBe("completed");
    expect(out.evidenceLevel).toBe("VERIFIED");
    expect(out.score).toBe(8.4);
    expect(out.evaluatedChecks).toBe(3);
    expect(out.inconclusiveChecks).toBe(0);
    // Sorted lowest score first
    expect(out.checks[0].name).toBe("Token-Permissions");
    expect(out.checks[0].score).toBe(0);
    expect(out.checks[0].documentationUrl).toBeNull();
    expect(out.checks[1].documentationUrl).toMatch(/^https:\/\//);
  });

  it("handles -1 inconclusive checks as partial without converting -1 to 0", () => {
    const payload = {
      ...structuredClone(VALID_SCORECARD_FIXTURE),
      score: 7.5,
      checks: [
        ...VALID_SCORECARD_FIXTURE.checks,
        {
          name: "Branch-Protection",
          score: -1,
          reason: "internal error: Resource not accessible by integration",
          details: ["Error determining branch protection status"],
          documentation: {
            url: "https://github.com/ossf/scorecard/blob/main/docs/checks.md#branch-protection",
          },
        },
      ],
    };

    const out = normalizeScorecardPayload(payload);
    expect(out.status).toBe("partial");
    expect(out.reason).toBe("partial_inconclusive_checks");
    expect(out.evidenceLevel).toBe("VERIFIED");
    expect(out.evaluatedChecks).toBe(2);
    expect(out.inconclusiveChecks).toBe(1);

    const bp = out.checks.find((c) => c.name === "Branch-Protection");
    expect(bp.status).toBe("inconclusive");
    expect(bp.score).toBeNull();
    expect(bp.rawScore).toBe(-1);
  });

  it("marks all-inconclusive payloads (-1 on all checks) as unavailable and null score", () => {
    const out = normalizeScorecardPayload({
      date: "2026-12-20",
      score: -1,
      checks: [
        { name: "Branch-Protection", score: -1, reason: "insufficient token scope" },
        { name: "Fuzzing", score: -1, reason: "error querying OSS-Fuzz" },
      ],
    });

    expect(out.status).toBe("unavailable");
    expect(out.reason).toBe("all_checks_inconclusive");
    expect(out.score).toBeNull();
    expect(out.evaluatedChecks).toBe(0);
    expect(out.inconclusiveChecks).toBe(2);
  });

  it("rejects malformed or empty payloads without returning zero score", () => {
    expect(normalizeScorecardPayload(null).status).toBe("unavailable");
    expect(normalizeScorecardPayload({ score: 9, checks: [] }).reason).toBe("malformed_payload");
    expect(normalizeScorecardPayload({ checks: [{ name: "X", score: 99 }] }).status).toBe("unavailable");
  });
});

describe("fetchOpenSSFScorecard", () => {
  it("skips private repositories with zero external requests", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await fetchOpenSSFScorecard("acme", "secret-repo", { isPrivate: true, nowMs: NOW_MS });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.status).toBe("not_scored");
    expect(res.reason).toBe("private_repo_skipped");
    expect(res.score).toBeNull();
  });

  it("maps HTTP 404 to not_scored ('Not scored yet') and caches bounded public results", async () => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calls += 1;
      expect(url).toBe("https://api.securityscorecards.dev/projects/github.com/26Naitik/repomedic");
      expect(init.headers.Authorization).toBeUndefined();
      return makeJsonResponse(404, { message: "not found" });
    });

    const first = await fetchOpenSSFScorecard("26Naitik", "repomedic", { nowMs: NOW_MS });
    expect(first.status).toBe("not_scored");
    expect(first.reason).toBe("not_scored_404");
    expect(first.score).toBeNull();
    expect(getScorecardCacheSize()).toBe(1);

    const second = await fetchOpenSSFScorecard("26Naitik", "repomedic", { nowMs: NOW_MS + 1000 });
    expect(second.status).toBe("not_scored");
    expect(calls).toBe(1);

    const bypassed = await fetchOpenSSFScorecard("26Naitik", "repomedic", {
      nowMs: NOW_MS + 2000,
      bypassCache: true,
    });
    expect(bypassed.status).toBe("not_scored");
    expect(calls).toBe(2);
  });

  it("handles HTTP 429, 500, malformed JSON, network failures, and refuses to cache errors", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(makeJsonResponse(429, { error: "slow down" }, { "retry-after": "45" }))
      .mockResolvedValueOnce(makeJsonResponse(503, "Service Unavailable"))
      .mockResolvedValueOnce(makeJsonResponse(200, "{not-valid-json"))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const rl = await fetchOpenSSFScorecard("acme", "rate-limited", { nowMs: NOW_MS });
    expect(rl.status).toBe("unavailable");
    expect(rl.reason).toBe("rate_limited");
    expect(rl.retryAfterSeconds).toBe(45);
    expect(getScorecardCacheSize()).toBe(0);

    const err503 = await fetchOpenSSFScorecard("acme", "server-err", { nowMs: NOW_MS });
    expect(err503.status).toBe("unavailable");
    expect(err503.reason).toBe("server_error");
    expect(err503.httpStatus).toBe(503);

    const badJson = await fetchOpenSSFScorecard("acme", "bad-json", { nowMs: NOW_MS });
    expect(badJson.status).toBe("unavailable");
    expect(badJson.reason).toBe("malformed_payload");

    const netErr = await fetchOpenSSFScorecard("acme", "net-err", { nowMs: NOW_MS });
    expect(netErr.status).toBe("unavailable");
    expect(netErr.reason).toBe("network_error");
    expect(getScorecardCacheSize()).toBe(0);
  });

  it("rejects oversized responses exceeding 1 MB via Content-Length or body size", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        makeJsonResponse(200, "{}", { "content-length": String(MAX_SCORECARD_RESPONSE_BYTES + 10) })
      )
      .mockResolvedValueOnce(
        makeJsonResponse(200, "x".repeat(MAX_SCORECARD_RESPONSE_BYTES + 100))
      );

    const byHeader = await fetchOpenSSFScorecard("acme", "big-header", { nowMs: NOW_MS });
    expect(byHeader.status).toBe("unavailable");
    expect(byHeader.reason).toBe("response_too_large");

    const byBody = await fetchOpenSSFScorecard("acme", "big-body", { nowMs: NOW_MS });
    expect(byBody.status).toBe("unavailable");
    expect(byBody.reason).toBe("response_too_large");
  });

  it("returns timeout unavailable state when upstream stalls past timeoutMs, and rethrows AbortError on caller abort", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      return new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => {
          const e = new Error("Aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
    });

    const timedOut = await fetchOpenSSFScorecard("acme", "slow-repo", {
      timeoutMs: 15,
      nowMs: NOW_MS,
    });
    expect(timedOut.status).toBe("unavailable");
    expect(timedOut.reason).toBe("timeout");

    const callerController = new AbortController();
    const pending = fetchOpenSSFScorecard("acme", "abort-repo", {
      timeoutMs: 5000,
      signal: callerController.signal,
    });
    callerController.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("builds deterministic initial state cleanly", () => {
    expect(computeInitialScorecardState({ isPrivate: false }).status).toBe("not_requested");
    expect(computeInitialScorecardState({ isPrivate: true }).reason).toBe("private_repo_skipped");
  });
});
