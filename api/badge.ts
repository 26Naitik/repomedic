import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { generateRequestId } from "../src/lib/api/http.ts";
import {
  buildPublicBadgeCacheKey,
  renderDeterministicBadgeSvg,
  type BadgeMetric,
} from "../src/lib/badges/svgBadge.ts";
import { getDatabaseClient, isDatabaseConfigured } from "../src/lib/db/client.ts";
import {
  createDrizzlePhase4Store,
  type Phase4Store,
  type PublicBadgeSummary,
} from "../src/lib/db/repositories.ts";
import {
  createUpstashProtection,
  type RedisLike,
} from "../src/lib/protection/redisProtection.ts";

export const BADGE_CACHE_TTL_SECONDS = 3600; // 1 hour

const BadgeQuerySchema = z.object({
  owner: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9_.-]+$/),
  repo: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z0-9_.-]+$/),
  metric: z.enum(["health", "risk", "security"]).optional().default("health"),
});

function getQueryParams(
  req: IncomingMessage & { query?: Record<string, string | string[]> }
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  if (req.url && req.url.includes("?")) {
    try {
      const u = new URL(req.url, "http://localhost");
      u.searchParams.forEach((v, k) => {
        out[k] = v;
      });
    } catch {
      // ignore invalid URL
    }
  }
  if (req.query) {
    for (const [k, v] of Object.entries(req.query)) {
      if (typeof v === "string") out[k] = v;
      else if (Array.isArray(v) && typeof v[0] === "string") out[k] = v[0];
    }
  }
  if (typeof out.repo === "string") {
    out.repo = out.repo.replace(/\.svg$/i, "");
  }
  return out;
}

export interface BadgeHandlerDeps {
  env?: Record<string, string | undefined>;
  store?: Phase4Store | null;
  redis?: RedisLike | null;
}

function sendSvg(
  res: ServerResponse,
  statusCode: number,
  svg: string,
  cacheControl: string
): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
  res.setHeader("Cache-Control", cacheControl);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(svg);
}

export function createBadgeHandler(deps: BadgeHandlerDeps = {}) {
  return async function badgeHandler(
    req: IncomingMessage & { query?: Record<string, string | string[]> },
    res: ServerResponse
  ) {
    const env = deps.env || process.env;
    void generateRequestId();

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.end();
      return;
    }

    const rawParams = getQueryParams(req);
    const parsed = BadgeQuerySchema.safeParse(rawParams);
    if (!parsed.success) {
      const neutralSvg = renderDeterministicBadgeSvg(
        { status: "unavailable_or_private" },
        "health"
      );
      sendSvg(res, 400, neutralSvg, "no-store, max-age=0");
      return;
    }

    const { owner, repo, metric } = parsed.data;
    const chosenMetric: BadgeMetric = metric;

    let store: Phase4Store | null = deps.store ?? null;
    if (!store && isDatabaseConfigured(env)) {
      const db = getDatabaseClient(env);
      if (db) store = createDrizzlePhase4Store(db);
    }

    const redis =
      deps.redis !== undefined ? deps.redis : createUpstashProtection(env)?.redis ?? null;

    if (!store) {
      // Never disclose scores or repo status if DB unavailable
      const fallbackSvg = renderDeterministicBadgeSvg(
        { status: "unavailable_or_private" },
        chosenMetric
      );
      sendSvg(res, 200, fallbackSvg, "no-store, max-age=0");
      return;
    }

    // Strict non-disclosing DB check first for private/unknown repositories;
    // Redis cache is read/written ONLY for verified public finalized repositories.
    const cacheKey = buildPublicBadgeCacheKey(owner, repo, chosenMetric);
    if (redis) {
      try {
        const cachedSvg = await redis.get<string>(cacheKey);
        if (typeof cachedSvg === "string" && cachedSvg.startsWith("<svg")) {
          // Verify repository is still public in store before serving cached SVG
          const liveCheck = await store.getPublicBadgeSummary(owner, repo);
          if (liveCheck.status === "available") {
            sendSvg(
              res,
              200,
              cachedSvg,
              `public, max-age=${BADGE_CACHE_TTL_SECONDS}, s-maxage=${BADGE_CACHE_TTL_SECONDS}`
            );
            return;
          }
          await redis.del(cacheKey).catch(() => {});
        }
      } catch {
        // Ignore cache read error and fall back cleanly to DB
      }
    }

    const summary: PublicBadgeSummary = await store.getPublicBadgeSummary(owner, repo);
    const svg = renderDeterministicBadgeSvg(summary, chosenMetric);

    if (summary.status !== "available") {
      // Identical neutral SVG & no-store headers for BOTH unknown & private repositories
      sendSvg(res, 200, svg, "no-store, max-age=0");
      return;
    }

    if (redis) {
      await redis.set(cacheKey, svg, { ex: BADGE_CACHE_TTL_SECONDS }).catch(() => {});
    }

    sendSvg(
      res,
      200,
      svg,
      `public, max-age=${BADGE_CACHE_TTL_SECONDS}, s-maxage=${BADGE_CACHE_TTL_SECONDS}`
    );
  };
}

export default createBadgeHandler();
