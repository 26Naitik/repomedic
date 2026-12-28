import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";
import crypto from "node:crypto";

export const MICRODOLLARS_PER_USD = 1_000_000;
export const DEFAULT_DAILY_BUDGET_USD = 2;
export const DEFAULT_PER_IP_DAILY_BUDGET_USD = 0.25;
export const DEFAULT_PER_USER_DAILY_BUDGET_USD = 0.5;
export const DEFAULT_CACHE_TTL_SECONDS = 86_400; // 24 hours
export const BUDGET_KEY_TTL_SECONDS = 172_800; // 48 hours
export const BUDGET_ALERT_THRESHOLD_RATIO = 0.8;

export interface RedisLike {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown, options?: { ex?: number; nx?: boolean }): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  incrby(key: string, increment: number): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  eval(script: string, keys: string[], args: Array<string | number>): Promise<unknown>;
  mget<T = unknown[]>(...keys: string[]): Promise<T>;
}

export interface RateLimiterLike {
  limit(identifier: string): Promise<{
    success: boolean;
    limit: number;
    remaining: number;
    reset: number;
  }>;
}

/**
 * Atomic Lua reservation script (integer microdollars).
 * KEYS[1] = spend key (`llm:budget:spend:<date>`)
 * ARGV[1] = reserveMicrodollars (> 0)
 * ARGV[2] = dailyCapMicrodollars (> 0)
 * ARGV[3] = ttlSeconds
 * Returns [allowed (1|0), resultingMicrodollars, capMicrodollars]
 */
export const RESERVE_BUDGET_LUA = `
local current = tonumber(redis.call("GET", KEYS[1]) or "0")
local reserve = tonumber(ARGV[1])
local cap = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
if (current + reserve) > cap then
  return {0, current, cap}
end
local nextVal = redis.call("INCRBY", KEYS[1], reserve)
if ttl and ttl > 0 then
  local existingTtl = redis.call("TTL", KEYS[1])
  if existingTtl < 0 then
    redis.call("EXPIRE", KEYS[1], ttl)
  end
end
return {1, nextVal, cap}
`;

/**
 * Atomic Lua reconciliation script (integer microdollars).
 * Adjusts spent counter by (actualMicrodollars - reservedMicrodollars), clamping >= 0,
 * and increments telemetry counters + checks 80% alert threshold once per UTC day.
 * KEYS: [1]=spendKey, [2]=requestsKey, [3]=inputTokensKey, [4]=outputTokensKey, [5]=alertKey
 * ARGV: [1]=reservedMicrodollars, [2]=actualMicrodollars, [3]=inputTokens, [4]=outputTokens, [5]=alertThresholdMicrodollars, [6]=ttlSeconds
 * Returns [newSpendMicrodollars, alertNewlyTriggered (1|0)]
 */
export const RECONCILE_BUDGET_LUA = `
local current = tonumber(redis.call("GET", KEYS[1]) or "0")
local reserved = tonumber(ARGV[1])
local actual = tonumber(ARGV[2])
local inTok = tonumber(ARGV[3])
local outTok = tonumber(ARGV[4])
local alertThreshold = tonumber(ARGV[5])
local ttl = tonumber(ARGV[6])
local nextSpend = current - reserved + actual
if nextSpend < 0 then
  nextSpend = 0
end
redis.call("SET", KEYS[1], tostring(nextSpend), "EX", ttl)
redis.call("INCRBY", KEYS[2], 1)
if inTok > 0 then redis.call("INCRBY", KEYS[3], inTok) end
if outTok > 0 then redis.call("INCRBY", KEYS[4], outTok) end
if ttl > 0 then
  redis.call("EXPIRE", KEYS[2], ttl)
  redis.call("EXPIRE", KEYS[3], ttl)
  redis.call("EXPIRE", KEYS[4], ttl)
end
local alertTriggered = 0
if alertThreshold > 0 and nextSpend >= alertThreshold then
  local wasSet = redis.call("SETNX", KEYS[5], "1")
  if wasSet == 1 then
    if ttl > 0 then redis.call("EXPIRE", KEYS[5], ttl) end
    alertTriggered = 1
  end
end
return {nextSpend, alertTriggered}
`;

/**
 * Deterministic in-memory Redis implementation supporting atomic `eval` for the
 * budget Lua scripts above. Used exclusively by offline tests and local dev when injected.
 */
/**
 * Atomic Lua rollback script when an upstream LLM call fails before completion.
 * Subtracts up to `reserved` without letting spend drop below zero.
 */
export const RELEASE_BUDGET_LUA = `
local current = tonumber(redis.call("GET", KEYS[1]) or "0")
local release = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local nextSpend = current - release
if nextSpend < 0 then
  nextSpend = 0
end
redis.call("SET", KEYS[1], tostring(nextSpend), "EX", ttl)
return nextSpend
`;

/**
 * Atomic idempotent late-settlement Lua script.
 * Ensures an invocationId is settled in Redis AT MOST ONCE, applying upward-only
 * deltaMicrodollars AND always incrementing input/output tokens (even when delta === 0).
 * KEYS: [1]=spendKey, [2]=requestsKey, [3]=inputTokensKey, [4]=outputTokensKey, [5]=alertKey, [6]=idempotencyKey
 * ARGV: [1]=deltaMicrodollars (>=0), [2]=inTok (>=0), [3]=outTok (>=0), [4]=incrementRequest (0|1), [5]=alertThreshold, [6]=ttlSeconds
 * Returns [applied (1|0), newSpendMicrodollars, alertNewlyTriggered (1|0)]
 */
export const SETTLE_LATE_USAGE_LUA = `-- SETTLE_LATE_USAGE
local wasSet = redis.call("SETNX", KEYS[6], "1")
if wasSet == 0 then
  local current = tonumber(redis.call("GET", KEYS[1]) or "0")
  return {0, current, 0}
end
local ttl = tonumber(ARGV[6])
if ttl > 0 then
  redis.call("EXPIRE", KEYS[6], ttl)
end
local current = tonumber(redis.call("GET", KEYS[1]) or "0")
local delta = tonumber(ARGV[1])
local inTok = tonumber(ARGV[2])
local outTok = tonumber(ARGV[3])
local incReq = tonumber(ARGV[4])
local alertThreshold = tonumber(ARGV[5])
local nextSpend = current
if delta > 0 then
  nextSpend = current + delta
  redis.call("SET", KEYS[1], tostring(nextSpend), "EX", ttl)
elseif ttl > 0 and redis.call("EXISTS", KEYS[1]) == 1 then
  redis.call("EXPIRE", KEYS[1], ttl)
end
if incReq > 0 then
  redis.call("INCRBY", KEYS[2], incReq)
  if ttl > 0 then redis.call("EXPIRE", KEYS[2], ttl) end
end
if inTok > 0 then
  redis.call("INCRBY", KEYS[3], inTok)
  if ttl > 0 then redis.call("EXPIRE", KEYS[3], ttl) end
end
if outTok > 0 then
  redis.call("INCRBY", KEYS[4], outTok)
  if ttl > 0 then redis.call("EXPIRE", KEYS[4], ttl) end
end
local alertTriggered = 0
if alertThreshold > 0 and nextSpend >= alertThreshold then
  local alertSet = redis.call("SETNX", KEYS[5], "1")
  if alertSet == 1 then
    if ttl > 0 then redis.call("EXPIRE", KEYS[5], ttl) end
    alertTriggered = 1
  end
end
return {1, nextSpend, alertTriggered}
`;

