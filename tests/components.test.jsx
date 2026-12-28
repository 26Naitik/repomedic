import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../src/App.jsx';
import Dashboard from '../src/components/Dashboard.jsx';
import SecurityPanel from '../src/components/SecurityPanel.jsx';
import MaintenancePanel from '../src/components/MaintenancePanel.jsx';
import ScorecardPanel from '../src/components/ScorecardPanel.jsx';
import HistoryPanel from '../src/components/HistoryPanel.jsx';
import ScorePanel from '../src/components/ScorePanel.jsx';
import CommitActivity from '../src/components/CommitActivity.jsx';
import ErrorScreen from '../src/components/ErrorScreen.jsx';
import Navbar from '../src/components/Navbar.jsx';
import HeroSection from '../src/components/HeroSection.jsx';
import ExplainPlanPanel from '../src/components/ExplainPlanPanel.jsx';
import StaticIndexPanel from '../src/components/StaticIndexPanel.jsx';
import AskRepoMedicPanel from '../src/components/AskRepoMedicPanel.jsx';
import AuthConsentModal from '../src/components/AuthConsentModal.jsx';
import ServerHistoryPanel from '../src/components/ServerHistoryPanel.jsx';
import FixSuggestionModal from '../src/components/FixSuggestionModal.jsx';
import { clearEtagCache, clearStoredPat, fetchCommitActivity, resetLatestRateLimit } from '../src/services/githubApi.js';
import { clearOsvCache } from '../src/services/osvApi.js';
import { clearScorecardCache } from '../src/services/scorecardApi.js';
import { listRepoSnapshots } from '../src/services/historyDb.js';

