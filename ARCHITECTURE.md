# RepoMedic — Architecture Overview

## 📋 Project Summary

**RepoMedic** is a client-side React SPA for inspecting public GitHub repositories. It fetches live metadata directly from the GitHub REST API, computes versioned deterministic scores (`v1.0`), detects repository hygiene and architecture signals heuristically, and renders an interactive structural Knowledge Graph — while explicitly separating verified facts, heuristic inferences, and unmeasured diagnostics.

See [docs/EVIDENCE_LEVELS.md](docs/EVIDENCE_LEVELS.md) for the telemetry trust contract and [AGENTS.md](AGENTS.md) for development rules.

---

## 🏗️ Tech Stack & Pattern

- **Type:** Client-Side Single Page Application (SPA)
- **Framework:** React 19 (`useState` state machine) + Vite 8
- **Styling:** Tailwind CSS 4 (`@tailwindcss/vite`) + custom CSS tokens (`src/theme.js`, `src/index.css`) using Charcoal, Dusty Purple, and Highlighter Gold
- **Graph Visualization:** `@xyflow/react` 12 (lazy-loaded via `React.lazy` + `Suspense`)
- **Animations & Icons:** Framer Motion 12 + Lucide React
- **Testing & CI:** Vitest 5 + React Testing Library + MSW 3 (`tests/*.test.{js,jsx}`), Node built-in `node:test` (`tests/*.test.mjs`), and GitHub Actions (`.github/workflows/ci.yml`)

---

## 📐 System Architecture

```mermaid
graph TB
    User[User Browser] --> App[App.jsx State Machine]
    App --> GitHub[GitHub REST API]
    App --> Engine[Deterministic Analysis Pipeline]

    subgraph "Frontend State Machine"
        App --> Idle[idle: Landing / Hero]
        App --> Loading[loading: 7-Step Progress]
        App --> Results[results: Dashboard]
        App --> Error[error: ErrorScreen]
    end

    subgraph "Service Layer (src/services)"
        GitHub --> API[githubApi.js: parseGitHubUrl, analyzeRepo, fetchCommitActivity]
        Engine --> Insights[repoInsights.js: buildAnalysis]
        Insights --> Scoring[scoring.js: computeScores v1.0 & detectRepoHygiene]
        Insights --> Graph[graphBuilder.js: buildGraphData & impact analysis]
    end

    subgraph "Dashboard Views (src/components)"
        Results --> Dashboard
        Dashboard --> Header[RepoHeader]
        Dashboard --> Scores[ScorePanel]
        Dashboard --> Commits[CommitActivity]
        Dashboard --> Security[SecurityPanel]
        Dashboard --> Tech[TechStack]
        Dashboard --> Arch[ArchitectureOverview]
        Dashboard --> LazyKG[Suspense -> KnowledgeGraphClassic]
        Dashboard --> Suggestions[SmartSuggestions]
    end
```

---

## 🗂️ Repository Directory Structure

