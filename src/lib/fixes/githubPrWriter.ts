import crypto from "node:crypto";
import { MAX_FIX_SOURCE_BYTES, validateSafeRepoFilePath } from "./fixGenerator.ts";

export const PR_FIX_MARKER = "<!-- repomedic-fix-suggestion -->";

export class GitHubWriteApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 502) {
    super(message);
    this.name = "GitHubWriteApiError";
    this.code = code;
    this.status = status;
  }
}

function ghHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

export function buildDeterministicFixBranchName(
  findingKind: string,
  baseCommitSha: string,
  evidenceId: string
): string {
  const kindSlug = findingKind === "osv_upgrade" ? "dep" : "secret";
  const digest = crypto
    .createHash("sha256")
    .update(`${findingKind}:${baseCommitSha.toLowerCase()}:${evidenceId}`)
    .digest("hex")
    .slice(0, 12);
  return `repomedic/fix-${kindSlug}-${digest}`;
}

export async function verifyUserRepoPushPermission(
  owner: string,
  repo: string,
  userOAuthToken: string,
  opts: { fetchFn?: typeof globalThis.fetch; signal?: AbortSignal } = {}
): Promise<{ allowed: boolean; defaultBranch: string | null; reason?: string }> {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  try {
    const res = await fetchFn(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${userOAuthToken}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: opts.signal,
      }
    );
    if (res.status === 401) {
      return { allowed: false, defaultBranch: null, reason: "oauth_token_rejected" };
    }
    if (res.status === 403 || res.status === 404) {
      return { allowed: false, defaultBranch: null, reason: "user_lacks_repo_access" };
    }
    if (!res.ok) {
      return { allowed: false, defaultBranch: null, reason: `github_http_${res.status}` };
    }
    const data = (await res.json()) as {
      default_branch?: string;
      permissions?: { push?: boolean; maintain?: boolean; admin?: boolean };
    };
    const p = data?.permissions;
    const hasWrite = Boolean(p && (p.push === true || p.maintain === true || p.admin === true));
    return {
      allowed: hasWrite,
      defaultBranch: typeof data?.default_branch === "string" ? data.default_branch : null,
      ...(hasWrite ? {} : { reason: "user_lacks_write_permission" }),
    };
  } catch (err) {
    return {
      allowed: false,
      defaultBranch: null,
      reason: err instanceof Error ? err.message.slice(0, 80) : "permission_check_network_error",
    };
  }
}

