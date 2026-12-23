import { describe, expect, it } from 'vitest';
import { computeScores, detectRepoHygiene, SCORING_VERSION } from '../src/services/scoring.js';
import {
  analyzeArchitecture,
  buildAnalysis,
  enrichTechStack,
  generateReadmeSummary,
  generateSuggestions,
} from '../src/services/repoInsights.js';

const NOW_MS = Date.UTC(2026, 11, 20);

describe('Vitest pure unit checks: scoring & architecture detection', () => {
  it('detectRepoHygiene separates actual tests from test runner configs', () => {
    const hygiene = detectRepoHygiene([
      { type: 'blob', path: 'vitest.config.js' },
      { type: 'blob', path: 'README.test.md' },
      { type: 'blob', path: 'src/index.js' },
    ]);
    expect(hygiene.hasTestConfig).toBe(true);
    expect(hygiene.hasTests).toBe(false);

    const withRealTest = detectRepoHygiene([
      { type: 'blob', path: 'tests/app.test.js' },
      { type: 'blob', path: '.github/workflows/ci.yml' },
      { type: 'blob', path: 'Dockerfile' },
      { type: 'blob', path: 'docs/guide.md' },
    ]);
    expect(withRealTest.hasTests).toBe(true);
    expect(withRealTest.hasCI).toBe(true);
    expect(withRealTest.hasDocker).toBe(true);
    expect(withRealTest.hasDocs).toBe(true);
  });

  it('analyzeArchitecture classifies monorepo, component-driven, and truncated states', () => {
    const arch = analyzeArchitecture(
      [
        { type: 'blob', path: 'packages/core/index.js' },
        { type: 'blob', path: 'src/components/Button.jsx' },
        { type: 'blob', path: '.github/workflows/ci.yml' },
      ],
      { fileTreeState: 'truncated', openIssues: 12, pushedAt: new Date(NOW_MS - 3 * 86400000).toISOString(), stars: 500 },
      NOW_MS
    );

    expect(arch.type).toBe('Monorepo');
    expect(arch.pattern).toBe('Component-driven');
    expect(arch.isMonorepo).toBe(true);
    expect(arch.isTruncated).toBe(true);
    expect(arch.fileTreeState).toBe('truncated');
    expect(arch.topDirs).toContain('packages');
    expect(arch.topDirs).toContain('src');
    expect(arch.strengths).toContain('Automated CI/CD pipeline detected');
    expect(arch.concerns.some((c) => c.includes('sampled from truncated file tree'))).toBe(true);
  });

  it('computeScores and buildAnalysis stay deterministic and keep unsupported diagnostics null', () => {
    const input = {
      repoName: 'acme/app',
      repoUrl: 'https://github.com/acme/app',
      description: 'Clean diagnostic utility for repositories.',
      stars: 1200,
      forks: 150,
      openIssues: 25,
      watchers: 1200,
      language: 'JavaScript',
      license: 'MIT',
      isFork: false,
      createdAt: '2024-01-10T00:00:00Z',
      updatedAt: '2026-12-18T00:00:00Z',
      pushedAt: '2026-12-18T00:00:00Z',
      defaultBranch: 'main',
      size: 400,
      topics: ['testing', 'ci'],
      homepage: 'https://example.com',
      ownerLogin: 'acme',
      ownerAvatar: 'https://avatars.githubusercontent.com/u/1?v=4',
      ownerType: 'Organization',
      techStack: [{ name: 'JavaScript', bytes: 10000, pct: 100 }],
      contributorList: [{ login: 'alice', contributions: 42 }],
      totalContributors: 5,
      lastCommitSha: 'abcdef1',
      weeklyActivity: Array.from({ length: 12 }, (_, idx) => ({ week: `W${idx + 1}`, commits: 4 })),
      commitActivityStatus: 'available',
      commitActivityDetail: 'available',
      fileTree: [
        { type: 'blob', path: 'src/index.js' },
        { type: 'blob', path: 'tests/index.test.js' },
        { type: 'blob', path: '.github/workflows/ci.yml' },
      ],
      fileTreeState: 'complete',
      fileTreeTruncated: false,
      readmeText: '# Acme App\n\nThis repository provides deterministic code health signals for open-source projects.',
      availability: {
        readme: 'available',
        fileTree: 'available',
        commitActivity: 'available',
        techStack: 'available',
        description: 'available',
        license: 'available',
        topics: 'available',
        homepage: 'available',
        stars: 'available',
        forks: 'available',
        openIssues: 'available',
        size: 'available',
        isFork: 'available',
        pushedAt: 'available',
      },
    };

    const scoreRun = computeScores(input, null, { nowMs: NOW_MS });
    expect(scoreRun.scoringVersion).toBe(SCORING_VERSION);
    expect(scoreRun.health.score).toBe(69);
    expect(scoreRun.risk.level).toBe('Low Risk');

    const analysisA = buildAnalysis(input, { nowMs: NOW_MS });
    const analysisB = buildAnalysis(input, { nowMs: NOW_MS });
    expect(analysisA.healthScore).toBe(analysisB.healthScore);
    expect(analysisA.riskScore).toBe(analysisB.riskScore);
    expect(analysisA.maintainabilityScore).toBeNull();
    expect(analysisA.securityScore).toBeNull();
    expect(analysisA.performanceScore).toBeNull();
    expect(analysisA.vulnerabilityScan?.status).toBe('not_scanned');
    expect(analysisA.vulnerabilities).toEqual([]);
  });

  it('enrichTechStack, generateReadmeSummary, and generateSuggestions handle missing data safely', () => {
    const stack = enrichTechStack([{ name: 'TypeScript', bytes: 500, pct: 100 }]);
    expect(stack[0]).toMatchObject({ name: 'TypeScript', category: 'Language', usage: 100 });

    const fallbackSummary = generateReadmeSummary('', { repoName: 'acme/empty', language: 'Python', stars: 0 });
    expect(fallbackSummary).toContain('No detailed README was found');

    const suggestions = generateSuggestions(
      { repoName: 'acme/empty', license: 'None', pushedAt: '2024-01-01T00:00:00Z', readmeText: '', topics: [] },
      { hasTests: false, hasCI: false, hasDocker: false, hasDocs: false },
      NOW_MS
    );
    expect(suggestions.some((s) => s.title === 'Add a test suite')).toBe(true);
    expect(suggestions.some((s) => s.title === 'Add an open-source license')).toBe(true);
  });
});
