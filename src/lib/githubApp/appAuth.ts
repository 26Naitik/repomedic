import { App } from "@octokit/app";

export class GitHubAppConfigError extends Error {
  readonly code = "github_app_unconfigured";
  readonly status = 503;
  constructor(message = "GitHub App environment variables are not completely configured.") {
    super(message);
    this.name = "GitHubAppConfigError";
  }
}

export class InstallationAccessError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, status = 403, code = "installation_forbidden") {
    super(message);
    this.name = "InstallationAccessError";
    this.status = status;
    this.code = code;
  }
}

export interface GitHubOAuthIdentity {
  githubUserId: number;
  login: string;
  userAccessToken: string;
}

export interface GitHubAppInstallationSummary {
  installationId: number;
  accountId: number;
  accountType: "User" | "Organization";
  accountLogin: string;
  permissions: Record<string, string>;
  suspendedAt: Date | null;
  repositories: Array<{
    githubRepoId: number;
    owner: string;
    name: string;
    isPrivate: boolean;
    defaultBranch: string | null;
  }>;
}

export interface MintedInstallationToken {
  token: string;
  expiresAt: string | null;
  permissions?: Record<string, string>;
}

export interface UserInstallationsSyncResult {
  installations: GitHubAppInstallationSummary[];
  complete: boolean;
}

export interface GitHubAppAdapter {
  isConfigured(): boolean;
  getInstallUrl(state?: string): Promise<string>;
  getOAuthLoginUrl(params: { state: string; redirectUrl?: string }): string;
  exchangeOAuthCode(code: string): Promise<GitHubOAuthIdentity>;
  listUserInstallations(
    userAccessToken: string
  ): Promise<GitHubAppInstallationSummary[] | UserInstallationsSyncResult>;
  mintInstallationToken(installationId: number): Promise<MintedInstallationToken>;
}

function normalizePrivateKeyPem(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.includes("-----BEGIN")) {
    return trimmed.replace(/\\n/g, "\n");
  }
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    if (decoded.includes("-----BEGIN")) {
      return decoded;
    }
  } catch {
    // ignore invalid base64
  }
  return trimmed.replace(/\\n/g, "\n");
}

export function isGitHubAppConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(
    env.GITHUB_APP_ID?.trim() &&
      env.GITHUB_APP_PRIVATE_KEY?.trim() &&
      env.GITHUB_APP_CLIENT_ID?.trim() &&
      env.GITHUB_APP_CLIENT_SECRET?.trim()
  );
}

/**
 * Wraps `@octokit/app` strictly with read-only App operations:
 * user OAuth exchange, installation/repository discovery, and short-lived installation tokens.
 * Never logs or exposes OAuth or `ghs_` installation tokens.
 */
