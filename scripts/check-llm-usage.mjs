#!/usr/bin/env node
/**
 * RepoMedic M2.6 — CLI LLM Daily Usage & Budget Alert Reporter
 * Queries Upstash Redis usage/budget keys directly without exposing or logging secrets.
 */

import { Redis } from "@upstash/redis";

const MICRODOLLARS_PER_USD = 1_000_000;
const DEFAULT_DAILY_BUDGET_USD = 2;
const ALERT_THRESHOLD_PCT = 80;

function parseArgs(argv) {
  let dateKey = new Date().toISOString().slice(0, 10);
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--date" && argv[i + 1]) {
      dateKey = argv[i + 1].trim();
      i += 1;
    } else if (arg.startsWith("--date=")) {
      dateKey = arg.slice("--date=".length).trim();
    }
  }
  return { dateKey, jsonOutput };
}

function toInt(value) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

export async function fetchCliUsageReport(env = process.env, dateKey = new Date().toISOString().slice(0, 10)) {
  const url = (env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = (env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  if (!url || !token) {
    throw new Error("UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be set.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new Error(`Invalid date "${dateKey}". Expected YYYY-MM-DD.`);
  }

  const rawBudget = Number(env.LLM_DAILY_BUDGET_USD);
  const dailyBudgetUsd =
    Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : DEFAULT_DAILY_BUDGET_USD;
  const dailyBudgetMicrodollars = Math.round(dailyBudgetUsd * MICRODOLLARS_PER_USD);

  const redis = new Redis({ url, token });
  const keys = [
    `llm:budget:spend:${dateKey}`,
    `llm:usage:requests:${dateKey}`,
    `llm:usage:cache_hits:${dateKey}`,
    `llm:usage:input_tokens:${dateKey}`,
    `llm:usage:output_tokens:${dateKey}`,
    `llm:budget:alert80:${dateKey}`,
  ];

  const values = await redis.mget(...keys);
  const spentMicrodollars = toInt(values?.[0]);
  const llmRequestsCount = toInt(values?.[1]);
  const cacheHitsCount = toInt(values?.[2]);
  const inputTokens = toInt(values?.[3]);
  const outputTokens = toInt(values?.[4]);
  const alertKeySet = toInt(values?.[5]) === 1;

  const spentUsd = Number((spentMicrodollars / MICRODOLLARS_PER_USD).toFixed(6));
  const remainingUsd = Number(
    (Math.max(0, dailyBudgetMicrodollars - spentMicrodollars) / MICRODOLLARS_PER_USD).toFixed(6)
  );
  const utilizationPct =
    dailyBudgetMicrodollars > 0
      ? Number(((spentMicrodollars / dailyBudgetMicrodollars) * 100).toFixed(2))
      : 0;

  return {
    date: dateKey,
    spentMicrodollars,
    spentUsd,
    dailyBudgetUsd,
    remainingUsd,
    utilizationPct,
    alertThresholdPct: ALERT_THRESHOLD_PCT,
    alertTriggered80Pct: alertKeySet || utilizationPct >= ALERT_THRESHOLD_PCT,
    llmRequestsCount,
    cacheHitsCount,
    inputTokens,
    outputTokens,
    killSwitchActive: ["true", "1", "yes"].includes((env.LLM_KILL_SWITCH || "").trim().toLowerCase()),
  };
}

async function main() {
  const { dateKey, jsonOutput } = parseArgs(process.argv.slice(2));
  try {
    const report = await fetchCliUsageReport(process.env, dateKey);
    if (jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    console.log(`RepoMedic LLM Usage (${report.date})`);
    console.log(`----------------------------------------`);
    console.log(`Spent:        $${report.spentUsd.toFixed(4)} / $${report.dailyBudgetUsd.toFixed(2)} (${report.utilizationPct}%)`);
    console.log(`Remaining:    $${report.remainingUsd.toFixed(4)}`);
    console.log(`LLM Calls:    ${report.llmRequestsCount} | Cache Hits: ${report.cacheHitsCount}`);
    console.log(`Tokens:       ${report.inputTokens} in / ${report.outputTokens} out`);
    console.log(`Kill Switch:  ${report.killSwitchActive ? "ACTIVE" : "inactive"}`);
    if (report.alertTriggered80Pct) {
      console.warn(`ALERT: Daily AI budget reached >= ${ALERT_THRESHOLD_PCT}% (${report.utilizationPct}%).`);
    }
  } catch (err) {
    console.error(`[check-llm-usage] ${err?.message || "Failed to read usage ledger."}`);
    process.exitCode = 1;
  }
}

const isEntrypoint =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isEntrypoint) {
  main();
}
