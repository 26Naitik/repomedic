import { parseGitHubUrl } from "../../services/githubApi.js";
import {
  normalizeDependencies,
  parsePackageLock,
  parseRequirementsTxt,
} from "../../services/lockfiles.js";
import { scanDependenciesWithOsv } from "../../services/osvApi.js";
import type {
  FixOpenPrRequest,
  FixSuggestRequest,
  FixSyncRequest,
} from "../api/contracts.ts";
import { sanitizeSecretString } from "../api/http.ts";
import {
  decryptOAuthAccessToken,
  OAuthTokenCryptoConfigError,
} from "../auth/oauthTokenCrypto.ts";
import { hashOpaqueToken, readSessionCookie } from "../auth/session.ts";
import type {
  FixSuggestionRecord,
  GitHubInstallationRecord,
  Phase4Store,
  RepositoryRecord,
  UserRecord,
  UserSessionRecord,
} from "../db/repositories.ts";
import { InvalidRepoUrlError } from "../evidence/builder.ts";
import type { GitHubAppAdapter } from "../githubApp/appAuth.ts";
import { scanFileForSecrets } from "../index/staticScanner.ts";
import {
  FixGenerationError,
  generateNpmPackageJsonFix,
  generatePythonRequirementsFix,
  generateSecretEnvExtractFix,
  validateSafeRepoFilePath,
  type GeneratedDeterministicFix,
} from "./fixGenerator.ts";
import {
  buildDeterministicFixBranchName,
  createOrReuseFixPullRequest,
  fetchGitBranchHeadSha,
  fetchGitHubPrAndExternalCiStatus,
  fetchPinnedRepoFileContentAndBlobSha,
  GitHubWriteApiError,
  PR_FIX_MARKER,
  verifyUserRepoPushPermission,
} from "./githubPrWriter.ts";

export class FixAuthError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 403) {
    super(message);
    this.name = "FixAuthError";
    this.code = code;
    this.status = status;
  }
}

export interface FixServiceDeps {
  env?: Record<string, string | undefined>;
  store: Phase4Store;
  appAdapter: GitHubAppAdapter;
  fetchFn?: typeof globalThis.fetch;
  scanOsvFn?: typeof scanDependenciesWithOsv;
  nowMs?: number;
  signal?: AbortSignal;
}

export interface AuthorizedFixContext {
  user: UserRecord;
  session: UserSessionRecord;
  installation: GitHubInstallationRecord;
  repository: RepositoryRecord;
  userOAuthToken: string;
  owner: string;
  repo: string;
  repoKey: string;
  hasAppWritePermissions: boolean;
}

export function hasRequiredAppWritePermissions(
  permissions: Record<string, unknown> | undefined | null
): boolean {
  if (!permissions || typeof permissions !== "object") return false;
  return permissions.contents === "write" && permissions.pull_requests === "write";
}

