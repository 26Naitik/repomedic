/**
 * RepoMedic M5 — Client API wrappers for GitHub App Auth, Consent,
 * Authorized Private Analysis, Server History & Account/Repo Deletion.
 * Never touches or transmits client GitHub PATs or Vite env secrets.
 */

export class AuthApiError extends Error {
  constructor(message, { status = 0, code = "auth_api_failed", requestId = null } = {}) {
    super(message);
    this.name = "AuthApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export function readCsrfCookie(cookieStr = typeof document !== "undefined" ? document.cookie : "") {
  if (!cookieStr) return null;
  for (const part of cookieStr.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "repomedic_csrf") {
      try {
        return decodeURIComponent(v);
      } catch {
        return v;
      }
    }
  }
  return null;
}

export function buildMutatingHeaders(extraHeaders = {}) {
  const csrf = readCsrfCookie();
  return {
    "Content-Type": "application/json",
    ...(csrf ? { "X-CSRF-Token": csrf } : {}),
    ...extraHeaders,
  };
}

async function parseEnvelope(res, fallbackMessage, fallbackCode) {
  let payload;
  try {
    payload = await res.json();
  } catch {
    throw new AuthApiError(`Unexpected non-JSON server response (HTTP ${res.status}).`, {
      status: res.status,
      code: "invalid_server_response",
    });
  }
  if (!res.ok || !payload?.ok) {
    throw new AuthApiError(payload?.error?.message || fallbackMessage, {
      status: res.status,
      code: payload?.error?.code || fallbackCode,
      requestId: payload?.requestId || null,
    });
  }
  return payload.data;
}

export async function fetchAuthSession({ fetchFn = globalThis.fetch, signal = null } = {}) {
  const res = await fetchFn("/api/auth/session", {
    method: "GET",
    credentials: "same-origin",
    signal: signal || undefined,
  });
  return parseEnvelope(res, "Failed to load authentication session.", "session_fetch_failed");
}

export function getGitHubAppLoginUrl(returnTo = "/") {
  const clean = typeof returnTo === "string" && returnTo.startsWith("/") && !returnTo.startsWith("//")
    ? returnTo
    : "/";
  return `/api/auth/github/login?returnTo=${encodeURIComponent(clean)}`;
}

export async function logoutAuthSession({ fetchFn = globalThis.fetch } = {}) {
  const res = await fetchFn("/api/auth/logout", {
    method: "POST",
    credentials: "same-origin",
    headers: buildMutatingHeaders(),
  });
  return parseEnvelope(res, "Failed to sign out.", "logout_failed");
}

export async function updatePrivacyPreferences(
  prefs,
  { fetchFn = globalThis.fetch } = {}
) {
  const res = await fetchFn("/api/auth/consent", {
    method: "POST",
    credentials: "same-origin",
    headers: buildMutatingHeaders(),
    body: JSON.stringify(prefs),
  });
  return parseEnvelope(res, "Failed to update privacy consent preferences.", "consent_update_failed");
}

export async function deleteAccountData({ fetchFn = globalThis.fetch } = {}) {
  const res = await fetchFn("/api/auth/account", {
    method: "DELETE",
    credentials: "same-origin",
    headers: buildMutatingHeaders(),
  });
  return parseEnvelope(res, "Failed to delete account data.", "account_delete_failed");
}

export async function runServerPrivateAnalyze({
  repoUrl,
  deterministicOnly = false,
  disableOsv = false,
  saveHistory = true,
  scheduleDaily = false,
  fetchFn = globalThis.fetch,
  signal = null,
}) {
  const match = String(repoUrl || "").match(/github\.com[/:]([\w.-]+)\/([\w.-]+)|^([\w.-]+)\/([\w.-]+)$/i);
  const owner = match?.[1] || match?.[3] || "repo";
  const repo = (match?.[2] || match?.[4] || "scan").replace(/\.git$/i, "");
  const res = await fetchFn(
    `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/analyze`,
    {
      method: "POST",
      credentials: "same-origin",
      headers: buildMutatingHeaders(),
      body: JSON.stringify({
        repoUrl,
        deterministicOnly: Boolean(deterministicOnly),
        disableOsv: Boolean(disableOsv),
        saveHistory: Boolean(saveHistory),
        scheduleDaily: Boolean(scheduleDaily),
      }),
      signal: signal || undefined,
    }
  );
  return parseEnvelope(res, "Failed to run authorized server analysis.", "server_analyze_failed");
}

export async function fetchServerRepoHistory(
  owner,
  repo,
  { limit = 20, fetchFn = globalThis.fetch, signal = null } = {}
) {
  const res = await fetchFn(
    `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/history?limit=${limit}`,
    {
      method: "GET",
      credentials: "same-origin",
      signal: signal || undefined,
    }
  );
  return parseEnvelope(res, "Failed to load server scan history.", "history_fetch_failed");
}

export async function deleteServerRepoHistory(
  owner,
  repo,
  { fetchFn = globalThis.fetch } = {}
) {
  const res = await fetchFn(
    `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/history`,
    {
      method: "DELETE",
      credentials: "same-origin",
      headers: buildMutatingHeaders(),
    }
  );
  return parseEnvelope(res, "Failed to delete repository history.", "history_delete_failed");
}
