import { describe, expect, it } from "vitest";
import {
  decryptOAuthAccessToken,
  encryptOAuthAccessToken,
  isOAuthTokenEncryptionConfigured,
  OAuthTokenCryptoConfigError,
  parseOAuthTokenEncryptionKey,
} from "../src/lib/auth/oauthTokenCrypto.ts";
import { InMemoryPhase4Store } from "../src/lib/db/repositories.ts";
import {
  comparePep440,
  FixGenerationError,
  generateNpmPackageJsonFix,
  generatePythonRequirementsFix,
  generateSecretEnvExtractFix,
  parsePep440Version,
  pickSafeNpmFixedVersion,
  pickSafePythonFixedVersion,
  validateUnifiedDiffConstraints,
} from "../src/lib/fixes/fixGenerator.ts";

const OAUTH_ENC_KEY = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const SHA_A = "a".repeat(40);

describe("Phase 7 — OAuth Token Encryption & M7.1 Deterministic Fix Generation", () => {
  it("encrypts/decrypts OAuth tokens using dedicated AES-256-GCM key, binds AAD, fails closed without falling back to SESSION_SECRET, and scrubs on revoke/delete", async () => {
    // Missing or weak key fails closed; NEVER uses SESSION_SECRET!
    const onlySessionEnv = { SESSION_SECRET: "session_secret_value_at_least_32_characters_long" };
    expect(isOAuthTokenEncryptionConfigured(onlySessionEnv)).toBe(false);
    expect(() => parseOAuthTokenEncryptionKey(onlySessionEnv)).toThrow(OAuthTokenCryptoConfigError);
    expect(() => parseOAuthTokenEncryptionKey({ OAUTH_TOKEN_ENCRYPTION_KEY: "too-short" })).toThrow(
      OAuthTokenCryptoConfigError
    );

    const env = { ...onlySessionEnv, OAUTH_TOKEN_ENCRYPTION_KEY: OAUTH_ENC_KEY };
    const ctx = { userId: "user-1", sessionId: "sess-1" };
    const rawToken = "ghu_" + "SensitiveOAuthWriteToken99999";

    const sealed = encryptOAuthAccessToken(rawToken, ctx, env);
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(sealed).not.toContain(rawToken);

    expect(decryptOAuthAccessToken(sealed, ctx, env)).toBe(rawToken);
    // Swapping userId or sessionId or tampering fails authentication closed
    expect(decryptOAuthAccessToken(sealed, { userId: "user-2", sessionId: "sess-1" }, env)).toBeNull();
    expect(decryptOAuthAccessToken(sealed, { userId: "user-1", sessionId: "sess-2" }, env)).toBeNull();
    expect(decryptOAuthAccessToken(sealed.slice(0, -2) + "xx", ctx, env)).toBeNull();

    // Session revocation & account deletion scrub encrypted token cleanly
    const store = new InMemoryPhase4Store();
    const u = await store.upsertUser({ githubUserId: 10, login: "dev" });
    const s = await store.createUserSession({
      id: "sess-1",
      userId: u.id,
      tokenHash: "hash-1",
      encryptedOauthToken: sealed,
      oauthTokenUpdatedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(s.encryptedOauthToken).toBe(sealed);
    await store.revokeUserSession(s.id);
    expect(store.userSessionsMap.get(s.id)?.encryptedOauthToken).toBeNull();

    const s2 = await store.createUserSession({
      id: "sess-2",
      userId: u.id,
      tokenHash: "hash-2",
      encryptedOauthToken: sealed,
      expiresAt: new Date(Date.now() + 60_000),
    });
    await store.deleteAllUserAccountData(u.id);
    expect(store.userSessionsMap.has(s2.id)).toBe(false);
  });

  it("handles PEP 440 comparisons and generates deterministic requirements.txt & package.json dependency upgrades cleanly while refusing unsafe specs", () => {
    // PEP 440 ordering: 2.32.0rc1 < 2.32.0 < 2.32.0.post1 < 2.32.3
    expect(
      comparePep440(parsePep440Version("2.32.0rc1"), parsePep440Version("2.32.0"))
    ).toBeLessThan(0);
    expect(
      comparePep440(parsePep440Version("2.32.0.post1"), parsePep440Version("2.32.0"))
    ).toBeGreaterThan(0);
    expect(
      pickSafePythonFixedVersion("2.31.0", ["2.32.0b1", "2.32.3", "2.33.0", "2.30.0"])
    ).toBe("2.32.3");
    expect(pickSafeNpmFixedVersion("4.17.20", ["4.17.19", "4.17.21-beta.1", "4.17.21", "5.0.0"])).toBe(
      "4.17.21"
    );

    const pyReq = [
      "# Prod requirements",
      'requests[security]==2.31.0; python_version >= "3.8"  # pin',
      "flask==3.0.3",
    ].join("\n");

    const pyFix = generatePythonRequirementsFix({
      filePath: "services/requirements.txt",
      fileContent: pyReq,
      baseCommitSha: SHA_A,
      packageName: "Requests",
      installedVersion: "2.31.0",
      fixedVersions: ["2.32.0rc1", "2.32.3"],
      advisoryId: "GHSA-9wx4-h78v-qvm6",
      evidenceId: "GHSA-9wx4-h78v-qvm6::PyPI::requests@2.31.0",
    });

    expect(pyFix.patchedContent).toContain('requests[security]==2.32.3; python_version >= "3.8"  # pin');
    expect(pyFix.diffPatch).toContain("-requests[security]==2.31.0");
    expect(pyFix.diffPatch).toContain("+requests[security]==2.32.3");
    expect(pyFix.metadataJson.fixedVersion).toBe("2.32.3");

    // Refuses --hash pinning cleanly
    expect(() =>
      generatePythonRequirementsFix({
        filePath: "requirements.txt",
        fileContent: "requests==2.31.0 --hash=sha256:abc123\n",
        baseCommitSha: SHA_A,
        packageName: "requests",
        installedVersion: "2.31.0",
        fixedVersions: ["2.32.3"],
        advisoryId: "GHSA-1",
        evidenceId: "ev-1",
      })
    ).toThrow(/requirements_hash_pinning_unsupported|--hash/i);

    // npm package.json update preserves prefix and NEVER fabricates lockfile hashes
    const pkgJson = JSON.stringify(
      {
        name: "demo-app",
        dependencies: {
          lodash: "^4.17.20",
        },
      },
      null,
      2
    );
    const npmFix = generateNpmPackageJsonFix({
      filePath: "package.json",
      fileContent: pkgJson,
      baseCommitSha: SHA_A,
      packageName: "lodash",
      installedVersion: "4.17.20",
      fixedVersions: ["4.17.21"],
      advisoryId: "GHSA-npm-1",
      evidenceId: "GHSA-npm-1::npm::lodash@4.17.20",
    });
    expect(npmFix.patchedContent).toContain('"lodash": "^4.17.21"');
    expect(npmFix.metadataJson.lockfileSyncRequired).toBe(true);

    // Rejects wildcard/workspace/file/git constraints
    expect(() =>
      generateNpmPackageJsonFix({
        filePath: "package.json",
        fileContent: JSON.stringify({ dependencies: { lodash: "workspace:*" } }, null, 2),
        baseCommitSha: SHA_A,
        packageName: "lodash",
        installedVersion: "4.17.20",
        fixedVersions: ["4.17.21"],
        advisoryId: "GHSA-npm-1",
        evidenceId: "ev-2",
      })
    ).toThrow(/Unsupported or ambiguous version range/i);
  });

  it("remediates hard-coded secrets in JS/TS/Python with strict redaction across diffs and outputs, and rejects unsafe paths/diffs", () => {
    const rawGhSecret = "ghp_" + "VerySensitiveSecretToken88888888";
    const jsFix = generateSecretEnvExtractFix({
      filePath: "src/config.ts",
      fileContent: `export const env = "prod";\nconst githubToken: string = "${rawGhSecret}";\n`,
      baseCommitSha: SHA_A,
      startLine: 2,
      endLine: 2,
      ruleId: "github-pat",
      evidenceId: "SEC-1",
    });

    expect(jsFix.patchedContent).toContain("process.env.GITHUB_TOKEN");
    expect(jsFix.patchedContent).not.toContain(rawGhSecret);
    expect(jsFix.diffPatch).not.toContain(rawGhSecret);
    expect(jsFix.diffPatch).toContain("[REDACTED_SECRET]");
    expect(jsFix.metadataJson.rotationRequired).toBe(true);
    expect(String(jsFix.metadataJson.rotationWarning)).toMatch(/rotate/i);

    // Python inserts `import os` safely AFTER `from __future__ import annotations` without exposing secret
    const rawCustomSecret = "custom_live_key_alpha_beta_987654321";
    const pyFix = generateSecretEnvExtractFix({
      filePath: "worker/settings.py",
      fileContent: `from __future__ import annotations\napiKey = "${rawCustomSecret}"\n`,
      baseCommitSha: SHA_A,
      startLine: 2,
      endLine: 2,
      ruleId: "generic-secret",
      evidenceId: "SEC-2",
    });
    expect(pyFix.patchedContent).toMatch(/from __future__ import annotations\nimport os\napiKey = os\.environ\.get\("API_KEY", ""\)/);
    expect(pyFix.patchedContent).not.toContain(rawCustomSecret);
    expect(pyFix.diffPatch).not.toContain(rawCustomSecret);
    expect(pyFix.diffPatch).toContain("[REDACTED_SECRET]");

    // Refuses template interpolation, multi-line spans, unsupported files, traversal, and multi-file diffs
    expect(() =>
      generateSecretEnvExtractFix({
        filePath: "../etc/passwd.js",
        fileContent: 'const x = "abcdefghijkl";',
        baseCommitSha: SHA_A,
        startLine: 1,
        endLine: 1,
        ruleId: "r",
        evidenceId: "s",
      })
    ).toThrow(FixGenerationError);

    expect(() =>
      generateSecretEnvExtractFix({
        filePath: "app.js",
        fileContent: "const x = `prefix-${part}-secret12345`;",
        baseCommitSha: SHA_A,
        startLine: 1,
        endLine: 1,
        ruleId: "r",
        evidenceId: "s",
      })
    ).toThrow(/template/i);

    expect(() =>
      validateUnifiedDiffConstraints("--- a/a.js\n+++ b/a.js\n--- a/b.js\n+++ b/b.js\n", "a.js")
    ).toThrow(/single-file/i);
  });

  it("masks adjacent diff context lines in JS/TS and Python (DB_PASSWORD, Slack tokens, JWTs, DB URIs, and Python import context)", () => {
    const dbPass = "SuperSecretDbPass987!";
    const slackTok = "xoxb-" + "9988776655-4433221100-SyntheticSlackTok";
    const jwtTok =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9." +
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0." +
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const dbUriPass = "UriSecretPassword123!";
    const targetApiKey = "ghp_" + "TargetApiSecretValue8888888888";

    const jsContent = [
      `const DB_PASSWORD = "${dbPass}";`,
      `const SLACK_BOT_TOKEN = "${slackTok}";`,
      `export const apiKey = "${targetApiKey}";`,
      `const SERVICE_JWT = "${jwtTok}";`,
      `const DATABASE_URL = "postgresql://admin:${dbUriPass}@db.internal:5432/prod";`,
    ].join("\n") + "\n";

    const jsFix = generateSecretEnvExtractFix({
      filePath: "src/secrets.ts",
      fileContent: jsContent,
      baseCommitSha: SHA_A,
      startLine: 3,
      endLine: 3,
      ruleId: "github-pat",
      evidenceId: "SEC-CTX-JS",
    });

    expect(jsFix.patchedContent).toContain("process.env.API_KEY");
    for (const rawCred of [targetApiKey, dbPass, slackTok, jwtTok, dbUriPass]) {
      expect(jsFix.diffPatch).not.toContain(rawCred);
      expect(jsFix.title).not.toContain(rawCred);
      expect(jsFix.rationale).not.toContain(rawCred);
    }
    expect(jsFix.diffPatch).toContain("[REDACTED_SECRET]");
    expect(jsFix.diffPatch).toContain("[REDACTED_PASSWORD]");

    // Python path: insert `import os` right next to secret-bearing context lines & remediate line 3
    const pyBannerPass = "PyImportCtxPass_123456";
    const pyAdjToken = "xoxp-" + "1122334455-6677889900-PyAdjToken";
    const pyTargetSecret = "sk_live_" + "SyntheticStripeSecretKey999999";
    const pyPostUriPass = "RedisPass_99887766";
    const pyContent = [
      `ADMIN_PASSWORD = "${pyBannerPass}"`,
      `SLACK_USER_TOKEN = "${pyAdjToken}"`,
      `STRIPE_KEY = "${pyTargetSecret}"`,
      `CACHE_URL = "redis://default:${pyPostUriPass}@cache.internal:6379/0"`,
    ].join("\n") + "\n";

    const pyFix = generateSecretEnvExtractFix({
      filePath: "worker/env_cfg.py",
      fileContent: pyContent,
      baseCommitSha: SHA_A,
      startLine: 3,
      endLine: 3,
      ruleId: "stripe-live-key",
      evidenceId: "SEC-CTX-PY",
    });

    expect(pyFix.patchedContent).toContain("import os");
    expect(pyFix.patchedContent).toContain('os.environ.get("STRIPE_KEY", "")');
    for (const rawCred of [pyTargetSecret, pyBannerPass, pyAdjToken, pyPostUriPass]) {
      expect(pyFix.diffPatch).not.toContain(rawCred);
      expect(pyFix.title).not.toContain(rawCred);
      expect(pyFix.rationale).not.toContain(rawCred);
    }
    expect(pyFix.diffPatch).toContain("+import os");
    expect(pyFix.diffPatch).toContain("[REDACTED_SECRET]");
    expect(pyFix.diffPatch).toContain("[REDACTED_PASSWORD]");
  });
});
