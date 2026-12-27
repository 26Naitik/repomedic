import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";

export const MAX_WEBHOOK_BYTES = 1_048_576; // 1 MB hard payload cap

export function verifyGitHubWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | string[] | undefined,
  secret: string | undefined
): boolean {
  const cleanSecret = typeof secret === "string" ? secret.trim() : "";
  if (!cleanSecret) return false;
  const rawSig = Array.isArray(signatureHeader)
    ? signatureHeader[0]
    : typeof signatureHeader === "string"
      ? signatureHeader
      : "";
  const match = /^sha256=([a-f0-9]{64})$/i.exec(rawSig.trim());
  if (!match) return false;

  const expectedHex = crypto
    .createHmac("sha256", cleanSecret)
    .update(rawBody)
    .digest("hex");

  const a = Buffer.from(match[1].toLowerCase(), "utf8");
  const b = Buffer.from(expectedHex.toLowerCase(), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function readRawBodyBuffer(
  req: IncomingMessage & { rawBody?: Buffer | string; body?: unknown },
  maxBytes = MAX_WEBHOOK_BYTES
): Promise<
  | { ok: true; rawBody: Buffer }
  | { ok: false; status: number; code: string; message: string }
> {
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > maxBytes) {
      return {
        ok: false,
        status: 413,
        code: "payload_too_large",
        message: "Webhook payload exceeds 1 MB limit.",
      };
    }
    return { ok: true, rawBody: req.rawBody };
  }
  if (typeof req.rawBody === "string") {
    const buf = Buffer.from(req.rawBody, "utf8");
    if (buf.length > maxBytes) {
      return {
        ok: false,
        status: 413,
        code: "payload_too_large",
        message: "Webhook payload exceeds 1 MB limit.",
      };
    }
    return { ok: true, rawBody: buf };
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
          message: "Webhook payload exceeds 1 MB limit.",
        });
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve({ ok: true, rawBody: Buffer.concat(chunks) });
    });

    req.on("error", () => {
      if (settled) return;
      settled = true;
      resolve({
        ok: false,
        status: 400,
        code: "body_read_error",
        message: "Failed to read raw webhook payload.",
      });
    });
  });
}

function base64UrlToBuffer(b64u: string): Buffer {
  const padded = b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64u.length % 4)) % 4);
  return Buffer.from(padded, "base64");
}

function verifyHs256JwtWithKey(
  token: string,
  signingKey: string,
  rawBody: Buffer,
  expectedSub: string | null,
  nowSec: number
): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return false;

  try {
    const header = JSON.parse(base64UrlToBuffer(headerB64).toString("utf8")) as { alg?: string };
    if (header.alg !== "HS256") return false;

    const expectedSig = crypto
      .createHmac("sha256", signingKey)
      .update(`${headerB64}.${payloadB64}`)
      .digest();
    const actualSig = base64UrlToBuffer(sigB64);
    if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
      return false;
    }

    const payload = JSON.parse(base64UrlToBuffer(payloadB64).toString("utf8")) as {
      iss?: string;
      sub?: string;
      exp?: number;
      nbf?: number;
      body?: string;
    };
    if (payload.iss !== "Upstash") return false;
    if (typeof payload.exp !== "number" || payload.exp <= nowSec) return false;
    if (typeof payload.nbf === "number" && payload.nbf > nowSec + 30) return false;
    if (expectedSub && payload.sub && payload.sub !== expectedSub) return false;

    if (typeof payload.body === "string") {
      const expectedBodyHash = crypto
        .createHash("sha256")
        .update(rawBody)
        .digest("base64url");
      const hashA = Buffer.from(payload.body, "utf8");
      const hashB = Buffer.from(expectedBodyHash, "utf8");
      if (hashA.length !== hashB.length || !crypto.timingSafeEqual(hashA, hashB)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function verifyQStashSignature(
  rawBody: Buffer,
  signatureHeader: string | string[] | undefined,
  env: Record<string, string | undefined>,
  expectedUrl: string | null = null,
  nowMs = Date.now()
): boolean {
  const token = Array.isArray(signatureHeader)
    ? signatureHeader[0]
    : typeof signatureHeader === "string"
      ? signatureHeader.trim()
      : "";
  if (!token) return false;
  const keys = [env.QSTASH_CURRENT_SIGNING_KEY, env.QSTASH_NEXT_SIGNING_KEY]
    .map((k) => (typeof k === "string" ? k.trim() : ""))
    .filter(Boolean);
  if (keys.length === 0) return false;

  const nowSec = Math.floor(nowMs / 1000);
  return keys.some((k) => verifyHs256JwtWithKey(token, k, rawBody, expectedUrl, nowSec));
}

export function signInternalJobDispatch(
  rawBody: string,
  secret: string,
  nowMs = Date.now()
): string {
  const timestamp = Math.floor(nowMs / 1000);
  const sig = crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

export function verifyInternalJobDispatchSignature(
  rawBody: Buffer,
  headerVal: string | string[] | undefined,
  env: Record<string, string | undefined>,
  nowMs = Date.now(),
  maxAgeSeconds = 300
): boolean {
  const secret = (env.INTERNAL_JOB_SECRET || env.CRON_SECRET || "").trim();
  if (secret.length < 16) return false;

  const rawHeader = Array.isArray(headerVal)
    ? headerVal[0]
    : typeof headerVal === "string"
      ? headerVal.trim()
      : "";
  const match = /^t=(\d+),v1=([a-f0-9]{64})$/i.exec(rawHeader);
  if (!match) return false;

  const tsSec = Number(match[1]);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > maxAgeSeconds) {
    return false;
  }

  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(`${tsSec}.${rawBody.toString("utf8")}`)
    .digest("hex");
  const a = Buffer.from(match[2].toLowerCase(), "utf8");
  const b = Buffer.from(expectedHex.toLowerCase(), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function extractWebhookInstallationRepos(
  list: unknown
): Array<{
  githubRepoId: number;
  owner: string;
  name: string;
  isPrivate: boolean;
  defaultBranch: string | null;
}> {
  if (!Array.isArray(list)) return [];
  const out: Array<{
    githubRepoId: number;
    owner: string;
    name: string;
    isPrivate: boolean;
    defaultBranch: string | null;
  }> = [];

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, any>;
    const full = typeof obj.full_name === "string" ? obj.full_name : "";
    const parts = full.split("/");
    const owner = (parts[0] || "").trim().toLowerCase();
    const name = (obj.name || parts[1] || "").trim().toLowerCase();
    const id = Number(obj.id);
    if (!owner || !name || !Number.isFinite(id)) continue;
    out.push({
      githubRepoId: id,
      owner,
      name,
      isPrivate: Boolean(obj.private),
      defaultBranch: typeof obj.default_branch === "string" ? obj.default_branch : null,
    });
  }
  return out;
}
