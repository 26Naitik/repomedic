/**
 * RepoMedic M2.4 — Client API wrapper for POST /api/explain
 * Calls the serverless explain endpoint strictly on explicit user request
 * for public repositories and never transmits client-stored GitHub PATs.
 */

import { buildMutatingHeaders } from "./authApi.js";

export class ExplainApiError extends Error {
  constructor(message, { status = 0, code = "explain_failed", requestId = null } = {}) {
    super(message);
    this.name = "ExplainApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export async function requestRepoExplain({
  repoUrl,
  mode = "fast",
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
    throw new ExplainApiError("Fetch API is unavailable in this environment.", {
      code: "fetch_unavailable",
    });
  }

  const endpoint = "/api/explain";
  const res = await fetchFn(endpoint, {
    method: "POST",
    credentials: "same-origin",
    headers: buildMutatingHeaders(),
    body: JSON.stringify({
      repoUrl,
      mode,
      bypassCache: Boolean(bypassCache),
    }),
    signal: signal || undefined,
  });

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new ExplainApiError(`Unexpected non-JSON response (HTTP ${res.status}).`, {
      status: res.status,
      code: "invalid_server_response",
    });
  }

  if (!res.ok || !payload?.ok || !payload?.data) {
    const errMsg =
      payload?.error?.message ||
      `AI explanation request failed (HTTP ${res.status}).`;
    const errCode = payload?.error?.code || "explain_failed";
    throw new ExplainApiError(errMsg, {
      status: res.status,
      code: errCode,
      requestId: payload?.requestId || null,
    });
  }

  if (payload.data?.explanation?.evidenceLevel !== "AI_HYPOTHESIS") {
    throw new ExplainApiError("Server returned an unverified explanation without AI_HYPOTHESIS label.", {
      status: 502,
      code: "invalid_evidence_level",
      requestId: payload.requestId || null,
    });
  }

  return {
    requestId: payload.requestId || null,
    ...payload.data,
  };
}