export const RESERVE_MULTI_BUDGET_LUA = `-- RESERVE_MULTI_BUDGET
local reserve = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local count = #KEYS
for i = 1, count do
  local current = tonumber(redis.call("GET", KEYS[i]) or "0")
  local cap = tonumber(ARGV[2 + i])
  if (current + reserve) > cap then
    return {0, i, current, cap}
  end
end
local globalNext = 0
for i = 1, count do
  local nextVal = redis.call("INCRBY", KEYS[i], reserve)
  if ttl and ttl > 0 then
    local existingTtl = redis.call("TTL", KEYS[i])
    if existingTtl < 0 then
      redis.call("EXPIRE", KEYS[i], ttl)
    end
  end
  if i == 1 then
    globalNext = nextVal
  end
end
return {1, 0, globalNext, tonumber(ARGV[3])}
`;

export const RECONCILE_MULTI_BUDGET_LUA = `-- RECONCILE_MULTI_BUDGET
local numSpend = tonumber(ARGV[1])
local reserved = tonumber(ARGV[2])
local actual = tonumber(ARGV[3])
local inTok = tonumber(ARGV[4])
local outTok = tonumber(ARGV[5])
local alertThreshold = tonumber(ARGV[6])
local ttl = tonumber(ARGV[7])
local nextGlobalSpend = 0
for i = 1, numSpend do
  local cur = tonumber(redis.call("GET", KEYS[i]) or "0")
  local nextVal = cur - reserved + actual
  if nextVal < 0 then nextVal = 0 end
  redis.call("SET", KEYS[i], tostring(nextVal), "EX", ttl)
  if i == 1 then nextGlobalSpend = nextVal end
end
local reqKey = KEYS[numSpend + 1]
local inKey = KEYS[numSpend + 2]
local outKey = KEYS[numSpend + 3]
local alertKey = KEYS[numSpend + 4]
redis.call("INCRBY", reqKey, 1)
if inTok > 0 then redis.call("INCRBY", inKey, inTok) end
if outTok > 0 then redis.call("INCRBY", outKey, outTok) end
if ttl > 0 then
  redis.call("EXPIRE", reqKey, ttl)
  redis.call("EXPIRE", inKey, ttl)
  redis.call("EXPIRE", outKey, ttl)
end
local alertTriggered = 0
if alertThreshold > 0 and nextGlobalSpend >= alertThreshold then
  local wasSet = redis.call("SETNX", alertKey, "1")
  if wasSet == 1 then
    if ttl > 0 then redis.call("EXPIRE", alertKey, ttl) end
    alertTriggered = 1
  end
end
return {nextGlobalSpend, alertTriggered}
`;

export const RELEASE_MULTI_BUDGET_LUA = `-- RELEASE_MULTI_BUDGET
local release = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local nextGlobal = 0
for i = 1, #KEYS do
  local cur = tonumber(redis.call("GET", KEYS[i]) or "0")
  local nextVal = cur - release
  if nextVal < 0 then nextVal = 0 end
  redis.call("SET", KEYS[i], tostring(nextVal), "EX", ttl)
  if i == 1 then nextGlobal = nextVal end
end
return nextGlobal
`;

export const SETTLE_LATE_MULTI_BUDGET_LUA = `-- SETTLE_LATE_MULTI_BUDGET
local numSpend = tonumber(ARGV[1])
local delta = tonumber(ARGV[2])
local inTok = tonumber(ARGV[3])
local outTok = tonumber(ARGV[4])
local incReq = tonumber(ARGV[5])
local alertThreshold = tonumber(ARGV[6])
local ttl = tonumber(ARGV[7])
local idempotencyKey = KEYS[numSpend + 5]
local wasSet = redis.call("SETNX", idempotencyKey, "1")
if wasSet == 0 then
  local current = tonumber(redis.call("GET", KEYS[1]) or "0")
  return {0, current, 0}
end
if ttl > 0 then
  redis.call("EXPIRE", idempotencyKey, ttl)
end
local nextGlobalSpend = tonumber(redis.call("GET", KEYS[1]) or "0")
for i = 1, numSpend do
  local current = tonumber(redis.call("GET", KEYS[i]) or "0")
  local nextVal = current
  if delta > 0 then
    nextVal = current + delta
    redis.call("SET", KEYS[i], tostring(nextVal), "EX", ttl)
  elseif ttl > 0 and redis.call("EXISTS", KEYS[i]) == 1 then
    redis.call("EXPIRE", KEYS[i], ttl)
  end
  if i == 1 then nextGlobalSpend = nextVal end
end
local reqKey = KEYS[numSpend + 1]
local inKey = KEYS[numSpend + 2]
local outKey = KEYS[numSpend + 3]
local alertKey = KEYS[numSpend + 4]
if incReq > 0 then
  redis.call("INCRBY", reqKey, incReq)
  if ttl > 0 then redis.call("EXPIRE", reqKey, ttl) end
end
if inTok > 0 then
  redis.call("INCRBY", inKey, inTok)
  if ttl > 0 then redis.call("EXPIRE", inKey, ttl) end
end
if outTok > 0 then
  redis.call("INCRBY", outKey, outTok)
  if ttl > 0 then redis.call("EXPIRE", outKey, ttl) end
end
local alertTriggered = 0
if alertThreshold > 0 and nextGlobalSpend >= alertThreshold then
  local alertSet = redis.call("SETNX", alertKey, "1")
  if alertSet == 1 then
    if ttl > 0 then redis.call("EXPIRE", alertKey, ttl) end
    alertTriggered = 1
  end
end
return {1, nextGlobalSpend, alertTriggered}
`;

