import type { IncomingMessage } from "node:http";
import { GHError, parseGitHubUrl } from "../../services/githubApi.js";
import type {
  GitHubInstallationRecord,
  Phase4Store,
  UserRecord,
} from "../db/repositories.ts";
import { InvalidRepoUrlError, PrivateRepoForbiddenError } from "../evidence/builder.ts";
import {
  InstallationAccessError,
  type GitHubAppAdapter,
} from "../githubApp/appAuth.ts";
import { hashOpaqueToken, readSessionCookie } from "./session.ts";

export class AuthRequiredError extends Error {
  readonly status = 401;
  readonly code: string;
  constructor(message = "Authentication with GitHub App is required.", code = "auth_required") {
    super(message);
    this.name = "AuthRequiredError";
    this.code = code;
  }
}

export class AiConsentForbiddenError extends Error {
  readonly status = 403;
  readonly code: string;
  constructor(
    message = "Explicit AI code-processing consent is required for private repositories.",
    code = "ai_consent_required"
  ) {
    super(message);
    this.name = "AiConsentForbiddenError";
    this.code = code;
  }
}

export interface RepoAccessDecision {
  owner: string;
  repo: string;
  repoKey: string;
  repoName: string;
  repoUrl: string;
  defaultBranch: string;
  isPrivate: boolean;
  githubRepoId: number | null;
  user: UserRecord | null;
  installation: GitHubInstallationRecord | null;
  githubToken: string | null;
  aiAllowed: boolean;
  allowOsvLookup: boolean;
  allowScorecard: boolean;
  allowSharedRedisCache: boolean;
  requiresDbIsolation: boolean;
}

export interface AuthorizeRepoAccessOptions {
  req?: Pick<IncomingMessage, "headers">;
  repoUrl: string;
  requiresAi?: boolean;
  requestedDeterministicOnly?: boolean;
  requestedDisableOsv?: boolean;
  store?: Phase4Store | null;
  appAdapter?: GitHubAppAdapter | null;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

async function fetchRepoMetadataWithToken(
  owner: string,
  repo: string,
  token: string | null,
  fetchFn: typeof globalThis.fetch,
  signal?: AbortSignal
): Promise<{ ok: true; data: Record<string, any> } | { ok: false; status: number; message: string }> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetchFn(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    { headers, signal }
  );
  if (!res.ok) {
    let msg = `GitHub returned HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { message?: string };
      if (body?.message) msg = body.message;
    } catch {
      // ignore non-json error body
    }
    return { ok: false, status: res.status, message: msg };
  }
  const data = (await res.json()) as Record<string, any>;
  return { ok: true, data };
}

/**
 * Centralized Phase 5 access-control & privacy policy resolver.
 * - Public repos remain accessible without login (subject to logged-in user opt-outs if authenticated).
 * - Private repos FAIL CLOSED unless caller holds an authenticated active session, an active
 *   non-suspended/non-revoked GitHub App installation authorized for that repository, live-minted
 *   installation token, explicit AI consent when `requiresAi` is true, and strict Redis cache isolation.
 */
export async function authorizeRepoAccess(
  options: AuthorizeRepoAccessOptions
): Promise<RepoAccessDecision> {
  const env = options.env || process.env;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const parsed = parseGitHubUrl(options.repoUrl);
  if (!parsed) {
    throw new InvalidRepoUrlError();
  }

  // 1. Resolve authenticated session if cookie present
  let activeUser: UserRecord | null = null;
  const sessionCookie = options.req ? readSessionCookie(options.req, env) : null;
  if (sessionCookie) {
    if (!options.store) {
      throw new AuthRequiredError(
        "Database session verification is unavailable.",
        "auth_store_unavailable"
      );
    }
    const tokenHash = hashOpaqueToken(sessionCookie.sid);
    const verified = await options.store.getActiveUserSession(sessionCookie.sid, tokenHash);
    if (verified) {
      activeUser = verified.user;
    }
  }

  // 2. If logged in, check installation authorization in Postgres FIRST
  // (because GitHub returns 404 to public tokens on private repositories).
  if (activeUser && options.store) {
    const authLink = await options.store.getAuthorizedInstallationForRepo(
      activeUser.id,
      parsed.owner,
      parsed.repo
    );

    if (authLink) {
      const { installation } = authLink;
      if (!options.appAdapter || !options.appAdapter.isConfigured()) {
        throw new InstallationAccessError(
          "GitHub App integration is unavailable on the server.",
          503,
          "github_app_unconfigured"
        );
      }

      let minted;
      try {
        minted = await options.appAdapter.mintInstallationToken(installation.installationId);
      } catch (err) {
        if (err instanceof InstallationAccessError) {
          if (err.code === "installation_suspended") {
            await options.store.markInstallationStatus(installation.installationId, {
              suspendedAt: new Date(),
            });
          } else if (err.code === "installation_revoked") {
            await options.store.markInstallationStatus(installation.installationId, {
              revokedAt: new Date(),
            });
          }
        }
        throw err;
      }

      const repoRes = await fetchRepoMetadataWithToken(
        parsed.owner,
        parsed.repo,
        minted.token,
        fetchFn,
        options.signal
      );
      if (!repoRes.ok) {
        if (repoRes.status === 404 || repoRes.status === 403) {
          throw new InstallationAccessError(
            "GitHub App installation no longer has access to this repository.",
            403,
            "installation_repo_access_denied"
          );
        }
        throw new GHError(
          repoRes.status,
          repoRes.message,
          `/repos/${parsed.owner}/${parsed.repo}`
        );
      }

      const isPrivate = Boolean(repoRes.data.private);
      const canonicalName =
        typeof repoRes.data.full_name === "string" && repoRes.data.full_name.trim()
          ? repoRes.data.full_name.trim()
          : `${parsed.owner}/${parsed.repo}`;
      const defaultBranch =
        typeof repoRes.data.default_branch === "string" && repoRes.data.default_branch.trim()
          ? repoRes.data.default_branch.trim()
          : "main";
      const htmlUrl =
        typeof repoRes.data.html_url === "string" && repoRes.data.html_url.trim()
          ? repoRes.data.html_url.trim()
          : `https://github.com/${canonicalName}`;

      const detOnly =
        Boolean(activeUser.deterministicOnly) || Boolean(options.requestedDeterministicOnly);
      const aiAllowed = isPrivate ? activeUser.aiCodeConsent && !detOnly : !detOnly;

      if (options.requiresAi && !aiAllowed) {
        throw new AiConsentForbiddenError(
          detOnly
            ? "Deterministic-only mode is active: repository code and evidence cannot be sent to AI."
            : "Private repository AI features require explicit AI code-processing consent.",
          detOnly ? "deterministic_only_mode" : "ai_consent_required"
        );
      }

      const allowOsvLookup =
        Boolean(activeUser.osvLookupConsent) && !options.requestedDisableOsv;

      return {
        owner: parsed.owner,
        repo: parsed.repo,
        repoKey: canonicalName.toLowerCase(),
        repoName: canonicalName,
        repoUrl: htmlUrl,
        defaultBranch,
        isPrivate,
        githubRepoId: typeof repoRes.data.id === "number" ? repoRes.data.id : null,
        user: activeUser,
        installation,
        githubToken: minted.token,
        aiAllowed,
        allowOsvLookup,
        allowScorecard: !isPrivate,
        allowSharedRedisCache: !isPrivate,
        requiresDbIsolation: isPrivate,
      };
    }

