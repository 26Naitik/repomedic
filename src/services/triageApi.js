/**
 * RepoMedic M4 — Client API wrapper for POST /api/triage
 * Public repositories only; never transmits client GitHub PATs.
 */

import { buildMutatingHeaders } from "./authApi.js";

export class TriageApiError extends Error {
  constructor(message, { status = 0, code = "triage_failed", requestId = null } = {}) {
    super(message);
    this.name = "TriageApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export async function requestFindingTriage({
  repoUrl,
  evidenceId,
  commitSha = undefined,
  mode = "fast",
  finding = undefined,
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
    throw new TriageApiError("Fetch API is unavailable in this environment.", {
      code: "fetch_unavailable",
    });
  }

  const res = await fetchFn("/api/triage", {
    method: "POST",
    credentials: "same-origin",
    headers: buildMutatingHeaders(),
    body: JSON.stringify({
      repoUrl,
      evidenceId,
      mode,
      bypassCache: Boolean(bypassCache),
      ...(typeof commitSha === "string" && commitSha.trim()
        ? { commitSha: commitSha.trim() }
        : {}),
      ...(finding ? { finding } : {}),
    }),
    signal: signal || undefined,
  });

  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new TriageApiError(`Unexpected non-JSON response (HTTP ${res.status}).`, {
      status: res.status,
      code: "invalid_server_response",
    });
  }

  if (!res.ok || !payload?.ok || !payload?.data) {
    throw new TriageApiError(
      payload?.error?.message || `AI Triage request failed (HTTP ${res.status}).`,
      {
        status: res.status,
        code: payload?.error?.code || "triage_failed",
        requestId: payload?.requestId || null,
      }
    );
  }

  return {
    requestId: payload.requestId || null,
    ...payload.data,
  };
}