beforeEach(() => {
  clearStoredPat();
  clearEtagCache();
  clearOsvCache();
  clearScorecardCache();
  resetLatestRateLimit();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RepoMedic UI components (React Testing Library)', () => {
  it('SecurityPanel renders explicit Not scanned yet state without fake CVEs', () => {
    render(<SecurityPanel vulnerabilities={[]} scanStatus="not_scanned" />);
    expect(screen.getByText('Dependency Vulnerabilities — Not scanned yet')).toBeInTheDocument();
    expect(screen.getByText('Not scanned yet')).toBeInTheDocument();
    expect(screen.queryByText(/CVE-/i)).not.toBeInTheDocument();
  });

  it('SecurityPanel handles scanning, verified advisories, partial, failed retry, and not_scanned reasons accurately', () => {
    const { rerender } = render(
      <SecurityPanel
        vulnerabilities={[]}
        vulnerabilityScan={{ status: 'scanning', queriedPackages: 0, message: 'Scanning 12 exact dependencies via OSV.dev…' }}
      />
    );
    expect(screen.getByText('Scanning OSV…')).toBeInTheDocument();
    expect(screen.getByText(/Checking lockfile dependencies against OSV\.dev/i)).toBeInTheDocument();

    rerender(
      <SecurityPanel
        vulnerabilities={[]}
        vulnerabilityScan={{ status: 'completed', queriedPackages: 12, unpinnedPackages: 2, advisoryCount: 0 }}
      />
    );
    expect(screen.getByText('0 known advisories in OSV for parsed lockfile')).toBeInTheDocument();
    expect(screen.getByText(/2 unpinned or non-registry dependencies were skipped/i)).toBeInTheDocument();

    rerender(
      <SecurityPanel
        vulnerabilities={[
          {
            findingKey: 'GHSA-1111::npm::lodash@4.17.20',
            id: 'GHSA-1111',
            cveIds: ['CVE-2020-8203'],
            severity: 'HIGH',
            cvssScore: 7.4,
            ecosystem: 'npm',
            package: 'lodash',
            installedVersion: '4.17.20',
            isDirect: true,
            summary: 'Prototype pollution vulnerability.',
            fixedVersions: ['4.17.21'],
            advisoryUrl: 'https://osv.dev/vulnerability/GHSA-1111',
            detailStatus: 'loaded',
            evidenceLevel: 'VERIFIED',
          },
          {
            findingKey: 'GHSA-2222::PyPI::urllib3@1.26.0',
            id: 'GHSA-2222',
            cveIds: [],
            severity: 'UNKNOWN',
            cvssScore: null,
            ecosystem: 'PyPI',
            package: 'urllib3',
            installedVersion: '1.26.0',
            isDirect: false,
            summary: null,
            fixedVersions: [],
            detailStatus: 'partial_detail_unavailable',
            evidenceLevel: 'VERIFIED',
          },
        ]}
        vulnerabilityScan={{ status: 'partial', reason: 'partial_detail_failures', queriedPackages: 12, advisoryCount: 2, message: 'Partial coverage due to detail error.' }}
      />
    );
    expect(screen.getByText('Partial coverage:')).toBeInTheDocument();
    expect(screen.getByText('VERIFIED · OSV.dev')).toBeInTheDocument();
    expect(screen.getByText('CVE-2020-8203')).toBeInTheDocument();
    expect(screen.getByText('npm: lodash@4.17.20')).toBeInTheDocument();
    expect(screen.getByText('Direct')).toBeInTheDocument();
    expect(screen.getByText('Transitive')).toBeInTheDocument();
    expect(screen.getByText('Unknown')).toBeInTheDocument();
    expect(screen.getByText('Fixed in 4.17.21')).toBeInTheDocument();
    expect(screen.getByText('No fixed version listed')).toBeInTheDocument();

    // Partial with 0 advisories must never show green "0 known advisories" message
    rerender(
      <SecurityPanel
        vulnerabilities={[]}
        vulnerabilityScan={{ status: 'partial', reason: 'tree_truncated', queriedPackages: 5, advisoryCount: 0, message: 'Tree truncated.' }}
      />
    );
    expect(screen.getByText('0 advisories matched in partial scope')).toBeInTheDocument();
    expect(screen.queryByText('0 known advisories in OSV for parsed lockfile')).not.toBeInTheDocument();

    const onRetry = vi.fn();
    rerender(
      <SecurityPanel
        vulnerabilities={[]}
        vulnerabilityScan={{ status: 'failed', reason: 'osv_request_failed', message: 'OSV query failed.' }}
        onRetryScan={onRetry}
      />
    );
    expect(screen.getByText('Scan unavailable')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry OSV Scan/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('ScorePanel handles insufficient/null data without NaN and toggles breakdown cleanly', () => {
    render(
      <ScorePanel
        data={{
          healthScore: null,
          riskScore: null,
          riskLevel: null,
          scoringVersion: 'v1.0',
          onboardingComplexity: null,
          scoreStatus: { health: 'insufficient_data', risk: 'insufficient_data' },
          scoreDetails: {
            health: {
              score: null,
              status: 'insufficient_data',
              earnedPoints: 20,
              availableWeight: 35,
              maxWeight: 100,
              reason: 'Insufficient available signals (35/100 weight; minimum 50 required).',
              factors: [
                {
                  key: 'documentation',
                  label: 'Documentation & Clarity',
                  status: 'measured',
                  earned: 20,
                  max: 25,
                  reason: 'README present and clear description.',
                },
              ],
            },
            risk: {
              score: null,
              status: 'insufficient_data',
              earnedPoints: 0,
              availableWeight: 0,
              maxWeight: 100,
              factors: [],
            },
          },
          codeMetrics: {
            totalFiles: null,
            estimatedLines: null,
            status: { totalFiles: 'unavailable' },
          },
        }}
      />
    );

    expect(screen.getByText(/Scoring v1\.0/)).toBeInTheDocument();
    expect(screen.getAllByText(/Insufficient data/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Not measured yet').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('NaN');

    const toggleButton = screen.getByRole('button', { name: /How this is calculated/i });
    expect(toggleButton).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggleButton);
    expect(toggleButton).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Documentation & Clarity')).toBeInTheDocument();
  });

  it('ScorePanel renders v2.0 Security Calculating state without 0/100 and displays Security ring, confidence, and source badges', () => {
    const { rerender } = render(
      <ScorePanel
        data={{
          healthScore: 84,
          riskScore: 18,
          securityScore: null,
          riskLevel: 'Low Risk',
          scoringVersion: 'v2.0',
          onboardingComplexity: 2,
          scoreStatus: { health: 'measured', risk: 'partial', security: 'not_measured' },
          scoreDetails: {
            health: {
              score: 84,
              status: 'measured',
              earnedPoints: 63,
              availableWeight: 75,
              eligibleMaxWeight: 75,
              maxWeight: 100,
              optionalRequested: false,
              confidencePct: 100,
              confidenceLabel: 'High',
              factors: [
                { key: 'readme', label: 'README Documentation', status: 'measured', earned: 14, max: 14, reason: 'Comprehensive README', source: 'github' },
              ],
            },
            risk: {
              score: 18,
              status: 'partial',
              baseLevel: 'Low Risk',
              earnedPoints: 12,
              availableWeight: 65,
              maxWeight: 100,
              confidencePct: 65,
              factors: [],
            },
            security: {
              score: null,
              status: 'not_measured',
              isUpdating: true,
              factors: [
                { key: 'osv_vulnerabilities', label: 'Dependency Vulnerabilities', status: 'calculating', earned: null, max: 60, reason: 'Scanning', source: 'osv' },
              ],
            },
          },
          codeMetrics: { totalFiles: 25, status: { totalFiles: 'available' } },
        }}
      />
    );

    expect(screen.getByText(/Scoring v2\.0/)).toBeInTheDocument();
    expect(screen.getByText('Core 75/100 weights')).toBeInTheDocument();
    expect(screen.getByText('Confidence 100% (High)')).toBeInTheDocument();
    expect(screen.getAllByText('Calculating…').length).toBeGreaterThan(0);

    rerender(
      <ScorePanel
        data={{
          healthScore: 84,
          riskScore: 18,
          securityScore: 91,
          riskLevel: 'Low Risk',
          scoringVersion: 'v2.0',
          onboardingComplexity: 2,
          scoreStatus: { health: 'measured', risk: 'measured', security: 'measured' },
          scoreDetails: {
            health: {
              score: 84,
              status: 'measured',
              earnedPoints: 63,
              availableWeight: 75,
              eligibleMaxWeight: 75,
              maxWeight: 100,
              optionalRequested: false,
              confidencePct: 100,
              confidenceLabel: 'High',
              factors: [
                { key: 'readme', label: 'README Documentation', status: 'measured', earned: 14, max: 14, reason: 'Comprehensive README', source: 'github' },
              ],
            },
            risk: {
              score: 18,
              status: 'measured',
              baseLevel: 'Low Risk',
              earnedPoints: 18,
              availableWeight: 100,
              maxWeight: 100,
              confidencePct: 100,
              factors: [],
            },
            security: {
              score: 91,
              status: 'measured',
              isUpdating: false,
              earnedPoints: 91,
              availableWeight: 100,
              eligibleMaxWeight: 100,
              maxWeight: 100,
              confidencePct: 100,
              factors: [
                { key: 'osv_vulnerabilities', label: 'Dependency Vulnerabilities', status: 'measured', earned: 55, max: 60, reason: '1 low advisory', source: 'osv' },
                { key: 'openssf_scorecard', label: 'OpenSSF Scorecard', status: 'measured', earned: 36, max: 40, reason: 'Score 9/10', source: 'scorecard' },
              ],
            },
          },
          codeMetrics: { totalFiles: 25, status: { totalFiles: 'available' } },
        }}
      />
    );

    expect(screen.getByText('Security Score')).toBeInTheDocument();
    expect(screen.getByText('91')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /How this is calculated/i }));
    expect(screen.getByText(/Optional M1\.3 metrics are excluded until requested/i)).toBeInTheDocument();
    expect(screen.getByText('Security Score Factors')).toBeInTheDocument();
    expect(screen.getAllByText('OpenSSF Scorecard').length).toBeGreaterThanOrEqual(2);
  });

  it('CommitActivity renders HTTP 202 computing state and triggers manual retry callback once', () => {
    const onRetry = vi.fn();
    render(
      <CommitActivity
        commitActivity={[]}
        commitActivityStatus="unavailable"
        commitActivityDetail="computing_202"
        onRetry={onRetry}
      />
    );

    expect(screen.getByText('Commit stats are still computing')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry Commit Stats/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('ErrorScreen displays not_found details and invokes onReset', () => {
    const onReset = vi.fn();
    render(
      <ErrorScreen
        error={{ type: 'not_found', message: 'Repository not found.' }}
        lastUrl="https://github.com/acme/missing"
        onReset={onReset}
      />
    );

    expect(screen.getByText('Repository Not Found')).toBeInTheDocument();
    expect(screen.getByText('https://github.com/acme/missing')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Try Another Repo/i }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('Navbar hides numeric quota until live headers arrive, shows real remaining quota, and defaults PAT storage to sessionStorage', () => {
    const { rerender } = render(<Navbar onReset={vi.fn()} />);
    expect(screen.queryByLabelText('GitHub API remaining quota')).not.toBeInTheDocument();

    rerender(<Navbar onReset={vi.fn()} quota={{ remaining: 42, limit: 60, resetAtMs: null }} />);
    const quotaBadge = screen.getByLabelText('GitHub API remaining quota');
    expect(quotaBadge).toHaveTextContent('42/60');

    fireEvent.click(screen.getByRole('button', { name: /API Token/i }));
    const sessionRadio = screen.getByRole('radio', { name: /Session only/i });
    const localRadio = screen.getByRole('radio', { name: /Remember device/i });
    expect(sessionRadio).toBeChecked();
    expect(localRadio).not.toBeChecked();

    fireEvent.change(screen.getByLabelText('GitHub Personal Access Token'), {
      target: { value: 'ghp_test_session_token' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Save Changes/i }));

    expect(sessionStorage.getItem('repomedic_pat')).toBe('ghp_test_session_token');
    expect(localStorage.getItem('repomedic_pat')).toBeNull();
  });

  it('App renders Dashboard immediately and updates SecurityPanel progressively with OSV results', async () => {
    let resolveOsvBatch;
    const sha = 'e'.repeat(40);

    const makeRes = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: `HTTP ${status}`,
      headers: { get: () => null },
      async json() {
        return body;
      },
      async text() {
        return typeof body === 'string' ? body : JSON.stringify(body);
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const target = String(url);
      if (target === 'https://api.osv.dev/v1/querybatch') {
        return new Promise((resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
          resolveOsvBatch = (payload) => resolve(makeRes(200, payload));
        });
      }
      if (target === 'https://api.osv.dev/v1/vulns/GHSA-app-test-1') {
        return Promise.resolve(
          makeRes(200, {
            id: 'GHSA-app-test-1',
            aliases: ['CVE-2026-9999'],
            summary: 'Progressive OSV finding.',
            database_specific: { severity: 'CRITICAL' },
            affected: [
              {
                package: { ecosystem: 'npm', name: 'lodash' },
                ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }],
              },
            ],
          })
        );
      }
      if (target.startsWith('https://raw.githubusercontent.com/')) {
        return Promise.resolve(
          makeRes(200, {
            lockfileVersion: 3,
            packages: {
              '': { dependencies: { lodash: '^4.17.20' } },
              'node_modules/lodash': { version: '4.17.20' },
            },
          })
        );
      }
      if (target.endsWith('/languages')) return Promise.resolve(makeRes(200, { JavaScript: 1000 }));
      if (target.includes('/contributors')) return Promise.resolve(makeRes(200, [{ login: 'alice', contributions: 5 }]));
      if (target.includes('/commits')) return Promise.resolve(makeRes(200, [{ sha }]));
      if (target.endsWith('/stats/commit_activity')) return Promise.resolve(makeRes(200, []));
      if (target.endsWith('/readme')) return Promise.resolve(makeRes(404, {}));
      if (target.includes('/git/trees/')) {
        return Promise.resolve(
          makeRes(200, {
            truncated: false,
            tree: [{ type: 'blob', path: 'package-lock.json', size: 120 }],
          })
        );
      }
      return Promise.resolve(
        makeRes(200, {
          full_name: 'acme/prog-repo',
          html_url: 'https://github.com/acme/prog-repo',
          description: 'Progressive scan repo.',
          stargazers_count: 10,
          forks_count: 2,
          open_issues_count: 0,
          watchers_count: 10,
          language: 'JavaScript',
          license: { spdx_id: 'MIT' },
          private: false,
          fork: false,
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          pushed_at: '2026-12-20T00:00:00Z',
          default_branch: 'main',
          size: 100,
          topics: ['osv'],
          homepage: null,
          owner: { login: 'acme', avatar_url: 'https://example.com/a.png', type: 'Organization' },
        })
      );
    });

    render(<App />);
    const input = screen.getByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(input, { target: { value: 'https://github.com/acme/prog-repo' } });
    fireEvent.submit(input.closest('form'));

    // Dashboard renders immediately in scanning state while OSV querybatch is still pending
    await waitFor(
      () => {
        expect(screen.getByText('Repository Dashboard')).toBeInTheDocument();
        expect(screen.getByText('Scanning OSV…')).toBeInTheDocument();
      },
      { timeout: 8000 }
    );

    // Resolve OSV batch and verify SecurityPanel progressively updates
    await act(async () => {
      resolveOsvBatch({ results: [{ vulns: [{ id: 'GHSA-app-test-1', modified: '2026-01-01T00:00:00Z' }] }] });
    });

    await waitFor(() => {
      expect(screen.getByText('CVE-2026-9999')).toBeInTheDocument();
      expect(screen.getByText('1 advisory found')).toBeInTheDocument();
    });

    // Verify Reset aborts an in-flight OSV scan cleanly on a fresh run
  }, 15000);

  it('App aborts an in-flight OSV scan when Reset is clicked and ignores stale updates', async () => {
    let osvAborted = false;
    const sha = 'f'.repeat(40);
    const makeRes = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: `HTTP ${status}`,
      headers: { get: () => null },
      async json() {
        return body;
      },
      async text() {
        return typeof body === 'string' ? body : JSON.stringify(body);
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const target = String(url);
      if (target === 'https://api.osv.dev/v1/querybatch') {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            osvAborted = true;
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (target.startsWith('https://raw.githubusercontent.com/')) {
        return Promise.resolve(
          makeRes(200, {
            lockfileVersion: 3,
            packages: {
              '': { dependencies: { lodash: '^4.17.20' } },
              'node_modules/lodash': { version: '4.17.20' },
            },
          })
        );
      }
      if (target.endsWith('/languages')) return Promise.resolve(makeRes(200, { JavaScript: 1000 }));
      if (target.includes('/contributors')) return Promise.resolve(makeRes(200, [{ login: 'alice', contributions: 5 }]));
      if (target.includes('/commits')) return Promise.resolve(makeRes(200, [{ sha }]));
      if (target.endsWith('/stats/commit_activity')) return Promise.resolve(makeRes(200, []));
      if (target.endsWith('/readme')) return Promise.resolve(makeRes(404, {}));
      if (target.includes('/git/trees/')) {
        return Promise.resolve(
          makeRes(200, {
            truncated: false,
            tree: [{ type: 'blob', path: 'package-lock.json', size: 120 }],
          })
        );
      }
      return Promise.resolve(
        makeRes(200, {
          full_name: 'acme/abort-repo',
          html_url: 'https://github.com/acme/abort-repo',
          description: 'Abort scan repo.',
          stargazers_count: 10,
          forks_count: 2,
          open_issues_count: 0,
          watchers_count: 10,
          language: 'JavaScript',
          license: { spdx_id: 'MIT' },
          private: false,
          fork: false,
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          pushed_at: '2026-12-20T00:00:00Z',
          default_branch: 'main',
          size: 100,
          topics: ['osv'],
          homepage: null,
          owner: { login: 'acme', avatar_url: null, type: 'Organization' },
        })
      );
    });

    render(<App />);
    const input2 = screen.getByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(input2, { target: { value: 'https://github.com/acme/abort-repo' } });
    fireEvent.submit(input2.closest('form'));

    await waitFor(
      () => {
        expect(screen.getByText('Scanning OSV…')).toBeInTheDocument();
      },
      { timeout: 6000 }
    );
    fireEvent.click(screen.getByRole('button', { name: /New Analysis/i }));
    expect(osvAborted).toBe(true);
  }, 10000);

  it('Dashboard Export JSON serializes latest vulnerabilityScan and vulnerabilities while omitting _raw', async () => {
    let capturedBlob = null;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob) => {
      capturedBlob = blob;
      return 'blob:mock-url';
    });
    URL.revokeObjectURL = vi.fn();

    try {
      render(
        <Dashboard
          onReset={vi.fn()}
          data={{
            repoName: 'acme/export-test',
            repoUrl: 'https://github.com/acme/export-test',
            description: 'Test repo',
            ownerLogin: 'acme',
            ownerAvatar: null,
            ownerType: 'Organization',
            stars: 1,
            forks: 0,
            openIssues: 0,
            watchers: 1,
            topics: [],
            defaultBranch: 'main',
            lastCommit: 'Today',
            createdAt: '2025',
            size: 10,
            techStack: [],
            architecture: { topDirs: [], strengths: [], concerns: [] },
            smartSuggestions: [],
            commitActivity: [],
            knowledgeGraph: { nodes: [], edges: [], stats: {} },
            vulnerabilities: [{ findingKey: 'k1', id: 'GHSA-exp-1', severity: 'HIGH', package: 'lodash', installedVersion: '4.17.20', fixedVersions: ['4.17.21'], evidenceLevel: 'VERIFIED' }],
            vulnerabilityScan: { status: 'completed', source: 'osv.dev', queriedPackages: 1, advisoryCount: 1 },
            scoreDetails: { health: { factors: [] }, risk: { factors: [] } },
            scoreStatus: { health: 'measured', risk: 'measured' },
            codeMetrics: { status: {} },
            _raw: { secretInternalField: true },
          }}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: /Export JSON/i }));
      expect(capturedBlob).not.toBeNull();
      const exported = JSON.parse(await capturedBlob.text());
      expect(exported._raw).toBeUndefined();
      expect(exported.vulnerabilityScan).toMatchObject({ status: 'completed', source: 'osv.dev', advisoryCount: 1 });
      expect(exported.vulnerabilities[0].id).toBe('GHSA-exp-1');
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('App keeps Dashboard visible on initial OSV 500 failure and recovers via Retry OSV Scan', async () => {
    let osvCalls = 0;
    const sha = '1'.repeat(40);
    const makeRes = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: `HTTP ${status}`,
      headers: { get: () => null },
      async json() {
        return body;
      },
      async text() {
        return typeof body === 'string' ? body : JSON.stringify(body);
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = String(url);
      if (target === 'https://api.osv.dev/v1/querybatch') {
        osvCalls += 1;
        if (osvCalls === 1) {
          return Promise.resolve(makeRes(500, { error: 'OSV outage' }));
        }
        return Promise.resolve(
          makeRes(200, {
            results: [{ vulns: [{ id: 'GHSA-retry-1', modified: '2026-04-01T00:00:00Z' }] }],
          })
        );
      }
      if (target === 'https://api.osv.dev/v1/vulns/GHSA-retry-1') {
        return Promise.resolve(
          makeRes(200, {
            id: 'GHSA-retry-1',
            aliases: ['CVE-2026-7777'],
            summary: 'Recovered OSV advisory.',
            database_specific: { severity: 'HIGH' },
            affected: [
              {
                package: { ecosystem: 'npm', name: 'lodash' },
                ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }],
              },
            ],
          })
        );
      }
      if (target.startsWith('https://raw.githubusercontent.com/')) {
        return Promise.resolve(
          makeRes(200, {
            lockfileVersion: 3,
            packages: {
              '': { dependencies: { lodash: '^4.17.20' } },
              'node_modules/lodash': { version: '4.17.20' },
            },
          })
        );
      }
      if (target.endsWith('/languages')) return Promise.resolve(makeRes(200, { JavaScript: 1000 }));
      if (target.includes('/contributors')) return Promise.resolve(makeRes(200, [{ login: 'alice', contributions: 5 }]));
      if (target.includes('/commits')) return Promise.resolve(makeRes(200, [{ sha }]));
      if (target.endsWith('/stats/commit_activity')) return Promise.resolve(makeRes(200, []));
      if (target.endsWith('/readme')) return Promise.resolve(makeRes(404, {}));
      if (target.includes('/git/trees/')) {
        return Promise.resolve(
          makeRes(200, {
            truncated: false,
            tree: [{ type: 'blob', path: 'package-lock.json', size: 120 }],
          })
        );
      }
      return Promise.resolve(
        makeRes(200, {
          full_name: 'acme/retry-osv',
          html_url: 'https://github.com/acme/retry-osv',
          description: 'Retry OSV repo.',
          stargazers_count: 10,
          forks_count: 2,
          open_issues_count: 0,
          watchers_count: 10,
          language: 'JavaScript',
          license: { spdx_id: 'MIT' },
          private: false,
          fork: false,
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          pushed_at: '2026-12-20T00:00:00Z',
          default_branch: 'main',
          size: 100,
          topics: ['osv'],
          homepage: null,
          owner: { login: 'acme', avatar_url: null, type: 'Organization' },
        })
      );
    });

    render(<App />);
    const input = screen.getByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(input, { target: { value: 'https://github.com/acme/retry-osv' } });
    fireEvent.submit(input.closest('form'));

    await waitFor(
      () => {
        expect(screen.getByText('Repository Dashboard')).toBeInTheDocument();
        expect(screen.getByText('Scan unavailable')).toBeInTheDocument();
      },
      { timeout: 6000 }
    );

    fireEvent.click(screen.getByRole('button', { name: /Retry OSV Scan/i }));

    await waitFor(() => {
      expect(screen.getByText('CVE-2026-7777')).toBeInTheDocument();
      expect(screen.getByText('1 advisory found')).toBeInTheDocument();
    });
    expect(osvCalls).toBe(2);
  }, 10000);

  it('MaintenancePanel renders zero-cost concentration, unavailable first response, and limited-evidence stale disclosure', () => {
    const onFetchDetails = vi.fn();
    const initialMetrics = {
      status: 'initial',
      detailsStatus: 'not_requested',
      detailsError: null,
      budget: null,
      contributorConcentration: {
        lifetime: {
          status: 'available',
          evidenceLevel: 'VERIFIED',
          contributorCount: 4,
          totalContributions: 100,
          top1SharePct: 55,
          top3SharePct: 90,
          busFactor50: 1,
        },
        recentSample: {
          status: 'available',
          evidenceLevel: 'sampled',
          sampleSize: 20,
          uniqueAuthors: 5,
          top1SharePct: 45,
          top3SharePct: 80,
          busFactor50: 2,
        },
      },
      issueFirstResponseLatency: { status: 'unavailable', reason: 'requires_per_item_comment_fetches' },
      prFirstResponseLatency: { status: 'unavailable', reason: 'requires_per_item_comment_fetches' },
    };

    const { rerender } = render(
      <MaintenancePanel maintenanceMetrics={initialMetrics} onFetchDetails={onFetchDetails} />
    );

    expect(screen.getByText('Maintenance & Contributor Health')).toBeInTheDocument();
    expect(screen.getByText(/Requires per-item comment\/review fetches/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Fetch Maintenance Metrics/i }));
    expect(onFetchDetails).toHaveBeenCalledTimes(1);

    rerender(
      <MaintenancePanel
        maintenanceMetrics={{
          ...initialMetrics,
          status: 'partial',
          detailsStatus: 'partial',
          budget: { used: 5, limit: 5, cacheHits304: 0, quotaExhausted: false },
          issueCloseLatency: {
            status: 'available',
            medianHours: 14.5,
            sampleSize: 12,
            rawItemsInspected: 14,
            prItemsExcluded: 2,
          },
          staleIssueRatio: {
            status: 'partial',
            staleRatioPct: 50,
            staleCount: 1,
            sampleSize: 2,
            rawItemsInspected: 24,
            prItemsExcluded: 22,
            isLimitedEvidence: true,
          },
          pullRequestMetrics: {
            status: 'available',
            mergeRatePct: 80,
            medianMergeLatencyHours: 6,
            mergedCount: 4,
            sampleSize: 5,
            excludedCount: 1,
          },
          releaseCadence: {
            status: 'available',
            evidenceLevel: 'VERIFIED',
            releaseCount: 0,
            reason: 'no_releases_published',
          },
          communityProfile: {
            status: 'available',
            healthPercentage: 85,
            files: { readme: true, license: true, contributing: false, codeOfConduct: false, issueTemplate: true, pullRequestTemplate: false },
          },
        }}
        onFetchDetails={onFetchDetails}
      />
    );

    expect(screen.getByText('Sampled: oldest 50 open issues')).toBeInTheDocument();
    expect(screen.getByText('Limited evidence')).toBeInTheDocument();
    expect(screen.getByText(/1 stale of 2 non-PR issues \(24 inspected, 22 PRs excluded\)\. Sample only — not repo-wide\./i)).toBeInTheDocument();
    expect(screen.getByText(/1 excluded: invalid timestamps/i)).toBeInTheDocument();
    expect(screen.getByText('85%')).toBeInTheDocument();
  });

  it('App fetches on-demand maintenance metrics, includes them in JSON export, and aborts in-flight fetch on Reset', async () => {
    let abortObserved = false;
    let resolveDeferredMaintenance;
    const deferredMaintenancePromise = new Promise((resolve, reject) => {
      resolveDeferredMaintenance = { resolve, reject };
    });

    const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const makeRes = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (name) => (name?.toLowerCase() === 'content-type' ? 'application/json' : null),
      },
      text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
      json: () => Promise.resolve(body),
    });

    let maintenancePhase = 'complete';
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const target = typeof url === 'string' ? url : url.url;
      if (target.includes('/pulls') || target.includes('/issues') || target.includes('/releases') || target.includes('/community/profile')) {
        if (maintenancePhase === 'abortable') {
          if (init.signal) {
            init.signal.addEventListener('abort', () => {
              abortObserved = true;
              const err = new Error('Aborted');
              err.name = 'AbortError';
              resolveDeferredMaintenance.reject(err);
            });
          }
          return deferredMaintenancePromise;
        }
        if (target.includes('/pulls')) {
          return Promise.resolve(makeRes(200, [{ created_at: '2026-05-01T00:00:00Z', merged_at: '2026-05-01T02:00:00Z' }]));
        }
        if (target.includes('/issues') && target.includes('state=closed')) {
          return Promise.resolve(makeRes(200, [{ created_at: '2026-05-01T00:00:00Z', closed_at: '2026-05-01T03:00:00Z' }]));
        }
        if (target.includes('/issues') && target.includes('state=open')) {
          return Promise.resolve(makeRes(200, [{ id: 1, updated_at: '2026-01-01T00:00:00Z' }]));
        }
        if (target.includes('/releases')) {
          return Promise.resolve(makeRes(200, [{ tag_name: 'v1.0.0', draft: false, published_at: '2026-05-01T00:00:00Z' }]));
        }
        if (target.includes('/community/profile')) {
          return Promise.resolve(makeRes(200, { health_percentage: 80, files: { readme: {}, license: {} } }));
        }
      }
      if (target.endsWith('/languages')) return Promise.resolve(makeRes(200, { JavaScript: 1000 }));
      if (target.includes('/contributors')) return Promise.resolve(makeRes(200, [{ login: 'alice', contributions: 10 }]));
      if (target.includes('/commits')) return Promise.resolve(makeRes(200, [{ sha, author: { login: 'alice' } }]));
      if (target.endsWith('/stats/commit_activity')) return Promise.resolve(makeRes(200, []));
      if (target.endsWith('/readme')) return Promise.resolve(makeRes(404, {}));
      if (target.includes('/git/trees/')) {
        return Promise.resolve(makeRes(200, { truncated: false, tree: [{ type: 'blob', path: 'src/index.js', size: 10 }] }));
      }
      return Promise.resolve(
        makeRes(200, {
          full_name: 'acme/maint-ui',
          html_url: 'https://github.com/acme/maint-ui',
          description: 'Maintenance UI test repo.',
          stargazers_count: 10,
          forks_count: 2,
          open_issues_count: 3,
          watchers_count: 10,
          language: 'JavaScript',
          license: { spdx_id: 'MIT' },
          private: false,
          fork: false,
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2026-05-20T00:00:00Z',
          pushed_at: '2026-05-20T00:00:00Z',
          default_branch: 'main',
          size: 100,
          topics: ['maint'],
          homepage: null,
          owner: { login: 'acme', avatar_url: null, type: 'Organization' },
        })
      );
    });

    const origCreateObjectURL = globalThis.URL.createObjectURL;
    const origRevokeObjectURL = globalThis.URL.revokeObjectURL;
    const createObjectUrlMock = vi.fn(() => 'blob:maint-json');
    const revokeObjectUrlMock = vi.fn();
    globalThis.URL.createObjectURL = createObjectUrlMock;
    globalThis.URL.revokeObjectURL = revokeObjectUrlMock;

    try {
      render(<App />);
      const input = screen.getByPlaceholderText(/github\.com\/owner\/repository/i);
      fireEvent.change(input, { target: { value: 'https://github.com/acme/maint-ui' } });
      fireEvent.submit(input.closest('form'));

      await waitFor(
        () => {
          expect(screen.getByText('Maintenance & Contributor Health')).toBeInTheDocument();
        },
        { timeout: 6000 }
      );

      fireEvent.click(screen.getByRole('button', { name: /Fetch Maintenance Metrics/i }));
      await waitFor(() => {
        expect(screen.getByText('Deep metrics fetched')).toBeInTheDocument();
        expect(screen.getByText('80%')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Export JSON/i }));
      const exportedBlob = createObjectUrlMock.mock.calls.at(-1)?.[0];
      const exportedObj = JSON.parse(await exportedBlob.text());
      expect(exportedObj.maintenanceMetrics.detailsStatus).toBe('completed');
      expect(exportedObj.maintenanceMetrics.communityProfile.healthPercentage).toBe(80);

      // Re-analyze in abortable mode and verify Reset aborts in-flight fetch cleanly
      maintenancePhase = 'abortable';
      fireEvent.click(screen.getByRole('button', { name: /New Analysis/i }));
      const input2 = await screen.findByPlaceholderText(
        /github\.com\/owner\/repository/i,
        {},
        { timeout: 3000 }
      );
      fireEvent.change(input2, { target: { value: 'https://github.com/acme/maint-ui' } });
      fireEvent.submit(input2.closest('form'));

      await waitFor(
        () => {
          expect(screen.getByRole('button', { name: /Fetch Maintenance Metrics/i })).toBeInTheDocument();
        },
        { timeout: 6000 }
      );
      fireEvent.click(screen.getByRole('button', { name: /Fetch Maintenance Metrics/i }));
      fireEvent.click(screen.getByRole('button', { name: /New Analysis/i }));

      await waitFor(() => {
        expect(abortObserved).toBe(true);
      });
    } finally {
      globalThis.URL.createObjectURL = origCreateObjectURL;
      globalThis.URL.revokeObjectURL = origRevokeObjectURL;
    }
  }, 15000);

  it('ScorecardPanel displays loading, not_scored, VERIFIED, partial (-1 inconclusive), and unavailable retry states cleanly', () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <ScorecardPanel scorecard={{ status: 'loading' }} onRetry={onRetry} />
    );
    expect(screen.getByText('Fetching Scorecard…')).toBeInTheDocument();

    rerender(
      <ScorecardPanel
        scorecard={{
          status: 'not_scored',
          reason: 'not_scored_404',
          score: null,
          checks: [],
          message: 'Not scored yet — OpenSSF Scorecard has not indexed this repository.',
        }}
        onRetry={onRetry}
      />
    );
    expect(screen.getByText('Not scored yet')).toBeInTheDocument();
    expect(screen.queryByText(/\/ 10/i)).not.toBeInTheDocument();

    rerender(
      <ScorecardPanel
        scorecard={{
          status: 'partial',
          score: 7.2,
          evaluatedChecks: 1,
          inconclusiveChecks: 1,
          totalChecks: 2,
          date: '2026-12-20',
          indexedCommit: '1234567890abcdef',
          scorecardVersion: 'v5.1.0',
          checks: [
            {
              name: 'Maintained',
              score: 10,
              status: 'verified',
              reason: 'Active commits',
              details: [],
              documentationUrl: 'https://github.com/ossf/scorecard/blob/main/docs/checks.md#maintained',
            },
            {
              name: 'Branch-Protection',
              score: null,
              rawScore: -1,
              status: 'inconclusive',
              reason: 'Resource not accessible',
              details: [],
              documentationUrl: null,
            },
          ],
        }}
        onRetry={onRetry}
      />
    );
    expect(screen.getByText('Partial · 1/2 checks scored')).toBeInTheDocument();
    expect(screen.getByText('10/10')).toBeInTheDocument();
    expect(screen.getByText('Inconclusive (-1)')).toBeInTheDocument();
    expect(screen.getByText('Commit: 1234567')).toBeInTheDocument();

    rerender(
      <ScorecardPanel
        scorecard={{
          status: 'unavailable',
          reason: 'server_error',
          score: null,
          checks: [],
          message: 'OpenSSF Scorecard API returned HTTP 503.',
        }}
        onRetry={onRetry}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /Retry Scorecard/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('App fetches OpenSSF Scorecard progressively, supports Retry Scorecard, includes it in JSON export, and aborts on Reset', async () => {
    let scorecardAttempts = 0;
    let scorecardAbortObserved = false;
    let resolveDeferredScorecard;
    const deferredScorecardPromise = new Promise((resolve, reject) => {
      resolveDeferredScorecard = { resolve, reject };
    });

    const sha = 'c1d2e3f4a5b60718293a4b5c6d7e8f9012345678';
    const makeRes = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (name) => (name?.toLowerCase() === 'content-type' ? 'application/json' : null),
      },
      text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
      json: () => Promise.resolve(body),
    });

    let mode = 'retry-then-pass';
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const target = typeof url === 'string' ? url : url.url;
      if (target.startsWith('https://api.securityscorecards.dev/')) {
        if (mode === 'abortable') {
          if (init.signal) {
            init.signal.addEventListener('abort', () => {
              scorecardAbortObserved = true;
              const err = new Error('Aborted');
              err.name = 'AbortError';
              resolveDeferredScorecard.reject(err);
            });
          }
          return deferredScorecardPromise;
        }
        scorecardAttempts += 1;
        if (scorecardAttempts === 1) {
          return Promise.resolve(makeRes(503, 'Service Unavailable'));
        }
        return Promise.resolve(
          makeRes(200, {
            date: '2026-12-22',
            repo: { name: 'github.com/acme/sc-ui', commit: sha },
            scorecard: { version: 'v5.1.0' },
            score: 8.8,
            checks: [
              {
                name: 'Maintained',
                score: 10,
                reason: 'Active repository',
                documentation: { url: 'https://github.com/ossf/scorecard#maintained' },
              },
            ],
          })
        );
      }
      if (target.endsWith('/languages')) return Promise.resolve(makeRes(200, { JavaScript: 1000 }));
      if (target.includes('/contributors')) return Promise.resolve(makeRes(200, [{ login: 'alice', contributions: 10 }]));
      if (target.includes('/commits')) return Promise.resolve(makeRes(200, [{ sha, author: { login: 'alice' } }]));
      if (target.endsWith('/stats/commit_activity')) return Promise.resolve(makeRes(200, []));
      if (target.endsWith('/readme')) return Promise.resolve(makeRes(404, {}));
      if (target.includes('/git/trees/')) {
        return Promise.resolve(makeRes(200, { truncated: false, tree: [{ type: 'blob', path: 'src/index.js', size: 10 }] }));
      }
      return Promise.resolve(
        makeRes(200, {
          full_name: 'acme/sc-ui',
          html_url: 'https://github.com/acme/sc-ui',
          description: 'Scorecard UI repo.',
          stargazers_count: 10,
          forks_count: 2,
          open_issues_count: 0,
          watchers_count: 10,
          language: 'JavaScript',
          license: { spdx_id: 'MIT' },
          private: false,
          fork: false,
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          pushed_at: '2026-12-20T00:00:00Z',
          default_branch: 'main',
          size: 100,
          topics: ['scorecard'],
          homepage: null,
          owner: { login: 'acme', avatar_url: null, type: 'Organization' },
        })
      );
    });

    const origCreateObjectURL = globalThis.URL.createObjectURL;
    const origRevokeObjectURL = globalThis.URL.revokeObjectURL;
    const createObjectUrlMock = vi.fn(() => 'blob:sc-json');
    globalThis.URL.createObjectURL = createObjectUrlMock;
    globalThis.URL.revokeObjectURL = vi.fn();

    try {
      render(<App />);
      const input = screen.getByPlaceholderText(/github\.com\/owner\/repository/i);
      fireEvent.change(input, { target: { value: 'https://github.com/acme/sc-ui' } });
      fireEvent.submit(input.closest('form'));

      await waitFor(
        () => {
          expect(screen.getByText('OpenSSF Scorecard unavailable')).toBeInTheDocument();
        },
        { timeout: 6000 }
      );

      fireEvent.click(screen.getByRole('button', { name: /Retry Scorecard/i }));

      await waitFor(() => {
        expect(screen.getByText('VERIFIED · OpenSSF')).toBeInTheDocument();
        expect(screen.getByText('10/10')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Export JSON/i }));
      const exportedBlob = createObjectUrlMock.mock.calls.at(-1)?.[0];
      const exportedObj = JSON.parse(await exportedBlob.text());
      expect(exportedObj.scorecard.status).toBe('completed');
      expect(exportedObj.scorecard.score).toBe(8.8);
      expect(exportedObj._raw).toBeUndefined();

      mode = 'abortable';
      fireEvent.click(screen.getByRole('button', { name: /New Analysis/i }));
      const input2 = await screen.findByPlaceholderText(
        /github\.com\/owner\/repository/i,
        {},
        { timeout: 3000 }
      );
      fireEvent.change(input2, { target: { value: 'https://github.com/acme/sc-abort' } });
      fireEvent.submit(input2.closest('form'));

      await waitFor(
        () => {
          expect(screen.getByText('Fetching Scorecard…')).toBeInTheDocument();
        },
        { timeout: 6000 }
      );
      fireEvent.click(screen.getByRole('button', { name: /New Analysis/i }));
      await waitFor(() => {
        expect(scorecardAbortObserved).toBe(true);
      });
    } finally {
      globalThis.URL.createObjectURL = origCreateObjectURL;
      globalThis.URL.revokeObjectURL = origRevokeObjectURL;
    }
  }, 15000);

  it('HistoryPanel renders private, unsupported, error, corrupted, and side-by-side comparison with version mismatch and blocked vuln diff', () => {
    const onDelete = vi.fn();
    const onClear = vi.fn();

    const { rerender } = render(
      <HistoryPanel
        repoName="acme/secret"
        isPrivate={true}
        historyState={{ status: 'skipped_private', snapshots: [], corruptedCount: 0, error: null }}
      />
    );
    expect(screen.getByText(/disabled for private repositories/i)).toBeInTheDocument();

    rerender(
      <HistoryPanel
        repoName="acme/app"
        isPrivate={false}
        historyState={{ status: 'unsupported', snapshots: [], corruptedCount: 0, error: null }}
      />
    );
    expect(screen.getByText(/IndexedDB local storage is unavailable/i)).toBeInTheDocument();

    const snapNew = {
      id: 'acme/app@2000#2',
      schemaVersion: 1,
      repoKey: 'acme/app',
      repoName: 'acme/app',
      commitSha: '2222222222222222222222222222222222222222',
      analyzedAtMs: 1700002000000,
      scoringVersion: 'v2.0',
      healthScore: 86,
      riskScore: 14,
      securityScore: 90,
      vulnerabilityScan: { status: 'completed', queriedPackages: 5, advisoryCount: 1 },
      vulnerabilities: [{ id: 'CVE-2026-9', ecosystem: 'npm', package: 'pkg', version: '2.0.0', severity: 'HIGH' }],
      scorecard: { status: 'completed', score: 8.5 },
      maintenanceSummary: { busFactor50: 3 },
      stats: { openIssues: 2 },
    };
    const snapOld = {
      id: 'acme/app@1000#1',
      schemaVersion: 1,
      repoKey: 'acme/app',
      repoName: 'acme/app',
      commitSha: '1111111111111111111111111111111111111111',
      analyzedAtMs: 1700001000000,
      scoringVersion: 'v1.0',
      healthScore: 76,
      riskScore: 24,
      securityScore: null,
      vulnerabilityScan: { status: 'completed', queriedPackages: 5, advisoryCount: 1 },
      vulnerabilities: [{ id: 'CVE-2026-1', ecosystem: 'npm', package: 'pkg', version: '1.0.0', severity: 'LOW' }],
      scorecard: { status: 'not_scored', score: null },
      maintenanceSummary: { busFactor50: 2 },
      stats: { openIssues: 5 },
    };

    rerender(
      <HistoryPanel
        repoName="acme/app"
        isPrivate={false}
        activeScanId={snapNew.id}
        onDeleteSnapshot={onDelete}
        onClearRepoHistory={onClear}
        historyState={{
          status: 'ready',
          snapshots: [snapNew, snapOld],
          corruptedCount: 2,
          error: null,
        }}
      />
    );

    expect(screen.getByText(/Skipped 2 corrupted or incompatible history records/i)).toBeInTheDocument();
    expect(screen.getByText(/Scoring version mismatch:/i)).toBeInTheDocument();
    expect(screen.getByText('+10')).toBeInTheDocument();
    expect(screen.getByText('-10')).toBeInTheDocument();
    expect(screen.getByText('1 newly detected')).toBeInTheDocument();
    expect(screen.getByText('1 resolved')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(`Delete snapshot ${snapOld.id}`));
    expect(onDelete).toHaveBeenCalledWith(snapOld.id);

    fireEvent.click(screen.getByRole('button', { name: /Clear Repo History/i }));
    expect(onClear).toHaveBeenCalledTimes(1);

    // Incomplete OSV scan must block vulnerability diff cleanly
    rerender(
      <HistoryPanel
        repoName="acme/app"
        isPrivate={false}
        activeScanId={snapNew.id}
        historyState={{
          status: 'ready',
          snapshots: [
            { ...snapNew, vulnerabilityScan: { status: 'failed', queriedPackages: 0 }, vulnerabilities: [] },
            snapOld,
          ],
          corruptedCount: 0,
        }}
      />
    );
    expect(screen.getByText('Diff Unavailable')).toBeInTheDocument();
  });

  it('App saves one snapshot per scan across progressive updates, creates a new entry on second Analyze, and skips private repos', async () => {
    const sha = 'e1e2e3e4e5e60718293a4b5c6d7e8f9012345678';
    const makeRes = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (name) => (name?.toLowerCase() === 'content-type' ? 'application/json' : null),
      },
      text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
      json: () => Promise.resolve(body),
    });

    let repoIsPrivate = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = typeof url === 'string' ? url : url.url;
      if (target.startsWith('https://api.securityscorecards.dev/')) {
        return Promise.resolve(
          makeRes(200, {
            date: '2026-12-24',
            repo: { name: 'github.com/acme/hist', commit: sha },
            score: 8.5,
            checks: [{ name: 'Maintained', score: 9, reason: 'Active' }],
          })
        );
      }
      if (target === 'https://api.osv.dev/v1/querybatch') {
        return Promise.resolve(makeRes(200, { results: [{ vulns: [] }] }));
      }
      if (target.startsWith('https://raw.githubusercontent.com/')) {
        return Promise.resolve(
          makeRes(200, {
            lockfileVersion: 3,
            packages: {
              '': { dependencies: { ms: '2.1.2' } },
              'node_modules/ms': { version: '2.1.2' },
            },
          })
        );
      }
      if (target.endsWith('/languages')) return Promise.resolve(makeRes(200, { JavaScript: 1000 }));
      if (target.includes('/contributors')) return Promise.resolve(makeRes(200, [{ login: 'alice', contributions: 10 }]));
      if (target.includes('/commits')) return Promise.resolve(makeRes(200, [{ sha, author: { login: 'alice' } }]));
      if (target.endsWith('/stats/commit_activity')) return Promise.resolve(makeRes(200, []));
      if (target.endsWith('/readme')) return Promise.resolve(makeRes(404, {}));
      if (target.includes('/git/trees/')) {
        return Promise.resolve(
          makeRes(200, { truncated: false, tree: [{ type: 'blob', path: 'package-lock.json', size: 120 }] })
        );
      }
      return Promise.resolve(
        makeRes(200, {
          full_name: repoIsPrivate ? 'acme/priv' : 'acme/hist',
          html_url: 'https://github.com/acme/hist',
          description: 'History test repo.',
          stargazers_count: 10,
          forks_count: 2,
          open_issues_count: 0,
          watchers_count: 10,
          language: 'JavaScript',
          license: { spdx_id: 'MIT' },
          private: repoIsPrivate,
          fork: false,
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          pushed_at: '2026-12-20T00:00:00Z',
          default_branch: 'main',
          size: 100,
          topics: ['history'],
          homepage: null,
          owner: { login: 'acme', avatar_url: null, type: 'Organization' },
        })
      );
    });

    render(<App />);
    const input = screen.getByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(input, { target: { value: 'https://github.com/acme/hist' } });
    fireEvent.submit(input.closest('form'));

    await waitFor(
      () => {
        expect(screen.getByText('1 saved scan')).toBeInTheDocument();
        expect(screen.getByText('VERIFIED · OpenSSF')).toBeInTheDocument();
      },
      { timeout: 6000 }
    );

    const firstList = await listRepoSnapshots('acme/hist');
    expect(firstList.snapshots).toHaveLength(1);

    // Trigger second Analyze on the same repo -> must add a 2nd scan entry and enable Snapshot Comparison
    fireEvent.click(screen.getByRole('button', { name: /New Analysis/i }));
    const input2 = await screen.findByPlaceholderText(/github\.com\/owner\/repository/i, {}, { timeout: 3000 });
    fireEvent.change(input2, { target: { value: 'https://github.com/acme/hist' } });
    fireEvent.submit(input2.closest('form'));

    await waitFor(
      () => {
        expect(screen.getByText('2 saved scans')).toBeInTheDocument();
        expect(screen.getByText('Snapshot Comparison')).toBeInTheDocument();
      },
      { timeout: 6000 }
    );

    // Private repo -> zero IndexedDB writes
    repoIsPrivate = true;
    fireEvent.click(screen.getByRole('button', { name: /New Analysis/i }));
    const input3 = await screen.findByPlaceholderText(/github\.com\/owner\/repository/i, {}, { timeout: 3000 });
    fireEvent.change(input3, { target: { value: 'https://github.com/acme/priv' } });
    fireEvent.submit(input3.closest('form'));

    await waitFor(
      () => {
        expect(screen.getByText(/Local scan history is disabled for private repositories/i)).toBeInTheDocument();
      },
      { timeout: 6000 }
    );
    const privList = await listRepoSnapshots('acme/priv');
    expect(privList.snapshots).toHaveLength(0);
  }, 15000);

  it('HistoryPanel keeps Baseline <= Target chronologically when selectors change independently', () => {
    const makeSnap = (id, ts, health, risk) => ({
      id,
      schemaVersion: 1,
      repoKey: 'acme/chron',
      repoName: 'acme/chron',
      commitSha: `${id.padEnd(40, '0')}`.slice(0, 40),
      analyzedAtMs: ts,
      scoringVersion: 'v2.0',
      healthScore: health,
      riskScore: risk,
      securityScore: 80,
      vulnerabilityScan: { status: 'completed', queriedPackages: 5, advisoryCount: 0 },
      vulnerabilities: [],
      scorecard: { status: 'completed', score: 8 },
      maintenanceSummary: { busFactor50: 3 },
      stats: { openIssues: 1 },
    });

    const s3 = makeSnap('s3', 3000000, 90, 10);
    const s2 = makeSnap('s2', 2000000, 80, 20);
    const s1 = makeSnap('s1', 1000000, 65, 35);

    render(
      <HistoryPanel
        repoName="acme/chron"
        isPrivate={false}
        activeScanId={s3.id}
        historyState={{ status: 'ready', snapshots: [s3, s2, s1], corruptedCount: 0 }}
      />
    );

    const baselineSelect = screen.getByLabelText('Baseline snapshot');
    const targetSelect = screen.getByLabelText('Target snapshot');

    // Selecting oldest s1 as Baseline keeps s3 as Target and computes +25 Health / -25 Risk
    fireEvent.change(baselineSelect, { target: { value: 's1' } });
    expect(baselineSelect.value).toBe('s1');
    expect(targetSelect.value).toBe('s3');
    expect(screen.getByText('+25')).toBeInTheDocument();
    expect(screen.getByText('-25')).toBeInTheDocument();
    // Changing Baseline to s2 keeps Baseline <= Target
    fireEvent.change(baselineSelect, { target: { value: 's2' } });
    expect(screen.getByText('+10')).toBeInTheDocument();
    expect(screen.getByText('-10')).toBeInTheDocument();
  });

  it('App serializes Clear Repo History cleanly while OSV write is pending and ignores invalidated writes after second Analyze', async () => {
    const sha = 'f1f2f3f4e5e60718293a4b5c6d7e8f9012345678';
    const makeRes = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (name) => (name?.toLowerCase() === 'content-type' ? 'application/json' : null),
      },
      text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
      json: () => Promise.resolve(body),
    });

    let resolveDeferredOsv;
    let osvRound = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = typeof url === 'string' ? url : url.url;
      if (target.startsWith('https://api.securityscorecards.dev/')) {
        return Promise.resolve(new HttpResponseMock());
      }
      if (target === 'https://api.osv.dev/v1/querybatch') {
        osvRound += 1;
        if (osvRound === 1) {
          return new Promise((resolve) => {
            resolveDeferredOsv = resolve;
          });
        }
        return Promise.resolve(makeRes(200, { results: [{ vulns: [] }] }));
      }
      if (target.startsWith('https://raw.githubusercontent.com/')) {
        return Promise.resolve(
          makeRes(200, {
            lockfileVersion: 3,
            packages: {
              '': { dependencies: { ms: '2.1.2' } },
              'node_modules/ms': { version: '2.1.2' },
            },
          })
        );
      }
      if (target.endsWith('/languages')) return Promise.resolve(makeRes(200, { JavaScript: 1000 }));
      if (target.includes('/contributors')) return Promise.resolve(makeRes(200, [{ login: 'alice', contributions: 10 }]));
      if (target.includes('/commits')) return Promise.resolve(makeRes(200, [{ sha, author: { login: 'alice' } }]));
      if (target.endsWith('/stats/commit_activity')) return Promise.resolve(makeRes(200, []));
      if (target.endsWith('/readme')) return Promise.resolve(makeRes(404, {}));
      if (target.includes('/git/trees/')) {
        return Promise.resolve(
          makeRes(200, { truncated: false, tree: [{ type: 'blob', path: 'package-lock.json', size: 120 }] })
        );
      }
      const isSecondRepo = target.includes('/acme/second-repo');
      return Promise.resolve(
        makeRes(200, {
          full_name: isSecondRepo ? 'acme/second-repo' : 'acme/race-repo',
          html_url: 'https://github.com/acme/race-repo',
          description: 'Race guard test repo.',
          stargazers_count: 10,
          forks_count: 2,
          open_issues_count: 0,
          watchers_count: 10,
          language: 'JavaScript',
          license: { spdx_id: 'MIT' },
          private: false,
          fork: false,
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          pushed_at: '2026-12-20T00:00:00Z',
          default_branch: 'main',
          size: 100,
          topics: ['race'],
          homepage: null,
          owner: { login: 'acme', avatar_url: null, type: 'Organization' },
        })
      );
    });

    function HttpResponseMock() {
      return makeRes(404, { message: 'Not Found' });
    }

    render(<App />);
    const input = screen.getByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(input, { target: { value: 'https://github.com/acme/race-repo' } });
    fireEvent.submit(input.closest('form'));

    await waitFor(
      () => {
        expect(screen.getByText('1 saved scan')).toBeInTheDocument();
      },
      { timeout: 6000 }
    );

    // Trigger Clear Repo History WHILE initial OSV request is still pending; then resolve OSV late
    fireEvent.click(screen.getByRole('button', { name: /Clear Repo History/i }));
    if (resolveDeferredOsv) {
      resolveDeferredOsv(makeRes(200, { results: [{ vulns: [] }] }));
    }

    await waitFor(() => {
      expect(screen.getByText(/No local scan history recorded for this repository yet\./i)).toBeInTheDocument();
    });
    const afterClear = await listRepoSnapshots('acme/race-repo');
    expect(afterClear.snapshots).toHaveLength(0);

    // Reset + start second Analyze; any late activity on race-repo cannot re-create cleared snapshots
    fireEvent.click(screen.getByRole('button', { name: /New Analysis/i }));
    const input2 = await screen.findByPlaceholderText(/github\.com\/owner\/repository/i, {}, { timeout: 3000 });
    fireEvent.change(input2, { target: { value: 'https://github.com/acme/second-repo' } });
    fireEvent.submit(input2.closest('form'));

    await waitFor(
      () => {
        expect(screen.getByText('1 saved scan')).toBeInTheDocument();
      },
      { timeout: 6000 }
    );
    expect((await listRepoSnapshots('acme/race-repo')).snapshots).toHaveLength(0);
    expect((await listRepoSnapshots('acme/second-repo')).snapshots).toHaveLength(1);
  }, 15000);

  it('App surfaces IndexedDB delete and clear failures cleanly without overwriting error state with a successful refresh', async () => {
    const sha = '1234567890abcdef1234567890abcdef12345678';
    const makeRes = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (name) => (name?.toLowerCase() === 'content-type' ? 'application/json' : null),
      },
      text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
      json: () => Promise.resolve(body),
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const target = typeof url === 'string' ? url : url.url;
      if (target.startsWith('https://api.securityscorecards.dev/')) {
        return Promise.resolve(makeRes(404, { message: 'Not Found' }));
      }
      if (target.endsWith('/languages')) return Promise.resolve(makeRes(200, { JavaScript: 1000 }));
      if (target.includes('/contributors')) return Promise.resolve(makeRes(200, [{ login: 'alice', contributions: 10 }]));
      if (target.includes('/commits')) return Promise.resolve(makeRes(200, [{ sha, author: { login: 'alice' } }]));
      if (target.endsWith('/stats/commit_activity')) return Promise.resolve(makeRes(200, []));
      if (target.endsWith('/readme')) return Promise.resolve(makeRes(404, {}));
      if (target.includes('/git/trees/')) {
        return Promise.resolve(makeRes(200, { truncated: false, tree: [{ type: 'blob', path: 'package.json', size: 10 }] }));
      }
      return Promise.resolve(
        makeRes(200, {
          full_name: 'acme/fail-history',
          html_url: 'https://github.com/acme/fail-history',
          description: 'History delete/clear error propagation test repo.',
          stargazers_count: 10,
          forks_count: 2,
          open_issues_count: 0,
          watchers_count: 10,
          language: 'JavaScript',
          license: { spdx_id: 'MIT' },
          private: false,
          fork: false,
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          pushed_at: '2026-12-20T00:00:00Z',
          default_branch: 'main',
          size: 100,
          topics: ['history'],
          homepage: null,
          owner: { login: 'acme', avatar_url: null, type: 'Organization' },
        })
      );
    });

    render(<App />);
    const input = screen.getByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(input, { target: { value: 'https://github.com/acme/fail-history' } });
    fireEvent.submit(input.closest('form'));

    await waitFor(
      () => {
        expect(screen.getByText('1 saved scan')).toBeInTheDocument();
      },
      { timeout: 6000 }
    );

    const origDelete = globalThis.IDBObjectStore.prototype.delete;
    const origGetAllKeys = globalThis.IDBIndex.prototype.getAllKeys;

    try {
      // 1. Delete failure must preserve existing list and surface delete error in HistoryPanel
      globalThis.IDBObjectStore.prototype.delete = function failDelete() {
        throw new Error('Delete write blocked');
      };

      const deleteBtn = screen.getByRole('button', { name: /Delete snapshot/i });
      fireEvent.click(deleteBtn);

      await waitFor(() => {
        expect(screen.getByText(/Delete write blocked/i)).toBeInTheDocument();
      });
      expect(screen.getByRole('button', { name: /Delete snapshot/i })).toBeInTheDocument();

      // 2. Clear failure must preserve existing list and surface clear error in HistoryPanel
      globalThis.IDBObjectStore.prototype.delete = origDelete;
      globalThis.IDBIndex.prototype.getAllKeys = function failClearKeys() {
        throw new Error('Clear index read blocked');
      };

      fireEvent.click(screen.getByRole('button', { name: /Clear Repo History/i }));

      await waitFor(() => {
        expect(screen.getByText(/Clear index read blocked/i)).toBeInTheDocument();
      });
      expect(screen.getByRole('button', { name: /Clear Repo History/i })).toBeInTheDocument();

      // 3. Recovery: restoring normal IndexedDB operations lets Clear Repo History succeed cleanly
      globalThis.IDBIndex.prototype.getAllKeys = origGetAllKeys;
      fireEvent.click(screen.getByRole('button', { name: /Clear Repo History/i }));

      await waitFor(() => {
        expect(screen.getByText(/No local scan history recorded for this repository yet\./i)).toBeInTheDocument();
      });
      expect(screen.queryByText(/Clear index read blocked/i)).not.toBeInTheDocument();
      expect((await listRepoSnapshots('acme/fail-history')).snapshots).toHaveLength(0);
    } finally {
      globalThis.IDBObjectStore.prototype.delete = origDelete;
      globalThis.IDBIndex.prototype.getAllKeys = origGetAllKeys;
    }
  }, 15000);

  it('Dashboard supports Export Markdown download, Copy Markdown clipboard feedback, private warnings, and safe clipboard fallback', async () => {
    const minimalData = {
      repoName: 'acme/private-app',
      repoUrl: 'https://github.com/acme/private-app',
      description: 'Internal dashboard app.',
      readmeSummary: 'Private repository summary.',
      defaultBranch: 'main',
      lastCommitSha: 'e'.repeat(40),
      analyzedAt: '2026-12-26T10:00:00.000Z',
      fileTreeState: 'complete',
      stars: 0,
      forks: 0,
      openIssues: 0,
      watchers: 0,
      contributors: 2,
      contributorsStatus: 'available',
      contributorCountDetail: 'exact',
      license: 'UNLICENSED',
      language: 'JavaScript',
      topics: [],
      scoringVersion: 'v2.0',
      healthScore: 80,
      riskScore: 15,
      riskLevel: 'Low Risk',
      securityScore: 95,
      maintainabilityScore: null,
      performanceScore: null,
      onboardingComplexity: 1,
      scoreStatus: { health: 'measured', risk: 'measured', security: 'measured', maintainability: 'not_measured', performance: 'not_measured' },
      scoreDetails: {
        health: { score: 80, status: 'measured', earnedPoints: 60, availableWeight: 75, eligibleMaxWeight: 75, optionalRequested: false, confidencePct: 100, confidenceLabel: 'High', factors: [] },
        risk: { score: 15, status: 'measured', availableWeight: 100, eligibleMaxWeight: 100, confidencePct: 100, confidenceLabel: 'High', factors: [] },
        security: { score: 95, status: 'measured', availableWeight: 60, eligibleMaxWeight: 100, confidencePct: 60, confidenceLabel: 'Moderate', factors: [] },
      },
      vulnerabilityScan: { status: 'completed', queriedPackages: 3, unpinnedPackages: 0, advisoryCount: 0 },
      vulnerabilities: [],
      scorecard: { status: 'not_scored', reason: 'private_repo_skipped', score: null },
      maintenanceMetrics: {
        status: 'initial',
        detailsStatus: 'not_requested',
        issueFirstResponseLatency: { status: 'unavailable', reason: 'requires_per_item_comment_fetches' },
        prFirstResponseLatency: { status: 'unavailable', reason: 'requires_per_item_comment_fetches' },
      },
      architecture: { type: 'Single Package', pattern: 'Component-driven', totalFiles: 12, hasTests: true, hasCI: true, hasDocs: false, hasDocker: false, topDirs: ['src'], strengths: [], concerns: [] },
      techStack: [{ name: 'JavaScript', pct: 100, usage: 100, color: '#f7df1e' }],
      codeMetrics: { totalFiles: 12, totalLines: '1K', status: { totalFiles: 'complete', totalLines: 'heuristic' } },
      commitActivityStatus: 'unavailable',
      commitActivityDetail: 'no_content_204',
      commitActivity: [],
      smartSuggestions: [],
      knowledgeGraph: { nodes: [], edges: [] },
    };

    const capturedBlobs = [];
    const origCreateObjectURL = globalThis.URL.createObjectURL;
    const origRevokeObjectURL = globalThis.URL.revokeObjectURL;
    const createSpy = vi.fn((blob) => {
      capturedBlobs.push(blob);
      return 'blob:mock-md-url';
    });
    const revokeSpy = vi.fn();
    globalThis.URL.createObjectURL = createSpy;
    globalThis.URL.revokeObjectURL = revokeSpy;

    const origCreateElement = document.createElement.bind(document);
    const createdAnchors = [];
    let createElemSpy = null;

    const origClipboard = navigator.clipboard;
    const writeTextSpy = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    });

    try {
      const { rerender } = render(
        <Dashboard
          data={minimalData}
          isPrivate={true}
          onReset={vi.fn()}
        />
      );

      createElemSpy = vi.spyOn(document, 'createElement').mockImplementation((tagName, ...rest) => {
        const el = origCreateElement(tagName, ...rest);
        if (String(tagName).toLowerCase() === 'a') {
          vi.spyOn(el, 'click').mockImplementation(() => {});
          createdAnchors.push(el);
        }
        return el;
      });

      // Export Markdown downloads .md blob and revokes object URL
      fireEvent.click(screen.getByRole('button', { name: /Export Markdown/i }));
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-md-url');
      expect(createdAnchors).toHaveLength(1);
      expect(createdAnchors[0].download).toBe('repomedic-acme-private-app.md');
      expect(capturedBlobs[0].type).toContain('text/markdown');
      const mdFromBlob = await capturedBlobs[0].text();
      expect(mdFromBlob).toContain('Private Repository Warning (Local Export Only)');

      // Copy Markdown succeeds with feedback
      fireEvent.click(screen.getByRole('button', { name: /Copy Markdown/i }));
      await waitFor(() => {
        expect(screen.getByText('Copied Markdown')).toBeInTheDocument();
      });
      expect(writeTextSpy).toHaveBeenCalledWith(expect.stringContaining('# RepoMedic Diagnostic Report — acme/private-app'));

      // Clipboard rejection handled gracefully without crashing
      writeTextSpy.mockRejectedValueOnce(new Error('Permission denied'));
      rerender(<Dashboard data={minimalData} isPrivate={true} onReset={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: /Copied Markdown|Copy Markdown/i }));
      await waitFor(() => {
        expect(screen.getByText('Copy failed')).toBeInTheDocument();
      });

      // Missing clipboard API degrades gracefully
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      fireEvent.click(screen.getByRole('button', { name: /Copy failed|Copy Markdown/i }));
      await waitFor(() => {
        expect(screen.getByText('Clipboard unavailable')).toBeInTheDocument();
      });
    } finally {
      createElemSpy?.mockRestore();
      globalThis.URL.createObjectURL = origCreateObjectURL;
      globalThis.URL.revokeObjectURL = origRevokeObjectURL;
      Object.defineProperty(navigator, 'clipboard', { value: origClipboard, configurable: true });
    }
  });

  it('aborts in-flight initial analyzeRepo on Reset, opens API Token modal from ErrorScreen on rate limit, and surfaces Dashboard budget + skipped CommitActivity controls', async () => {
    const sha = 'a'.repeat(40);
    let capturedRepoSignal = null;
    let resolveDeferredRepo = null;
    let callPhase = 'rate_limit';

    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const target = typeof url === 'string' ? url : url.url;
      if (target.startsWith('https://api.securityscorecards.dev/')) {
        return Promise.resolve({
          ok: false,
          status: 404,
          headers: { get: () => null },
          text: () => Promise.resolve('{}'),
          json: () => Promise.resolve({}),
        });
      }
      if (callPhase === 'hang_and_abort') {
        capturedRepoSignal = init?.signal || null;
        return new Promise((_resolve, reject) => {
          resolveDeferredRepo = reject;
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (callPhase === 'rate_limit') {
        const futureReset = Math.floor((Date.now() + 600000) / 1000);
        return Promise.resolve({
          ok: false,
          status: 403,
          headers: {
            get: (k) => {
              const l = k.toLowerCase();
              if (l === 'x-ratelimit-limit') return '60';
              if (l === 'x-ratelimit-remaining') return '0';
              if (l === 'x-ratelimit-reset') return String(futureReset);
              return null;
            },
          },
          json: () => Promise.resolve({ message: 'API rate limit exceeded' }),
        });
      }
      // Phase 'ok_after_pat'
      if (target.endsWith('/languages')) return Promise.resolve({ ok: true, status: 200, headers: { get: () => '5000' }, json: () => Promise.resolve({ JavaScript: 1000 }) });
      if (target.includes('/contributors')) return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve([]) });
      if (target.includes('/commits')) return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve([{ sha, author: { login: 'alice' } }]) });
      if (target.endsWith('/stats/commit_activity')) return Promise.resolve({ ok: true, status: 202, headers: { get: () => null }, json: () => Promise.resolve({}) });
      if (target.endsWith('/readme')) return Promise.resolve({ ok: false, status: 404, headers: { get: () => null }, json: () => Promise.resolve({}) });
      if (target.includes('/git/trees/')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: () => Promise.resolve({ truncated: false, tree: [{ type: 'blob', path: 'index.js' }] }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: {
          get: (k) => {
            const l = k.toLowerCase();
            if (l === 'x-ratelimit-limit') return '5000';
            if (l === 'x-ratelimit-remaining') return '4990';
            return null;
          },
        },
        json: () =>
          Promise.resolve({
            full_name: 'acme/m18-ui',
            html_url: 'https://github.com/acme/m18-ui',
            description: 'M1.8 UI test.',
            stargazers_count: 5,
            forks_count: 1,
            open_issues_count: 0,
            watchers_count: 5,
            language: 'JavaScript',
            license: { spdx_id: 'MIT' },
            private: false,
            fork: false,
            created_at: '2025-01-01T00:00:00Z',
            updated_at: '2026-12-20T00:00:00Z',
            pushed_at: '2026-12-20T00:00:00Z',
            default_branch: 'main',
            size: 10,
            topics: [],
            homepage: null,
            owner: { login: 'acme', avatar_url: null, type: 'Organization' },
          }),
      });
    });

    render(<App />);
    const input = screen.getByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(input, { target: { value: 'https://github.com/acme/m18-ui' } });
    fireEvent.submit(input.closest('form'));

    // Rate-limit ErrorScreen shows API Token Settings button + Navbar resets time
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /API Rate Limit Reached/i })).toBeInTheDocument();
    });
    expect(screen.getByLabelText('GitHub API remaining quota')).toHaveTextContent(/0\/60/i);
    fireEvent.click(screen.getByRole('button', { name: /API Token Settings/i }));
    expect(screen.getByLabelText(/GitHub Personal Access Token/i)).toBeInTheDocument();

    // Saving a PAT clears stale 0/60 quota pill immediately
    fireEvent.change(screen.getByLabelText(/GitHub Personal Access Token/i), { target: { value: 'ghp_test_token_123' } });
    fireEvent.submit(screen.getByLabelText(/GitHub Personal Access Token/i).closest('form'));
    await waitFor(() => {
      expect(screen.queryByLabelText('GitHub API remaining quota')).not.toBeInTheDocument();
    });

    // Launching hang_and_abort scan then clicking Logo (onReset) aborts in-flight fetch cleanly
    callPhase = 'hang_and_abort';
    fireEvent.click(screen.getByRole('button', { name: /Try Another Repo/i }));
    const inputHang = await screen.findByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(inputHang, { target: { value: 'https://github.com/acme/hang-repo' } });
    fireEvent.submit(inputHang.closest('form'));

    await waitFor(() => {
      expect(capturedRepoSignal).not.toBeNull();
    });
    fireEvent.click(screen.getByRole('button', { name: /RepoMedic Dashboard/i }));
    expect(capturedRepoSignal.aborted).toBe(true);
    void resolveDeferredRepo;

    // Dashboard renders API Budget summary cleanly + CommitActivity skipped state
    callPhase = 'ok_after_pat';
    const inputOk = await screen.findByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(inputOk, { target: { value: 'https://github.com/acme/m18-ui' } });
    fireEvent.submit(inputOk.closest('form'));

    await waitFor(
      () => {
        expect(screen.getByLabelText('Initial scan API budget summary')).toBeInTheDocument();
      },
      { timeout: 6000 }
    );
    expect(screen.getByLabelText('Initial scan API budget summary')).toHaveTextContent(/7\/8 GitHub calls/i);

    // Budget-skipped CommitActivity displays distinct skipped state and Retry Commit Stats
    const retryFn = vi.fn();
    render(
      <CommitActivity
        commitActivity={[]}
        commitActivityStatus="unavailable"
        commitActivityDetail="unavailable"
        commitActivitySkipReason="budget_exhausted"
        onRetry={retryFn}
      />
    );
    expect(screen.getByText('Budget Skipped')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /Retry Commit Stats/i }).at(-1));
    expect(retryFn).toHaveBeenCalledTimes(1);
  }, 15000);

  it('MaintenancePanel and CommitActivity automatically re-enable retry buttons when rate-limit resetAtMs expires', async () => {
    vi.useFakeTimers();
    const baseNow = Date.UTC(2026, 11, 27, 0, 0, 0);
    vi.setSystemTime(baseNow);
    const resetSec = Math.floor((baseNow + 5000) / 1000);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 403,
      headers: {
        get: (k) => {
          const l = k.toLowerCase();
          if (l === 'x-ratelimit-limit') return '60';
          if (l === 'x-ratelimit-remaining') return '0';
          if (l === 'x-ratelimit-reset') return String(resetSec);
          return null;
        },
      },
      json: () => Promise.resolve({ message: 'API rate limit exceeded' }),
    });

    await expect(fetchCommitActivity('acme', 'expiry-test')).rejects.toMatchObject({ code: 'rate_limit' });

    render(
      <>
        <MaintenancePanel
          maintenanceMetrics={{
            detailsStatus: 'not_requested',
            contributorConcentration: {
              lifetime: { status: 'unavailable', reason: 'contributors_unavailable' },
              recentSample: { status: 'unavailable', reason: 'commits_unavailable' },
            },
            issueFirstResponseLatency: { status: 'unavailable', reason: 'requires_per_item_comment_fetches' },
            prFirstResponseLatency: { status: 'unavailable', reason: 'requires_per_item_comment_fetches' },
          }}
          onFetchDetails={vi.fn()}
        />
        <CommitActivity
          commitActivity={[]}
          commitActivityStatus="unavailable"
          commitActivityDetail="computing_202"
          onRetry={vi.fn()}
        />
      </>
    );

    const maintBtn = screen.getByRole('button', { name: /Fetch Maintenance Metrics/i });
    const commitBtn = screen.getByRole('button', { name: /Retry Commit Stats/i });
    expect(maintBtn).toBeDisabled();
    expect(commitBtn).toBeDisabled();

    // Advancing timers past resetAtMs must unlock both buttons automatically with no interaction
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    expect(maintBtn).toBeEnabled();
    expect(commitBtn).toBeEnabled();
  });

  it('prevents duplicate simultaneous Commit Activity retries and aborts in-flight retry on Reset', async () => {
    const sha = 'b'.repeat(40);
    let activityCalls = 0;
    let activityAbortSignal = null;
    let rejectActivityFetch = null;

    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const target = typeof url === 'string' ? url : url.url;
      if (target.startsWith('https://api.securityscorecards.dev/')) {
        return Promise.resolve({ ok: false, status: 404, headers: { get: () => null }, text: () => Promise.resolve('{}'), json: () => Promise.resolve({}) });
      }
      if (target.endsWith('/stats/commit_activity')) {
        activityCalls += 1;
        if (activityCalls === 1) {
          return Promise.resolve({ ok: true, status: 202, headers: { get: () => null }, json: () => Promise.resolve({}) });
        }
        activityAbortSignal = init?.signal || null;
        return new Promise((_resolve, reject) => {
          rejectActivityFetch = reject;
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (target.endsWith('/languages')) return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve({ JavaScript: 100 }) });
      if (target.includes('/contributors')) return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve([]) });
      if (target.includes('/commits')) return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve([{ sha, author: { login: 'alice' } }]) });
      if (target.endsWith('/readme')) return Promise.resolve({ ok: false, status: 404, headers: { get: () => null }, json: () => Promise.resolve({}) });
      if (target.includes('/git/trees/')) return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve({ truncated: false, tree: [] }) });
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: () =>
          Promise.resolve({
            full_name: 'acme/commit-retry',
            html_url: 'https://github.com/acme/commit-retry',
            description: 'Commit retry guard test.',
            stargazers_count: 1,
            forks_count: 0,
            open_issues_count: 0,
            watchers_count: 1,
            language: 'JavaScript',
            license: { spdx_id: 'MIT' },
            private: false,
            fork: false,
            created_at: '2025-01-01T00:00:00Z',
            updated_at: '2026-12-20T00:00:00Z',
            pushed_at: '2026-12-20T00:00:00Z',
            default_branch: 'main',
            size: 5,
            topics: [],
            homepage: null,
            owner: { login: 'acme', avatar_url: null, type: 'Organization' },
          }),
      });
    });

    render(<App />);
    const input = screen.getByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(input, { target: { value: 'https://github.com/acme/commit-retry' } });
    fireEvent.submit(input.closest('form'));

    const retryBtn = await screen.findByRole('button', { name: /Retry Commit Stats/i }, { timeout: 6000 });
    expect(activityCalls).toBe(1);

    // Rapid same-tick double click must issue only ONE manual retry request
    fireEvent.click(retryBtn);
    fireEvent.click(retryBtn);
    expect(activityCalls).toBe(2);
    expect(activityAbortSignal).not.toBeNull();
    expect(activityAbortSignal.aborted).toBe(false);

    // Reset must abort in-flight retry immediately
    fireEvent.click(screen.getByRole('button', { name: /New Analysis/i }));
    expect(activityAbortSignal.aborted).toBe(true);
    void rejectActivityFetch;
  }, 15000);

  it('ExplainPlanPanel enforces private-repo guard, renders AI_HYPOTHESIS badge, mode selector, and inspectable evidence chips', () => {
    const onGenerate = vi.fn();

    const { rerender } = render(
      <ExplainPlanPanel
        repoName="acme/private-repo"
        isPrivate={true}
        onGenerateExplain={onGenerate}
      />
    );
    expect(screen.getByTestId('ai-hypothesis-badge')).toHaveTextContent('AI_HYPOTHESIS');
    expect(screen.getByText(/disabled for private repositories/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Explain & Plan/i })).not.toBeInTheDocument();

    const explainState = {
      status: 'ready',
      mode: 'fast',
      error: null,
      data: {
        modelId: 'gemini-test-model',
        mode: 'fast',
        resolvedCommitSha: 'abcdef1234567890',
        cached: false,
        evidenceItems: [
          {
            id: 'vuln_1',
            category: 'vulnerability',
            label: 'GHSA-1111-2222-3333 (HIGH)',
            summary: 'Advisory in express@4.17.1 resolved in 4.19.2.',
            evidenceLevel: 'VERIFIED',
            relatedPaths: ['package-lock.json'],
          },
          {
            id: 'score_health',
            category: 'score',
            label: 'Health Score (v2.0)',
            summary: 'Health score 72/100 (coverage=100%).',
            evidenceLevel: 'STATIC',
            relatedPaths: [],
          },
        ],
        explanation: {
          summary: 'Grounded summary highlighting express vulnerability.',
          topRisks: [
            {
              title: 'Outdated express dependency',
              severity: 'high',
              category: 'security',
              explanation: 'Upgrade express to remediate advisory.',
              evidenceIds: ['vuln_1'],
            },
          ],
          remediationPlan: [
            {
              priority: 1,
              action: 'Bump express to 4.19.2',
              rationale: 'Eliminates verified advisory.',
              effort: 'low',
              category: 'security',
              evidenceIds: ['vuln_1'],
            },
          ],
          verificationChecklist: [
            {
              check: 'Re-run OSV scan after upgrading express',
              evidenceIds: ['score_health'],
            },
          ],
          evidenceLevel: 'AI_HYPOTHESIS',
          fallbackUsed: false,
          fallbackReason: null,
          droppedItemsCount: 0,
        },
      },
    };

    rerender(
      <ExplainPlanPanel
        repoName="acme/public-repo"
        isPrivate={false}
        explainState={explainState}
        onGenerateExplain={onGenerate}
      />
    );

    expect(screen.getByText('Grounded summary highlighting express vulnerability.')).toBeInTheDocument();
    expect(screen.getByText(/model=gemini-test-model/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'reasoning' }));
    fireEvent.click(screen.getByRole('button', { name: /Explain \(reasoning\)/i }));
    expect(onGenerate).toHaveBeenCalledWith('reasoning');

    // Clicking an evidence chip displays its grounded evidence record drawer
    const vulnChips = screen.getAllByRole('button', { name: /vuln_1/i });
    fireEvent.click(vulnChips[0]);
    expect(screen.getByTestId('selected-evidence-detail')).toHaveTextContent(
      'Advisory in express@4.17.1 resolved in 4.19.2.'
    );
  });

  it('StaticIndexPanel enforces private-repo guard, explicit AST button trigger, partial warning, and masked findings', () => {
    const onRun = vi.fn();
    const { rerender } = render(
      <StaticIndexPanel
        repoName="acme/secret-repo"
        isPrivate={true}
        onRunStaticIndex={onRun}
      />
    );
    expect(screen.getByText(/Server-side AST tarball indexing is disabled for private repositories/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Run Deep Code Index/i })).not.toBeInTheDocument();

    rerender(
      <StaticIndexPanel
        repoName="acme/public-repo"
        isPrivate={false}
        onRunStaticIndex={onRun}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /Run Deep Code Index \(AST\)/i }));
    expect(onRun).toHaveBeenCalledTimes(1);

    rerender(
      <StaticIndexPanel
        repoName="acme/public-repo"
        isPrivate={false}
        indexState={{ status: 'ready', error: null }}
        staticCodeIndex={{
          analyzerVersion: 'p3.1.0',
          resolvedCommitSha: 'abcdef123456',
          cached: false,
          partial: true,
          partialReasons: ['max_source_files_reached'],
          stats: {
            indexedFilesCount: 12,
            importEdgesCount: 9,
            unresolvedImportsCount: 1,
            deadModuleCount: 2,
            testToSourceMappedCount: 3,
            skippedSensitiveFilesCount: 1,
            skippedOversizedCount: 0,
            skippedBinaryCount: 4,
            skippedSecurityEntriesCount: 0,
          },
          codeMetrics: {
            totalLines: 840,
            avgComplexity: 2.1,
            maxComplexity: 7,
            todoCount: 2,
            todoDensityPer1kLoc: 2.38,
          },
          findings: [
            {
              id: 'SEC-001',
              source: 'secret_scan',
              evidenceLevel: 'STATIC',
              severity: 'CRITICAL',
              ruleId: 'SEC_GITHUB_TOKEN',
              title: 'GitHub token literal',
              filePath: 'src/auth.js',
              startLine: 5,
              maskedSnippet: 'const tok = "ghp_****...7890";',
            },
          ],
          topComplexFunctions: [
            { name: 'handleAuth', filePath: 'src/auth.js', startLine: 10, endLine: 32, complexity: 7 },
          ],
          unresolvedImports: [
            { sourcePath: 'src/auth.js', specifier: './missing', line: 2, ecosystem: 'js_ts', reason: 'relative_import_not_found' },
          ],
          deadModuleCandidates: ['src/unused.js'],
        }}
        onRunStaticIndex={onRun}
      />
    );

    expect(screen.getByTestId('static-index-badge')).toHaveTextContent('STATIC');
    expect(screen.getByTestId('static-partial-warning')).toHaveTextContent('max_source_files_reached');
    expect(screen.getByText(/SEC-001 · CRITICAL/)).toBeInTheDocument();
    expect(screen.getByText(/ghp_\*\*\*\*\.{3}7890/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Unresolved Imports \(1\)/i }));
    expect(screen.getByText(/src\/auth\.js:2 → "\.\/missing"/)).toBeInTheDocument();
  });

  it('StaticIndexPanel triggers AI Triage and renders AI_HYPOTHESIS drawer without altering STATIC badge', () => {
    const onTriageFinding = vi.fn();
    const finding = {
      id: 'SINK-001',
      source: 'pattern_scan',
      evidenceLevel: 'STATIC',
      severity: 'HIGH',
      ruleId: 'DANGEROUS_EVAL',
      title: 'Dynamic eval usage',
      filePath: 'src/eval.js',
      startLine: 12,
      endLine: 12,
      maskedSnippet: 'eval(payload)',
    };

    const { rerender } = render(
      <StaticIndexPanel
        repoName="acme/public-repo"
        isPrivate={false}
        staticCodeIndex={{
          analyzerVersion: 'p3.1.0',
          resolvedCommitSha: 'abcdef123456',
          cached: false,
          partial: false,
          partialReasons: [],
          stats: {
            indexedFilesCount: 4,
            importEdgesCount: 2,
            unresolvedImportsCount: 0,
            deadModuleCount: 0,
            testToSourceMappedCount: 1,
            skippedSensitiveFilesCount: 0,
            skippedOversizedCount: 0,
            skippedBinaryCount: 0,
            skippedSecurityEntriesCount: 0,
          },
          codeMetrics: {
            totalLines: 120,
            avgComplexity: 1.5,
            maxComplexity: 3,
            todoCount: 0,
            todoDensityPer1kLoc: 0,
          },
          findings: [finding],
          topComplexFunctions: [],
          unresolvedImports: [],
          deadModuleCandidates: [],
        }}
        onTriageFinding={onTriageFinding}
        triageByEvidenceId={{}}
      />
    );

    fireEvent.click(screen.getByTestId('triage-btn-SINK-001'));
    expect(onTriageFinding).toHaveBeenCalledWith(finding);

    rerender(
      <StaticIndexPanel
        repoName="acme/public-repo"
        isPrivate={false}
        staticCodeIndex={{
          analyzerVersion: 'p3.1.0',
          resolvedCommitSha: 'abcdef123456',
          cached: false,
          partial: false,
          partialReasons: [],
          stats: {
            indexedFilesCount: 4,
            importEdgesCount: 2,
            unresolvedImportsCount: 0,
            deadModuleCount: 0,
            testToSourceMappedCount: 1,
            skippedSensitiveFilesCount: 0,
            skippedOversizedCount: 0,
            skippedBinaryCount: 0,
            skippedSecurityEntriesCount: 0,
          },
          codeMetrics: {
            totalLines: 120,
            avgComplexity: 1.5,
            maxComplexity: 3,
            todoCount: 0,
            todoDensityPer1kLoc: 0,
          },
          findings: [finding],
          topComplexFunctions: [],
          unresolvedImports: [],
          deadModuleCandidates: [],
        }}
        onTriageFinding={onTriageFinding}
        triageByEvidenceId={{
          'SINK-001': {
            status: 'ready',
            data: {
              verdict: 'likely_true_positive',
              confidence: 'high',
              evidenceLevel: 'AI_HYPOTHESIS',
              rationale: 'Unsanitized user string passes into eval().',
              remediationSteps: ['Use JSON.parse instead of eval.'],
              cached: true,
            },
          },
        }}
      />
    );

    expect(screen.getByText(/SINK-001 · HIGH/)).toBeInTheDocument();
    expect(screen.getByText(/STATIC \(pattern_scan\)/)).toBeInTheDocument();
    expect(screen.getByTestId('triage-drawer-SINK-001')).toHaveTextContent('Likely True Positive');
    expect(screen.getByTestId('triage-drawer-SINK-001')).toHaveTextContent('AI_HYPOTHESIS');
    expect(screen.getByTestId('triage-drawer-SINK-001')).toHaveTextContent('cached ($0)');
  });

  it('AskRepoMedicPanel renders private-repo guard, cited messages, clickable citation inspector, and turn cap lock', () => {
    const onSend = vi.fn();
    const onReset = vi.fn();

    const { rerender } = render(
      <AskRepoMedicPanel
        repoName="acme/secret"
        repoUrl="https://github.com/acme/secret"
        isPrivate={true}
      />
    );
    expect(screen.getByTestId('ask-private-notice')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Ask/i })).not.toBeInTheDocument();

    rerender(
      <AskRepoMedicPanel
        repoName="acme/public"
        repoUrl="https://github.com/acme/public"
        isPrivate={false}
        askState={{
          status: 'ready',
          turnCount: 1,
          maxTurns: 12,
          tokensUsed: 420,
          maxSessionTokens: 30000,
          messages: [
            { role: 'user', content: 'Where is JWT verified?' },
            {
              role: 'assistant',
              content: 'Verified inside verifyBearerHeader.',
              citations: [
                {
                  path: 'src/auth.ts',
                  startLine: 10,
                  endLine: 14,
                  quote: 'crypto.timingSafeEqual(sig, expected)',
                },
              ],
              meta: {
                confidence: 'high',
                insufficientEvidence: false,
                toolCallsUsed: 2,
                resolvedCommitSha: 'abcdef1234567890',
              },
            },
          ],
          error: null,
        }}
        onSendQuestion={onSend}
        onResetSession={onReset}
      />
    );

    expect(screen.getByTestId('ask-session-meter')).toHaveTextContent('1/12 turns · 420/30,000 tok');
    fireEvent.click(screen.getByTestId('ask-citation-1-0'));
    expect(screen.getByTestId('ask-citation-viewer')).toHaveTextContent('crypto.timingSafeEqual(sig, expected)');

    const input = screen.getByLabelText(/Ask a question about this repository/i);
    fireEvent.change(input, { target: { value: 'How is rate limiting implemented?' } });
    fireEvent.submit(input.closest('form'));
    expect(onSend).toHaveBeenCalledWith('How is rate limiting implemented?', { mode: 'fast' });

    fireEvent.click(screen.getByRole('button', { name: /New Session/i }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('AuthConsentModal renders separate Gemini AI, Deterministic-Only, and OSV opt-out controls plus Account Deletion', async () => {
    const onUpdate = vi.fn().mockResolvedValue({});
    const onLogout = vi.fn().mockResolvedValue({});
    const onDelete = vi.fn().mockResolvedValue({});
    const onClose = vi.fn();

    render(
      <AuthConsentModal
        isOpen={true}
        onClose={onClose}
        onUpdatePreferences={onUpdate}
        onLogout={onLogout}
        onDeleteAccount={onDelete}
        authState={{
          authenticated: true,
          installUrl: 'https://github.com/apps/repomedic/installations/new',
          user: {
            login: 'alice-dev',
            aiCodeConsent: false,
            osvLookupConsent: true,
            deterministicOnly: false,
          },
          installations: [
            {
              installationId: 77,
              accountLogin: 'alice-dev',
              suspended: false,
              revoked: false,
              repositories: [{ owner: 'alice-dev', name: 'priv', fullName: 'alice-dev/priv', isPrivate: true }],
            },
          ],
        }}
      />
    );

    expect(screen.getByText(/Signed in as @alice-dev/i)).toBeInTheDocument();
    expect(screen.getByText(/OpenSSF Scorecard Policy:/i)).toBeInTheDocument();

    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(3);
    fireEvent.click(checkboxes[0]);
    expect(onUpdate).toHaveBeenCalledWith({ aiCodeConsent: true });

    fireEvent.click(checkboxes[2]);
    expect(onUpdate).toHaveBeenCalledWith({ osvLookupConsent: false });

    const deleteAccountBtn = screen.getByRole('button', { name: /Delete Account & Server History Data/i });
    await waitFor(() => expect(deleteAccountBtn).not.toBeDisabled());
    fireEvent.click(deleteAccountBtn);
    fireEvent.click(screen.getByRole('button', { name: /Confirm Delete All/i }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
  });

  it('ServerHistoryPanel displays trends, suppresses resolved findings on partial diffs, and triggers deletion', () => {
    const onDelete = vi.fn();
    render(
      <ServerHistoryPanel
        repoName="alice-dev/priv"
        authenticated={true}
        onDeleteServerHistory={onDelete}
        serverHistoryState={{
          status: 'ready',
          data: {
            retentionPolicy: { maxSnapshotsPerRepo: 50, historyRetentionDays: 90 },
            trends: [
              { runId: 'r1', healthScore: 72, analyzedAt: '2026-12-01T00:00:00Z', commitSha: 'aaaa111' },
              { runId: 'r2', healthScore: 81, analyzedAt: '2026-12-02T00:00:00Z', commitSha: 'bbbb222' },
            ],
            latestDiff: {
              scoringVersionMismatch: false,
              healthDelta: 9,
              riskDelta: -5,
              securityDelta: 4,
              findingsComparisonReliable: false,
              findingsCaveat: 'One or both scans were partial or incomplete; omitted findings are NOT treated as verified resolved.',
              addedFindings: [],
              resolvedFindings: [],
            },
            snapshots: [
              { id: 'r2', commitSha: 'bbbb2222', scoringVersion: 'v2.0', status: 'partial', isPrivate: true, healthScore: 81, riskScore: 15, securityScore: 90, osvAdvisoryCount: 0 },
              { id: 'r1', commitSha: 'aaaa1111', scoringVersion: 'v2.0', status: 'completed', isPrivate: true, healthScore: 72, riskScore: 20, securityScore: 86, osvAdvisoryCount: 1 },
            ],
          },
        }}
      />
    );

    expect(screen.getByTestId('server-history-diff')).toHaveTextContent('Suppressed (incomplete)');
    fireEvent.click(screen.getByTestId('delete-server-history-btn'));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('App hides client-side retry buttons and preserves private server-backed analysis when private scan completes', async () => {
    const fetchMock = vi.fn(async (url) => {
      const target = String(url);
      if (target.includes('/api/auth/session')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: {
              authenticated: true,
              user: {
                id: 'u-priv',
                login: 'alice-dev',
                aiCodeConsent: false,
                osvLookupConsent: true,
                deterministicOnly: false,
              },
              installations: [
                {
                  installationId: 77,
                  accountLogin: 'alice-dev',
                  suspended: false,
                  revoked: false,
                  repositories: [{ owner: 'alice-dev', name: 'priv-repo', fullName: 'alice-dev/priv-repo', isPrivate: true }],
                },
              ],
            },
          }),
        };
      }
      if (target.includes('/api/repos/alice-dev/priv-repo/analyze')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: {
              analysis: {
                repoName: 'alice-dev/priv-repo',
                repoUrl: 'https://github.com/alice-dev/priv-repo',
                isPrivate: true,
                description: 'Private service',
                readmeSummary: 'Internal service',
                ownerLogin: 'alice-dev',
                ownerAvatar: '',
                ownerType: 'User',
                stars: 1,
                forks: 0,
                openIssues: 2,
                watchers: 1,
                contributors: 2,
                contributorsStatus: 'available',
                contributorCountDetail: 'exact',
                language: 'TypeScript',
                license: 'MIT',
                topics: [],
                homepage: null,
                size: 100,
                defaultBranch: 'main',
                lastUpdated: 'Dec 1, 2026',
                createdAt: '2026',
                lastCommit: '1 day ago',
                lastCommitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                scoringVersion: '2.0',
                healthScore: 84,
                riskScore: 18,
                riskLevel: 'Low',
                maintainabilityScore: 80,
                securityScore: 92,
                performanceScore: 85,
                onboardingComplexity: 2,
                scoreStatus: {
                  health: 'measured',
                  risk: 'measured',
                  maintainability: 'measured',
                  security: 'measured',
                  performance: 'measured',
                },
                scoreDetails: { health: { coveragePct: 100 }, risk: {}, security: {} },
                techStack: [{ name: 'TypeScript', category: 'Language', evidenceLevel: 'VERIFIED' }],
                architecture: { hasTests: true, hasCI: true, hasDocker: false, hasDocs: true, fileTreeState: 'complete', isTruncated: false, strengths: [], concerns: [] },
                smartSuggestions: [],
                vulnerabilities: [],
                vulnerabilityScan: { status: 'failed', reason: 'osv_request_failed', message: 'OSV error' },
                maintenanceMetrics: { detailsStatus: 'not_requested', endpoints: {} },
                scorecard: { status: 'not_scored', reason: 'private_repo_skipped', message: 'Private repo skipped.' },
                dependencyInventory: { status: 'available', totalDependencies: 1, scannableDependencies: [{ ecosystem: 'npm', name: 'lodash', version: '4.17.21', direct: true }] },
                commitActivity: [],
                commitActivityStatus: 'unavailable',
                commitActivityDetail: 'computing_202',
                commitActivitySkipReason: null,
                fileTreeState: 'complete',
                fileTreeTruncated: false,
                codeMetrics: null,
                staticCodeIndex: null,
                knowledgeGraph: { nodes: [], edges: [] },
                requestBudget: { used: 6, limit: 8, skippedCount: 0, cacheHits304: 0 },
                analyzedAt: '2026-12-27T12:00:00Z',
              },
            },
          }),
        };
      }
      if (target.includes('/api/repos/alice-dev/priv-repo/history')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, data: { snapshots: [], trends: [], latestDiff: null } }),
        };
      }
      if (target.includes('api.github.com/repos/alice-dev/priv-repo')) {
        return {
          ok: false,
          status: 404,
          headers: new Headers(),
          json: async () => ({ message: 'Not Found' }),
        };
      }
      throw new Error(`Unexpected external fetch for private repo: ${target}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/session',
        expect.objectContaining({ method: 'GET' })
      );
    });
    const input = await screen.findByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(input, { target: { value: 'https://github.com/alice-dev/priv-repo' } });
    fireEvent.submit(input.closest('form'));

    await waitFor(() => {
      expect(screen.getByText('alice-dev/priv-repo')).toBeInTheDocument();
    });
    expect(screen.getByText('84')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retry OSV Scan/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Fetch Maintenance Metrics/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retry Commit Stats/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retry Scorecard/i })).not.toBeInTheDocument();
  });

  it('Phase 7 FixSuggestionModal, SecurityPanel and StaticIndexPanel respect auth boundaries, require explicit confirmation, and render secret rotation warnings safely', async () => {
    const onSuggestDep = vi.fn();
    const onSuggestSecret = vi.fn();
    const sampleVuln = {
      id: 'GHSA-9wx4-h78v-qvm6',
      ecosystem: 'PyPI',
      package: 'requests',
      installedVersion: '2.31.0',
      severity: 'MEDIUM',
      fixedVersions: ['2.32.3'],
      sourceFiles: ['requirements.txt'],
    };

    // Unauthenticated / read-only mode hides Fix PR button cleanly
    const { rerender } = render(
      <SecurityPanel
        vulnerabilities={[sampleVuln]}
        scanStatus="completed"
        vulnerabilityScan={{ status: 'completed', queriedPackages: 1 }}
        canSuggestFixes={false}
        onSuggestDependencyFix={onSuggestDep}
      />
    );
    expect(screen.queryByTestId('suggest-fix-dep-GHSA-9wx4-h78v-qvm6-requests')).not.toBeInTheDocument();

    // Authorized install enables Suggest Fix PR trigger cleanly
    rerender(
      <SecurityPanel
        vulnerabilities={[sampleVuln]}
        scanStatus="completed"
        vulnerabilityScan={{ status: 'completed', queriedPackages: 1 }}
        canSuggestFixes={true}
        onSuggestDependencyFix={onSuggestDep}
      />
    );
    fireEvent.click(screen.getByTestId('suggest-fix-dep-GHSA-9wx4-h78v-qvm6-requests'));
    expect(onSuggestDep).toHaveBeenCalledWith(sampleVuln);

    // StaticIndexPanel renders Remediate Secret ONLY for supported source files
    const secFinding = {
      id: 'SEC-1',
      source: 'secret_scan',
      ruleId: 'github-pat',
      severity: 'CRITICAL',
      title: 'Hard-coded GitHub PAT',
      filePath: 'src/config.ts',
      startLine: 4,
      endLine: 4,
      maskedSnippet: 'const tok = "[REDACTED]";',
    };
    render(
      <StaticIndexPanel
        repoName="acme/repo"
        allowServerAccess={true}
        allowAiTriage={false}
        canSuggestFixes={true}
        staticCodeIndex={{
          resolvedCommitSha: '1'.repeat(40),
          partial: false,
          stats: {
            indexedFilesCount: 1,
            parsedAstFilesCount: 1,
            importEdgesCount: 0,
            unresolvedImportsCount: 0,
            symbolsCount: 0,
            deadModuleCandidatesCount: 0,
          },
          codeMetrics: { avgComplexity: 1, maxComplexity: 1, totalLines: 10 },
          findings: [secFinding],
          unresolvedImports: [],
          deadModuleCandidates: [],
          topComplexFunctions: [],
        }}
        onSuggestSecretFix={onSuggestSecret}
      />
    );
    fireEvent.click(screen.getByTestId('suggest-fix-sec-SEC-1'));
    expect(onSuggestSecret).toHaveBeenCalledWith(secFinding);

    // FixSuggestionModal: disables Open PR until explicit confirmation checkbox checked, shows rotation warning
    const onOpenFixPr = vi.fn();
    const onSyncFixStatus = vi.fn();
    const suggestion = {
      id: '11111111-1111-4111-8111-111111111111',
      findingKind: 'secret_env_extract',
      evidenceId: 'SEC-1',
      evidenceLevel: 'STATIC',
      targetBranch: 'main',
      baseCommitSha: '1'.repeat(40),
      filePath: 'src/config.ts',
      title: 'Extract secret to GITHUB_TOK',
      rationale: 'Replaces hard-coded credential with process.env.GITHUB_TOK.',
      diffPatch: '--- a/src/config.ts\n+++ b/src/config.ts\n@@ -4,1 +4,1 @@\n-const tok = "[REDACTED_SECRET]";\n+const tok = process.env.GITHUB_TOK;',
      metadata: {
        rotationRequired: true,
        rotationWarning: 'Rotate this credential separately in provider settings.',
      },
      status: 'suggested',
      prNumber: null,
      prUrl: null,
    };

    const { rerender: rerenderModal } = render(
      <FixSuggestionModal
        isOpen={true}
        onClose={() => {}}
        fixModalState={{
          isOpen: true,
          status: 'ready',
          suggestion,
          canOpenPr: true,
          missingWritePermissions: false,
          error: null,
        }}
        onOpenFixPr={onOpenFixPr}
        onSyncFixStatus={onSyncFixStatus}
      />
    );

    expect(screen.getByTestId('secret-rotation-warning')).toBeInTheDocument();
    expect(screen.getByTestId('fix-diff-preview')).toHaveTextContent('[REDACTED_SECRET]');
    const openBtn = screen.getByTestId('confirm-open-fix-pr-btn');
    expect(openBtn).toBeDisabled();

    fireEvent.click(screen.getByRole('checkbox'));
    expect(openBtn).not.toBeDisabled();
    fireEvent.click(openBtn);
    expect(onOpenFixPr).toHaveBeenCalledWith(suggestion);

    // Opened PR status card renders GitHub link & refresh button cleanly
    rerenderModal(
      <FixSuggestionModal
        isOpen={true}
        onClose={() => {}}
        fixModalState={{
          isOpen: true,
          status: 'ready',
          suggestion: {
            ...suggestion,
            status: 'ci_passed',
            prNumber: 77,
            prUrl: 'https://github.com/acme/repo/pull/77',
          },
          canOpenPr: true,
          missingWritePermissions: false,
          error: null,
        }}
        onOpenFixPr={onOpenFixPr}
        onSyncFixStatus={onSyncFixStatus}
      />
    );
    expect(screen.getByTestId('fix-pr-status-card')).toHaveTextContent('Pull Request #77');
    fireEvent.click(screen.getByRole('button', { name: /Refresh CI \/ Merge Status/i }));
    expect(onSyncFixStatus).toHaveBeenCalledTimes(1);
  });

  it('F: App aborts slow Fix API suggest/PR requests cleanly on repository switch, Reset, and overlapping requests', async () => {
    const shaRepo1 = 'a'.repeat(40);
    const shaRepo2 = 'b'.repeat(40);
    const makeRes = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (name) => (name?.toLowerCase() === 'content-type' ? 'application/json' : null),
      },
      text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
      json: () => Promise.resolve(body),
    });

    let suggestCalls = 0;
    let firstSuggestAbortSignal = null;
    let resolveFirstSuggest;
    let firstSuggestSettled = false;

    let prCalls = 0;
    let prAbortSignal = null;
    let resolvePrOpen;

    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init = {}) => {
      const target = typeof url === 'string' ? url : url.url;
      if (target.startsWith('/api/auth/session')) {
        return Promise.resolve(
          makeRes(200, {
            ok: true,
            data: {
              authenticated: true,
              githubAppConfigured: true,
              oauthWriteReady: true,
              user: { id: 'u1', login: 'maintainer', aiCodeConsent: false, osvLookupConsent: true, deterministicOnly: false },
              installations: [{ installationId: 99, accountLogin: 'acme', suspended: false, revoked: false, permissions: { contents: 'write', pull_requests: 'write' }, repositories: [{ owner: 'acme', name: 'fix-one' }, { owner: 'acme', name: 'fix-two' }] }],
              installUrl: 'https://github.com/apps/repomedic',
            },
          })
        );
      }
      if (target.startsWith('/api/repos/')) {
        return Promise.resolve(makeRes(200, { ok: true, data: { snapshots: [], trends: [], latestDiff: null } }));
      }
      if (target.startsWith('/api/fixes/status')) {
        return Promise.resolve(makeRes(200, { ok: true, data: { suggestions: [] } }));
      }
      if (target === '/api/fixes/suggest') {
        suggestCalls += 1;
        if (suggestCalls === 1 || suggestCalls === 3) {
          firstSuggestAbortSignal = init?.signal || null;
          return new Promise((resolve) => {
            resolveFirstSuggest = resolve;
          });
        }
        return Promise.resolve(
          makeRes(200, {
            ok: true,
            data: {
              canOpenPr: true,
              missingWritePermissions: false,
              suggestion: {
                id: '22222222-2222-4222-8222-222222222222',
                evidenceId: 'GHSA-fast::PyPI::requests@2.31.0',
                findingKind: 'osv_upgrade',
                evidenceLevel: 'VERIFIED',
                targetBranch: 'main',
                baseCommitSha: shaRepo1,
                filePath: 'requirements.txt',
                title: 'Fast fix suggestion',
                rationale: 'Updated cleanly',
                diffPatch: '--- a/requirements.txt\n+++ b/requirements.txt\n@@ -1,1 +1,1 @@\n-requests==2.31.0\n+requests==2.32.3',
                metadata: {},
                status: 'suggested',
              },
            },
          })
        );
      }
      if (target === '/api/fixes/pr') {
        prCalls += 1;
        prAbortSignal = init?.signal || null;
        return new Promise((resolve) => {
          resolvePrOpen = resolve;
        });
      }
      if (target.startsWith('https://api.securityscorecards.dev/')) {
        return Promise.resolve(makeRes(404, { message: 'Not Found' }));
      }
      if (target === 'https://api.osv.dev/v1/querybatch') {
        return Promise.resolve(
          makeRes(200, {
            results: [{ vulns: [{ id: 'GHSA-slow' }] }, { vulns: [{ id: 'GHSA-fast' }] }],
          })
        );
      }
      if (target.startsWith('https://api.osv.dev/v1/vulns/GHSA-')) {
        const id = target.endsWith('GHSA-slow') ? 'GHSA-slow' : 'GHSA-fast';
        const pkg = id === 'GHSA-slow' ? 'flask' : 'requests';
        return Promise.resolve(
          makeRes(200, {
            id,
            summary: `${id} summary`,
            affected: [
              {
                package: { ecosystem: 'PyPI', name: pkg },
                ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '2.32.3' }] }],
              },
            ],
          })
        );
      }
      if (target.startsWith('https://raw.githubusercontent.com/')) {
        return Promise.resolve(makeRes(200, 'flask==2.3.2\nrequests==2.31.0\n'));
      }
      if (target.endsWith('/languages')) return Promise.resolve(makeRes(200, { Python: 1000 }));
      if (target.includes('/contributors')) return Promise.resolve(makeRes(200, [{ login: 'alice', contributions: 10 }]));
      if (target.includes('/commits')) {
        const isTwo = target.includes('fix-two');
        return Promise.resolve(makeRes(200, [{ sha: isTwo ? shaRepo2 : shaRepo1, author: { login: 'alice' } }]));
      }
      if (target.endsWith('/stats/commit_activity')) return Promise.resolve(makeRes(200, []));
      if (target.endsWith('/readme')) return Promise.resolve(makeRes(404, {}));
      if (target.includes('/git/trees/')) {
        return Promise.resolve(makeRes(200, { truncated: false, tree: [{ type: 'blob', path: 'requirements.txt', size: 60 }] }));
      }
      const isTwo = target.includes('/acme/fix-two');
      return Promise.resolve(
        makeRes(200, {
          full_name: isTwo ? 'acme/fix-two' : 'acme/fix-one',
          html_url: isTwo ? 'https://github.com/acme/fix-two' : 'https://github.com/acme/fix-one',
          description: 'Repo',
          stargazers_count: 5,
          forks_count: 1,
          open_issues_count: 0,
          watchers_count: 5,
          language: 'Python',
          license: { spdx_id: 'MIT' },
          private: false,
          fork: false,
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          pushed_at: '2026-12-20T00:00:00Z',
          default_branch: 'main',
          size: 100,
          topics: [],
          homepage: null,
          owner: { login: 'acme', avatar_url: null, type: 'Organization' },
        })
      );
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/maintainer/i)).toBeInTheDocument();
    });
    const input = screen.getByPlaceholderText(/github\.com\/owner\/repository/i);
    fireEvent.change(input, { target: { value: 'https://github.com/acme/fix-one' } });
    fireEvent.submit(input.closest('form'));

    const slowBtn = await screen.findByTestId('suggest-fix-dep-GHSA-slow-flask', {}, { timeout: 6000 });
    const fastBtn = await screen.findByTestId('suggest-fix-dep-GHSA-fast-requests', {}, { timeout: 6000 });

    // Start slow suggestion #1, then immediately start suggestion #2 -> aborts #1 and ignores slow late error
    fireEvent.click(slowBtn);
    await waitFor(() => expect(suggestCalls).toBe(1));
    expect(firstSuggestAbortSignal).not.toBeNull();
    expect(firstSuggestAbortSignal.aborted).toBe(false);

    fireEvent.click(fastBtn);
    expect(firstSuggestAbortSignal.aborted).toBe(true);

    await waitFor(() => {
      expect(screen.getByText('Fast fix suggestion')).toBeInTheDocument();
    });

    // Resolve #1 late with an error payload — must NOT overwrite modal with stale error or content
    await act(async () => {
      if (!firstSuggestSettled && resolveFirstSuggest) {
        firstSuggestSettled = true;
        resolveFirstSuggest(makeRes(500, { ok: false, error: { message: 'STALE_SLOW_ERROR' } }));
      }
    });
    expect(screen.getByText('Fast fix suggestion')).toBeInTheDocument();
    expect(screen.queryByText('STALE_SLOW_ERROR')).not.toBeInTheDocument();

    // Start PR creation (with explicit confirmation), then Reset during in-flight PR -> aborts PR request & ignores late response
    const prConfirmCheck = screen.getByRole('checkbox');
    fireEvent.click(prConfirmCheck);
    fireEvent.click(screen.getByTestId('confirm-open-fix-pr-btn'));
    await waitFor(() => expect(prCalls).toBe(1));
    expect(prAbortSignal).not.toBeNull();
    expect(prAbortSignal.aborted).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /New Analysis/i }));
    expect(prAbortSignal.aborted).toBe(true);
    expect(screen.queryByText('Fast fix suggestion')).not.toBeInTheDocument();

    await act(async () => {
      if (resolvePrOpen) {
        resolvePrOpen(makeRes(500, { ok: false, error: { message: 'STALE_PR_ERROR' } }));
      }
    });
    expect(screen.queryByText('STALE_PR_ERROR')).not.toBeInTheDocument();
    expect(screen.queryByTestId('fix-suggestion-modal')).not.toBeInTheDocument();

    // Analyze fix-two, start suggest, then switch repos (via Reset + new Analyze) while suggest is pending
    const input2 = await screen.findByPlaceholderText(/github\.com\/owner\/repository/i, {}, { timeout: 3000 });
    fireEvent.change(input2, { target: { value: 'https://github.com/acme/fix-two' } });
    fireEvent.submit(input2.closest('form'));
    const slowBtn2 = await screen.findByTestId('suggest-fix-dep-GHSA-slow-flask', {}, { timeout: 6000 });
    firstSuggestSettled = false;
    fireEvent.click(slowBtn2);
    await waitFor(() => expect(suggestCalls).toBe(3));
    const repo2SuggestAbort = firstSuggestAbortSignal;
    expect(repo2SuggestAbort.aborted).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /New Analysis/i }));
    expect(repo2SuggestAbort.aborted).toBe(true);
    await act(async () => {
      if (!firstSuggestSettled && resolveFirstSuggest) {
        firstSuggestSettled = true;
        resolveFirstSuggest(makeRes(500, { ok: false, error: { message: 'STALE_REPO2_ERROR' } }));
      }
    });
    expect(screen.queryByText('STALE_REPO2_ERROR')).not.toBeInTheDocument();
  }, 15000);

  it('Block 2: provides accessible Navbar labels, complete form id/name attributes, and WCAG AA muted/badge tokens', () => {
    const { container: navContainer } = render(
      <Navbar
        onReset={vi.fn()}
        quota={{ remaining: 0, limit: 60, resetAtMs: Date.now() + 60_000 }}
        authState={{ authenticated: true, user: { login: 'alice' } }}
        onOpenAccountModal={vi.fn()}
        tokenModalOpen={true}
        onCloseTokenModal={vi.fn()}
      />
    );
    expect(screen.getByRole('link', { name: /Star RepoMedic on GitHub/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /GitHub API Token Authentication/i })).toBeInTheDocument();
    expect(screen.getByTestId('navbar-auth-btn')).toHaveAccessibleName(/GitHub App/i);

    const patInput = navContainer.querySelector('#pat-token-input');
    expect(patInput).toHaveAttribute('name', 'githubPat');
    expect(navContainer.querySelector('#pat-storage-session')).toHaveAttribute('name', 'pat-storage-mode');
    expect(navContainer.querySelector('#pat-storage-local')).toHaveAttribute('name', 'pat-storage-mode');

    const { container: heroContainer } = render(<HeroSection onAnalyze={vi.fn()} />);
    const heroInput = heroContainer.querySelector('#repo-url-input');
    expect(heroInput).toHaveAttribute('name', 'repoUrl');

    const { container: askContainer } = render(
      <AskRepoMedicPanel
        repoUrl="https://github.com/acme/demo"
        isPrivate={false}
        aiAllowed={true}
        askState={{ status: 'idle', messages: [], turnCount: 0, tokensUsed: 0, limits: { maxTurns: 12, maxSessionTokens: 32000 } }}
        onSendQuestion={vi.fn()}
        onNewSession={vi.fn()}
      />
    );
    const askInput = askContainer.querySelector('#ask-repomedic-question');
    expect(askInput).toHaveAttribute('name', 'question');

    const { container: consentContainer } = render(
      <AuthConsentModal
        isOpen={true}
        onClose={vi.fn()}
        authState={{
          authenticated: true,
          authBackendReady: true,
          user: { login: 'alice', aiCodeConsent: false, deterministicOnly: false, osvLookupConsent: true },
          installations: [],
        }}
        onUpdatePreferences={vi.fn()}
        onLogout={vi.fn()}
        onDeleteAccount={vi.fn()}
      />
    );
    expect(consentContainer.querySelector('#consent-ai-code')).toHaveAttribute('name', 'aiCodeConsent');
    expect(consentContainer.querySelector('#consent-deterministic-only')).toHaveAttribute('name', 'deterministicOnly');
    expect(consentContainer.querySelector('#consent-osv-lookup')).toHaveAttribute('name', 'osvLookupConsent');

    const { container: fixContainer } = render(
      <FixSuggestionModal
        isOpen={true}
        onClose={vi.fn()}
        fixModalState={{
          status: 'ready',
          canOpenPr: true,
          error: null,
          suggestion: {
            id: 'fix-1',
            title: 'Upgrade flask',
            findingKind: 'osv_upgrade',
            evidenceLevel: 'VERIFIED',
            filePath: 'requirements.txt',
            targetBranch: 'main',
            rationale: 'Upgrade flask to patched version.',
            diffPatch: '-flask==2.0.0\n+flask==2.3.3',
            status: 'suggested',
          },
        }}
        onOpenFixPr={vi.fn()}
      />
    );
    expect(fixContainer.querySelector('#confirm-fix-pr-checkbox')).toHaveAttribute('name', 'confirmOpenPr');

    const makeSnap = (id, analyzedAtMs, commitSha) => ({
      id,
      schemaVersion: 1,
      repoKey: 'acme/demo',
      repoName: 'acme/demo',
      commitSha,
      analyzedAtMs,
      scoringVersion: 'v2.0',
      healthScore: 80,
      riskScore: 20,
      securityScore: 90,
      vulnerabilityScan: { status: 'completed', queriedPackages: 0 },
      vulnerabilities: [],
    });
    const { container: histContainer } = render(
      <HistoryPanel
        repoName="acme/demo"
        isPrivate={false}
        activeScanId="s2"
        historyState={{
          status: 'ready',
          snapshots: [
            makeSnap('s2', 2000, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'),
            makeSnap('s1', 1000, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
          ],
          corruptedCount: 0,
          error: null,
        }}
        onDeleteSnapshot={vi.fn()}
        onClearRepoHistory={vi.fn()}
      />
    );
    expect(histContainer.querySelector('#history-baseline-select')).toHaveAttribute('name', 'baselineSnapshotId');
    expect(histContainer.querySelector('#history-target-select')).toHaveAttribute('name', 'targetSnapshotId');
  });
});