export class InMemoryRedisStore implements RedisLike {
  private readonly store = new Map<string, { value: string; expiresAtMs: number | null }>();
  private readonly nowFn: () => number;

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  private getEntry(key: string): string | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs !== null && entry.expiresAtMs <= this.nowFn()) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    const raw = this.getEntry(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return raw as unknown as T;
    }
  }

  async set(key: string, value: unknown, options?: { ex?: number; nx?: boolean }): Promise<string | null> {
    if (options?.nx && this.getEntry(key) !== null) {
      return null;
    }
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    const expiresAtMs =
      typeof options?.ex === "number" && options.ex > 0
        ? this.nowFn() + options.ex * 1000
        : null;
    this.store.set(key, { value: serialized, expiresAtMs });
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let removed = 0;
    for (const k of keys) {
      if (this.store.delete(k)) removed += 1;
    }
    return removed;
  }

  async incrby(key: string, increment: number): Promise<number> {
    const existing = this.getEntry(key);
    const current = existing !== null ? Number.parseInt(existing, 10) || 0 : 0;
    const next = current + Math.trunc(increment);
    const prevExpiry = this.store.get(key)?.expiresAtMs ?? null;
    this.store.set(key, { value: String(next), expiresAtMs: prevExpiry });
    return next;
  }

  async expire(key: string, seconds: number): Promise<number> {
    const raw = this.getEntry(key);
    if (raw === null) return 0;
    this.store.set(key, { value: raw, expiresAtMs: this.nowFn() + seconds * 1000 });
    return 1;
  }

  async mget<T = unknown[]>(...keys: string[]): Promise<T> {
    const out = await Promise.all(keys.map((k) => this.get(k)));
    return out as unknown as T;
  }

  async eval(script: string, keys: string[], args: Array<string | number>): Promise<unknown> {
    if (script.includes("-- RELEASE_CRON_LOCK") && keys.length === 1) {
      const current = this.getEntry(keys[0]);
      if (current !== null && current === String(args[0])) {
        await this.del(keys[0]);
        return 1;
      }
      return 0;
    }

    if (script.includes("-- RESERVE_MULTI_BUDGET")) {
      const reserve = Math.max(0, Math.trunc(Number(args[0]) || 0));
      const ttl = Math.max(0, Math.trunc(Number(args[1]) || 0));
      for (let i = 0; i < keys.length; i += 1) {
        const current = Number(this.getEntry(keys[i]) ?? "0") || 0;
        const cap = Math.max(0, Math.trunc(Number(args[2 + i]) || 0));
        if (current + reserve > cap) {
          return [0, i + 1, current, cap];
        }
      }
      let globalNext = 0;
      for (let i = 0; i < keys.length; i += 1) {
        const current = Number(this.getEntry(keys[i]) ?? "0") || 0;
        const nextVal = current + reserve;
        const existingExpiry = this.store.get(keys[i])?.expiresAtMs ?? null;
        const expiresAtMs = existingExpiry ?? (ttl > 0 ? this.nowFn() + ttl * 1000 : null);
        this.store.set(keys[i], { value: String(nextVal), expiresAtMs });
        if (i === 0) globalNext = nextVal;
      }
      return [1, 0, globalNext, Math.max(0, Math.trunc(Number(args[2]) || 0))];
    }

    if (script.includes("-- RECONCILE_MULTI_BUDGET")) {
      const numSpend = Math.max(1, Math.trunc(Number(args[0]) || 1));
      const reserved = Math.trunc(Number(args[1]) || 0);
      const actual = Math.trunc(Number(args[2]) || 0);
      const inTok = Math.max(0, Math.trunc(Number(args[3]) || 0));
      const outTok = Math.max(0, Math.trunc(Number(args[4]) || 0));
      const alertThreshold = Math.max(0, Math.trunc(Number(args[5]) || 0));
      const ttl = Math.max(0, Math.trunc(Number(args[6]) || 0));
      let nextGlobalSpend = 0;
      for (let i = 0; i < numSpend; i += 1) {
        const current = Number(this.getEntry(keys[i]) ?? "0") || 0;
        const nextVal = Math.max(0, Math.trunc(current - reserved + actual));
        await this.set(keys[i], String(nextVal), ttl > 0 ? { ex: ttl } : undefined);
        if (i === 0) nextGlobalSpend = nextVal;
      }
      const reqKey = keys[numSpend];
      const inKey = keys[numSpend + 1];
      const outKey = keys[numSpend + 2];
      const alertKey = keys[numSpend + 3];
      await this.incrby(reqKey, 1);
      if (inTok > 0) await this.incrby(inKey, inTok);
      if (outTok > 0) await this.incrby(outKey, outTok);
      if (ttl > 0) {
        await this.expire(reqKey, ttl);
        await this.expire(inKey, ttl);
        await this.expire(outKey, ttl);
      }
      let alertTriggered = 0;
      if (alertThreshold > 0 && nextGlobalSpend >= alertThreshold && this.getEntry(alertKey) === null) {
        await this.set(alertKey, "1", ttl > 0 ? { ex: ttl } : undefined);
        alertTriggered = 1;
      }
      return [nextGlobalSpend, alertTriggered];
    }

    if (script.includes("-- RELEASE_MULTI_BUDGET")) {
      const release = Math.max(0, Math.trunc(Number(args[0]) || 0));
      const ttl = Math.max(0, Math.trunc(Number(args[1]) || 0));
      let nextGlobal = 0;
      for (let i = 0; i < keys.length; i += 1) {
        const current = Number(this.getEntry(keys[i]) ?? "0") || 0;
        const nextVal = Math.max(0, Math.trunc(current - release));
        await this.set(keys[i], String(nextVal), ttl > 0 ? { ex: ttl } : undefined);
        if (i === 0) nextGlobal = nextVal;
      }
      return nextGlobal;
    }

    if (script.includes("-- SETTLE_LATE_MULTI_BUDGET")) {
      const numSpend = Math.max(1, Math.trunc(Number(args[0]) || 1));
      const delta = Math.max(0, Math.trunc(Number(args[1]) || 0));
      const inTok = Math.max(0, Math.trunc(Number(args[2]) || 0));
      const outTok = Math.max(0, Math.trunc(Number(args[3]) || 0));
      const incReq = Math.max(0, Math.trunc(Number(args[4]) || 0));
      const alertThreshold = Math.max(0, Math.trunc(Number(args[5]) || 0));
      const ttl = Math.max(0, Math.trunc(Number(args[6]) || 0));
      const reqKey = keys[numSpend];
      const inKey = keys[numSpend + 1];
      const outKey = keys[numSpend + 2];
      const alertKey = keys[numSpend + 3];
      const idempotencyKey = keys[numSpend + 4];
      const currentGlobal = Number(this.getEntry(keys[0]) ?? "0") || 0;
      if (this.getEntry(idempotencyKey) !== null) {
        return [0, currentGlobal, 0];
      }
      await this.set(idempotencyKey, "1", ttl > 0 ? { ex: ttl } : undefined);
      let nextGlobalSpend = currentGlobal;
      for (let i = 0; i < numSpend; i += 1) {
        const current = Number(this.getEntry(keys[i]) ?? "0") || 0;
        const nextVal = delta > 0 ? current + delta : current;
        if (delta > 0) {
          await this.set(keys[i], String(nextVal), ttl > 0 ? { ex: ttl } : undefined);
        }
        if (i === 0) nextGlobalSpend = nextVal;
      }
      if (incReq > 0) {
        await this.incrby(reqKey, incReq);
        if (ttl > 0) await this.expire(reqKey, ttl);
      }
      if (inTok > 0) {
        await this.incrby(inKey, inTok);
        if (ttl > 0) await this.expire(inKey, ttl);
      }
      if (outTok > 0) {
        await this.incrby(outKey, outTok);
        if (ttl > 0) await this.expire(outKey, ttl);
      }
      let alertTriggered = 0;
      if (alertThreshold > 0 && nextGlobalSpend >= alertThreshold && this.getEntry(alertKey) === null) {
        await this.set(alertKey, "1", ttl > 0 ? { ex: ttl } : undefined);
        alertTriggered = 1;
      }
      return [1, nextGlobalSpend, alertTriggered];
    }

    if (script.includes("-- SETTLE_LATE_USAGE") && keys.length === 6) {
      const [spendKey, reqKey, inKey, outKey, alertKey, idempotencyKey] = keys;
      const delta = Math.max(0, Math.trunc(Number(args[0]) || 0));
      const inTok = Math.max(0, Math.trunc(Number(args[1]) || 0));
      const outTok = Math.max(0, Math.trunc(Number(args[2]) || 0));
      const incReq = Math.max(0, Math.trunc(Number(args[3]) || 0));
      const alertThreshold = Math.max(0, Math.trunc(Number(args[4]) || 0));
      const ttl = Math.max(0, Math.trunc(Number(args[5]) || 0));

      const current = Number(this.getEntry(spendKey) ?? "0") || 0;
      if (this.getEntry(idempotencyKey) !== null) {
        return [0, current, 0];
      }
      await this.set(idempotencyKey, "1", ttl > 0 ? { ex: ttl } : undefined);
      let nextSpend = current;
      if (delta > 0) {
        nextSpend = current + delta;
        await this.set(spendKey, String(nextSpend), ttl > 0 ? { ex: ttl } : undefined);
      }
      if (incReq > 0) {
        await this.incrby(reqKey, incReq);
        if (ttl > 0) await this.expire(reqKey, ttl);
      }
      if (inTok > 0) {
        await this.incrby(inKey, inTok);
        if (ttl > 0) await this.expire(inKey, ttl);
      }
      if (outTok > 0) {
        await this.incrby(outKey, outTok);
        if (ttl > 0) await this.expire(outKey, ttl);
      }
      let alertTriggered = 0;
      if (alertThreshold > 0 && nextSpend >= alertThreshold && this.getEntry(alertKey) === null) {
        await this.set(alertKey, "1", ttl > 0 ? { ex: ttl } : undefined);
        alertTriggered = 1;
      }
      return [1, nextSpend, alertTriggered];
    }

    if (script.includes("local release = tonumber") && keys.length === 1) {
      const spendKey = keys[0];
      const release = Number(args[0]) || 0;
      const ttl = Number(args[1]) || 0;
      const current = Number(this.getEntry(spendKey) ?? "0") || 0;
      const nextSpend = Math.max(0, Math.trunc(current - release));
      await this.set(spendKey, String(nextSpend), ttl > 0 ? { ex: ttl } : undefined);
      return nextSpend;
    }

    if (script.includes("ARGV[2]") && keys.length === 1) {
      const spendKey = keys[0];
      const reserve = Number(args[0]) || 0;
      const cap = Number(args[1]) || 0;
      const ttl = Number(args[2]) || 0;
      const current = Number(this.getEntry(spendKey) ?? "0") || 0;
      if (current + reserve > cap) {
        return [0, current, cap];
      }
      const nextVal = current + Math.trunc(reserve);
      const existingExpiry = this.store.get(spendKey)?.expiresAtMs ?? null;
      const expiresAtMs =
        existingExpiry ?? (ttl > 0 ? this.nowFn() + ttl * 1000 : null);
      this.store.set(spendKey, { value: String(nextVal), expiresAtMs });
      return [1, nextVal, cap];
    }

    if (keys.length === 5) {
      const [spendKey, reqKey, inKey, outKey, alertKey] = keys;
      const reserved = Number(args[0]) || 0;
      const actual = Number(args[1]) || 0;
      const inTok = Number(args[2]) || 0;
      const outTok = Number(args[3]) || 0;
      const alertThreshold = Number(args[4]) || 0;
      const ttl = Number(args[5]) || 0;

      const current = Number(this.getEntry(spendKey) ?? "0") || 0;
      const nextSpend = Math.max(0, Math.trunc(current - reserved + actual));
      await this.set(spendKey, String(nextSpend), ttl > 0 ? { ex: ttl } : undefined);
      await this.incrby(reqKey, 1);
      if (inTok > 0) await this.incrby(inKey, inTok);
      if (outTok > 0) await this.incrby(outKey, outTok);
      if (ttl > 0) {
        await this.expire(reqKey, ttl);
        await this.expire(inKey, ttl);
        await this.expire(outKey, ttl);
      }
      let alertTriggered = 0;
      if (alertThreshold > 0 && nextSpend >= alertThreshold && this.getEntry(alertKey) === null) {
        await this.set(alertKey, "1", ttl > 0 ? { ex: ttl } : undefined);
        alertTriggered = 1;
      }
      return [nextSpend, alertTriggered];
    }

    throw new Error("Unsupported Lua script in InMemoryRedisStore");
  }
}

