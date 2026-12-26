import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryRedisStore } from "../src/lib/protection/redisProtection.ts";
import {
  clearRepoFileEtagCacheForTests,
  readSanitizedRepoFileSlice,
} from "../src/lib/retrieval/codeReader.ts";
import { createAskRetrievalToolbox } from "../src/lib/retrieval/tools.ts";

describe("M4.2 Bounded Retrieval Tools & Pinned Code Reader", () => {
  beforeEach(() => {
    clearRepoFileEtagCacheForTests();
  });

  it("blocks sensitive paths, binary files, traversal, oversized files, and sanitizes before Redis caching", async () => {
    const redis = new InMemoryRedisStore();
    const envAttempt = await readSanitizedRepoFileSlice({
      owner: "acme",
      repo: "app",
      repoKey: "acme/app",
      resolvedCommitSha: "deadbeef1234567890",
      path: ".env.production",
      redis,
    });
    expect(envAttempt.ok).toBe(false);
    if (!envAttempt.ok) expect(envAttempt.errorCode).toBe("SENSITIVE_FILE_BLOCKED");

    const traversal = await readSanitizedRepoFileSlice({
      owner: "acme",
      repo: "app",
      repoKey: "acme/app",
      resolvedCommitSha: "deadbeef1234567890",
      path: "../etc/passwd",
      redis,
    });
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.errorCode).toBe("INVALID_PATH");

    const oversized = await readSanitizedRepoFileSlice({
      owner: "acme",
      repo: "app",
      repoKey: "acme/app",
      resolvedCommitSha: "deadbeef1234567890",
      path: "src/huge.ts",
      redis,
      fetchFn: async () =>
        new Response("x", {
          status: 200,
          headers: { "content-length": String(300 * 1024) },
        }),
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.errorCode).toBe("FILE_TOO_LARGE");

    const binaryNul = await readSanitizedRepoFileSlice({
      owner: "acme",
      repo: "app",
      repoKey: "acme/app",
      resolvedCommitSha: "deadbeef1234567890",
      path: "src/asset.dat",
      redis,
      fetchFn: async () => new Response(new Uint8Array([0x61, 0x00, 0x62]), { status: 200 }),
    });
    expect(binaryNul.ok).toBe(false);
    if (!binaryNul.ok) expect(binaryNul.errorCode).toBe("BINARY_SKIPPED");

    // 200 lines -> clamped to 150 lines, and secret literal redacted before caching
    const sourceLines = Array.from({ length: 200 }, (_, idx) =>
      idx === 4
        ? "const leaked = 'ghp_1234567890abcdefghijklmnopqrstuv';"
        : `export const line_${idx + 1} = ${idx + 1};`
    );
    let fetches = 0;
    const slice1 = await readSanitizedRepoFileSlice({
      owner: "acme",
      repo: "app",
      repoKey: "acme/app",
      resolvedCommitSha: "deadbeef1234567890",
      path: "src/index.ts",
      startLine: 1,
      endLine: 190,
      redis,
      fetchFn: async () => {
        fetches += 1;
        return new Response(sourceLines.join("\n"), {
          status: 200,
          headers: { etag: '"etag-1"' },
        });
      },
    });
    expect(slice1.ok).toBe(true);
    if (slice1.ok) {
      expect(slice1.lines).toHaveLength(150);
      expect(slice1.truncatedByLines).toBe(true);
      expect(slice1.lines[4].text).not.toContain("1234567890abcdefghijklmnopqrstuv");
    }

    // Second call uses Redis slice cache (0 GitHub fetches)
    const slice2 = await readSanitizedRepoFileSlice({
      owner: "acme",
      repo: "app",
      repoKey: "acme/app",
      resolvedCommitSha: "deadbeef1234567890",
      path: "src/index.ts",
      startLine: 1,
      endLine: 190,
      redis,
      fetchFn: async () => {
        fetches += 1;
        throw new Error("Should not call fetch when Redis slice cache hits");
      },
    });
    expect(slice2.ok).toBe(true);
    if (slice2.ok) expect(slice2.cached).toBe(true);
    expect(fetches).toBe(1);
  });

  it("enforces max 8 tool calls per turn across list_tree, search_symbols, get_dependencies, get_findings, and read_file", async () => {
    const toolbox = createAskRetrievalToolbox({
      owner: "acme",
      repo: "app",
      repoKey: "acme/app",
      resolvedCommitSha: "aaaa1111",
      analysisRunId: null,
      filePaths: ["src/a.ts", "src/b.ts", "tests/a.test.ts"],
      fallbackSymbols: [
        { name: "verifyToken", kind: "function", filePath: "src/a.ts", startLine: 1, endLine: 10, complexity: 3 },
      ],
      dependencies: [
        { name: "zod", version: "3.24.0", ecosystem: "npm", direct: true },
        { name: "msw", version: "2.0.0", ecosystem: "npm", direct: false },
      ],
      fallbackFindings: [
        {
          id: "SINK-001",
          source: "pattern_scan",
          evidenceLevel: "STATIC",
          severity: "HIGH",
          ruleId: "EVAL_CALL",
          title: "Dynamic eval",
          filePath: "src/b.ts",
          startLine: 4,
          endLine: 4,
          maskedSnippet: "eval(input)",
        },
      ],
      inspectedFiles: new Map(),
      fetchFn: async () => new Response("line 1\nline 2", { status: 200 }),
    });

    const tree = await toolbox.execute("list_tree", { prefix: "src/" });
    expect(tree.paths).toEqual(["src/a.ts", "src/b.ts"]);

    const syms = await toolbox.execute("search_symbols", { query: "verify" });
    expect(syms.count).toBe(1);

    const deps = await toolbox.execute("get_dependencies", { directOnly: true });
    expect(deps.totalMatched).toBe(1);

    const findings = await toolbox.execute("get_findings", { severity: "HIGH" });
    expect(findings.totalMatched).toBe(1);

    // Exhaust calls 5..8
    for (let i = 0; i < 4; i += 1) {
      await toolbox.execute("read_file", { path: "src/a.ts" });
    }
    expect(toolbox.callsUsed).toBe(8);

    // Call 9 blocked
    const denied = await toolbox.execute("list_tree", {});
    expect(denied.ok).toBe(false);
    expect(denied.errorCode).toBe("TOOL_BUDGET_EXCEEDED");
  });

  it("enforces 64KB cap on single oversized lines, multi-line slices, and supports ETag 304 conditional caching", async () => {
    const redis = new InMemoryRedisStore();

    // 1. Single minified 100 KB line (< 256 KB file cap, > 64 KB slice cap)
    const hugeSingleLine = "a".repeat(100 * 1024);
    const singleRes = await readSanitizedRepoFileSlice({
      owner: "acme",
      repo: "app",
      repoKey: "acme/app",
      resolvedCommitSha: "deadbeef1234567890",
      path: "dist/minified.js",
      redis,
      fetchFn: async () => new Response(hugeSingleLine, { status: 200 }),
    });
    expect(singleRes.ok).toBe(true);
    if (singleRes.ok) {
      expect(singleRes.truncatedByBytes).toBe(true);
      expect(singleRes.lines).toHaveLength(1);
      expect(new TextEncoder().encode(singleRes.lines[0].text).length).toBeLessThanOrEqual(64 * 1024);
      expect(singleRes.lines[0].text).toContain("[LINE_TRUNCATED_AT_64KB]");
    }

    // 2. Multi-line 120 x 1 KB lines truncated cleanly below 64 KB + ETag 304 on next window
    const manyLines = Array.from({ length: 120 }, () => "b".repeat(1024)).join("\n");
    const seenIfNoneMatch = [];
    const sliceWindow1 = await readSanitizedRepoFileSlice({
      owner: "acme",
      repo: "app",
      repoKey: "acme/app",
      resolvedCommitSha: "deadbeef1234567890",
      path: "src/big-multi.ts",
      startLine: 1,
      endLine: 100,
      redis,
      fetchFn: async (_url, init) => {
        seenIfNoneMatch.push(init?.headers?.["If-None-Match"] || null);
        return new Response(manyLines, {
          status: 200,
          headers: { etag: '"etag-multi-v1"' },
        });
      },
    });
    expect(sliceWindow1.ok).toBe(true);
    if (sliceWindow1.ok) {
      expect(sliceWindow1.truncatedByBytes).toBe(true);
      expect(sliceWindow1.lines.length).toBeLessThan(70);
    }

    // Different line range misses Redis slice cache, sends If-None-Match, reuses 304 cached body
    const sliceWindow2 = await readSanitizedRepoFileSlice({
      owner: "acme",
      repo: "app",
      repoKey: "acme/app",
      resolvedCommitSha: "deadbeef1234567890",
      path: "src/big-multi.ts",
      startLine: 75,
      endLine: 120,
      redis,
      fetchFn: async (_url, init) => {
        seenIfNoneMatch.push(init?.headers?.["If-None-Match"] || null);
        return new Response(null, { status: 304 });
      },
    });
    expect(sliceWindow2.ok).toBe(true);
    if (sliceWindow2.ok) {
      expect(sliceWindow2.startLine).toBe(75);
      expect(sliceWindow2.lines.length).toBeGreaterThan(0);
    }
    expect(seenIfNoneMatch).toEqual([null, '"etag-multi-v1"']);
  });
});
