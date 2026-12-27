import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApiEnvelope } from "./contracts.ts";

const SECRET_KEYS = [
  "token",
  "pat",
  "secret",
  "password",
  "authorization",
  "apikey",
  "api_key",
  "cookie",
];

export function generateRequestId(): string {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return crypto.randomBytes(16).toString("hex");
}

export function sanitizeSecretString(input: string): string {
  return input
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{10,}/g, "[REDACTED_GH_TOKEN]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{10,}/g, "[REDACTED_GH_PAT]")
    .replace(/\bAIza[0-9A-Za-z\-_]{20,}/g, "[REDACTED_GEMINI_KEY]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]");
}

export function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (depth > 5) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeSecretString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeSecretString(value.message || "Error"),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeForLog(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (SECRET_KEYS.some((needle) => lower.includes(needle))) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeForLog(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function logEvent(
  level: "info" | "warn" | "error",
  event: string,
  meta: Record<string, unknown> = {}
): void {
  const payload = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(sanitizeForLog(meta) as Record<string, unknown>),
  };
  const line = JSON.stringify(payload);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function parseAllowedOrigins(env: Record<string, string | undefined> = process.env): string[] {
  const raw = env.ALLOWED_ORIGINS || "";
  return raw
    .split(",")
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function isLocalhostOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

export function evaluateCorsOrigin(
  req: Pick<IncomingMessage, "headers">,
  env: Record<string, string | undefined> = process.env
): { allowed: boolean; origin: string | null; reason: string } {
  const rawOrigin = req.headers?.origin;
  const originHeader = typeof rawOrigin === "string" ? rawOrigin.trim().replace(/\/+$/, "") : "";

  if (!originHeader) {
    // Same-origin / server CLI requests omit the Origin header.
    return { allowed: true, origin: null, reason: "no_origin_header" };
  }

  const configured = parseAllowedOrigins(env);
  if (configured.length > 0) {
    const matched = configured.includes(originHeader);
    return {
      allowed: matched,
      origin: matched ? originHeader : null,
      reason: matched ? "configured_allowlist" : "origin_not_allowed",
    };
  }

  const isProduction = env.VERCEL_ENV === "production" || env.NODE_ENV === "production";
  if (!isProduction && isLocalhostOrigin(originHeader)) {
    return { allowed: true, origin: originHeader, reason: "dev_localhost_origin" };
  }

  return { allowed: false, origin: null, reason: "allowed_origins_not_configured" };
}

export function applySecurityAndCorsHeaders(
  req: Pick<IncomingMessage, "headers">,
  res: ServerResponse,
  methods: string,
  env: Record<string, string | undefined> = process.env
): { allowed: boolean; origin: string | null; reason: string } {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Robots-Tag", "noindex");
  res.setHeader("Vary", "Origin");

  const cors = evaluateCorsOrigin(req, env);
  if (cors.allowed && cors.origin) {
    res.setHeader("Access-Control-Allow-Origin", cors.origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", methods);
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-CSRF-Token");
    res.setHeader("Access-Control-Max-Age", "600");
  }
  return cors;
}

export function parseRequestCookies(
  req: Pick<IncomingMessage, "headers">
): Record<string, string> {
  const raw = req.headers?.cookie;
  const out: Record<string, string> = {};
  if (typeof raw !== "string" || !raw.trim()) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function appendSetCookieHeader(res: ServerResponse, cookieValue: string): void {
  const existing = typeof (res as { getHeader?: (name: string) => unknown }).getHeader === "function"
    ? (res as { getHeader: (name: string) => string | string[] | undefined }).getHeader("Set-Cookie")
    : undefined;
  if (!existing) {
    res.setHeader("Set-Cookie", cookieValue);
  } else if (Array.isArray(existing)) {
    res.setHeader("Set-Cookie", [...existing, cookieValue]);
  } else {
    res.setHeader("Set-Cookie", [existing, cookieValue]);
  }
}

export function buildSerializeCookie(
  name: string,
  value: string,
  options: {
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: "Lax" | "Strict" | "None";
    path?: string;
    maxAgeSeconds?: number;
  } = {}
): string {
  const segments = [`${name}=${encodeURIComponent(value)}`];
  segments.push(`Path=${options.path || "/"}`);
  segments.push(`SameSite=${options.sameSite || "Lax"}`);
  if (typeof options.maxAgeSeconds === "number") {
    segments.push(`Max-Age=${Math.max(0, Math.trunc(options.maxAgeSeconds))}`);
  }
  if (options.httpOnly !== false) {
    segments.push("HttpOnly");
  }
  if (options.secure) {
    segments.push("Secure");
  }
  return segments.join("; ");
}

export function sendApiJson<T>(
  res: ServerResponse,
  statusCode: number,
  envelope: ApiEnvelope<T>
): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(envelope));
}

export function sendApiError(
  res: ServerResponse,
  statusCode: number,
  requestId: string,
  code: string,
  message: string,
  details?: Record<string, unknown>
): void {
  sendApiJson(res, statusCode, {
    ok: false,
    requestId,
    error: details ? { code, message, details } : { code, message },
  });
}

export async function readJsonBody(
  req: IncomingMessage & { body?: unknown },
  maxBytes = 32768
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; code: string; message: string }> {
  if (req.body !== undefined) {
    if (typeof req.body === "string") {
      if (Buffer.byteLength(req.body, "utf8") > maxBytes) {
        return { ok: false, status: 413, code: "payload_too_large", message: "Request body exceeds size limit." };
      }
      try {
        return { ok: true, data: req.body ? JSON.parse(req.body) : {} };
      } catch {
        return { ok: false, status: 400, code: "invalid_json", message: "Malformed JSON request body." };
      }
    }
    return { ok: true, data: req.body };
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        resolve({
          ok: false,
          status: 413,
          code: "payload_too_large",
          message: "Request body exceeds size limit.",
        });
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({ ok: true, data: {} });
        return;
      }
      try {
        resolve({ ok: true, data: JSON.parse(raw) });
      } catch {
        resolve({
          ok: false,
          status: 400,
          code: "invalid_json",
          message: "Malformed JSON request body.",
        });
      }
    });

    req.on("error", () => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        status: 400,
        code: "body_read_error",
        message: "Failed to read request body.",
      });
    });
  });
}

