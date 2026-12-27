import fs from "node:fs";
import path from "node:path";

/** Verified baseline Vercel Hobby serverless duration ceiling (10 seconds). */
export const DEFAULT_VERCEL_HOBBY_MAX_DURATION_SECONDS = 10;
export const ASK_SAFETY_MARGIN_MS = 1_800;
export const PLATFORM_ASK_MAX_DURATION_MS =
  readConfiguredVercelMaxDurationSeconds("api/ask.ts") * 1000;
export const PLATFORM_TRIAGE_MAX_DURATION_MS =
  readConfiguredVercelMaxDurationSeconds("api/triage.ts") * 1000;
export const PLATFORM_CRON_MAX_DURATION_MS =
  readConfiguredVercelMaxDurationSeconds("api/cron.ts") * 1000;
export const CRON_SAFETY_MARGIN_MS = 2_500;

/**
 * Read deployed `maxDuration` from checked-in vercel.json as the platform authority.
 * Falls back conservatively to Hobby 10s if absent or unreadable.
 */
export function readConfiguredVercelMaxDurationSeconds(
  routeKey:
    | "api/ask.ts"
    | "api/triage.ts"
    | "api/index.ts"
    | "api/cron.ts"
    | "api/auth.ts"
    | "api/history.ts" = "api/ask.ts",
  vercelJsonPath = path.join(process.cwd(), "vercel.json")
): number {
  try {
    const raw = fs.readFileSync(vercelJsonPath, "utf8");
    const parsed = JSON.parse(raw) as {
      functions?: Record<string, { maxDuration?: number }>;
    };
    const configured = Number(parsed?.functions?.[routeKey]?.maxDuration);
    if (Number.isFinite(configured) && configured >= 1) {
      return configured;
    }
  } catch {
    // Fall back cleanly to Hobby 10s baseline
  }
  return DEFAULT_VERCEL_HOBBY_MAX_DURATION_SECONDS;
}

/**
 * Derive effective application deadline from the verified Vercel `maxDuration`.
 * Runtime `ASK_DEADLINE_MS` may ONLY lower the deadline below `(platformLimitMs - SAFETY_MARGIN_MS)`;
 * environment variables can never raise execution budget above the deployed Vercel platform ceiling.
 */
export function resolveEffectiveAskDeadlineMs(
  env: Record<string, string | undefined> = process.env,
  platformMaxDurationMs = PLATFORM_ASK_MAX_DURATION_MS,
  explicitOverrideMs?: number
): {
  platformMaxDurationMs: number;
  maxSafeDeadlineMs: number;
  effectiveDeadlineMs: number;
  clampedByPlatform: boolean;
} {
  const safePlatformMs =
    Number.isFinite(platformMaxDurationMs) && platformMaxDurationMs > ASK_SAFETY_MARGIN_MS
      ? Math.floor(platformMaxDurationMs)
      : DEFAULT_VERCEL_HOBBY_MAX_DURATION_SECONDS * 1000;
  const maxSafeDeadlineMs = Math.max(100, safePlatformMs - ASK_SAFETY_MARGIN_MS);

  const envRequested = Number(env.ASK_DEADLINE_MS);
  const candidate =
    typeof explicitOverrideMs === "number" &&
    Number.isFinite(explicitOverrideMs) &&
    explicitOverrideMs > 0
      ? Math.floor(explicitOverrideMs)
      : Number.isFinite(envRequested) && envRequested > 0
        ? Math.floor(envRequested)
        : maxSafeDeadlineMs;

  const effectiveDeadlineMs = Math.min(candidate, maxSafeDeadlineMs);
  return {
    platformMaxDurationMs: safePlatformMs,
    maxSafeDeadlineMs,
    effectiveDeadlineMs,
    clampedByPlatform: candidate > maxSafeDeadlineMs,
  };
}

export function resolveEffectiveCronDeadlineMs(
  env: Record<string, string | undefined> = process.env,
  platformMaxDurationMs = PLATFORM_CRON_MAX_DURATION_MS
): {
  platformMaxDurationMs: number;
  maxSafeDeadlineMs: number;
  effectiveDeadlineMs: number;
  clampedByPlatform: boolean;
} {
  const safePlatformMs =
    Number.isFinite(platformMaxDurationMs) && platformMaxDurationMs > CRON_SAFETY_MARGIN_MS
      ? Math.floor(platformMaxDurationMs)
      : DEFAULT_VERCEL_HOBBY_MAX_DURATION_SECONDS * 1000;
  const maxSafeDeadlineMs = Math.max(500, safePlatformMs - CRON_SAFETY_MARGIN_MS);
  const envRequested = Number(env.CRON_DEADLINE_MS);
  const candidate =
    Number.isFinite(envRequested) && envRequested > 0
      ? Math.floor(envRequested)
      : maxSafeDeadlineMs;
  const effectiveDeadlineMs = Math.min(candidate, maxSafeDeadlineMs);
  return {
    platformMaxDurationMs: safePlatformMs,
    maxSafeDeadlineMs,
    effectiveDeadlineMs,
    clampedByPlatform: candidate > maxSafeDeadlineMs,
  };
}
