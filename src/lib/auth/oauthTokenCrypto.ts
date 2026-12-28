import crypto from "node:crypto";

export const OAUTH_TOKEN_MIN_BYTES = 32;
const CIPHERTEXT_PREFIX = "v1";

export class OAuthTokenCryptoConfigError extends Error {
  readonly code = "oauth_encryption_unconfigured";
  readonly status = 503;
  constructor(
    message = "OAUTH_TOKEN_ENCRYPTION_KEY (32+ bytes) must be configured for GitHub write authorization."
  ) {
    super(message);
    this.name = "OAuthTokenCryptoConfigError";
  }
}

/**
 * Derive strictly validated 256-bit key material from dedicated `OAUTH_TOKEN_ENCRYPTION_KEY`.
 * NEVER falls back to `SESSION_SECRET`. Fails closed if missing or < 32 bytes.
 */
export function parseOAuthTokenEncryptionKey(
  env: Record<string, string | undefined> = process.env
): Buffer {
  const raw =
    typeof env.OAUTH_TOKEN_ENCRYPTION_KEY === "string"
      ? env.OAUTH_TOKEN_ENCRYPTION_KEY.trim()
      : "";
  if (!raw) {
    throw new OAuthTokenCryptoConfigError();
  }

  let keyBytes: Buffer;
  if (/^[a-f0-9]{64}$/i.test(raw)) {
    keyBytes = Buffer.from(raw, "hex");
  } else {
    const utf8 = Buffer.from(raw, "utf8");
    if (utf8.length >= OAUTH_TOKEN_MIN_BYTES) {
      // Hash high-entropy 32+ char strings to uniform 32 bytes with domain separation
      keyBytes = crypto.createHash("sha256").update(`repomedic-oauth-v1:${raw}`).digest();
    } else {
      const b64 = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64");
      if (b64.length >= OAUTH_TOKEN_MIN_BYTES) {
        keyBytes = b64.subarray(0, 32);
      } else {
        throw new OAuthTokenCryptoConfigError(
          "OAUTH_TOKEN_ENCRYPTION_KEY must contain at least 32 bytes of key material."
        );
      }
    }
  }

  if (keyBytes.length !== 32) {
    throw new OAuthTokenCryptoConfigError();
  }
  return keyBytes;
}

export function isOAuthTokenEncryptionConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  try {
    parseOAuthTokenEncryptionKey(env);
    return true;
  } catch {
    return false;
  }
}

function buildAad(userId: string, sessionId: string): Buffer {
  return Buffer.from(`repomedic:oauth:${userId}:${sessionId}`, "utf8");
}

/**
 * Encrypts a GitHub user OAuth token using AES-256-GCM bound via AAD to `(userId, sessionId)`.
 */
export function encryptOAuthAccessToken(
  accessToken: string,
  context: { userId: string; sessionId: string },
  env: Record<string, string | undefined> = process.env
): string {
  const clean = typeof accessToken === "string" ? accessToken.trim() : "";
  if (!clean) {
    throw new Error("Cannot encrypt empty OAuth access token.");
  }
  const key = parseOAuthTokenEncryptionKey(env);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(buildAad(context.userId, context.sessionId));
  const encrypted = Buffer.concat([cipher.update(clean, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${CIPHERTEXT_PREFIX}.${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

/**
 * Decrypts and authenticates an encrypted OAuth token bound to `(userId, sessionId)`.
 * Fails closed (`null`) if ciphertext is malformed, tampered, or swapped across sessions/users.
 */
export function decryptOAuthAccessToken(
  sealed: string | null | undefined,
  context: { userId: string; sessionId: string },
  env: Record<string, string | undefined> = process.env
): string | null {
  if (typeof sealed !== "string" || !sealed) return null;
  const key = parseOAuthTokenEncryptionKey(env);
  const parts = sealed.split(".");
  if (parts.length !== 4 || parts[0] !== CIPHERTEXT_PREFIX) {
    return null;
  }

  try {
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const ciphertext = Buffer.from(parts[3], "base64url");
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
      return null;
    }
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(buildAad(context.userId, context.sessionId));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return plaintext.trim() || null;
  } catch {
    return null;
  }
}