export class InMemorySlidingWindowLimiter implements RateLimiterLike {
  private readonly hits = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly nowFn: () => number;

  constructor(maxRequests = 10, windowMs = 60_000, nowFn: () => number = () => Date.now()) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.nowFn = nowFn;
  }

  async limit(identifier: string) {
    const now = this.nowFn();
    const cutoff = now - this.windowMs;
    const recent = (this.hits.get(identifier) || []).filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRequests) {
      const oldest = recent[0] ?? now;
      this.hits.set(identifier, recent);
      return {
        success: false,
        limit: this.maxRequests,
        remaining: 0,
        reset: oldest + this.windowMs,
      };
    }
    recent.push(now);
    this.hits.set(identifier, recent);
    return {
      success: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - recent.length),
      reset: now + this.windowMs,
    };
  }
}

export function isKillSwitchEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env.LLM_KILL_SWITCH || "").trim().toLowerCase();
  return raw === "true" || raw === "1" || raw === "yes";
}

export function parseDailyBudgetUsd(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.LLM_DAILY_BUDGET_USD);
  if (Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  return DEFAULT_DAILY_BUDGET_USD;
}

export function parsePerIpDailyBudgetUsd(
  env: Record<string, string | undefined> = process.env,
  globalBudgetUsd = parseDailyBudgetUsd(env)
): number {
  const raw = Number(env.LLM_PER_IP_DAILY_BUDGET_USD);
  const resolved =
    Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PER_IP_DAILY_BUDGET_USD;
  return Math.min(globalBudgetUsd, resolved);
}