export async function fetchGitBranchHeadSha(
  owner: string,
  repo: string,
  branch: string,
  token: string,
  opts: { fetchFn?: typeof globalThis.fetch; signal?: AbortSignal } = {}
): Promise<string> {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const res = await fetchFn(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
      repo
    )}/git/ref/heads/${encodeURIComponent(branch)}`,
    { headers: ghHeaders(token), signal: opts.signal }
  );
  if (res.status === 404) {
    throw new GitHubWriteApiError(
      "branch_not_found",
      `Target branch "${branch}" was not found on ${owner}/${repo}.`,
      404
    );
  }
  if (res.status === 403 || res.status === 429) {
    throw new GitHubWriteApiError(
      "github_rate_limit_or_forbidden",
      `GitHub blocked branch inspection for ${owner}/${repo} (HTTP ${res.status}).`,
      res.status
    );
  }
  if (!res.ok) {
    throw new GitHubWriteApiError(
      "github_branch_fetch_failed",
      `Failed to fetch branch HEAD (HTTP ${res.status}).`,
      502
    );
  }
  const data = (await res.json()) as { object?: { sha?: string } };
  const sha = typeof data?.object?.sha === "string" ? data.object.sha.trim().toLowerCase() : "";
  if (!/^[a-f0-9]{40}$/.test(sha)) {
    throw new GitHubWriteApiError("invalid_branch_sha", "GitHub returned invalid branch SHA.", 502);
  }
  return sha;
}

export async function fetchPinnedRepoFileContentAndBlobSha(
  owner: string,
  repo: string,
  filePath: string,
  ref: string,
  token: string,
  opts: { fetchFn?: typeof globalThis.fetch; signal?: AbortSignal } = {}
): Promise<{ text: string; blobSha: string }> {
  const cleanPath = validateSafeRepoFilePath(filePath);
  const fetchFn = opts.fetchFn || globalThis.fetch;
  const encodedPath = cleanPath
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");

  const res = await fetchFn(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
      repo
    )}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
    { headers: ghHeaders(token), signal: opts.signal }
  );
  if (res.status === 404) {
    throw new GitHubWriteApiError(
      "file_not_found",
      `Target file "${cleanPath}" was not found at ${ref}.`,
      404
    );
  }
  if (res.status === 403 || res.status === 429) {
    throw new GitHubWriteApiError(
      "github_rate_limit_or_forbidden",
      `GitHub blocked file access for "${cleanPath}" (HTTP ${res.status}).`,
      res.status
    );
  }
  if (!res.ok) {
    throw new GitHubWriteApiError(
      "github_file_fetch_failed",
      `GitHub returned HTTP ${res.status} reading "${cleanPath}".`,
      502
    );
  }

  const data = (await res.json()) as {
    type?: string;
    size?: number;
    sha?: string;
    encoding?: string;
    content?: string;
  };
  if (data?.type !== "file" || typeof data.sha !== "string") {
    throw new GitHubWriteApiError(
      "unsupported_target_type",
      `"${cleanPath}" is not a regular repository file.`,
      422
    );
  }
  if (typeof data.size === "number" && data.size > MAX_FIX_SOURCE_BYTES) {
    throw new GitHubWriteApiError(
      "file_too_large",
      `"${cleanPath}" exceeds ${MAX_FIX_SOURCE_BYTES} byte limit.`,
      422
    );
  }

  const rawContent = typeof data.content === "string" ? data.content : "";
  const buf =
    data.encoding === "base64"
      ? Buffer.from(rawContent.replace(/\s+/g, ""), "base64")
      : Buffer.from(rawContent, "utf8");
  if (buf.length > MAX_FIX_SOURCE_BYTES) {
    throw new GitHubWriteApiError(
      "file_too_large",
      `"${cleanPath}" exceeds ${MAX_FIX_SOURCE_BYTES} byte limit.`,
      422
    );
  }

  return { text: buf.toString("utf8"), blobSha: data.sha };
}

export async function createOrReuseFixPullRequest(input: {
  owner: string;
  repo: string;
  targetBranch: string;
  baseCommitSha: string;
  headBranch: string;
  filePath: string;
  expectedPatchedContent: string;
  baseFileBlobSha: string;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  installationToken: string;
  fetchFn?: typeof globalThis.fetch;
  signal?: AbortSignal;
}): Promise<{
  created: boolean;
  headBranch: string;
  headSha: string;
  prNumber: number;
  prUrl: string;
}> {
  const fetchFn = input.fetchFn || globalThis.fetch;
  const headers = ghHeaders(input.installationToken);
  const ownerEnc = encodeURIComponent(input.owner);
  const repoEnc = encodeURIComponent(input.repo);
  const cleanPath = validateSafeRepoFilePath(input.filePath);
  const encodedPath = cleanPath
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");

  // Step 1: Verify target base branch still sits at baseCommitSha (optimistic concurrency)
  const liveBaseSha = await fetchGitBranchHeadSha(
    input.owner,
    input.repo,
    input.targetBranch,
    input.installationToken,
    { fetchFn, signal: input.signal }
  );
  if (liveBaseSha !== input.baseCommitSha.toLowerCase()) {
    throw new GitHubWriteApiError(
      "stale_base_sha",
      `Branch "${input.targetBranch}" advanced to ${liveBaseSha.slice(0, 7)}; regenerate suggestion against the latest commit.`,
      409
    );
  }

  // Step 2: Check or create deterministic branch
  let branchHeadSha: string | null = null;
  const refCheck = await fetchFn(
    `https://api.github.com/repos/${ownerEnc}/${repoEnc}/git/ref/heads/${encodeURIComponent(
      input.headBranch
    )}`,
    { headers, signal: input.signal }
  );
  if (refCheck.ok) {
    const refData = (await refCheck.json()) as { object?: { sha?: string } };
    branchHeadSha = typeof refData?.object?.sha === "string" ? refData.object.sha : null;
  } else if (refCheck.status === 404) {
    const createRefRes = await fetchFn(
      `https://api.github.com/repos/${ownerEnc}/${repoEnc}/git/refs`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          ref: `refs/heads/${input.headBranch}`,
          sha: input.baseCommitSha,
        }),
        signal: input.signal,
      }
    );
    if (createRefRes.status === 422) {
      // Concurrent creation race: inspect existing branch ref
      const retryRef = await fetchFn(
        `https://api.github.com/repos/${ownerEnc}/${repoEnc}/git/ref/heads/${encodeURIComponent(
          input.headBranch
        )}`,
        { headers, signal: input.signal }
      );
      if (retryRef.ok) {
        const retryData = (await retryRef.json()) as { object?: { sha?: string } };
        branchHeadSha = typeof retryData?.object?.sha === "string" ? retryData.object.sha : null;
      } else {
        throw new GitHubWriteApiError(
          "branch_creation_conflict",
          `Branch "${input.headBranch}" conflicted during creation.`,
          409
        );
      }
    } else if (createRefRes.status === 403 || createRefRes.status === 429) {
      throw new GitHubWriteApiError(
        "github_write_forbidden",
        `GitHub rejected branch creation on ${input.owner}/${input.repo} (HTTP ${createRefRes.status}). Ensure contents: write is granted.`,
        createRefRes.status
      );
    } else if (!createRefRes.ok) {
      throw new GitHubWriteApiError(
        "branch_creation_failed",
        `Failed to create branch "${input.headBranch}" (HTTP ${createRefRes.status}).`,
        502
      );
    } else {
      const refCreated = (await createRefRes.json()) as { object?: { sha?: string } };
      branchHeadSha =
        typeof refCreated?.object?.sha === "string"
          ? refCreated.object.sha
          : input.baseCommitSha;
    }
  } else {
    throw new GitHubWriteApiError(
      "branch_lookup_failed",
      `Failed checking branch "${input.headBranch}" (HTTP ${refCheck.status}).`,
      refCheck.status === 403 || refCheck.status === 429 ? refCheck.status : 502
    );
  }

  // Step 3: Commit single patched file idempotently on headBranch
  let commitSha = branchHeadSha || input.baseCommitSha;
  let needCommit = true;
  let branchBlobSha = input.baseFileBlobSha;

  try {
    const existingOnBranch = await fetchPinnedRepoFileContentAndBlobSha(
      input.owner,
      input.repo,
      cleanPath,
      input.headBranch,
      input.installationToken,
      { fetchFn, signal: input.signal }
    );
    branchBlobSha = existingOnBranch.blobSha;
    if (existingOnBranch.text === input.expectedPatchedContent) {
      needCommit = false;
    }
  } catch (err) {
    if (!(err instanceof GitHubWriteApiError && err.status === 404)) {
      throw err;
    }
  }

  if (needCommit) {
    const putRes = await fetchFn(
      `https://api.github.com/repos/${ownerEnc}/${repoEnc}/contents/${encodedPath}`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({
          message: input.commitMessage,
          content: Buffer.from(input.expectedPatchedContent, "utf8").toString("base64"),
          sha: branchBlobSha,
          branch: input.headBranch,
        }),
        signal: input.signal,
      }
    );
    if (putRes.status === 409 || putRes.status === 422) {
      throw new GitHubWriteApiError(
        "commit_conflict",
        `File "${cleanPath}" changed concurrently on branch "${input.headBranch}" (HTTP ${putRes.status}).`,
        409
      );
    }
    if (putRes.status === 403 || putRes.status === 429) {
      throw new GitHubWriteApiError(
        "github_write_forbidden",
        `GitHub rejected file commit on ${input.owner}/${input.repo} (HTTP ${putRes.status}).`,
        putRes.status
      );
    }
    if (!putRes.ok) {
      throw new GitHubWriteApiError(
        "commit_creation_failed",
        `Failed committing fix to "${cleanPath}" (HTTP ${putRes.status}).`,
        502
      );
    }
    const putData = (await putRes.json()) as { commit?: { sha?: string } };
    if (typeof putData?.commit?.sha === "string") {
      commitSha = putData.commit.sha;
    }
  }

  // Step 4: Detect existing open PR for headBranch or create new PR idempotently
  const existingPrRes = await fetchFn(
    `https://api.github.com/repos/${ownerEnc}/${repoEnc}/pulls?state=open&head=${encodeURIComponent(
      `${input.owner}:${input.headBranch}`
    )}&per_page=10`,
    { headers, signal: input.signal }
  );
  if (existingPrRes.ok) {
    const existingList = (await existingPrRes.json()) as Array<{
      number?: number;
      html_url?: string;
      head?: { sha?: string };
    }>;
    if (Array.isArray(existingList) && existingList.length > 0 && typeof existingList[0].number === "number") {
      return {
        created: false,
        headBranch: input.headBranch,
        headSha: existingList[0].head?.sha || commitSha,
        prNumber: existingList[0].number,
        prUrl: existingList[0].html_url || `https://github.com/${input.owner}/${input.repo}/pull/${existingList[0].number}`,
      };
    }
  }

  const createPrRes = await fetchFn(
    `https://api.github.com/repos/${ownerEnc}/${repoEnc}/pulls`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: input.prTitle,
        head: input.headBranch,
        base: input.targetBranch,
        body: input.prBody,
      }),
      signal: input.signal,
    }
  );
  if (createPrRes.status === 422) {
    // Handle race where PR was created between check & POST
    const retryListRes = await fetchFn(
      `https://api.github.com/repos/${ownerEnc}/${repoEnc}/pulls?state=open&head=${encodeURIComponent(
        `${input.owner}:${input.headBranch}`
      )}&per_page=10`,
      { headers, signal: input.signal }
    );
    if (retryListRes.ok) {
      const retryList = (await retryListRes.json()) as Array<{
        number?: number;
        html_url?: string;
        head?: { sha?: string };
      }>;
      if (Array.isArray(retryList) && retryList.length > 0 && typeof retryList[0].number === "number") {
        return {
          created: false,
          headBranch: input.headBranch,
          headSha: retryList[0].head?.sha || commitSha,
          prNumber: retryList[0].number,
          prUrl: retryList[0].html_url || "",
        };
      }
    }
    throw new GitHubWriteApiError(
      "pr_validation_failed",
      `GitHub rejected PR creation (HTTP 422). Ensure branch permissions and branch protection allow PRs.`,
      422
    );
  }
  if (createPrRes.status === 403 || createPrRes.status === 429) {
    throw new GitHubWriteApiError(
      "github_write_forbidden",
      `GitHub rejected PR creation on ${input.owner}/${input.repo} (HTTP ${createPrRes.status}). Ensure pull_requests: write is granted.`,
      createPrRes.status
    );
  }
  if (!createPrRes.ok) {
    throw new GitHubWriteApiError(
      "pr_creation_failed",
      `GitHub PR creation failed (HTTP ${createPrRes.status}).`,
      502
    );
  }

  const createdPr = (await createPrRes.json()) as {
    number?: number;
    html_url?: string;
    head?: { sha?: string };
  };
  if (typeof createdPr?.number !== "number") {
    throw new GitHubWriteApiError("invalid_pr_response", "GitHub PR response missing PR number.", 502);
  }

  return {
    created: true,
    headBranch: input.headBranch,
    headSha: createdPr.head?.sha || commitSha,
    prNumber: createdPr.number,
    prUrl:
      createdPr.html_url ||
      `https://github.com/${input.owner}/${input.repo}/pull/${createdPr.number}`,
  };
}