```text
repomedic/
├── .github/workflows/ci.yml            # CI: lint, node core tests, vitest, production build
├── AGENTS.md                           # Non-negotiable product & engineering rules
├── docs/
│   └── EVIDENCE_LEVELS.md              # Telemetry classification (VERIFIED/STATIC/HEURISTIC/AI_HYPOTHESIS)
├── public/                             # Static images, favicons, screenshots
├── src/
│   ├── main.jsx                        # Entry point
│   ├── App.jsx                         # Root state machine ("idle" | "loading" | "results" | "error")
│   ├── App.css                         # Legacy Vite starter styles (unused in main bundle)
│   ├── index.css                       # Global design tokens, cards, badges, responsive rules, React Flow vars
│   ├── theme.js                        # JS palette constants (Charcoal, Dusty Purple, Highlighter Gold)
│   ├── data/
│   │   └── mockData.js                 # UI priority badge color helper
│   ├── services/
│   │   ├── githubApi.js                # GitHub REST client, availability tracking, GHError classification
│   │   ├── scoring.js                  # Deterministic Scoring v1.0 & shared detectRepoHygiene()
│   │   ├── repoInsights.js             # buildAnalysis() orchestrator, architecture/suggestions/tech enrichment
│   │   └── graphBuilder.js             # Structural Knowledge Graph & heuristic coupling builder
│   └── components/
│       ├── Navbar.jsx                  # Header navigation + PAT token settings modal
│       ├── HeroSection.jsx             # Landing URL input, example pills, mascot, stats
│       ├── OnboardingGuide.jsx         # 4-step walkthrough card
│       ├── LoadingScreen.jsx           # Analysis step progress indicator
│       ├── ErrorScreen.jsx             # Contextual GitHub error / rate-limit recovery UI
│       ├── Dashboard.jsx               # Dashboard shell, JSON export, Suspense Knowledge Graph loader
│       ├── RepoHeader.jsx              # Repo identity, metadata strip, Smart Summary
│       ├── ScorePanel.jsx              # RiskGauge, Health Ring, Unmeasured Diagnostics, Breakdown Drawer
│       ├── CommitActivity.jsx          # 12-week commit bar chart + HTTP 202 single manual retry
│       ├── SecurityPanel.jsx           # Explicit "Not scanned yet" CVE placeholder (Phase 1 OSV target)
│       ├── TechStack.jsx               # Language distribution cards & percentage bars
│       ├── ArchitectureOverview.jsx    # Type/pattern detection, truncated tree disclosure, strengths/concerns
│       ├── SmartSuggestions.jsx        # Filterable rule-based improvement suggestions
│       └── KnowledgeGraph/
│           ├── index.jsx               # Barrel export -> KnowledgeGraphClassic
│           ├── KnowledgeGraphClassic.jsx # Interactive React Flow canvas, search/type filters, controls
│           ├── nodeTypes.jsx           # Memoized custom React Flow node renderers
│           ├── nodeTypesMap.js         # Shared NODE_TYPES registry (kept separate for Fast Refresh)
│           └── ImpactPanel.jsx         # Selected-node slide-over heuristic coupling & dependency drawer
├── tests/
│   ├── setup.js                        # RTL/jsdom test setup & observer polyfills
│   ├── scoring.test.mjs                # Node built-in scoring v1.0 unit suite
│   ├── integration.test.mjs            # Node built-in API + analysis integration suite
│   ├── parseGitHubUrl.test.js          # Vitest URL parsing unit tests
│   ├── architectureAndScoring.test.js  # Vitest architecture & scoring parity tests
│   ├── graphBuilder.test.js            # Vitest Knowledge Graph & cycle detection tests
│   ├── githubApi.msw.test.js           # Vitest + MSW HTTP contract tests
│   └── components.test.jsx             # React Testing Library UI truth/interaction tests
├── package.json
├── vite.config.js
├── vitest.config.js
└── eslint.config.js
```

---

## 🔄 Data Flow & Availability Contract

```mermaid
sequenceDiagram
    participant User
    participant App as App.jsx
    participant API as githubApi.js
    participant Insights as repoInsights.js + scoring.js
    participant UI as Dashboard & ScorePanel

    User->>App: Submit URL / owner/repo
    App->>API: parseGitHubUrl() -> analyzeRepo(owner, repo)
    API->>API: Parallel fetch (repo, languages, contributors, commits, activity, readme) + recursive tree
    API-->>App: Raw payload + per-signal availability map & fileTreeState
    App->>Insights: buildAnalysis(rawData, { nowMs })
    Insights->>Insights: detectRepoHygiene() + computeScores() + buildGraphData()
    Insights-->>App: Analysis object (scoringVersion: "v1.0", scoreStatus, scoreDetails)
    App->>UI: Render Dashboard (lazy-load KnowledgeGraph chunk on demand)
```

---

## 🔌 Service Modules

### 1. `src/services/githubApi.js`
- **`parseGitHubUrl(url)`:** Extracts `{ owner, repo }` from `owner/repo` shorthand, HTTPS/HTTP URLs, or SSH remotes.
- **`analyzeRepo(owner, repo)`:** Fetches repository metadata, languages, contributors, latest commit, `stats/commit_activity`, README (base64 decoded), and `git/trees/HEAD?recursive=1`.
  - Records explicit availability (`available`, `missing_404`, `empty_repo`, `unavailable`) so missing API responses are never converted to genuine zeroes.
  - Distinguishes `fileTreeState`: `"complete"`, `"truncated"` (`tree.truncated === true`), and `"unavailable"`.
  - Treats `HTTP 202` on `stats/commit_activity` as `computing_202` (`unavailable`) with zero automatic retries.