export function parsePerUserDailyBudgetUsd(
  env: Record<string, string | undefined> = process.env,
  globalBudgetUsd = parseDailyBudgetUsd(env)
): number {
  const raw = Number(env.LLM_PER_USER_DAILY_BUDGET_USD);
  const resolved =
    Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PER_USER_DAILY_BUDGET_USD;
  return Math.min(globalBudgetUsd, resolved);
}

export interface BudgetActorContext {
  ipHash?: string | null;
  userId?: string | null;
  perIpDailyBudgetUsd?: number;
  perUserDailyBudgetUsd?: number;
}

export function resolveActiveBudgetTargets(
  dateKey: string,
  dailyBudgetUsd: number,
  actor: BudgetActorContext = {}
): Array<{ scope: "global" | "ip" | "user"; key: string; capMicrodollars: number }> {
  const globalCap = Math.max(0, usdToMicrodollars(dailyBudgetUsd));
  const targets: Array<{ scope: "global" | "ip" | "user"; key: string; capMicrodollars: number }> = [
    { scope: "global", key: budgetKeysForDate(dateKey).spendKey, capMicrodollars: globalCap },
  ];

  const cleanIp = typeof actor.ipHash === "string" ? actor.ipHash.trim() : "";
  if (cleanIp) {
    const rawIpCap =
      typeof actor.perIpDailyBudgetUsd === "number" && Number.isFinite(actor.perIpDailyBudgetUsd) && actor.perIpDailyBudgetUsd > 0
        ? usdToMicrodollars(actor.perIpDailyBudgetUsd)
        : usdToMicrodollars(DEFAULT_PER_IP_DAILY_BUDGET_USD);
    targets.push({
      scope: "ip",
      key: `llm:budget:spend:${dateKey}:ip:${cleanIp}`,
      capMicrodollars: Math.min(globalCap, Math.max(0, rawIpCap)),
    });
  }

  const cleanUser = typeof actor.userId === "string" ? actor.userId.trim() : "";
  if (cleanUser) {
    const rawUserCap =
      typeof actor.perUserDailyBudgetUsd === "number" && Number.isFinite(actor.perUserDailyBudgetUsd) && actor.perUserDailyBudgetUsd > 0
        ? usdToMicrodollars(actor.perUserDailyBudgetUsd)
        : usdToMicrodollars(DEFAULT_PER_USER_DAILY_BUDGET_USD);
    targets.push({
      scope: "user",
      key: `llm:budget:spend:${dateKey}:user:${cleanUser}`,
      capMicrodollars: Math.min(globalCap, Math.max(0, rawUserCap)),
    });
  }

  return targets;
}

export function usdToMicrodollars(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * MICRODOLLARS_PER_USD);
}

export function microdollarsToUsd(microdollars: number): number {
  if (!Number.isFinite(microdollars)) return 0;
  return Number((microdollars / MICRODOLLARS_PER_USD).toFixed(6));
}

export function getUtcDateKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function budgetKeysForDate(dateKey: string) {
  return {
    spendKey: `llm:budget:spend:${dateKey}`,
    requestsKey: `llm:usage:requests:${dateKey}`,
    cacheHitsKey: `llm:usage:cache_hits:${dateKey}`,
    inputTokensKey: `llm:usage:input_tokens:${dateKey}`,
    outputTokensKey: `llm:usage:output_tokens:${dateKey}`,
    alertKey: `llm:budget:alert80:${dateKey}`,
  };
}

export function isRedisConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(
    typeof env.UPSTASH_REDIS_REST_URL === "string" &&
      env.UPSTASH_REDIS_REST_URL.trim() &&
      typeof env.UPSTASH_REDIS_REST_TOKEN === "string" &&
      env.UPSTASH_REDIS_REST_TOKEN.trim()
  );
}

export function createUpstashProtection(
  env: Record<string, string | undefined> = process.env
): { redis: RedisLike; ratelimit: RateLimiterLike } | null {
  if (!isRedisConfigured(env)) return null;
  const redis = new Redis({
    url: env.UPSTASH_REDIS_REST_URL!.trim(),
    token: env.UPSTASH_REDIS_REST_TOKEN!.trim(),
  });
  const ratelimit = new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(10, "1 m"),
    prefix: "repomedic:rl:explain",
  });
  return {
    redis: redis as unknown as RedisLike,
    ratelimit,
  };
}

export async function getCachedExplain<T>(
  redis: RedisLike,
  cacheKey: string
): Promise<T | null> {
  const cached = await redis.get<T>(cacheKey);
  return cached ?? null;
}

export async function setCachedExplain(
  redis: RedisLike,
  cacheKey: string,
  payload: unknown,
  ttlSeconds = DEFAULT_CACHE_TTL_SECONDS
): Promise<void> {
  await redis.set(cacheKey, payload, { ex: ttlSeconds });
}

export const MAX_COMPACT_INDEX_CACHE_BYTES = 512 * 1024; // 512 KB compact cache cap

export function buildIndexCacheKey(
  repoKey: string,
  resolvedCommitSha: string | null,
  analyzerVersion: string
): string {
  const sha = resolvedCommitSha || "head";
  return `llm:index:${repoKey.toLowerCase()}:${sha}:${analyzerVersion}`;
}

export async function getCachedIndex<T>(
  redis: RedisLike,
  cacheKey: string
): Promise<T | null> {
  const cached = await redis.get<T>(cacheKey);
  return cached ?? null;
}

export async function setCachedIndex(
  redis: RedisLike,
  cacheKey: string,
  payload: unknown,
  ttlSeconds = DEFAULT_CACHE_TTL_SECONDS
): Promise<boolean> {
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > MAX_COMPACT_INDEX_CACHE_BYTES) {
    return false;
  }
  await redis.set(cacheKey, payload, { ex: ttlSeconds });
  return true;
}

export async function acquireIndexLock(
  redis: RedisLike,
  lockKey: string,
  ttlSeconds = 30
): Promise<boolean> {
  const res = await redis.set(lockKey, "1", { ex: ttlSeconds, nx: true });
  return res === "OK";
}

export async function releaseIndexLock(redis: RedisLike, lockKey: string): Promise<void> {
  await redis.del(lockKey).catch(() => 0);
}

export async function recordCacheHit(
  redis: RedisLike,
  dateKey = getUtcDateKey()
): Promise<void> {
  const { cacheHitsKey } = budgetKeysForDate(dateKey);
  await redis.incrby(cacheHitsKey, 1);
  await redis.expire(cacheHitsKey, BUDGET_KEY_TTL_SECONDS);
}