export function createGitHubAppAdapter(
  env: Record<string, string | undefined> = process.env
): GitHubAppAdapter {
  let appInstance: App | null = null;

  function requireApp(): App {
    if (!isGitHubAppConfigured(env)) {
      throw new GitHubAppConfigError();
    }
    if (!appInstance) {
      appInstance = new App({
        appId: env.GITHUB_APP_ID!.trim(),
        privateKey: normalizePrivateKeyPem(env.GITHUB_APP_PRIVATE_KEY!),
        oauth: {
          clientId: env.GITHUB_APP_CLIENT_ID!.trim(),
          clientSecret: env.GITHUB_APP_CLIENT_SECRET!.trim(),
        },
      });
    }
    return appInstance;
  }

  return {
    isConfigured: () => isGitHubAppConfigured(env),

    async getInstallUrl(state) {
      const slug = (env.GITHUB_APP_SLUG || "").trim();
      if (slug) {
        const qp = state ? `?state=${encodeURIComponent(state)}` : "";
        return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new${qp}`;
      }
      const app = requireApp();
      return app.getInstallationUrl(state ? { state } : undefined);
    },

    getOAuthLoginUrl({ state, redirectUrl }) {
      const app = requireApp();
      const { url } = app.oauth.getWebFlowAuthorizationUrl({
        state,
        ...(redirectUrl ? { redirectUrl } : {}),
      });
      return url;
    },

    async exchangeOAuthCode(code) {
      const app = requireApp();
      const { authentication } = await app.oauth.createToken({ code });
      const userOctokit = await app.oauth.getUserOctokit({ token: authentication.token });
      const userRes = await userOctokit.request("GET /user");
      return {
        githubUserId: Number(userRes.data.id),
        login: String(userRes.data.login),
        userAccessToken: authentication.token,
      };
    },

    async listUserInstallations(userAccessToken) {
      const app = requireApp();
      const userOctokit = await app.oauth.getUserOctokit({ token: userAccessToken });
      const MAX_SYNC_PAGES = 10;
      let complete = true;

      const rawInstalls: Array<Record<string, any>> = [];
      let expectedInstallTotal: number | null = null;
      for (let page = 1; page <= MAX_SYNC_PAGES; page += 1) {
        const installsRes = await userOctokit.request("GET /user/installations", {
          per_page: 100,
          page,
        });
        const batch = Array.isArray(installsRes.data.installations)
          ? installsRes.data.installations
          : [];
        if (typeof installsRes.data.total_count === "number") {
          expectedInstallTotal = installsRes.data.total_count;
        }
        rawInstalls.push(...batch);
        if (
          batch.length < 100 ||
          (expectedInstallTotal !== null && rawInstalls.length >= expectedInstallTotal)
        ) {
          break;
        }
        if (page === MAX_SYNC_PAGES) {
          complete = false;
        }
      }
      if (expectedInstallTotal !== null && rawInstalls.length < expectedInstallTotal) {
        complete = false;
      }

      const summaries: GitHubAppInstallationSummary[] = [];
      for (const inst of rawInstalls) {
        const rawRepos: Array<Record<string, any>> = [];
        let expectedRepoTotal: number | null = null;
        for (let rPage = 1; rPage <= MAX_SYNC_PAGES; rPage += 1) {
          const reposRes = await userOctokit.request(
            "GET /user/installations/{installation_id}/repositories",
            {
              installation_id: inst.id,
              per_page: 100,
              page: rPage,
            }
          );
          const repoBatch = Array.isArray(reposRes.data.repositories)
            ? reposRes.data.repositories
            : [];
          if (typeof reposRes.data.total_count === "number") {
            expectedRepoTotal = reposRes.data.total_count;
          }
          rawRepos.push(...repoBatch);
          if (
            repoBatch.length < 100 ||
            (expectedRepoTotal !== null && rawRepos.length >= expectedRepoTotal)
          ) {
            break;
          }
          if (rPage === MAX_SYNC_PAGES) {
            complete = false;
          }
        }
        if (expectedRepoTotal !== null && rawRepos.length < expectedRepoTotal) {
          complete = false;
        }

        const accountLogin =
          inst.account && "login" in inst.account
            ? String(inst.account.login)
            : inst.account && "slug" in inst.account
            ? String(inst.account.slug)
            : "unknown";
        const accountType =
          inst.account && "type" in inst.account && inst.account.type === "Organization"
            ? "Organization"
            : "User";

        summaries.push({
          installationId: Number(inst.id),
          accountId: Number(inst.account?.id || 0),
          accountType,
          accountLogin,
          permissions: (inst.permissions || {}) as Record<string, string>,
          suspendedAt: inst.suspended_at ? new Date(inst.suspended_at) : null,
          repositories: rawRepos.map((r) => ({
            githubRepoId: Number(r.id),
            owner: String(r.owner?.login || "").toLowerCase(),
            name: String(r.name || "").toLowerCase(),
            isPrivate: Boolean(r.private),
            defaultBranch: r.default_branch ? String(r.default_branch) : null,
          })),
        });
      }

      return { installations: summaries, complete };
    },

    async mintInstallationToken(installationId) {
      const app = requireApp();
      try {
        const installMeta = await app.octokit.request(
          "GET /app/installations/{installation_id}",
          { installation_id: installationId }
        );
        if (installMeta.data.suspended_at) {
          throw new InstallationAccessError(
            "GitHub App installation is suspended.",
            403,
            "installation_suspended"
          );
        }

        const octokit = await app.getInstallationOctokit(installationId);
        const authResult = (await octokit.auth({ type: "installation" })) as {
          token?: string;
          expiresAt?: string;
        };
        if (!authResult?.token) {
          throw new InstallationAccessError(
            "Failed to mint short-lived installation token.",
            403,
            "installation_token_failed"
          );
        }
        return {
          token: authResult.token,
          expiresAt: authResult.expiresAt || null,
          permissions: (installMeta.data.permissions as Record<string, string>) || undefined,
        };
      } catch (err: any) {
        if (err instanceof InstallationAccessError) throw err;
        const status = Number(err?.status || err?.response?.status);
        if (status === 404) {
          throw new InstallationAccessError(
            "GitHub App installation was uninstalled or revoked.",
            403,
            "installation_revoked"
          );
        }
        if (status === 403) {
          throw new InstallationAccessError(
            "GitHub App installation is suspended or lacks repository permission.",
            403,
            "installation_suspended"
          );
        }
        throw new InstallationAccessError(
          "Unable to verify GitHub App installation access.",
          502,
          "installation_verification_failed"
        );
      }
    },
  };
}
