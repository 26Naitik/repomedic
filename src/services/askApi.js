/**
 * RepoMedic M4 — Client API wrapper for POST /api/ask
 * Public repositories only; never transmits client GitHub PATs.
 */

import { buildMutatingHeaders } from "./authApi.js";

export class AskApiError extends Error {
  constructor(message, { status = 0, code = "ask_failed", requestId = null } = {}) {
    super(message);
    this.name = "AskApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export async function requestAskRepoMedic({
  repoUrl,
  question,
  commitSha = undefined,
  sessionId = undefined,
  sessionToken = undefined,
  mode = "fast",
  findingsSnapshot = undefined,
  dependencySummary = undefined,
  signal = null,
  fetchFn = globalThis.fetch,
}) {
  if (signal?.aborted) {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  if (typeof fetchFn !== "function") {
    throw new AskApiError("Fetch API is unavailable in this environment.", {
      code: "fetch_unavailable",
    });
  }

  const res = await fetchFn("/api/ask", {
    method: "POST",
    credentials: "same-origin",
    headers: buildMutatingHeaders(),
    body: JSON.stringify({
      repoUrl,
      question,
      mode,
      ...(typeof commitSha === "string" && commitSha.trim()
        ? { commitSha: commitSha.trim() }
        : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(sessionToken ? { sessionToken } : {}),
      ...(Array.isArray(findingsSnapshot) && findingsSnapshot.length > 0
        ? { findingsSnapshot: findingsSnapshot.slice(0, 200) }
        : {}),
      ...(dependencySummary ? { dependencySummary } : {}),
    }),
    signal: signal || undefined,
  });

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new AskApiError(`Unexpected non-JSON response (HTTP ${res.status}).`, {
      status: res.status,
      code: "invalid_server_response",
    });
  }

  if (!res.ok || !payload?.ok || !payload?.data) {
    throw new AskApiError(
      payload?.error?.message || `Ask RepoMedic request failed (HTTP ${res.status}).`,
      {
        status: res.status,
        code: payload?.error?.code || "ask_failed",
        requestId: payload?.requestId || null,
      }
    );
  }

  return {
    requestId: payload.requestId || null,
    ...payload.data,
  };
}