export async function reserveDailyBudget(
  redis: RedisLike,
  options: BudgetActorContext & {
    reserveMicrodollars: number;
    dailyBudgetUsd: number;
    dateKey?: string;
  }
): Promise<{
  allowed: boolean;
  blockedScope?: "global" | "ip" | "user";
  resultingMicrodollars: number;
  capMicrodollars: number;
  dateKey: string;
}> {
  const dateKey = options.dateKey || getUtcDateKey();
  const reserveMicrodollars = Math.max(1, Math.trunc(options.reserveMicrodollars));
  const targets = resolveActiveBudgetTargets(dateKey, options.dailyBudgetUsd, options);

  if (targets.length === 1) {
    const rawResult = (await redis.eval(
      RESERVE_BUDGET_LUA,
      [targets[0].key],
      [reserveMicrodollars, targets[0].capMicrodollars, BUDGET_KEY_TTL_SECONDS]
    )) as [number, number, number];

    const allowed = Number(rawResult?.[0]) === 1;
    return {
      allowed,
      ...(allowed ? {} : { blockedScope: "global" as const }),
      resultingMicrodollars: Number(rawResult?.[1]) || 0,
      capMicrodollars: Number(rawResult?.[2]) || targets[0].capMicrodollars,
      dateKey,
    };
  }

  const rawResult = (await redis.eval(
    RESERVE_MULTI_BUDGET_LUA,
    targets.map((t) => t.key),
    [
      reserveMicrodollars,
      BUDGET_KEY_TTL_SECONDS,
      ...targets.map((t) => t.capMicrodollars),
    ]
  )) as [number, number, number, number];

  const allowed = Number(rawResult?.[0]) === 1;
  const blockedIdx = Math.max(1, Number(rawResult?.[1]) || 1) - 1;
  const blockedScope = targets[blockedIdx]?.scope || "global";

  return {
    allowed,
    ...(allowed ? {} : { blockedScope }),
    resultingMicrodollars: Number(rawResult?.[2]) || 0,
    capMicrodollars: Number(rawResult?.[3]) || targets[blockedIdx]?.capMicrodollars || 0,
    dateKey,
  };
}

export async function reconcileDailyBudget(
  redis: RedisLike,
  options: BudgetActorContext & {
    reservedMicrodollars: number;
    actualMicrodollars: number;
    inputTokens: number;
    outputTokens: number;
    dailyBudgetUsd: number;
    dateKey?: string;
  }
): Promise<{
  spentMicrodollars: number;
  alertTriggered80Pct: boolean;
  dateKey: string;
}> {
  const dateKey = options.dateKey || getUtcDateKey();
  const keys = budgetKeysForDate(dateKey);
  const targets = resolveActiveBudgetTargets(dateKey, options.dailyBudgetUsd, options);
  const alertThreshold = Math.floor(targets[0].capMicrodollars * BUDGET_ALERT_THRESHOLD_RATIO);

  if (targets.length === 1) {
    const rawResult = (await redis.eval(
      RECONCILE_BUDGET_LUA,
      [
        keys.spendKey,
        keys.requestsKey,
        keys.inputTokensKey,
        keys.outputTokensKey,
        keys.alertKey,
      ],
      [
        Math.max(0, Math.trunc(options.reservedMicrodollars)),
        Math.max(0, Math.trunc(options.actualMicrodollars)),
        Math.max(0, Math.trunc(options.inputTokens)),
        Math.max(0, Math.trunc(options.outputTokens)),
        alertThreshold,
        BUDGET_KEY_TTL_SECONDS,
      ]
    )) as [number, number];

    return {
      spentMicrodollars: Number(rawResult?.[0]) || 0,
      alertTriggered80Pct: Number(rawResult?.[1]) === 1,
      dateKey,
    };
  }

  const rawResult = (await redis.eval(
    RECONCILE_MULTI_BUDGET_LUA,
    [
      ...targets.map((t) => t.key),
      keys.requestsKey,
      keys.inputTokensKey,
      keys.outputTokensKey,
      keys.alertKey,
    ],
    [
      targets.length,
      Math.max(0, Math.trunc(options.reservedMicrodollars)),
      Math.max(0, Math.trunc(options.actualMicrodollars)),
      Math.max(0, Math.trunc(options.inputTokens)),
      Math.max(0, Math.trunc(options.outputTokens)),
      alertThreshold,
      BUDGET_KEY_TTL_SECONDS,
    ]
  )) as [number, number];

  return {
    spentMicrodollars: Number(rawResult?.[0]) || 0,
    alertTriggered80Pct: Number(rawResult?.[1]) === 1,
    dateKey,
  };
}

export async function releaseReservedBudgetOnError(
  redis: RedisLike,
  options: BudgetActorContext & {
    reservedMicrodollars: number;
    dateKey?: string;
    dailyBudgetUsd: number;
  }
): Promise<void> {
  const dateKey = options.dateKey || getUtcDateKey();
  const targets = resolveActiveBudgetTargets(dateKey, options.dailyBudgetUsd, options);
  const reserved = Math.max(0, Math.trunc(options.reservedMicrodollars));
  if (reserved === 0) return;

  if (targets.length === 1) {
    await redis.eval(
      RELEASE_BUDGET_LUA,
      [targets[0].key],
      [reserved, BUDGET_KEY_TTL_SECONDS]
    );
    return;
  }

  await redis.eval(
    RELEASE_MULTI_BUDGET_LUA,
    targets.map((t) => t.key),
    [reserved, BUDGET_KEY_TTL_SECONDS]
  );
}

export interface DailyUsageReport {
  date: string;
  spentMicrodollars: number;
  spentUsd: number;
  dailyBudgetUsd: number;
  dailyBudgetMicrodollars: number;
  remainingUsd: number;
  utilizationPct: number;
  alertThresholdPct: number;
  alertTriggered80Pct: boolean;
  llmRequestsCount: number;
  cacheHitsCount: number;
  inputTokens: number;
  outputTokens: number;
}

export async function getDailyUsageReport(
  redis: RedisLike,
  options: { dateKey?: string; dailyBudgetUsd?: number } = {}
): Promise<DailyUsageReport> {
  const date = options.dateKey || getUtcDateKey();
  const dailyBudgetUsd = options.dailyBudgetUsd ?? DEFAULT_DAILY_BUDGET_USD;
  const dailyBudgetMicrodollars = usdToMicrodollars(dailyBudgetUsd);
  const keys = budgetKeysForDate(date);

  const values = await redis.mget<Array<string | number | null>>(
    keys.spendKey,
    keys.requestsKey,
    keys.cacheHitsKey,
    keys.inputTokensKey,
    keys.outputTokensKey,
    keys.alertKey
  );

  const toInt = (val: string | number | null | undefined) => {
    const parsed = Number(val ?? 0);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
  };

  const spentMicrodollars = toInt(values?.[0]);
  const llmRequestsCount = toInt(values?.[1]);
  const cacheHitsCount = toInt(values?.[2]);
  const inputTokens = toInt(values?.[3]);
  const outputTokens = toInt(values?.[4]);
  const alertKeyPresent = toInt(values?.[5]) === 1;

  const utilizationPct =
    dailyBudgetMicrodollars > 0
      ? Number(((spentMicrodollars / dailyBudgetMicrodollars) * 100).toFixed(2))
      : 0;
  const remainingMicrodollars = Math.max(0, dailyBudgetMicrodollars - spentMicrodollars);

  return {
    date,
    spentMicrodollars,
    spentUsd: microdollarsToUsd(spentMicrodollars),
    dailyBudgetUsd,
    dailyBudgetMicrodollars,
    remainingUsd: microdollarsToUsd(remainingMicrodollars),
    utilizationPct,
    alertThresholdPct: BUDGET_ALERT_THRESHOLD_RATIO * 100,
    alertTriggered80Pct:
      alertKeyPresent || utilizationPct >= BUDGET_ALERT_THRESHOLD_RATIO * 100,
    llmRequestsCount,
    cacheHitsCount,
    inputTokens,
    outputTokens,
  };
}