export function extractClientIp(req: Pick<IncomingMessage, "headers" | "socket">): string {
  const vercelForwarded = req.headers?.["x-vercel-forwarded-for"];
  const realIp = req.headers?.["x-real-ip"];
  const xff = req.headers?.["x-forwarded-for"];

  const pickFirst = (val: string | string[] | undefined): string => {
    if (Array.isArray(val)) return String(val[0] || "").trim();
    if (typeof val === "string") return val.split(",")[0].trim();
    return "";
  };

  // Prefer platform-verified Vercel / edge headers before generic X-Forwarded-For
  const candidate =
    pickFirst(vercelForwarded) ||
    pickFirst(realIp) ||
    pickFirst(xff) ||
    (req.socket?.remoteAddress || "").trim();
  return candidate || "unknown";
}

export function hashClientIp(ip: string): string {
  return crypto.createHash("sha256").update(ip).digest("hex").slice(0, 16);
}

/**
 * Constant-time admin bearer verification for `/api/usage`.
 * Fails closed when `USAGE_ADMIN_TOKEN` is missing/empty or Authorization header is invalid.
 */
export function verifyUsageAdminToken(
  req: Pick<IncomingMessage, "headers">,
  env: Record<string, string | undefined> = process.env
): { authorized: true } | { authorized: false; status: number; code: string; message: string } {
  const expectedRaw = typeof env.USAGE_ADMIN_TOKEN === "string" ? env.USAGE_ADMIN_TOKEN.trim() : "";
  if (!expectedRaw || expectedRaw.length < 16) {
    return {
      authorized: false,
      status: 503,
      code: "usage_admin_unconfigured",
      message: "Usage reporting endpoint is disabled because USAGE_ADMIN_TOKEN is not configured.",
    };
  }

  const authHeaderRaw = req.headers?.authorization;
  const authHeader = typeof authHeaderRaw === "string" ? authHeaderRaw.trim() : "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  if (!match) {
    return {
      authorized: false,
      status: 401,
      code: "unauthorized",
      message: "Missing or invalid Bearer authorization token.",
    };
  }

  const providedDigest = crypto.createHash("sha256").update(match[1].trim()).digest();
  const expectedDigest = crypto.createHash("sha256").update(expectedRaw).digest();
  if (!crypto.timingSafeEqual(providedDigest, expectedDigest)) {
    return {
      authorized: false,
      status: 401,
      code: "unauthorized",
      message: "Invalid usage admin token.",
    };
  }

  return { authorized: true };
}