- **`fetchCommitActivity(owner, repo)`:** Executes a single on-demand request triggered by the **Retry Commit Stats** button in `CommitActivity`.
- **`classifyGitHubError(status, message, rateLimit)`:** Deterministically classifies `401`, `404`, `403`/`429` primary quota exhaustion (`remaining === 0`), explicit secondary throttling messages, `forbidden`, `rate_limit_unknown`, and `5xx`.

### 2. `src/services/scoring.js` (`SCORING_VERSION = "v1.0"`)
- **Health Score (`0–100`, higher is better):** Documentation (`30`: README `22` + description `8`), Engineering Hygiene (`40`: CI/CD `15` + Tests `15` + Docs `5` + Docker `5`), Commit Velocity (`20` over a fixed 12-week window with `< 4` active weeks confidence cap), and Project Clarity (`10`: topics `6` + homepage `4`). Returns `null` (`insufficient_data`) when `availableWeight < 50`.
- **Risk Score (`0–100`, lower is safer):** Staleness (`40`), License Risk (`25` using curated SPDX allowlist), Backlog Ratio (`20`), and Structural Fragility (`15`). Labels partial scores (`status === "partial"`) with `(Partial)`.
- **`detectRepoHygiene(fileTree)`:** Shared rule engine used identically by both `scoring.js` and `repoInsights.js`, distinguishing test runner configs (`hasTestConfig`) from actual test code files (`hasTests`).
- **Explicit Unmeasured Scores:** `maintainability`, `security`, and `performance` always return `score: null` and `status: "not_measured"` in Phase 0.

### 3. `src/services/repoInsights.js`
- **`buildAnalysis(rawData, options)`:** Accepts optional finite `options.nowMs` for deterministic evaluation. Produces `scoringVersion`, `scoreStatus`, `scoreDetails`, `vulnerabilityScan: { status: "not_scanned", ... }`, `architecture`, `smartSuggestions`, `codeMetrics`, and `knowledgeGraph`.
- Note: Estimated lines and per-metric code analytics (`coverage`, `duplication`, `complexity`, `lintErrors`, `techDebt`, `avgFileLines`) remain `null` with `"not_measured"` status in Phase 0.

### 4. `src/services/graphBuilder.js`
- Builds React Flow nodes (`repoRoot`, `directory`, `file`, `language`, `pattern`, `contributor`) and edges purely from file paths, naming conventions, and directory roles (`HEURISTIC` — actual AST import parsing is planned for Phase 3).
- `Dashboard.jsx` lazy-loads `KnowledgeGraph` via `React.lazy` + `Suspense`, splitting `@xyflow/react` (~208 kB JS / ~15.4 kB CSS) out of the initial main bundle (~463 kB JS).

---

## 🎨 Styling & Palette (`src/theme.js` & `src/index.css`)

- **Charcoal** (`#141519` base, `#1C1D24` surface, `#22242D` card): dominant UI surface and backgrounds.
- **Dusty Purple** (`#8E7AA8` / `#A996C4`): secondary borders, icon tiles, badges, and subtle panel accents.
- **Highlighter Gold** (`#FFD43B` with `#141519` dark ink): high-contrast primary CTAs, active tabs/toggles, focus rings, and key indicators.
- **Semantic Status:** Success (`#52C48A`), Warning (`#F0A842`), Danger (`#E56B6F`).

---

## 🔐 Current Security Scope

- Strictly client-side execution; no untrusted repository code is executed.
- Personal Access Tokens (PATs) entered via the Navbar modal live in browser `localStorage` and are transmitted only in HTTPS requests to `api.github.com`.
- Export JSON strips `_raw` GitHub payloads before download.
- `vite-env` / `VITE_GITHUB_TOKEN` is intended strictly for local dev and must never be configured on public production deployments (token hygiene controls expand further in M0.7).

---

## 🧪 Verification Strategy

CI (`.github/workflows/ci.yml`) runs automatically on pushes and PRs to `main`:
1. `npm run lint` (`eslint .` — must exit `0`)
2. `node --test tests/scoring.test.mjs tests/integration.test.mjs` (Node core unit + integration suite)
3. `npm test` (`vitest run` — URL parsing, scoring/architecture, graph builder, MSW API contracts, and React Testing Library component checks)
4. `npm run build` (`vite build` — verifies bundle compilation and lazy-loaded chunks)

---

**Version:** Phase 0 (`M0.6` docs sync)
**Maintainer:** Naitik Gupta (`26Naitik/repomedic`)