export function sanitizeFixSuggestionForResponse(row: FixSuggestionRecord) {
  return {
    id: row.id,
    repositoryId: row.repositoryId,
    findingKind: row.findingKind,
    evidenceId: row.evidenceId,
    evidenceLevel: row.evidenceLevel,
    targetBranch: row.targetBranch,
    baseCommitSha: row.baseCommitSha,
    filePath: row.filePath,
    title: sanitizeSecretString(row.title),
    rationale: sanitizeSecretString(row.rationale),
    diffPatch: sanitizeSecretString(row.diffPatch),
    metadata: row.metadataJson || {},
    status: row.status,
    headBranch: row.headBranch,
    prNumber: row.prNumber,
    prUrl: row.prUrl,
    headSha: row.headSha,
    ciConclusion: row.ciConclusion,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage ? sanitizeSecretString(row.errorMessage) : null,
    mergedAt: row.mergedAt ? row.mergedAt.toISOString() : null,
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function resolveAuthenticatedSessionAndRepo(
  cookieHeader: Parameters<typeof readSessionCookie>[0],
  repoUrl: string,
  deps: FixServiceDeps,
  options: { requireWritePermission: boolean }
): Promise<AuthorizedFixContext> {
  const env = deps.env || process.env;
  const nowMs = deps.nowMs ?? Date.now();
  const parsed = parseGitHubUrl(repoUrl);
  if (!parsed) {
    throw new InvalidRepoUrlError();
  }

  const cookie = readSessionCookie(cookieHeader, env, nowMs);
  if (!cookie) {
    throw new FixAuthError("auth_required", "GitHub App authentication is required.", 401);
  }
  const active = await deps.store.getActiveUserSession(
    cookie.sid,
    hashOpaqueToken(cookie.sid),
    nowMs
  );
  if (!active) {
    throw new FixAuthError("session_expired", "Session expired or revoked.", 401);
  }

  const owner = parsed.owner.toLowerCase();
  const repo = parsed.repo.toLowerCase();
  const authorized = await deps.store.getAuthorizedInstallationForRepo(active.user.id, owner, repo);
  if (!authorized) {
    throw new FixAuthError(
      "installation_not_authorized",
      `RepoMedic GitHub App is not installed or authorized for ${owner}/${repo}.`,
      403
    );
  }

  // Decrypt user OAuth token using dedicated OAUTH_TOKEN_ENCRYPTION_KEY (never SESSION_SECRET)
  let userOAuthToken: string | null = null;
  try {
    userOAuthToken = decryptOAuthAccessToken(
      active.session.encryptedOauthToken,
      { userId: active.user.id, sessionId: active.session.id },
      env
    );
  } catch (err) {
    if (err instanceof OAuthTokenCryptoConfigError) {
      throw err;
    }
    throw new FixAuthError(
      "oauth_reauth_required",
      "Please sign in again with GitHub to verify your repository write permissions.",
      401
    );
  }
  if (!userOAuthToken) {
    throw new FixAuthError(
      "oauth_reauth_required",
      "GitHub OAuth write token missing or expired. Please sign in again cleanly.",
      401
    );
  }

  if (options.requireWritePermission) {
    const pushCheck = await verifyUserRepoPushPermission(owner, repo, userOAuthToken, {
      fetchFn: deps.fetchFn,
      signal: deps.signal,
    });
    if (!pushCheck.allowed) {
      throw new FixAuthError(
        pushCheck.reason === "oauth_token_rejected"
          ? "oauth_reauth_required"
          : "insufficient_repo_write_permission",
        pushCheck.reason === "oauth_token_rejected"
          ? "Your GitHub OAuth session expired; please sign in again."
          : `You must have push, maintain, or admin permission on ${owner}/${repo} to generate or open fix PRs.`,
        pushCheck.reason === "oauth_token_rejected" ? 401 : 403
      );
    }
  }

  return {
    user: active.user,
    session: active.session,
    installation: authorized.installation,
    repository: authorized.repository,
    userOAuthToken,
    owner,
    repo,
    repoKey: `${owner}/${repo}`,
    hasAppWritePermissions: hasRequiredAppWritePermissions(authorized.installation.permissionsJson),
  };
}

function buildPrBody(row: FixSuggestionRecord): string {
  const meta = (row.metadataJson || {}) as Record<string, any>;
  const lines: string[] = [
    PR_FIX_MARKER,
    `### RepoMedic Deterministic Fix (${row.evidenceLevel})`,
    "",
    `- **Evidence ID:** \`${row.evidenceId}\``,
    `- **Evidence Level:** \`${row.evidenceLevel}\``,
    `- **Target File:** \`${row.filePath}\``,
    `- **Base Commit SHA:** \`${row.baseCommitSha}\``,
    "",
    sanitizeSecretString(row.rationale),
    "",
    "#### Patch Preview",
    "```diff",
    sanitizeSecretString(row.diffPatch),
    "```",
  ];

  if (meta.lockfileSyncRequired) {
    lines.push(
      "",
      "> **Lockfile Notice:** RepoMedic never fabricates `package-lock.json` integrity hashes or executes untrusted package managers. Please let your repository CI verify or refresh `package-lock.json`."
    );
  }
  if (meta.rotationRequired) {
    lines.push(
      "",
      "> **Credential Rotation Required:** Removing a hard-coded credential in a commit does **not** purge it from Git history. Rotate/revoke the affected secret separately."
    );
  }

  lines.push(
    "",
    "<sub>Generated deterministically by RepoMedic Phase 7 (no arbitrary server code execution; verified by repository CI).</sub>"
  );
  return sanitizeSecretString(lines.join("\n"));
}

async function computeAuthoritativeDeterministicFix(input: {
  owner: string;
  repo: string;
  baseCommitSha: string;
  findingKind: "osv_upgrade" | "secret_env_extract";
  evidenceId: string;
  filePath: string;
  advisoryId?: string;
  ecosystem?: "npm" | "PyPI";
  packageName?: string;
  ruleId?: string;
  startLine?: number;
  allowOsvLookup: boolean;
  githubToken: string;
  deps: FixServiceDeps;
}): Promise<{ fix: GeneratedDeterministicFix; blobSha: string }> {
  const cleanPath = validateSafeRepoFilePath(input.filePath);
  const pinnedFile = await fetchPinnedRepoFileContentAndBlobSha(
    input.owner,
    input.repo,
    cleanPath,
    input.baseCommitSha,
    input.githubToken,
    { fetchFn: input.deps.fetchFn, signal: input.deps.signal }
  );

  if (input.findingKind === "osv_upgrade") {
    if (!input.allowOsvLookup) {
      throw new FixAuthError(
        "osv_lookup_opted_out",
        "OSV dependency lookup is disabled by your privacy preferences.",
        403
      );
    }
    if (!input.packageName || !input.advisoryId) {
      throw new FixGenerationError(
        "missing_advisory_metadata",
        "packageName and advisoryId are required for deterministic OSV dependency upgrades.",
        400
      );
    }

    const baseName = cleanPath.split("/").pop()?.toLowerCase() || "";
    let lockfilePath = cleanPath;
    let lockfileText = pinnedFile.text;
    let ecosystem: "npm" | "PyPI" = input.ecosystem || "PyPI";

    if (baseName === "package.json") {
      ecosystem = "npm";
      const dir = cleanPath.includes("/") ? cleanPath.slice(0, cleanPath.lastIndexOf("/")) : "";
      lockfilePath = dir ? `${dir}/package-lock.json` : "package-lock.json";
      const lockRes = await fetchPinnedRepoFileContentAndBlobSha(
        input.owner,
        input.repo,
        lockfilePath,
        input.baseCommitSha,
        input.githubToken,
        { fetchFn: input.deps.fetchFn, signal: input.deps.signal }
      );
      lockfileText = lockRes.text;
    } else if (baseName === "package-lock.json") {
      ecosystem = "npm";
      const dir = cleanPath.includes("/") ? cleanPath.slice(0, cleanPath.lastIndexOf("/")) : "";
      const manifestPath = dir ? `${dir}/package.json` : "package.json";
      const manifestRes = await fetchPinnedRepoFileContentAndBlobSha(
        input.owner,
        input.repo,
        manifestPath,
        input.baseCommitSha,
        input.githubToken,
        { fetchFn: input.deps.fetchFn, signal: input.deps.signal }
      );
      // Read package-lock.json for exact installed version, patch package.json manifest!
      lockfilePath = cleanPath;
      lockfileText = pinnedFile.text;
      pinnedFile.text = manifestRes.text;
      pinnedFile.blobSha = manifestRes.blobSha;
      input.filePath = manifestPath;
    }

function extractVersionHintFromEvidenceId(evidenceId: string): string | null {
  if (typeof evidenceId !== "string") return null;
  const parts = evidenceId.split("::");
  const tail = parts[parts.length - 1]?.trim() || "";
  const atIdx = tail.lastIndexOf("@");
  if (atIdx <= 0) return null;
  const ver = tail.slice(atIdx + 1).trim();
  return ver.length > 0 ? ver : null;
}

    const parsedLock =
      ecosystem === "npm"
        ? parsePackageLock(lockfileText, lockfilePath)
        : parseRequirementsTxt(lockfileText, lockfilePath);
    if (parsedLock.status !== "parsed") {
      throw new FixGenerationError(
        "malformed_lockfile",
        parsedLock.error || `Could not parse ${lockfilePath} safely.`
      );
    }

    const normalized = normalizeDependencies([parsedLock]);
    const targetNameLow = input.packageName.trim().toLowerCase();
    const matchedDeps = normalized.scannableDependencies.filter(
      (d) => d.ecosystem === ecosystem && d.name.toLowerCase() === targetNameLow
    );
    if (matchedDeps.length === 0) {
      throw new FixGenerationError(
        "stale_evidence",
        `Exact pinned dependency "${input.packageName}" was not found in ${lockfilePath} at ${input.baseCommitSha.slice(0, 7)}.`
      );
    }

    const evidenceVersionHint = extractVersionHintFromEvidenceId(input.evidenceId);
    const candidateDeps = evidenceVersionHint
      ? matchedDeps.filter((d) => d.version === evidenceVersionHint)
      : matchedDeps;
    if (candidateDeps.length === 0) {
      throw new FixGenerationError(
        "stale_evidence",
        `Exact pinned dependency "${input.packageName}@${evidenceVersionHint}" was not found in ${lockfilePath} at ${input.baseCommitSha.slice(0, 7)}.`
      );
    }

    // Verify advisory & authoritative fixedVersions directly via OSV.dev (never trusting client strings!)
    const scanFn = input.deps.scanOsvFn || scanDependenciesWithOsv;
    const osvRes = await scanFn(
      {
        status: "available",
        scannableDependencies: candidateDeps,
        unpinnedCount: 0,
      },
      { signal: input.deps.signal, nowMs: input.deps.nowMs }
    );
    const scanStatus = osvRes?.vulnerabilityScan?.status;
    if (scanStatus === "failed" || scanStatus === "unavailable") {
      throw new GitHubWriteApiError(
        "osv_verification_unavailable",
        "OSV advisory verification failed; cannot verify fixed version safely.",
        502
      );
    }

    const vulns = Array.isArray(osvRes?.vulnerabilities) ? osvRes.vulnerabilities : [];
    const matchesAdvisoryId = (v: any) =>
      String(v?.id || "").toLowerCase() === input.advisoryId!.toLowerCase() ||
      (Array.isArray(v?.aliases) &&
        v.aliases.some((a: unknown) => String(a).toLowerCase() === input.advisoryId!.toLowerCase()));

    const verifiedPairs: Array<{ dep: (typeof candidateDeps)[number]; advisory: any }> = [];
    for (const dep of candidateDeps) {
      const advisory = vulns.find(
        (v) =>
          matchesAdvisoryId(v) &&
          String(v?.package || dep.name).toLowerCase() === dep.name.toLowerCase() &&
          (typeof v?.installedVersion === "string"
            ? v.installedVersion === dep.version
            : candidateDeps.length === 1)
      );
      if (advisory) {
        verifiedPairs.push({ dep, advisory });
      }
    }

    if (verifiedPairs.length === 0) {
      throw new FixGenerationError(
        "stale_evidence",
        `OSV advisory "${input.advisoryId}" no longer matches any pinned "${input.packageName}" dependency at ${input.baseCommitSha.slice(0, 7)}.`
      );
    }

    let selectedPair = verifiedPairs[0];
    if (ecosystem === "npm") {
      const directPairs = verifiedPairs.filter((p) => p.dep.isDirect === true);
      const transitivePairs = verifiedPairs.filter((p) => p.dep.isDirect === false);
      if (directPairs.length === 1) {
        selectedPair = directPairs[0];
      } else if (directPairs.length > 1) {
        throw new FixGenerationError(
          "ambiguous_target",
          `Multiple direct versions of "${input.packageName}" matched advisory "${input.advisoryId}"; provide exact evidence version.`
        );
      } else if (
        transitivePairs.length > 0 &&
        verifiedPairs.every((p) => p.dep.isDirect === false)
      ) {
        throw new FixGenerationError(
          "transitive_dependency_unsupported",
          `Vulnerable "${input.packageName}@${transitivePairs[0].dep.version}" is a transitive-only dependency in ${lockfilePath}; RepoMedic never fabricates package-lock.json overrides or integrity hashes.`
        );
      } else if (verifiedPairs.length > 1) {
        throw new FixGenerationError(
          "ambiguous_target",
          `Multiple versions of "${input.packageName}" matched advisory "${input.advisoryId}" in ${lockfilePath}; refusing ambiguous fix.`
        );
      }
    } else if (verifiedPairs.length > 1) {
      throw new FixGenerationError(
        "ambiguous_target",
        `Multiple versions of "${input.packageName}" matched advisory "${input.advisoryId}" in ${lockfilePath}; refusing ambiguous fix.`
      );
    }

    const selectedDep = selectedPair.dep;
    const verifiedAdvisory = selectedPair.advisory;
    const fixedVersions = Array.isArray(verifiedAdvisory.fixedVersions)
      ? verifiedAdvisory.fixedVersions.filter((v: unknown): v is string => typeof v === "string")
      : [];

    const fix =
      ecosystem === "PyPI"
        ? generatePythonRequirementsFix({
            filePath: cleanPath,
            fileContent: pinnedFile.text,
            baseCommitSha: input.baseCommitSha,
            packageName: selectedDep.name,
            installedVersion: selectedDep.version,
            fixedVersions,
            advisoryId: String(verifiedAdvisory.id),
            evidenceId: input.evidenceId,
          })
        : generateNpmPackageJsonFix({
            filePath: validateSafeRepoFilePath(input.filePath),
            fileContent: pinnedFile.text,
            baseCommitSha: input.baseCommitSha,
            packageName: selectedDep.name,
            installedVersion: selectedDep.version,
            fixedVersions,
            advisoryId: String(verifiedAdvisory.id),
            evidenceId: input.evidenceId,
          });

    return { fix, blobSha: pinnedFile.blobSha };
  }

  // Hard-coded secret remediation: verify exact STATIC secret hit server-side on pinned file!
  const hits = scanFileForSecrets(cleanPath, pinnedFile.text);
  const matchingHit = hits.find((h) => {
    if (typeof input.startLine === "number" && h.startLine !== input.startLine) return false;
    if (input.ruleId && h.ruleId !== input.ruleId) return false;
    return true;
  });
  if (!matchingHit) {
    throw new FixGenerationError(
      "stale_evidence",
      `No deterministic static secret match verified in ${cleanPath}${input.startLine ? `:${input.startLine}` : ""} at ${input.baseCommitSha.slice(0, 7)}.`
    );
  }

  const fix = generateSecretEnvExtractFix({
    filePath: cleanPath,
    fileContent: pinnedFile.text,
    baseCommitSha: input.baseCommitSha,
    startLine: matchingHit.startLine,
    endLine: matchingHit.endLine,
    ruleId: matchingHit.ruleId,
    evidenceId: input.evidenceId,
  });

  return { fix, blobSha: pinnedFile.blobSha };
}

export async function suggestFixAction(
  reqCookieHeader: Parameters<typeof readSessionCookie>[0],
  input: FixSuggestRequest,
  deps: FixServiceDeps
) {
  const ctx = await resolveAuthenticatedSessionAndRepo(reqCookieHeader, input.repoUrl, deps, {
    requireWritePermission: true,
  });

  const minted = await deps.appAdapter.mintInstallationToken(ctx.installation.installationId);
  const livePerms = minted.permissions || ctx.installation.permissionsJson;
  const canOpenPr = hasRequiredAppWritePermissions(livePerms);

  const targetBranch =
    (input.targetBranch || ctx.repository.defaultBranch || "main").trim() || "main";
  const liveBranchSha = await fetchGitBranchHeadSha(
    ctx.owner,
    ctx.repo,
    targetBranch,
    minted.token,
    { fetchFn: deps.fetchFn, signal: deps.signal }
  );

  if (input.baseCommitSha && input.baseCommitSha.toLowerCase() !== liveBranchSha) {
    throw new FixGenerationError(
      "stale_base_sha",
      `Target branch "${targetBranch}" is at ${liveBranchSha.slice(0, 7)}, not ${input.baseCommitSha.slice(0, 7)}. Refresh the repository scan before generating a fix.`,
      409
    );
  }

  const { fix } = await computeAuthoritativeDeterministicFix({
    owner: ctx.owner,
    repo: ctx.repo,
    baseCommitSha: liveBranchSha,
    findingKind: input.findingKind,
    evidenceId: input.evidenceId,
    filePath: input.filePath,
    advisoryId: input.advisoryId,
    ecosystem: input.ecosystem,
    packageName: input.packageName,
    ruleId: input.ruleId,
    startLine: input.startLine,
    allowOsvLookup: ctx.user.osvLookupConsent,
    githubToken: minted.token,
    deps,
  });

  const saved = await deps.store.upsertFixSuggestion({
    repositoryId: ctx.repository.id,
    userId: ctx.user.id,
    installationId: ctx.installation.installationId,
    findingKind: fix.findingKind,
    evidenceId: fix.evidenceId,
    evidenceLevel: fix.evidenceLevel,
    targetBranch,
    baseCommitSha: fix.baseCommitSha,
    filePath: fix.filePath,
    title: fix.title,
    rationale: fix.rationale,
    diffPatch: fix.diffPatch,
    metadataJson: fix.metadataJson,
    nowMs: deps.nowMs,
  });

  const installUrl = canOpenPr
    ? null
    : await deps.appAdapter.getInstallUrl().catch(() => null);

  return {
    action: saved.action,
    canOpenPr,
    missingWritePermissions: !canOpenPr,
    installUrl,
    suggestion: sanitizeFixSuggestionForResponse(saved.suggestion),
  };
}

export async function openFixPullRequestAction(
  reqCookieHeader: Parameters<typeof readSessionCookie>[0],
  input: FixOpenPrRequest,
  deps: FixServiceDeps
) {
  const existing = await deps.store.getFixSuggestionById(input.suggestionId);
  if (!existing) {
    throw new FixGenerationError("suggestion_not_found", "Fix suggestion was not found.", 404);
  }

  const repoRow = await deps.store.getRepositoryById(existing.repositoryId);
  if (!repoRow) {
    throw new FixGenerationError("repository_not_found", "Target repository no longer exists.", 404);
  }

  const ctx = await resolveAuthenticatedSessionAndRepo(
    reqCookieHeader,
    `https://github.com/${repoRow.owner}/${repoRow.name}`,
    deps,
    { requireWritePermission: true }
  );

  if (existing.userId !== ctx.user.id) {
    throw new FixAuthError("forbidden", "Fix suggestion belongs to another user.", 403);
  }

  if (
    input.expectedBaseSha &&
    input.expectedBaseSha.toLowerCase() !== existing.baseCommitSha.toLowerCase()
  ) {
    throw new FixGenerationError(
      "stale_base_sha",
      "Expected base SHA does not match the persisted suggestion.",
      409
    );
  }

  const minted = await deps.appAdapter.mintInstallationToken(ctx.installation.installationId);
  const livePerms = minted.permissions || ctx.installation.permissionsJson;
  if (!hasRequiredAppWritePermissions(livePerms)) {
    const installUrl = await deps.appAdapter.getInstallUrl().catch(() => null);
    const err = new FixAuthError(
      "installation_write_permission_required",
      `GitHub App installation for ${ctx.repoKey} requires contents: write and pull_requests: write before opening Pull Requests.${installUrl ? ` Update installation at: ${installUrl}` : ""}`,
      403
    );
    throw err;
  }

  // Idempotent reuse when PR already opened
  if (
    existing.prNumber != null &&
    existing.prUrl &&
    ["pr_opened", "ci_pending", "ci_passed", "ci_failed", "merged", "closed_unmerged"].includes(
      existing.status
    )
  ) {
    return {
      created: false,
      alreadyExists: true,
      suggestion: sanitizeFixSuggestionForResponse(existing),
    };
  }

  const deterministicBranch =
    existing.headBranch ||
    buildDeterministicFixBranchName(
      existing.findingKind,
      existing.baseCommitSha,
      existing.evidenceId
    );

  const claim = await deps.store.claimFixSuggestionForPr({
    id: existing.id,
    userId: ctx.user.id,
    headBranch: deterministicBranch,
    nowMs: deps.nowMs,
  });
  if (!claim.claimed) {
    if (
      (claim.reason === "pr_already_exists" || claim.reason === "concurrent_claim") &&
      claim.suggestion?.prNumber != null
    ) {
      return {
        created: false,
        alreadyExists: true,
        suggestion: sanitizeFixSuggestionForResponse(claim.suggestion),
      };
    }
    throw new FixGenerationError(
      claim.reason === "already_in_progress" || claim.reason === "concurrent_claim"
        ? "pr_creation_in_progress"
        : "claim_rejected",
      claim.reason === "already_in_progress" || claim.reason === "concurrent_claim"
        ? "Pull Request creation is already in progress for this fix suggestion."
        : "Cannot open Pull Request for this fix suggestion state.",
      409
    );
  }

  const claimedRow = claim.suggestion!;
  const meta = (claimedRow.metadataJson || {}) as Record<string, any>;

  try {
    // Re-read pinned file at baseCommitSha and verify evidence + diff freshness server-side
    const { fix: verifiedFix, blobSha } = await computeAuthoritativeDeterministicFix({
      owner: ctx.owner,
      repo: ctx.repo,
      baseCommitSha: claimedRow.baseCommitSha,
      findingKind: claimedRow.findingKind,
      evidenceId: claimedRow.evidenceId,
      filePath: claimedRow.filePath,
      advisoryId: typeof meta.advisoryId === "string" ? meta.advisoryId : undefined,
      ecosystem: meta.ecosystem === "npm" || meta.ecosystem === "PyPI" ? meta.ecosystem : undefined,
      packageName: typeof meta.packageName === "string" ? meta.packageName : undefined,
      ruleId: typeof meta.ruleId === "string" ? meta.ruleId : undefined,
      startLine: typeof meta.lineNumber === "number" ? meta.lineNumber : undefined,
      allowOsvLookup: ctx.user.osvLookupConsent,
      githubToken: minted.token,
      deps,
    });

    if (verifiedFix.diffPatch !== claimedRow.diffPatch) {
      await deps.store.markFixSuggestionSuperseded(
        claimedRow.id,
        "stale_evidence",
        "Verified source diff changed relative to saved suggestion.",
        deps.nowMs
      );
      throw new FixGenerationError(
        "stale_evidence",
        "Target source changed relative to saved suggestion; regenerate suggestion cleanly.",
        409
      );
    }

    const prRes = await createOrReuseFixPullRequest({
      owner: ctx.owner,
      repo: ctx.repo,
      targetBranch: claimedRow.targetBranch,
      baseCommitSha: claimedRow.baseCommitSha,
      headBranch: claimedRow.headBranch || deterministicBranch,
      filePath: verifiedFix.filePath,
      expectedPatchedContent: verifiedFix.patchedContent,
      baseFileBlobSha: blobSha,
      commitMessage: `fix: ${verifiedFix.title.slice(0, 72)}`,
      prTitle: `RepoMedic Fix: ${verifiedFix.title.slice(0, 110)}`,
      prBody: buildPrBody(claimedRow),
      installationToken: minted.token,
      fetchFn: deps.fetchFn,
      signal: deps.signal,
    });

    const updated = await deps.store.updateFixSuggestionPrResult({
      id: claimedRow.id,
      status: "pr_opened",
      headBranch: prRes.headBranch,
      headSha: prRes.headSha,
      prNumber: prRes.prNumber,
      prUrl: prRes.prUrl,
      nowMs: deps.nowMs,
    });

    return {
      created: prRes.created,
      alreadyExists: !prRes.created,
      suggestion: sanitizeFixSuggestionForResponse(updated || claimedRow),
    };
  } catch (err) {
    if (
      (err instanceof GitHubWriteApiError || err instanceof FixGenerationError) &&
      (err.code === "stale_base_sha" || err.code === "stale_evidence")
    ) {
      await deps.store.markFixSuggestionSuperseded(
        claimedRow.id,
        err.code,
        err.message,
        deps.nowMs
      );
      throw err;
    }

    const errCode =
      err instanceof GitHubWriteApiError || err instanceof FixGenerationError
        ? err.code
        : "pr_open_failed";
    const errMsg = err instanceof Error ? err.message : "Failed to open fix Pull Request.";

    await deps.store.updateFixSuggestionPrResult({
      id: claimedRow.id,
      status: "failed",
      headBranch: claimedRow.headBranch || deterministicBranch,
      errorCode: errCode,
      errorMessage: sanitizeSecretString(errMsg),
      nowMs: deps.nowMs,
    });
    throw err;
  }
}

export async function listFixStatusAction(
  reqCookieHeader: Parameters<typeof readSessionCookie>[0],
  repoUrl: string,
  deps: FixServiceDeps
) {
  const env = deps.env || process.env;
  const nowMs = deps.nowMs ?? Date.now();
  const parsed = parseGitHubUrl(repoUrl);
  if (!parsed) throw new InvalidRepoUrlError();

  const cookie = readSessionCookie(reqCookieHeader, env, nowMs);
  if (!cookie) {
    throw new FixAuthError("auth_required", "Authentication is required.", 401);
  }
  const active = await deps.store.getActiveUserSession(
    cookie.sid,
    hashOpaqueToken(cookie.sid),
    nowMs
  );
  if (!active) {
    throw new FixAuthError("session_expired", "Session expired or revoked.", 401);
  }

  const owner = parsed.owner.toLowerCase();
  const repo = parsed.repo.toLowerCase();
  const authorized = await deps.store.getAuthorizedInstallationForRepo(active.user.id, owner, repo);
  if (!authorized) {
    throw new FixAuthError(
      "installation_not_authorized",
      `No authorized installation found for ${owner}/${repo}.`,
      403
    );
  }

  const rows = await deps.store.listFixSuggestionsByRepo(authorized.repository.id, active.user.id);
  const canOpenPr = hasRequiredAppWritePermissions(authorized.installation.permissionsJson);

  return {
    repoKey: `${owner}/${repo}`,
    canOpenPr,
    suggestions: rows.map(sanitizeFixSuggestionForResponse),
  };
}

export async function syncFixStatusAction(
  reqCookieHeader: Parameters<typeof readSessionCookie>[0],
  input: FixSyncRequest,
  deps: FixServiceDeps
) {
  const env = deps.env || process.env;
  const nowMs = deps.nowMs ?? Date.now();
  const parsed = parseGitHubUrl(input.repoUrl);
  if (!parsed) throw new InvalidRepoUrlError();

  const cookie = readSessionCookie(reqCookieHeader, env, nowMs);
  if (!cookie) {
    throw new FixAuthError("auth_required", "Authentication is required.", 401);
  }
  const active = await deps.store.getActiveUserSession(
    cookie.sid,
    hashOpaqueToken(cookie.sid),
    nowMs
  );
  if (!active) {
    throw new FixAuthError("session_expired", "Session expired or revoked.", 401);
  }

  const owner = parsed.owner.toLowerCase();
  const repo = parsed.repo.toLowerCase();
  const authorized = await deps.store.getAuthorizedInstallationForRepo(active.user.id, owner, repo);
  if (!authorized) {
    throw new FixAuthError(
      "installation_not_authorized",
      `No authorized installation found for ${owner}/${repo}.`,
      403
    );
  }

  const minted = await deps.appAdapter.mintInstallationToken(authorized.installation.installationId);
  const rows = await deps.store.listFixSuggestionsByRepo(authorized.repository.id, active.user.id);
  const targets = input.suggestionId
    ? rows.filter((r) => r.id === input.suggestionId)
    : rows.filter(
        (r) =>
          r.prNumber != null &&
          ["pr_opened", "ci_pending", "ci_passed", "ci_failed"].includes(r.status)
      );

  let syncedCount = 0;
  for (const row of targets.slice(0, 10)) {
    if (row.prNumber == null) continue;
    const live = await fetchGitHubPrAndExternalCiStatus({
      owner,
      repo,
      prNumber: row.prNumber,
      headSha: row.headSha,
      token: minted.token,
      fetchFn: deps.fetchFn,
      signal: deps.signal,
    });
    if (live.outcome) {
      syncedCount += await deps.store.updateFixOutcomeFromWebhook({
        repositoryId: authorized.repository.id,
        prNumber: row.prNumber,
        headSha: live.headSha,
        outcome: live.outcome,
        ciConclusion: live.ciConclusion,
        isCompleteReevaluation: true,
        eventAtMs: nowMs,
      });
    }
  }

  const refreshed = await deps.store.listFixSuggestionsByRepo(authorized.repository.id, active.user.id);
  return {
    repoKey: `${owner}/${repo}`,
    syncedCount,
    suggestions: refreshed.map(sanitizeFixSuggestionForResponse),
  };
}
