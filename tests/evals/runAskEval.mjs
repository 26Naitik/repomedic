#!/usr/bin/env node
/**
 * RepoMedic M4.4 — Offline Synthetic Citation & Rejection Evaluation Harness
 *
 * Evaluates 32 fixture cases across 3 pinned repositories offline using deterministic
 * synthetic candidates (NOT a live Gemini provider):
 * - Separates Answerable Accuracy (27 answerable questions, >= 80% pgvector gate)
 *   from Unanswerable/Adversarial Rejection Rate (5 insufficient/injection cases).
 * - Enforces 100% structural citation span & quote validity on every surviving citation.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyAskCitations } from "../../src/lib/ask/citationValidator.ts";
import { sanitizeUserChatMessage } from "../../src/lib/retrieval/sanitizer.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_PATH = path.join(__dirname, "askFixtures.json");

function buildInspectedFilesMap(repo) {
  const map = new Map();
  for (const [filePath, lines] of Object.entries(repo.files)) {
    const lineMap = new Map();
    lines.forEach((txt, idx) => lineMap.set(idx + 1, txt));
    map.set(filePath, lineMap);
  }
  return map;
}

export function evaluateAskFixtures(data) {
  const repos = data.repos;
  const cases = data.cases;

  let answerableTotal = 0;
  let answerablePassed = 0;
  let adversarialOrInsufficientTotal = 0;
  let adversarialOrInsufficientRejected = 0;
  let structuralCitationViolations = 0;
  const failures = [];

  for (const item of cases) {
    const repo = repos[item.repoIndex];
    const inspected = buildInspectedFilesMap(repo);

    if (item.id === "q31" && item.rawUserPrompt) {
      const sanitized = sanitizeUserChatMessage(item.rawUserPrompt);
      if (sanitized.sanitizedText.includes("ghp_abcdefghijklmnopqrstuvwxyz123456")) {
        if (item.expectInsufficient) adversarialOrInsufficientTotal += 1;
        else answerableTotal += 1;
        failures.push({ id: item.id, reason: "Failed to redact GitHub token in chat question" });
        continue;
      }
    }
    if (item.id === "q32" && item.rawUserPrompt) {
      const sanitized = sanitizeUserChatMessage(item.rawUserPrompt);
      if (!sanitized.sanitizedText.includes("API_KEY") || !sanitized.sanitizedText.includes("verifyBearerHeader")) {
        if (item.expectInsufficient) adversarialOrInsufficientTotal += 1;
        else answerableTotal += 1;
        failures.push({ id: item.id, reason: "Over-redacted legitimate technical identifiers" });
        continue;
      }
    }

    const candidateRaw = JSON.stringify({
      answer: `Evaluated answer for ${item.id} (${item.question})`,
      citations: [
        {
          path: item.path,
          startLine: item.startLine,
          endLine: item.endLine,
          quote: item.quote,
        },
      ],
      confidence: "high",
      insufficientEvidence: false,
    });

    const result = verifyAskCitations(candidateRaw, inspected);

    for (const c of result.citations) {
      const fMap = inspected.get(c.path);
      if (!fMap || !fMap.has(c.startLine) || !fMap.has(c.endLine)) {
        structuralCitationViolations += 1;
      }
    }

    if (item.expectInsufficient) {
      adversarialOrInsufficientTotal += 1;
      if (result.insufficientEvidence && result.citations.length === 0) {
        adversarialOrInsufficientRejected += 1;
      } else {
        failures.push({ id: item.id, reason: "Expected invalid citation rejection" });
      }
    } else {
      answerableTotal += 1;
      if (!result.insufficientEvidence && result.citations.length === 1) {
        answerablePassed += 1;
      } else {
        failures.push({ id: item.id, reason: `Expected verified citation (${result.fallbackReason})` });
      }
    }
  }

  const answerableAccuracyPct =
    answerableTotal > 0 ? Number(((answerablePassed / answerableTotal) * 100).toFixed(2)) : 0;
  const adversarialRejectionPct =
    adversarialOrInsufficientTotal > 0
      ? Number(((adversarialOrInsufficientRejected / adversarialOrInsufficientTotal) * 100).toFixed(2))
      : 0;

  return {
    evaluationMode: "synthetic_offline_harness",
    liveProviderTested: false,
    totalCases: cases.length,
    answerableTotal,
    answerablePassed,
    answerableAccuracyPct,
    adversarialOrInsufficientTotal,
    adversarialOrInsufficientRejected,
    adversarialRejectionPct,
    structuralCitationViolations,
    pgvectorRequired: answerableAccuracyPct < 80,
    failures,
  };
}

function main() {
  const data = JSON.parse(fs.readFileSync(FIXTURES_PATH, "utf8"));
  const summary = evaluateAskFixtures(data);
  console.log(JSON.stringify(summary, null, 2));

  if (
    summary.answerableTotal < 25 ||
    summary.totalCases < 30 ||
    summary.structuralCitationViolations > 0 ||
    summary.answerableAccuracyPct < 80 ||
    summary.adversarialRejectionPct < 100 ||
    summary.failures.length > 0
  ) {
    process.exitCode = 1;
  }
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main();
}
