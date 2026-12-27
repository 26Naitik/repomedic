import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { appendSetCookieHeader, buildSerializeCookie, parseRequestCookies } from "../api/http.ts";

export const SESSION_COOKIE_NAME = "repomedic_session";
export const CSRF_COOKIE_NAME = "repomedic_csrf";
export const OAUTH_STATE_COOKIE_NAME = "repomedic_oauth_state";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const OAUTH_STATE_TTL_SECONDS = 600; // 10 minutes
const MIN_SESSION_SECRET_LEN = 32;

export class SessionConfigError extends Error {
  readonly code = "session_secret_unconfigured";
  readonly status = 503;
  constructor(message = "SESSION_SECRET (32+ chars) must be configured on the server.") {
    super(message);
    this.name = "SessionConfigError";
  }
}

export interface SessionCookiePayload {
  sid: string;
  uid: string;
  exp: number;
}

export interface OAuthStateCookiePayload {
  state: string;
  returnTo: string;
  exp: number;
}

export function isSessionSecretConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  const raw = typeof env.SESSION_SECRET === "string" ? env.SESSION_SECRET.trim() : "";
  return raw.length >= MIN_SESSION_SECRET_LEN;
}

function deriveAesKey(env: Record<string, string | undefined>): Buffer {
  const raw = typeof env.SESSION_SECRET === "string" ? env.SESSION_SECRET.trim() : "";
  if (raw.length < MIN_SESSION_SECRET_LEN) {
    throw new SessionConfigError();
  }
  return crypto.createHash("sha256").update(`repomedic-session-v1:${raw}`).digest();
}

function isSecureRequest(
  req: Pick<IncomingMessage, "headers">,
  env: Record<string, string | undefined>
): boolean {
  if (env.VERCEL_ENV === "production" || env.NODE_ENV === "production") {
    return true;
  }
  const proto = String(req.headers?.["x-forwarded-proto"] || "").toLowerCase();
  return proto === "https";
}

export function encryptSealedJson(
  payload: unknown,
  env: Record<string, string | undefined> = process.env
): string {
  const key = deriveAesKey(env);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptSealedJson<T>(
  token: string,
  env: Record<string, string | undefined> = process.env
): T | null {
  if (typeof token !== "string" || !token.includes(".")) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  try {
    const key = deriveAesKey(env);
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const ciphertext = Buffer.from(parts[2], "base64url");
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
      return null;
    }
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return JSON.parse(decrypted) as T;
  } catch (err) {
    if (err instanceof SessionConfigError) throw err;
    return null;
  }
}

export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function hashOpaqueToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken.trim()).digest("hex");
}

export function constantTimeEqualStrings(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function setAuthCookies(
  req: Pick<IncomingMessage, "headers">,
  res: ServerResponse,
  sessionPayload: SessionCookiePayload,
  csrfToken: string,
  env: Record<string, string | undefined> = process.env
): void {
  const secure = isSecureRequest(req, env);
  const sealedSession = encryptSealedJson(sessionPayload, env);
  appendSetCookieHeader(
    res,
    buildSerializeCookie(SESSION_COOKIE_NAME, sealedSession, {
      httpOnly: true,
      secure,
      sameSite: "Lax",
      path: "/",
      maxAgeSeconds: SESSION_TTL_SECONDS,
    })
  );
  appendSetCookieHeader(
    res,
    buildSerializeCookie(CSRF_COOKIE_NAME, csrfToken, {
      httpOnly: false,
      secure,
      sameSite: "Lax",
      path: "/",
      maxAgeSeconds: SESSION_TTL_SECONDS,
    })
  );
}

export function clearAuthCookies(
  req: Pick<IncomingMessage, "headers">,
  res: ServerResponse,
  env: Record<string, string | undefined> = process.env
): void {
  const secure = isSecureRequest(req, env);
  appendSetCookieHeader(
    res,
    buildSerializeCookie(SESSION_COOKIE_NAME, "", {
      httpOnly: true,
      secure,
      sameSite: "Lax",
      path: "/",
      maxAgeSeconds: 0,
    })
  );
  appendSetCookieHeader(
    res,
    buildSerializeCookie(CSRF_COOKIE_NAME, "", {
      httpOnly: false,
      secure,
      sameSite: "Lax",
      path: "/",
      maxAgeSeconds: 0,
    })
  );
}

export function setOAuthStateCookie(
  req: Pick<IncomingMessage, "headers">,
  res: ServerResponse,
  payload: OAuthStateCookiePayload,
  env: Record<string, string | undefined> = process.env
): void {
  const secure = isSecureRequest(req, env);
  const sealed = encryptSealedJson(payload, env);
  appendSetCookieHeader(
    res,
    buildSerializeCookie(OAUTH_STATE_COOKIE_NAME, sealed, {
      httpOnly: true,
      secure,
      sameSite: "Lax",
      path: "/",
      maxAgeSeconds: OAUTH_STATE_TTL_SECONDS,
    })
  );
}

export function clearOAuthStateCookie(
  req: Pick<IncomingMessage, "headers">,
  res: ServerResponse,
  env: Record<string, string | undefined> = process.env
): void {
  const secure = isSecureRequest(req, env);
  appendSetCookieHeader(
    res,
    buildSerializeCookie(OAUTH_STATE_COOKIE_NAME, "", {
      httpOnly: true,
      secure,
      sameSite: "Lax",
      path: "/",
      maxAgeSeconds: 0,
    })
  );
}

export function readSessionCookie(
  req: Pick<IncomingMessage, "headers">,
  env: Record<string, string | undefined> = process.env,
  nowMs = Date.now()
): SessionCookiePayload | null {
  if (!isSessionSecretConfigured(env)) return null;
  const cookies = parseRequestCookies(req);
  const raw = cookies[SESSION_COOKIE_NAME];
  if (!raw) return null;
  const decoded = decryptSealedJson<SessionCookiePayload>(raw, env);
  if (
    !decoded ||
    typeof decoded.sid !== "string" ||
    typeof decoded.uid !== "string" ||
    typeof decoded.exp !== "number"
  ) {
    return null;
  }
  if (decoded.exp <= nowMs) {
    return null;
  }
  return decoded;
}

export function readAndVerifyOAuthStateCookie(
  req: Pick<IncomingMessage, "headers">,
  queryState: string,
  env: Record<string, string | undefined> = process.env,
  nowMs = Date.now()
): OAuthStateCookiePayload | null {
  const cookies = parseRequestCookies(req);
  const raw = cookies[OAUTH_STATE_COOKIE_NAME];
  if (!raw || typeof queryState !== "string" || !queryState.trim()) return null;

  const decoded = decryptSealedJson<OAuthStateCookiePayload>(raw, env);
  if (
    !decoded ||
    typeof decoded.state !== "string" ||
    typeof decoded.returnTo !== "string" ||
    typeof decoded.exp !== "number"
  ) {
    return null;
  }
  if (decoded.exp <= nowMs) return null;
  if (!constantTimeEqualStrings(decoded.state, queryState.trim())) return null;
  return decoded;
}

export function verifyCsrfHeader(req: Pick<IncomingMessage, "headers">): boolean {
  const cookies = parseRequestCookies(req);
  const cookieToken = cookies[CSRF_COOKIE_NAME];
  const headerToken =
    typeof req.headers?.["x-csrf-token"] === "string"
      ? req.headers["x-csrf-token"].trim()
      : "";
  if (!cookieToken || !headerToken || cookieToken.length < 16) {
    return false;
  }
  return constantTimeEqualStrings(cookieToken, headerToken);
}
