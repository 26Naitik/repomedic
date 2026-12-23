<div align="center">

# 🩺 RepoMedic

### Repository Insights & Client-Side Health Diagnostics Dashboard

[![MIT License](https://img.shields.io/github/license/26Naitik/repomedic?color=FFD43B&style=flat-square)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/26Naitik/repomedic?color=FFD43B&style=flat-square)](https://github.com/26Naitik/repomedic/stargazers)
[![GitHub Contributors](https://img.shields.io/github/contributors/26Naitik/repomedic?color=FFD43B&style=flat-square)](https://github.com/26Naitik/repomedic/graphs/contributors)
[![Vercel Deployment](https://img.shields.io/badge/deployed%20on-vercel-FFD43B?logo=vercel&logoColor=black&style=flat-square)](https://repomedic-ai-omega.vercel.app)
[![Live Demo](https://img.shields.io/badge/live%20demo-repomedic--ai--omega.vercel.app-1C1D24?style=flat-square&logo=vercel&logoColor=FFD43B)](https://repomedic-ai-omega.vercel.app)

**RepoMedic** is a client-side GitHub repository diagnostics dashboard. Paste any public GitHub URL or shorthand `owner/repo` to inspect verified repository metadata, deterministic v1.0 Health and Risk scores, engineering hygiene checks, commit activity trends, and an interactive structural Knowledge Graph — with explicit disclosure whenever a signal is unmeasured or unavailable.

**[→ Explore the Live Demo](https://repomedic-ai-omega.vercel.app)** · **[Architecture](ARCHITECTURE.md)** · **[Evidence Levels](docs/EVIDENCE_LEVELS.md)** · **[Agent Rules](AGENTS.md)**

</div>

---

## ❓ Why RepoMedic?

Evaluating an open-source repository shouldn't rely on guesswork or black-box scores. RepoMedic inspects real public GitHub REST API data directly in your browser and makes the scoring math transparent:

- **No Fabricated Diagnostics** — Unsupported metrics (`Maintainability`, `Security`, `Performance`, and `Dependency Vulnerabilities`) explicitly report **`Not measured yet`** or **`Not scanned yet`** instead of invented numbers or simulated CVEs.
- **Explicit Availability & Partial Scoring** — Unavailable API responses (such as GitHub `HTTP 202` commit stats computing or truncated trees) are never silently treated as `0`. Partial scores normalize over available evidence weights and display a factor-by-factor breakdown.
- **Zero Backend Setup** — Runs purely client-side in your browser using public GitHub REST endpoints.

---

## ⚡ Implemented Features (Current)

RepoMedic fetches up to 7 GitHub REST endpoints in parallel (`repo`, `languages`, `contributors`, `commits`, `stats/commit_activity`, `readme`, and recursive `git/trees`) and processes them deterministically in the browser.

### 📊 Deterministic Scoring v1.0 (`scoring.js`)
- **Overall Health Score (0–100, higher is better):** Normalized across **Documentation & Clarity** (README + description), **Engineering Hygiene** (CI/CD, actual test files, `/docs`, Docker), **12-Week Commit Velocity** (capped confidence below 4 active weeks), and **Project Clarity** (topics + homepage). Returns `null` (`insufficient_data`) when available evidence weight `< 50/100`.
- **Risk Score (0–100, higher is riskier):** Normalized across **Maintenance Staleness**, **License Risk** (SPDX check), **Open Issue Backlog Ratio**, and **Structural Fragility** (`Low < 25`, `Moderate < 55`, `High >= 55`; partial runs label risk with `(Partial)`).
- **Transparent Factor Breakdown:** Collapsible *"How this is calculated"* panel showing every factor's earned points, max points, status, and reason.
- **Explicitly Unmeasured Panels:** `Maintainability`, `Security`, `Performance`, and `Dependency Vulnerabilities` render explicit unmeasured / not-scanned states with planned milestones noted.

### 📐 Architecture & Structural Knowledge Graph
- **Architecture Pattern Detection (`analyzeArchitecture` & `detectRepoHygiene`):** Detects `Monorepo` vs `Single Package`, patterns (`Feature-based`, `Component-driven`, `Layered Monorepo`, `Flat / Minimal`), CI/CD configs, Docker, `/docs`, and actual test files separately from runner configuration files. Discloses truncated GitHub trees (`truncated` badge & banner).
- **Interactive Knowledge Graph (Lazy-Loaded `@xyflow/react`):** Visualizes repository root, expandable directories, heuristic file dependencies/coupling impact (`ImpactPanel`), languages, patterns, and contributors — code-split into its own bundle chunk via `React.lazy` + `Suspense`.

### 📈 Commit Activity & API Correctness (`githubApi.js`)
- **Commit Activity Chart:** Displays 12-week weekly commit bars when GitHub returns `HTTP 200`; handles `HTTP 202` computing responses without automatic retries and exposes a single-request manual **Retry Commit Stats** action.
- **Rate-Limit & Error Classification:** Distinguishes `404` not found, `401` invalid token, primary `403`/`429` quota exhaustion, explicit secondary rate limits, `403` forbidden, and `5xx` server errors.
- **Clean JSON Export:** Downloads the computed report as JSON while excluding raw internal API payloads (`_raw`).

---

## 🛠️ Tech Stack

| Layer | Technology |
|---|---|
| Core UI | React 19 + Vite 8 |
| Styling | Tailwind CSS 4 + custom CSS tokens (`src/theme.js`, Charcoal / Dusty Purple / Highlighter Gold) |
| Graph Visualization | `@xyflow/react` (lazy-loaded split chunk) |
| Animations & Icons | Framer Motion 12 + Lucide React |
| Diagnostics & Scoring | Client-side deterministic modules (`githubApi.js`, `scoring.js`, `repoInsights.js`, `graphBuilder.js`) |
| Testing & CI | Vitest, React Testing Library, `jsdom`, MSW, Node built-in `node:test`, GitHub Actions |

---

## 🔒 GitHub Rate Limits (Personal Access Tokens)

By default, unauthenticated GitHub REST API requests are limited to **60 requests/hour** per IP:

1. Click **API Token** in the Navbar.
2. Optionally paste a GitHub **Personal Access Token (PAT)** (0 scopes needed for public repos) from [github.com/settings/tokens](https://github.com/settings/tokens).
3. Choose **Session only** (`sessionStorage`, default — cleared when your browser tab closes) or **Remember device** (`localStorage`). The token is transmitted exclusively in the `Authorization` header directly to `api.github.com`.
4. The Navbar displays your live remaining GitHub API quota (`remaining/limit`) once API responses are received.
5. For local development only, `.env.example` supports an optional `VITE_GITHUB_TOKEN` variable. **Never set `VITE_GITHUB_TOKEN` in Vercel or any deployed client bundle**, because Vite inlines `VITE_*` variables into public JavaScript.

---

## 🚀 Quick Start

### Prerequisites
- **[Node.js](https://nodejs.org) `>=20.19.0` or `>=22.12.0`** (required by Vite 8)
- `npm`

### Setup & Verification

```bash
# 1. Clone the repository
git clone https://github.com/26Naitik/repomedic.git
cd repomedic

# 2. Install dependencies
npm install

# 3. Start local dev server (http://localhost:5173)
npm run dev

# 4. Run checks (matches GitHub Actions CI)
npm run lint
node --test tests/scoring.test.mjs tests/integration.test.mjs
npm test

# 5. Build for production (/dist)
npm run build
```

---

## 🗺️ Roadmap

- **Phase 0 — Truth, Hygiene & Safety *(In Progress — M0.1–M0.6 Complete)***
  - [x] **M0.1:** Remove fabricated CVEs, seeded metrics, and score wobble
  - [x] **M0.2:** Deterministic Scoring v1.0 (`scoring.js`) & transparent ScorePanel breakdown
  - [x] **M0.3:** GitHub API error classification, HTTP 202 manual retry, truncated tree disclosure, shared hygiene rules
  - [x] **UI/UX Redesign:** Charcoal, Dusty Purple, and Highlighter Gold theme across desktop & mobile
  - [x] **M0.4:** Fix all ESLint hook errors, remove unused `KnowledgeGraphPremium.jsx`, lazy-load `@xyflow/react`
  - [x] **M0.5:** Add Vitest + React Testing Library + MSW unit/component tests and GitHub Actions CI
  - [x] **M0.6:** Documentation truth pass (`README.md`, `ARCHITECTURE.md`, `AGENTS.md`, `docs/EVIDENCE_LEVELS.md`)
  - [x] **M0.7:** Token hygiene (`sessionStorage` option, Navbar quota remaining indicator, deployment safety docs)

- **Phase 1 — Real Signals (Client-Side)**
  - Lockfile parsing (`package-lock.json`, pinned `requirements.txt`) & real OSV.dev advisory queries (`VERIFIED`)
  - Issue/PR maintenance metrics, release cadence, and OpenSSF Scorecard integration
  - Local snapshot history in IndexedDB and Markdown report export

- **Phase 2+ — Serverless AI, AST Graph & Private Repos**
  - Server-side `/api/explain` with budget protection and Zod-validated grounded citations (`AI_HYPOTHESIS`)
  - Real import/call graph via `web-tree-sitter` (`STATIC`) & grounded *"Ask RepoMedic"* Q&A
  - GitHub App OAuth for private repositories

---

## 🤝 Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md), and [docs/EVIDENCE_LEVELS.md](docs/EVIDENCE_LEVELS.md) before submitting a pull request. All PRs must pass `npm run lint`, `node --test`, `npm test`, and `npm run build` in CI.

---

## ⚖️ License

Distributed under the [MIT License](LICENSE).
