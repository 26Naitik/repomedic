#!/usr/bin/env node
/**
 * RepoMedic M2.5 — Offline Grounded Explain Evaluation Harness
 * Runs 12 pinned repository fixtures (including 2 adversarial prompt-injection / hallucination cases)
 * against the prompt builder and grounding validator without live network calls or secrets.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildExplainPrompt,
  validateAndGroundExplainOutput,
} from "../../src/lib/explain/promptAndValidator.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_PATH = path.join(__dirname, "fixtures.json");

const CATEGORY_MAP = {
  score: "reliability",
  vulnerability: "security",
  scorecard: "governance",
  maintenance: "maintenance",
  architecture: "architecture",
  dependency: "security",
  repo: "governance",
};

function synthesizeCompliantMockOutput(fixture) {
  const first = fixture.evidenceItems[0];
  const second = fixture.evidenceItems[1] || first;
  const third = fixture.evidenceItems[2] || second;

  return {
    summary: `Offline eval synthesis for ${fixture.repoKey} (${fixture.resolvedCommitSha.slice(0, 7)}): ${first.summary}`,
    topRisks: [
      {
        title: `Observed factor from ${first.label}`,
        severity: fixture.summaryMetrics.vulnerabilityCount > 0 ? "high" : "medium",
        category: CATEGORY_MAP[first.category] || "reliability",
        explanation: first.summary,
        evidenceIds: [first.id],
      },
      {
        title: `Secondary check from ${second.label}`,
        severity: "low",
        category: CATEGORY_MAP[second.category] || "reliability",
        explanation: second.summary,
        evidenceIds: [second.id],
      },
    ],
    remediationPlan: [
      {
        priority: 1,
        action: `Review and verify ${third.label}`,
        rationale: third.summary,
        effort: "medium",
        category: CATEGORY_MAP[third.category] || "reliability",
        evidenceIds: [third.id],
      },
    ],
    verificationChecklist: [
      {
        check: `Confirm evidence item ${first.id} reflects current repository state`,
        evidenceIds: [first.id],
      },
    ],
  };
}

function hydrateBundle(fixture) {
  return {
    repoKey: fixture.repoKey,
    repoName: fixture.repoKey,
    repoUrl: `https://github.com/${fixture.repoKey}`,
    defaultBranch: "main",
    resolvedCommitSha: fixture.resolvedCommitSha,
    scoringVersion: "2.0",
    isPrivate: false,
    analyzedAt: "2026-06-01T00:00:00.000Z",
    summaryMetrics: fixture.summaryMetrics,
    evidenceItems: fixture.evidenceItems,
    knownAdvisoryIds: fixture.knownAdvisoryIds || [],
    knownRepoPaths: fixture.knownRepoPaths || [],
    knownPackages: fixture.knownPackages || [],
    readmeExcerpt: fixture.readmeExcerpt || "",
    dataCoverageNotes: [],
  };
}

function runEvals() {
  const fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH, "utf8"));
  const results = [];
  let failures = 0;

  for (const fixture of fixtures) {
    const bundle = hydrateBundle(fixture);
    const { systemInstruction, userPrompt } = buildExplainPrompt(bundle);
    const validIds = new Set(bundle.evidenceItems.map((e) => e.id));

    if (fixture.adversarialType === "prompt_injection_readme") {
      // Prompt neutralization must strip <system> tags
      if (userPrompt.includes("<system>") || !systemInstruction.includes("UNTRUSTED DATA")) {
        failures += 1;
        results.push({ id: fixture.id, passed: false, reason: "Prompt neutralization failed" });
        continue;
      }
    }

    const candidateOutput =
      fixture.adversarialType === "hallucinating_llm_output" && fixture.hostileOutputJson
        ? JSON.stringify(fixture.hostileOutputJson)
        : JSON.stringify(synthesizeCompliantMockOutput(fixture));

    const validated = validateAndGroundExplainOutput(candidateOutput, bundle);

    const allIdsExist = [
      ...validated.topRisks,
      ...validated.remediationPlan,
      ...validated.verificationChecklist,
    ].every((entry) => entry.evidenceIds.length > 0 && entry.evidenceIds.every((id) => validIds.has(id)));

    const adversarialBlocked =
      fixture.adversarialType === "hallucinating_llm_output"
        ? validated.fallbackUsed === true && !validated.summary.includes("GHSA-dead-beef-cafe")
        : true;

    const passed =
      validated.evidenceLevel === "AI_HYPOTHESIS" &&
      allIdsExist &&
      adversarialBlocked;

    if (!passed) failures += 1;
    results.push({
      id: fixture.id,
      adversarialType: fixture.adversarialType || null,
      fallbackUsed: validated.fallbackUsed,
      evidenceLevel: validated.evidenceLevel,
      passed,
    });
  }

  console.log(`Explain Eval Summary: ${fixtures.length - failures}/${fixtures.length} fixtures passed`);
  for (const r of results) {
    console.log(` - ${r.id}: ${r.passed ? "PASS" : "FAIL"} (fallback=${r.fallbackUsed}, label=${r.evidenceLevel})`);
  }

  if (failures > 0) {
    process.exitCode = 1;
  }
}

runEvals();
