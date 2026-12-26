import { neon } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-http";
import * as schema from "./schema.ts";

export type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>;

const dbCache = new Map<string, DrizzleDb>();

export function isDatabaseConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  return Boolean(typeof env.DATABASE_URL === "string" && env.DATABASE_URL.trim());
}

/**
 * Create or reuse a stateless Neon HTTP Drizzle client for Vercel serverless functions.
 * Returns null if DATABASE_URL is unset so callers fail closed cleanly without crashing at import time.
 */
export function getDatabaseClient(
  env: Record<string, string | undefined> = process.env
): DrizzleDb | null {
  const url = typeof env.DATABASE_URL === "string" ? env.DATABASE_URL.trim() : "";
  if (!url) return null;

  const existing = dbCache.get(url);
  if (existing) return existing;

  const sqlClient = neon(url);
  const db = drizzle({ client: sqlClient, schema });
  dbCache.set(url, db);
  return db;
}
