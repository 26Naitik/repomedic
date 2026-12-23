# AGENTS.md — RepoMedic Engineering Rules

## Non-Negotiable Product Rules

1. **NEVER generate simulated, seeded, or placeholder metrics, scores, or CVEs.** If a metric cannot be measured in the current phase, represent it explicitly as `null` with an unavailable/unmeasured status (`not_measured`, `not_scanned`, or `unavailable`).
2. **Every displayed claim, score, edge, or finding must align with an explicit evidence level** defined in [docs/EVIDENCE_LEVELS.md](docs/EVIDENCE_LEVELS.md) (`VERIFIED`, `STATIC`, `HEURISTIC`, `AI_HYPOTHESIS`).
3. **Never expose secrets with `VITE_*` prefixes in deployed client bundles.** `VITE_GITHUB_TOKEN` is strictly an optional local dev convenience and must never be set in Vercel production/preview environments.
4. **Never execute untrusted repository code on our servers or build environment.**

---

## Engineering Workflow

- Check [ARCHITECTURE.md](ARCHITECTURE.md) and [docs/EVIDENCE_LEVELS.md](docs/EVIDENCE_LEVELS.md) (and local roadmap notes if present) before changing scoring, API availability, or diagnostic components.
- Work milestone-by-milestone in narrow scope; do not silently mix unrelated refactors or future milestone features into active changes.
- Preserve existing JavaScript (`.js` / `.jsx`) modules cleanly; new serverless `/api` routes and `/src/lib` validators in later phases use TypeScript with Zod schemas.
- Never silently convert failed/unavailable GitHub API responses into genuine `0` values (`available` empty arrays vs `unavailable` / `computing_202`).
- Keep `node:test` suites (`tests/*.test.mjs`) and Vitest suites (`tests/*.test.{js,jsx}`) passing without deleting or weakening assertions.
- Never stage or commit local untracked planning artifacts unless explicitly requested.

## Required Pre-Completion Verification

Before declaring any code change complete, run and report actual results of the relevant checks (and the full CI set before release):

1. `npm run lint` (`eslint .` — must exit `0`)
2. `node --test tests/scoring.test.mjs tests/integration.test.mjs`
3. `npm test` (`vitest run`)
4. `npm run build` (`vite build`)
