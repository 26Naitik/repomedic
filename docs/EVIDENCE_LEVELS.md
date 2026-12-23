# RepoMedic Telemetry & Evidence Levels

Every metric, architectural claim, graph edge, and future diagnostic statement in RepoMedic maps to one of four explicit evidence levels (or explicit unmeasured/unavailable states). This contract prevents heuristic guesses or unmeasured placeholders from being presented as verified facts.

---

## Evidence Level Contract

| Level | Badge / Meaning | Current & Planned Examples in RepoMedic | Verification / Disclosure Rule |
|---|---|---|---|
| `VERIFIED` | Directly observed from an authoritative API response or exact lockfile match | GitHub repository metadata, language byte breakdown, commit timestamps/SHAs, 12-week commit stats (`HTTP 200`), SPDX license string; *(Phase 1)* OSV advisory matched by exact `(ecosystem, name, version)`, OpenSSF Scorecard check | Must originate from a live successful API payload or exact parsed version match; missing/failed API calls remain `unavailable` (`null`) rather than `0`. |
| `STATIC` | Deterministically parsed or matched from actual source files without executing code | **Phase 0:** none active. *(Phase 3)* `web-tree-sitter` AST symbol/import edges, cyclomatic complexity, regex/entropy secret checks, dangerous sink queries | Must cite exact `file_path`, line range (`start_line`, `end_line`), and deterministic rule ID. |
| `HEURISTIC` | Rule-based inference from metadata, filenames, or directory structure (false positives/negatives possible) | **Phase 0:** `detectRepoHygiene()` CI/test/docs/Docker checks, `analyzeArchitecture()` pattern labels, deterministic Scoring `v1.0` weights, `SmartSuggestions`, Knowledge Graph (`graphBuilder.js`) inferred dependency edges & coupling scores | UI must explain inputs and caveats (e.g., partial-weight denominator, truncated Git tree disclosure, structural inference disclaimer in `ImpactPanel`). |
| `AI_HYPOTHESIS` | Generated or triaged by an LLM; advisory explanation only, never an independent detector | **Phase 0:** none active. *(Phase 2 / Phase 4)* Server-side executive summary, prioritized remediation narrative, *"Ask RepoMedic"* grounded answers | Must cite verified `evidence_id` values or `{path, startLine, endLine, quote}` from server-side retrieval; unverifiable claims must be stripped with explicit fallback notice. |

---

## Explicit Unmeasured / Unavailable States (Phase 0)

When evidence does not exist in the current version or could not be fetched reliably, RepoMedic renders an explicit non-numeric state instead of manufacturing data:

- **`not_measured`:** Returned by `scoring.js` for `maintainabilityScore`, `securityScore`, and `performanceScore`, and by `codeMetrics` for coverage, duplication, complexity, lint errors, tech debt, and average file lines.
- **`not_scanned`:** Returned by `buildAnalysis()` (`vulnerabilityScan.status`) and displayed in `SecurityPanel` (`"Dependency Vulnerabilities — Not scanned yet"`), with `vulnerabilities: []`.
- **`unavailable` / `computing_202`:** Returned by `githubApi.js` when an endpoint fails or returns `HTTP 202` (`CommitActivity` computing state) or `HTTP 409`/ambiguous tree payloads (`ScorePanel` excludes unavailable weights and marks `< 50/100` weight as `insufficient_data`).
- **`truncated`:** Set on `fileTreeState` when GitHub returns `tree.truncated === true`; `ArchitectureOverview` and `ScorePanel` explicitly disclose that checks reflect a partial tree.
