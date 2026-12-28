import { buildMutatingHeaders } from "./authApi.js";

export class FixApiError extends Error {
  constructor(message, { status = 0, code = "fix_api_failed", requestId = null } = {}) {
    super(message);
    this.name = "FixApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

async function parseFixEnvelope(res, fallbackMsg, fallbackCode) {
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new FixApiError(`Unexpected server response (HTTP ${res.status}).`, {
      status: res.status,
      code: "invalid_server_response",
    });
  }
  if (!res.ok || !payload?.ok) {
    throw new FixApiError(payload?.error?.message || fallbackMsg, {
      status: res.status,
      code: payload?.error?.code || fallbackCode,
      requestId: payload?.requestId || null,
    });
  }
  return payload.data;
}

export async function requestFixSuggestion(payload, { fetchFn = globalThis.fetch, signal = null } = {}) {
  const res = await fetchFn("/api/fixes/suggest", {
    method: "POST",
    credentials: "same-origin",
    headers: buildMutatingHeaders(),
    body: JSON.stringify(payload),
    signal: signal || undefined,
  });
  return parseFixEnvelope(res, "Failed to generate deterministic fix suggestion.", "fix_suggest_failed");
}

export async function requestOpenFixPr(
  { suggestionId, confirmCreatePr = true, expectedBaseSha },
  { fetchFn = globalThis.fetch, signal = null } = {}
) {
  const res = await fetchFn("/api/fixes/pr", {
    method: "POST",
    credentials: "same-origin",
    headers: buildMutatingHeaders(),
    body: JSON.stringify({
      suggestionId,
      confirmCreatePr,
      ...(expectedBaseSha ? { expectedBaseSha } : {}),
    }),
    signal: signal || undefined,
  });
  return parseFixEnvelope(res, "Failed to open fix Pull Request on GitHub.", "fix_pr_failed");
}

export async function fetchFixStatus(repoUrl, { fetchFn = globalThis.fetch, signal = null } = {}) {
  const res = await fetchFn(`/api/fixes/status?repoUrl=${encodeURIComponent(repoUrl)}`, {
    method: "GET",
    credentials: "same-origin",
    signal: signal || undefined,
  });
  return parseFixEnvelope(res, "Failed to fetch fix suggestion status.", "fix_status_failed");
}

export async function syncFixStatus(
  { repoUrl, suggestionId },
  { fetchFn = globalThis.fetch, signal = null } = {}
) {
  const res = await fetchFn("/api/fixes?action=sync", {
    method: "POST",
    credentials: "same-origin",
    headers: buildMutatingHeaders(),
    body: JSON.stringify({
      repoUrl,
      ...(suggestionId ? { suggestionId } : {}),
    }),
    signal: signal || undefined,
  });
  return parseFixEnvelope(res, "Failed to synchronize PR and CI status.", "fix_sync_failed");
}