export const DEFAULT_SLICE_CACHE_TTL_SECONDS = 900; // 15 min
export const MAX_CACHED_SLICE_BYTES = 128 * 1024; // 128 KB

export function buildRepoSliceCacheKey(
  repoKey: string,
  commitSha: string,
  path: string,
  startLine: number,
  endLine: number
): string {
  const pathDigest = crypto.createHash("sha256").update(path).digest("hex").slice(0, 16);
  return `llm:slice:${repoKey.toLowerCase()}:${commitSha}:${pathDigest}:${startLine}:${endLine}`;
}

export async function getCachedRepoSlice<T>(redis: RedisLike, cacheKey: string): Promise<T | null> {
  const cached = await redis.get<T>(cacheKey);
  return cached ?? null;
}

export async function setCachedRepoSlice(
  redis: RedisLike,
  cacheKey: string,
  payload: unknown,
  ttlSeconds = DEFAULT_SLICE_CACHE_TTL_SECONDS
): Promise<boolean> {
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") > MAX_CACHED_SLICE_BYTES) {
    return false;
  }
  await redis.set(cacheKey, payload, { ex: ttlSeconds });
  return true;
}

export function buildTriageCacheKey(
  repoKey: string,
  commitSha: string | null,
  evidenceId: string,
  modelId: string,
  promptVersion: string
): string {
  return `llm:triage:${repoKey.toLowerCase()}:${commitSha || "head"}:${evidenceId}:${modelId}:${promptVersion}`;
}

export async function recordLateUsageSettlement(
  redis: RedisLike,
  options: BudgetActorContext & {
    invocationId: string;
    deltaMicrodollars: number;
    inputTokens: number;
    outputTokens: number;
    incrementRequests?: number;
    dailyBudgetUsd: number;
    dateKey?: string;
  }
): Promise<{
  applied: boolean;
  spentMicrodollars: number;
  alertTriggered80Pct: boolean;
  dateKey: string;
}> {
  const dateKey = options.dateKey || getUtcDateKey();
  const keys = budgetKeysForDate(dateKey);
  const idempotencyKey = `llm:budget:settle:${options.invocationId}`;
  const targets = resolveActiveBudgetTargets(dateKey, options.dailyBudgetUsd, options);
  const alertThreshold = Math.floor(targets[0].capMicrodollars * BUDGET_ALERT_THRESHOLD_RATIO);

  if (targets.length === 1) {
    const rawResult = (await redis.eval(
      SETTLE_LATE_USAGE_LUA,
      [
        keys.spendKey,
        keys.requestsKey,
        keys.inputTokensKey,
        keys.outputTokensKey,
        keys.alertKey,
        idempotencyKey,
      ],
      [
        Math.max(0, Math.trunc(options.deltaMicrodollars)),
        Math.max(0, Math.trunc(options.inputTokens)),
        Math.max(0, Math.trunc(options.outputTokens)),
        Math.max(0, Math.trunc(options.incrementRequests ?? 1)),
        alertThreshold,
        BUDGET_KEY_TTL_SECONDS,
      ]
    )) as [number, number, number];

    return {
      applied: Number(rawResult?.[0]) === 1,
      spentMicrodollars: Number(rawResult?.[1]) || 0,
      alertTriggered80Pct: Number(rawResult?.[2]) === 1,
      dateKey,
    };
  }

  const rawResult = (await redis.eval(
    SETTLE_LATE_MULTI_BUDGET_LUA,
    [
      ...targets.map((t) => t.key),
      keys.requestsKey,
      keys.inputTokensKey,
      keys.outputTokensKey,
      keys.alertKey,
      idempotencyKey,
    ],
    [
      targets.length,
      Math.max(0, Math.trunc(options.deltaMicrodollars)),
      Math.max(0, Math.trunc(options.inputTokens)),
      Math.max(0, Math.trunc(options.outputTokens)),
      Math.max(0, Math.trunc(options.incrementRequests ?? 1)),
      alertThreshold,
      BUDGET_KEY_TTL_SECONDS,
    ]
  )) as [number, number, number];

  return {
    applied: Number(rawResult?.[0]) === 1,
    spentMicrodollars: Number(rawResult?.[1]) || 0,
    alertTriggered80Pct: Number(rawResult?.[2]) === 1,
    dateKey,
  };
}

export interface DispatchInvocationOutcome {
  actualMicrodollars: number;
  inputTokens: number;
  outputTokens: number;
  model?: string;
}

export interface BudgetSettlementHooks {
  onRelease: (reservedMicrodollars: number) => Promise<void>;
  onReconcile: (summary: {
    reservedMicrodollars: number;
    actualMicrodollars: number;
    inputTokens: number;
    outputTokens: number;
    caseApplied: "case1_release" | "case2_reconcile" | "case3_retain_ambiguous";
  }) => Promise<void>;
  onLateSettle: (settlement: {
    invocationId: string;
    deltaMicrodollars: number;
    inputTokens: number;
    outputTokens: number;
    incrementRequests: number;
  }) => Promise<void>;
}

/**
 * Request-scoped LLM budget tracker enforcing Cases 1/2/3 reconciliation +
 * idempotent monotonic late settlement on Redis confirmation.
 */