export async function fetchGitHubPrAndExternalCiStatus(input: {
  owner: string;
  repo: string;
  prNumber: number;
  headSha?: string | null;
  token: string;
  fetchFn?: typeof globalThis.fetch;
  signal?: AbortSignal;
}): Promise<{
  outcome: "merged" | "closed_unmerged" | "ci_passed" | "ci_failed" | null;
  ciConclusion: string | null;
  headSha: string | null;
}> {
  const fetchFn = input.fetchFn || globalThis.fetch;
  const headers = ghHeaders(input.token);
  const ownerEnc = encodeURIComponent(input.owner);
  const repoEnc = encodeURIComponent(input.repo);

  const prRes = await fetchFn(
    `https://api.github.com/repos/${ownerEnc}/${repoEnc}/pulls/${input.prNumber}`,
    { headers, signal: input.signal }
  );
  if (!prRes.ok) {
    throw new GitHubWriteApiError(
      "pr_status_fetch_failed",
      `Failed to fetch PR #${input.prNumber} status (HTTP ${prRes.status}).`,
      prRes.status === 404 ? 404 : 502
    );
  }

  const prData = (await prRes.json()) as {
    state?: string;
    merged?: boolean;
    head?: { sha?: string };
  };
  const liveHeadSha = typeof prData?.head?.sha === "string" ? prData.head.sha : input.headSha ?? null;

  if (prData?.state === "closed") {
    return {
      outcome: prData.merged ? "merged" : "closed_unmerged",
      ciConclusion: null,
      headSha: liveHeadSha,
    };
  }

  if (!liveHeadSha) {
    return { outcome: null, ciConclusion: null, headSha: null };
  }

  const checksRes = await fetchFn(
    `https://api.github.com/repos/${ownerEnc}/${repoEnc}/commits/${encodeURIComponent(
      liveHeadSha
    )}/check-runs?per_page=50`,
    { headers, signal: input.signal }
  );
  if (!checksRes.ok) {
    return { outcome: null, ciConclusion: null, headSha: liveHeadSha };
  }

  const checksData = (await checksRes.json()) as {
    check_runs?: Array<{ name?: string; status?: string; conclusion?: string | null }>;
  };
  const externalCompleted = (Array.isArray(checksData?.check_runs) ? checksData.check_runs : []).filter(
    (c) =>
      c &&
      c.name !== "RepoMedic PR Review" &&
      c.status === "completed" &&
      typeof c.conclusion === "string"
  );

  if (externalCompleted.length === 0) {
    return { outcome: null, ciConclusion: null, headSha: liveHeadSha };
  }

  const failed = externalCompleted.find((c) =>
    ["failure", "timed_out", "action_required", "cancelled", "stale"].includes(
      String(c.conclusion).toLowerCase()
    )
  );
  if (failed) {
    return {
      outcome: "ci_failed",
      ciConclusion: String(failed.conclusion),
      headSha: liveHeadSha,
    };
  }

  const allPositive = externalCompleted.every((c) =>
    ["success", "neutral", "skipped"].includes(String(c.conclusion).toLowerCase())
  );
  if (allPositive) {
    return {
      outcome: "ci_passed",
      ciConclusion: "success",
      headSha: liveHeadSha,
    };
  }

  return { outcome: null, ciConclusion: null, headSha: liveHeadSha };
}
