import { describe, expect, it } from "vitest";
import { InMemoryPhase4Store, hashSessionToken } from "../src/lib/db/repositories.ts";
import { sanitizeSourceText, sanitizeUserChatMessage } from "../src/lib/retrieval/sanitizer.ts";

describe("Phase 4 Postgres Store Lifecycle & Split Sanitizers", () => {
  it("enforces analysis_runs lifecycle reuse, failure retry, lease recovery, and full index_symbols persistence", async () => {
    const store = new InMemoryPhase4Store();
    const repo = await store.upsertRepository({
      owner: "acme",
      name: "Widget",
      githubRepoId: 12345,
      defaultBranch: "main",
    });

    const first = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      nowMs: 1_000_000,
    });
    expect(first.action).toBe("acquired");
    expect(first.run.status).toBe("running");

    // In-flight lease blocks duplicate acquisition before expiry
    const dup = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      nowMs: 1_010_000,
    });
    expect(dup.action).toBe("in_flight");

    // Lease expiration recovers stalled run cleanly
    const recovered = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      leaseDurationMs: 60_000,
      nowMs: 1_200_000,
    });
    expect(recovered.action).toBe("acquired");
    expect(recovered.run.id).not.toBe(first.run.id);
    expect(recovered.run.attemptCount).toBe(2);
    expect(store.runs.get(first.run.id)?.status).toBe("failed");
    expect(store.runs.get(first.run.id)?.errorCode).toBe("LEASE_EXPIRED");

    // Finalize with > 25 symbols INCLUDING classes to verify full Postgres persistence
    const symbols = Array.from({ length: 30 }, (_, idx) => ({
      name: idx === 0 ? "AuthController" : `helperFn${idx}`,
      kind: idx === 0 ? "class" : "function",
      filePath: `src/mod${idx}.ts`,
      startLine: 1,
      endLine: 15,
      complexity: idx + 1,
    }));

    const completed = await store.finalizeAnalysisRun({
      runId: recovered.run.id,
      status: "completed",
      metricsJson: { indexedFiles: 30 },
      partialReasons: [],
      symbols,
      findingsList: [],
      nowMs: 1_205_000,
    });
    expect(completed.status).toBe("completed");

    // Reusable completed run returned without creating duplicate row
    const reused = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      nowMs: 1_210_000,
    });
    expect(reused.action).toBe("reused");

    // All symbols (including class + item 30) remain searchable
    const classMatches = await store.searchSymbolsInRun(completed.id, "AuthController", 10);
    expect(classMatches).toHaveLength(1);
    expect(classMatches[0].kind).toBe("class");

    const fn29 = await store.searchSymbolsInRun(completed.id, "helperFn29", 10);
    expect(fn29).toHaveLength(1);

    // Failed run allows retry, bypassCache supersedes prior completed run
    const nextRun = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "bbbb1111",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      nowMs: 1_300_000,
    });
    await store.failAnalysisRun({
      runId: nextRun.run.id,
      errorCode: "parse_error",
      errorMessage: "Simulated parse failure",
      nowMs: 1_305_000,
    });
    const retried = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "bbbb1111",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      nowMs: 1_310_000,
    });
    expect(retried.action).toBe("acquired");
    expect(retried.run.attemptCount).toBe(2);

    const bypass = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "aaaa1111bbbb2222cccc3333dddd4444eeee5555",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      bypassCache: true,
      nowMs: 1_400_000,
    });
    expect(bypass.action).toBe("acquired");
    expect(bypass.run.id).not.toBe(completed.id);
    expect(store.runs.get(completed.id)?.status).toBe("superseded");
  });

  it("cleans up partial symbols and findings on mid-finalization failure so retries remain uncorrupted", async () => {
    const store = new InMemoryPhase4Store();
    const repo = await store.upsertRepository({ owner: "acme", name: "resilient" });

    const attempt1 = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "cccc3333",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      nowMs: 2_000_000,
    });

    store.setNextFinalizeFailureForTest("after_symbols");
    await expect(
      store.finalizeAnalysisRun({
        runId: attempt1.run.id,
        status: "completed",
        metricsJson: {},
        partialReasons: [],
        symbols: [
          { name: "badSym", kind: "function", filePath: "src/x.ts", startLine: 1, endLine: 4, complexity: 2 },
        ],
        findingsList: [],
        nowMs: 2_001_000,
      })
    ).rejects.toThrow(/after symbols/i);

    expect(store.runs.get(attempt1.run.id)?.status).toBe("failed");
    expect(store.runs.get(attempt1.run.id)?.errorCode).toBe("FINALIZE_FAILED");
    expect(store.symbols.has(attempt1.run.id)).toBe(false);

    const attempt2 = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "cccc3333",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      nowMs: 2_002_000,
    });
    expect(attempt2.action).toBe("acquired");
    expect(attempt2.run.attemptCount).toBe(2);

    store.setNextFinalizeFailureForTest("after_findings");
    await expect(
      store.finalizeAnalysisRun({
        runId: attempt2.run.id,
        status: "completed",
        metricsJson: {},
        partialReasons: [],
        symbols: [],
        findingsList: [
          {
            id: "SEC-901",
            source: "secret_scan",
            evidenceLevel: "STATIC",
            severity: "HIGH",
            ruleId: "SEC_RULE",
            title: "Token",
            filePath: "src/a.ts",
            startLine: 1,
            endLine: 1,
            maskedSnippet: "ghp_****",
          },
        ],
        nowMs: 2_003_000,
      })
    ).rejects.toThrow(/after findings/i);
    expect(store.findingsMap.has(attempt2.run.id)).toBe(false);

    const attempt3 = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "cccc3333",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
      nowMs: 2_004_000,
    });
    expect(attempt3.action).toBe("acquired");
    expect(attempt3.run.attemptCount).toBe(3);

    await store.finalizeAnalysisRun({
      runId: attempt3.run.id,
      status: "completed",
      metricsJson: { clean: true },
      partialReasons: [],
      symbols: [
        { name: "cleanFn", kind: "function", filePath: "src/clean.ts", startLine: 1, endLine: 5, complexity: 1 },
      ],
      findingsList: [],
      nowMs: 2_005_000,
    });
    const cleanSyms = await store.searchSymbolsInRun(attempt3.run.id, "cleanFn", 10);
    expect(cleanSyms).toHaveLength(1);
    expect(await store.searchSymbolsInRun(attempt3.run.id, "badSym", 10)).toHaveLength(0);
  });

  it("verifies chat session tokens via timing-safe SHA-256 hash and deduplicates llm_usage by invocationId", async () => {
    const store = new InMemoryPhase4Store();
    const repo = await store.upsertRepository({ owner: "acme", name: "app" });
    const run = await store.acquireOrReuseAnalysisRun({
      repositoryId: repo.id,
      commitSha: "abc1234",
      scoringVersion: "v2.0",
      analyzerVersion: "p3.1.0",
    });

    const token = "random-token-value-1234567890abcd";
    const session = await store.createChatSession({
      analysisRunId: run.run.id,
      anonTokenHash: hashSessionToken(token),
      model: "gemini-2.5-flash",
      promptVersion: "ask-v1.0.0",
    });

    expect(await store.verifyAndLoadChatSession(session.id, token)).not.toBeNull();
    expect(await store.verifyAndLoadChatSession(session.id, "wrong-token")).toBeNull();

    await store.upsertLlmUsage({
      invocationId: "inv-unique-1",
      analysisRunId: run.run.id,
      chatSessionId: session.id,
      feature: "ask_chat",
      model: "gemini-2.5-flash",
      promptVersion: "ask-v1.0.0",
      inputTokens: 100,
      outputTokens: 50,
      costMicrodollars: 500,
      latencyMs: 250,
    });
    await store.upsertLlmUsage({
      invocationId: "inv-unique-1",
      analysisRunId: run.run.id,
      chatSessionId: session.id,
      feature: "ask_chat",
      model: "gemini-2.5-flash",
      promptVersion: "ask-v1.0.0",
      inputTokens: 120,
      outputTokens: 80,
      costMicrodollars: 900,
      latencyMs: 400,
    });

    expect(store.usageRows.size).toBe(1);
    const usage = store.usageRows.get("inv-unique-1");
    expect(usage?.costMicrodollars).toBe(900);
    expect(usage?.inputTokens).toBe(120);
  });

  it("distinguishes source sanitizer from user chat sanitizer without breaking technical identifiers", () => {
    const rawCode = [
      "const gh = 'ghp_1234567890abcdefghijklmnopqrstuv';",
      "const db = 'postgres://admin:superSecretPass@db.internal:5432/prod';",
      "const hdr = 'Authorization: Bearer topSecretJwtTokenValue12345';",
      "const key = `-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----`;",
    ].join("\n");

    const codeResult = sanitizeSourceText(rawCode);
    expect(codeResult.redactionCount).toBeGreaterThanOrEqual(4);
    expect(codeResult.sanitizedText).not.toContain("1234567890abcdefghijklmnopqrstuv");
    expect(codeResult.sanitizedText).not.toContain("superSecretPass");
    expect(codeResult.sanitizedText).not.toContain("topSecretJwtTokenValue12345");
    expect(codeResult.sanitizedText).not.toContain("MIIEowIBAAKCAQEA");

    const technicalChat = sanitizeUserChatMessage(
      "Where is validateToken implemented and how does DATABASE_URL feed api_key config?"
    );
    expect(technicalChat.sanitizedText).toBe(
      "Where is validateToken implemented and how does DATABASE_URL feed api_key config?"
    );
    expect(technicalChat.redactionCount).toBe(0);

    const leakyChat = sanitizeUserChatMessage(
      "Help! My password=myRealSecretPassword99 and postgres://u:p4ssw0rd@host/db plus ghp_1234567890abcdefghijklmnopqrstuv failed"
    );
    expect(leakyChat.redactionCount).toBe(3);
    expect(leakyChat.sanitizedText).not.toContain("myRealSecretPassword99");
    expect(leakyChat.sanitizedText).not.toContain("p4ssw0rd");
    expect(leakyChat.sanitizedText).not.toContain("1234567890abcdefghijklmnopqrstuv");
  });
});
