/**
 * RepoMedic M3 — Client API wrapper for POST /api/index
 * Explicitly user-triggered for public repositories only; never transmits client GitHub PATs.
 */

import { buildMutatingHeaders } from "./authApi.js";

export class IndexApiError extends Error {
  constructor(message, { status = 0, code = "index_failed", requestId = null } = {}) {
    super(message);
    this.name = "IndexApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export async function requestStaticCodeIndex({
  repoUrl,
  commitSha = undefined,
  bypassCache = false,
  signal = null,
  fetchFn = globalThis.fetch,
}) {
  if (signal?.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  if (typeof fetchFn !== "function") {
    throw new IndexApiError("Fetch API is unavailable in this environment.", {
      code: "fetch_unavailable",
    });
  }

  const res = await fetchFn("/api/index", {
    method: "POST",
    credentials: "same-origin",
    headers: buildMutatingHeaders(),
    body: JSON.stringify({
      repoUrl,
      ...(typeof commitSha === "string" && commitSha.trim() ? { commitSha: commitSha.trim() } : {}),
      bypassCache: Boolean(bypassCache),
    }),
    signal: signal || undefined,
  });

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new IndexApiError(`Unexpected non-JSON response (HTTP ${res.status}).`, {
      status: res.status,
      code: "invalid_server_response",
    });
  }

  if (!res.ok || !payload?.ok || !payload?.data) {
    throw new IndexApiError(
      payload?.error?.message || `Code index request failed (HTTP ${res.status}).`,
      {
        status: res.status,
        code: payload?.error?.code || "index_failed",
        requestId: payload?.requestId || null,
      }
    );
  }

  return {
    requestId: payload.requestId || null,
    ...payload.data,
  };
}