export function createBudgetInvocationTracker(
  reservedMicrodollars: number,
  hooks: BudgetSettlementHooks
) {
  let pendingGeminiCalls = 0;
  let dispatchedCalls = 0;
  let ambiguousGeminiOutcome = false;
  let accountedMicrodollars = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let finalized = false;
  let finalizedCase: "case1_release" | "case2_reconcile" | "case3_retain_ambiguous" | null = null;
  let finalizePromise: Promise<"case1_release" | "case2_reconcile" | "case3_retain_ambiguous"> | null = null;

  const activeInvocations = new Set<string>();
  const completedInvocations = new Map<string, DispatchInvocationOutcome>();
  const settledInvocations = new Set<string>();
  const inFlightLateSettlements = new Map<string, Promise<void>>();

  function beginInvocation(): string {
    const invocationId = crypto.randomUUID();
    pendingGeminiCalls += 1;
    dispatchedCalls += 1;
    activeInvocations.add(invocationId);
    return invocationId;
  }

  function completeInvocation(invocationId: string, outcome: DispatchInvocationOutcome | null): void {
    if (!activeInvocations.has(invocationId)) {
      return;
    }
    activeInvocations.delete(invocationId);
    pendingGeminiCalls = Math.max(0, pendingGeminiCalls - 1);

    const valid =
      outcome !== null &&
      Number.isFinite(outcome.actualMicrodollars) &&
      outcome.actualMicrodollars >= 0 &&
      Number.isFinite(outcome.inputTokens) &&
      outcome.inputTokens >= 0 &&
      Number.isFinite(outcome.outputTokens) &&
      outcome.outputTokens >= 0;

    if (!valid) {
      ambiguousGeminiOutcome = true;
      return;
    }

    const cleanOutcome: DispatchInvocationOutcome = {
      actualMicrodollars: Math.max(0, Math.trunc(outcome.actualMicrodollars)),
      inputTokens: Math.max(0, Math.trunc(outcome.inputTokens)),
      outputTokens: Math.max(0, Math.trunc(outcome.outputTokens)),
      model: outcome.model,
    };
    completedInvocations.set(invocationId, cleanOutcome);
    totalInputTokens += cleanOutcome.inputTokens;
    totalOutputTokens += cleanOutcome.outputTokens;
  }

  function failOrTimeoutInvocation(invocationId: string): void {
    if (!activeInvocations.has(invocationId)) {
      return;
    }
    activeInvocations.delete(invocationId);
    pendingGeminiCalls = Math.max(0, pendingGeminiCalls - 1);
    ambiguousGeminiOutcome = true;
  }

  async function finalizeOnce(): Promise<
    "case1_release" | "case2_reconcile" | "case3_retain_ambiguous"
  > {
    if (finalizePromise) return finalizePromise;

    finalizePromise = (async () => {
      if (dispatchedCalls === 0) {
        finalizedCase = "case1_release";
        accountedMicrodollars = 0;
        await hooks.onRelease(reservedMicrodollars);
      } else if (pendingGeminiCalls === 0 && !ambiguousGeminiOutcome) {
        finalizedCase = "case2_reconcile";
        let sumActual = 0;
        for (const [invId, out] of completedInvocations.entries()) {
          sumActual += out.actualMicrodollars;
          settledInvocations.add(invId);
        }
        accountedMicrodollars = sumActual;
        await hooks.onReconcile({
          reservedMicrodollars,
          actualMicrodollars: sumActual,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          caseApplied: "case2_reconcile",
        });
      } else {
        // Case 3: any pending or ambiguous call retains reserved ceiling conservatively;
        // mark already-completed calls from before timeout as accounted within initial reconcile.
        finalizedCase = "case3_retain_ambiguous";
        let completedBeforeFinalizeSpend = 0;
        let completedBeforeFinalizeInTok = 0;
        let completedBeforeFinalizeOutTok = 0;
        for (const [invId, out] of completedInvocations.entries()) {
          completedBeforeFinalizeSpend += out.actualMicrodollars;
          completedBeforeFinalizeInTok += out.inputTokens;
          completedBeforeFinalizeOutTok += out.outputTokens;
          settledInvocations.add(invId);
        }
        const retainAmount = Math.max(reservedMicrodollars, completedBeforeFinalizeSpend);
        accountedMicrodollars = retainAmount;
        await hooks.onReconcile({
          reservedMicrodollars,
          actualMicrodollars: retainAmount,
          inputTokens: completedBeforeFinalizeInTok,
          outputTokens: completedBeforeFinalizeOutTok,
          caseApplied: "case3_retain_ambiguous",
        });
      }
      finalized = true;
      return finalizedCase;
    })();

    return finalizePromise;
  }

  /**
   * Called by detached/late provider callbacks resolving after request timeout.
   * Waits for finalizeOnce() if in flight, settles upward-only spend + token increments
   * atomically in Redis, and ONLY updates settledInvocations/accountedMicrodollars after
   * Redis confirms so transient failures remain safely retryable.
   */
  async function recordLateUsage(
    invocationId: string,
    outcome: DispatchInvocationOutcome
  ): Promise<{ applied: boolean }> {
    if (settledInvocations.has(invocationId)) {
      return { applied: false };
    }
    const existingPromise = inFlightLateSettlements.get(invocationId);
    if (existingPromise) {
      await existingPromise;
      return { applied: false };
    }

    const run = (async () => {
      if (finalizePromise) {
        await finalizePromise.catch(() => undefined);
      }
      if (!finalized || settledInvocations.has(invocationId)) {
        return;
      }

      const valid =
        outcome &&
        Number.isFinite(outcome.actualMicrodollars) &&
        outcome.actualMicrodollars >= 0 &&
        Number.isFinite(outcome.inputTokens) &&
        outcome.inputTokens >= 0 &&
        Number.isFinite(outcome.outputTokens) &&
        outcome.outputTokens >= 0;
      if (!valid) {
        return;
      }

      const actual = Math.max(0, Math.trunc(outcome.actualMicrodollars));
      const inTok = Math.max(0, Math.trunc(outcome.inputTokens));
      const outTok = Math.max(0, Math.trunc(outcome.outputTokens));

      let sumCompletedSpend = actual;
      for (const [id, item] of completedInvocations.entries()) {
        if (id !== invocationId) {
          sumCompletedSpend += item.actualMicrodollars;
        }
      }
      const nextCumulativeSpend = Math.max(accountedMicrodollars, sumCompletedSpend);
      const deltaMicrodollars = Math.max(0, nextCumulativeSpend - accountedMicrodollars);

      await hooks.onLateSettle({
        invocationId,
        deltaMicrodollars,
        inputTokens: inTok,
        outputTokens: outTok,
        incrementRequests: 1,
      });

      // Commit local state ONLY AFTER Redis confirms success.
      completedInvocations.set(invocationId, {
        actualMicrodollars: actual,
        inputTokens: inTok,
        outputTokens: outTok,
        model: outcome.model,
      });
      settledInvocations.add(invocationId);
      accountedMicrodollars = nextCumulativeSpend;
      totalInputTokens += inTok;
      totalOutputTokens += outTok;
    })();

    inFlightLateSettlements.set(invocationId, run);
    try {
      await run;
    } finally {
      inFlightLateSettlements.delete(invocationId);
    }
    return { applied: settledInvocations.has(invocationId) };
  }

  return {
    beginInvocation,
    completeInvocation,
    failOrTimeoutInvocation,
    finalizeOnce,
    recordLateUsage,
    getState: () => ({
      pendingGeminiCalls,
      dispatchedCalls,
      ambiguousGeminiOutcome,
      accountedMicrodollars,
      totalInputTokens,
      totalOutputTokens,
      finalized,
      finalizedCase,
      settledCount: settledInvocations.size,
    }),
  };
}