    // Check if the user has a suspended or revoked installation explicitly for this repo slug
    // so suspended/revoked installations fail closed with 403 rather than falling through.
    const allInstalls = await options.store.listUserInstallations(activeUser.id);
    for (const entry of allInstalls) {
      const hasRepo = entry.repositories.some(
        (r) =>
          r.owner === parsed.owner.toLowerCase() &&
          r.name === parsed.repo.toLowerCase()
      );
      if (hasRepo) {
        if (entry.installation.revokedAt) {
          throw new InstallationAccessError(
            "GitHub App installation has been revoked for this repository.",
            403,
            "installation_revoked"
          );
        }
        if (entry.installation.suspendedAt) {
          throw new InstallationAccessError(
            "GitHub App installation is suspended for this repository.",
            403,
            "installation_suspended"
          );
        }
      }
    }
  }

  // 3. Fallback: probe as public repository using server token cleanly
  const publicToken =
    typeof env.GITHUB_SERVER_TOKEN === "string" && env.GITHUB_SERVER_TOKEN.trim()
      ? env.GITHUB_SERVER_TOKEN.trim()
      : null;

  const publicRes = await fetchRepoMetadataWithToken(
    parsed.owner,
    parsed.repo,
    publicToken,
    fetchFn,
    options.signal
  );

  if (!publicRes.ok) {
    if (publicRes.status === 404) {
      if (!activeUser) {
        throw new PrivateRepoForbiddenError(
          "Repository not found or is private. Sign in with GitHub App to analyze authorized private repositories."
        );
      }
      throw new PrivateRepoForbiddenError(
        "Repository not found or your GitHub App installation lacks access to it."
      );
    }
    throw new GHError(
      publicRes.status,
      publicRes.message,
      `/repos/${parsed.owner}/${parsed.repo}`
    );
  }

  if (publicRes.data.private === true) {
    if (!activeUser) {
      throw new AuthRequiredError(
        "Sign in with GitHub App and install access for this private repository.",
        "private_repo_auth_required"
      );
    }
    throw new PrivateRepoForbiddenError(
      "Active GitHub App installation authorization is required for this private repository."
    );
  }

  const canonicalName =
    typeof publicRes.data.full_name === "string" && publicRes.data.full_name.trim()
      ? publicRes.data.full_name.trim()
      : `${parsed.owner}/${parsed.repo}`;
  const defaultBranch =
    typeof publicRes.data.default_branch === "string" && publicRes.data.default_branch.trim()
      ? publicRes.data.default_branch.trim()
      : "main";
  const htmlUrl =
    typeof publicRes.data.html_url === "string" && publicRes.data.html_url.trim()
      ? publicRes.data.html_url.trim()
      : `https://github.com/${canonicalName}`;

  const detOnly =
    Boolean(activeUser?.deterministicOnly) || Boolean(options.requestedDeterministicOnly);
  if (options.requiresAi && detOnly) {
    throw new AiConsentForbiddenError(
      "Deterministic-only mode is active: repository data cannot be sent to AI.",
      "deterministic_only_mode"
    );
  }

  const allowOsvLookup =
    (activeUser ? Boolean(activeUser.osvLookupConsent) : true) && !options.requestedDisableOsv;

  return {
    owner: parsed.owner,
    repo: parsed.repo,
    repoKey: canonicalName.toLowerCase(),
    repoName: canonicalName,
    repoUrl: htmlUrl,
    defaultBranch,
    isPrivate: false,
    githubRepoId: typeof publicRes.data.id === "number" ? publicRes.data.id : null,
    user: activeUser,
    installation: null,
    githubToken: publicToken,
    aiAllowed: !detOnly,
    allowOsvLookup,
    allowScorecard: true,
    allowSharedRedisCache: true,
    requiresDbIsolation: false,
  };
}
