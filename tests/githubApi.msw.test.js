import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import {
  analyzeRepo,
  classifyGitHubError,
  clearEtagCache,
  clearStoredPat,
  createRequestBudget,
  DEFAULT_SCAN_REQUEST_BUDGET,
  fetchCommitActivity,
  fetchMaintenanceDetails,
  getEtagCacheSize,
  getLatestRateLimit,
  getStoredPatInfo,
  GHError,
  isRateLimitBlocked,
  OPTIONAL_REQUEST_CONCURRENCY,
  resetLatestRateLimit,
  saveStoredPat,
} from '../src/services/githubApi.js';
import { buildAnalysis } from '../src/services/repoInsights.js';

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: 'error' });
});

afterEach(() => {
  server.resetHandlers();
  clearStoredPat();
  clearEtagCache();
  resetLatestRateLimit();
});

afterAll(() => {
  server.close();
});

const baseRepoPayload = {
  full_name: 'acme/msw-repo',
  html_url: 'https://github.com/acme/msw-repo',
  description: 'Repository verified with MSW.',
  stargazers_count: 150,
  forks_count: 20,
  open_issues_count: 4,
  watchers_count: 150,
  language: 'JavaScript',
  license: { spdx_id: 'MIT', name: 'MIT License' },
  private: false,
  fork: false,
  created_at: '2025-01-01T00:00:00Z',
  updated_at: '2026-12-19T00:00:00Z',
  pushed_at: '2026-12-19T00:00:00Z',
  default_branch: 'main',
  size: 120,
  topics: ['vitest', 'msw'],
  homepage: 'https://example.com',
  owner: { login: 'acme', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4', type: 'Organization' },
  subscribers_count: 8,
};

function installStandardHandlers({ activityResponse, treeResponse } = {}) {
  server.use(
    http.get('https://api.github.com/repos/acme/msw-repo', () =>
      HttpResponse.json(baseRepoPayload, {
        status: 200,
        headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '54' },
      })
    ),
    http.get('https://api.github.com/repos/acme/msw-repo/languages', () =>
      HttpResponse.json({ JavaScript: 8000, CSS: 2000 })
    ),
    http.get('https://api.github.com/repos/acme/msw-repo/contributors', () =>
      HttpResponse.json([{ login: 'alice', contributions: 30 }])
    ),
    http.get('https://api.github.com/repos/acme/msw-repo/commits', () =>
      HttpResponse.json([{ sha: '1234567890abcdef' }])
    ),
    http.get('https://api.github.com/repos/acme/msw-repo/stats/commit_activity', () =>
      activityResponse
        ? activityResponse()
        : HttpResponse.json([{ week: 1700000000, total: 5 }, { week: 1700604800, total: 3 }])
    ),
    http.get('https://api.github.com/repos/acme/msw-repo/readme', () =>
      HttpResponse.json({ content: btoa('# MSW Repo\nClean README content.') })
    ),
    http.get('https://api.github.com/repos/acme/msw-repo/git/trees/HEAD', () =>
      treeResponse
        ? treeResponse()
        : HttpResponse.json({
            truncated: false,
            tree: [
              { type: 'blob', path: 'src/index.js', sha: 'aaa' },
              { type: 'blob', path: 'tests/index.test.js', sha: 'bbb' },
            ],
          })
    )
  );
}

describe('githubApi MSW integration', () => {
  it('fetches and normalizes repository data and availability metadata on HTTP 200', async () => {
    installStandardHandlers();

    const result = await analyzeRepo('acme', 'msw-repo');
    expect(result.repoName).toBe('acme/msw-repo');
    expect(result.readmeText).toContain('Clean README content');
    expect(result.availability.readme).toBe('available');
    expect(result.availability.fileTree).toBe('available');
    expect(result.availability.commitActivity).toBe('available');
    expect(result.fileTreeState).toBe('complete');
    expect(result.weeklyActivity).toHaveLength(2);
  });

  it('handles HTTP 202 commit activity without auto-retrying and retries once manually', async () => {
    let calls = 0;
    installStandardHandlers({
      activityResponse: () => {
        calls += 1;
        if (calls === 1) return HttpResponse.json({}, { status: 202 });
        return HttpResponse.json([{ week: 1700000000, total: 7 }]);
      },
    });

    const initial = await analyzeRepo('acme', 'msw-repo');
    expect(calls).toBe(1);
    expect(initial.commitActivityStatus).toBe('unavailable');
    expect(initial.commitActivityDetail).toBe('computing_202');

    const retried = await fetchCommitActivity('acme', 'msw-repo');
    expect(calls).toBe(2);
    expect(retried.commitActivityStatus).toBe('available');
    expect(retried.weeklyActivity).toHaveLength(1);
  });

  it('throws GHError with rate-limit / not-found metadata on 404 and 403 rate limits', async () => {
    server.use(
      http.get('https://api.github.com/repos/acme/missing', () =>
        HttpResponse.json({ message: 'Not Found' }, { status: 404 })
      ),
      http.get('https://api.github.com/repos/acme/missing/*', () =>
        HttpResponse.json({ message: 'Not Found' }, { status: 404 })
      ),
      http.get('https://api.github.com/repos/acme/limited', () =>
        HttpResponse.json(
          { message: 'API rate limit exceeded' },
          {
            status: 403,
            headers: {
              'x-ratelimit-limit': '60',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': '1800000000',
            },
          }
        )
      ),
      http.get('https://api.github.com/repos/acme/limited/*', () =>
        HttpResponse.json(
          { message: 'API rate limit exceeded' },
          { status: 403, headers: { 'x-ratelimit-remaining': '0' } }
        )
      )
    );

    await expect(analyzeRepo('acme', 'missing')).rejects.toMatchObject({
      name: 'GHError',
      status: 404,
      code: 'not_found',
    });

    try {
      await analyzeRepo('acme', 'limited');
      expect.unreachable('Expected rate limit error');
    } catch (err) {
      expect(err).toBeInstanceOf(GHError);
      expect(err.code).toBe('rate_limit');
      expect(err.rateLimit?.remaining).toBe(0);
    }

    expect(classifyGitHubError(403, 'You have exceeded a secondary rate limit', { remaining: 50 })).toBe(
      'secondary_rate_limit'
    );
    expect(getLatestRateLimit()).toMatchObject({ remaining: 0 });
  });

  it('stores PAT in sessionStorage by default, prevents cross-store stale tokens, and records live quota headers', async () => {
    saveStoredPat('ghp_session_secret_123', 'session');
    expect(getStoredPatInfo()).toEqual({ token: 'ghp_session_secret_123', storage: 'session' });
    expect(sessionStorage.getItem('repomedic_pat')).toBe('ghp_session_secret_123');
    expect(localStorage.getItem('repomedic_pat')).toBeNull();

    saveStoredPat('ghp_local_secret_456', 'local');
    expect(getStoredPatInfo()).toEqual({ token: 'ghp_local_secret_456', storage: 'local' });
    expect(sessionStorage.getItem('repomedic_pat')).toBeNull();
    expect(localStorage.getItem('repomedic_pat')).toBe('ghp_local_secret_456');

    let seenAuth = null;
    server.use(
      http.get('https://api.github.com/repos/acme/msw-repo', ({ request }) => {
        seenAuth = request.headers.get('authorization');
        return HttpResponse.json(baseRepoPayload, {
          status: 200,
          headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4992' },
        });
      }),
      http.get('https://api.github.com/repos/acme/msw-repo/languages', () => HttpResponse.json({})),
      http.get('https://api.github.com/repos/acme/msw-repo/contributors', () => HttpResponse.json([])),
      http.get('https://api.github.com/repos/acme/msw-repo/commits', () => HttpResponse.json([])),
      http.get('https://api.github.com/repos/acme/msw-repo/stats/commit_activity', () => HttpResponse.json([])),
      http.get('https://api.github.com/repos/acme/msw-repo/readme', () => HttpResponse.json({}, { status: 404 })),
      http.get('https://api.github.com/repos/acme/msw-repo/git/trees/HEAD', () =>
        HttpResponse.json({ truncated: false, tree: [] })
      )
    );

    saveStoredPat('ghp_active_session_789', 'session');
    await analyzeRepo('acme', 'msw-repo');
    expect(seenAuth).toBe('Bearer ghp_active_session_789');
    expect(getLatestRateLimit()).toMatchObject({ limit: 5000, remaining: 4992 });
  });

  it('enforces per-scan request budget, stops when rate-limit quota hits zero, and fails fast at zero budget', async () => {
    const requestedPaths = [];
    server.use(
      http.get('https://api.github.com/repos/acme/budget-repo', ({ request }) => {
        requestedPaths.push(new URL(request.url).pathname);
        return HttpResponse.json(
          { ...baseRepoPayload, full_name: 'acme/budget-repo' },
          { status: 200, headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '50' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/budget-repo/*', ({ request }) => {
        requestedPaths.push(new URL(request.url).pathname);
        if (request.url.includes('/git/trees/')) {
          return HttpResponse.json({ truncated: false, tree: [{ type: 'blob', path: 'src/app.js' }] });
        }
        if (request.url.includes('/readme')) {
          return HttpResponse.json({ content: btoa('# Budget Repo\nEnough content for README.') });
        }
        return HttpResponse.json({});
      })
    );

    const capped = await analyzeRepo('acme', 'budget-repo', { requestBudget: 3 });
    expect(capped.requestBudget.limit).toBe(3);
    expect(capped.requestBudget.used).toBe(3);
    expect(capped.requestBudget.remaining).toBe(0);
    expect(capped.requestBudget.skippedCount).toBe(4);
    expect(requestedPaths).toEqual([
      '/repos/acme/budget-repo',
      '/repos/acme/budget-repo/git/trees/HEAD',
      '/repos/acme/budget-repo/readme',
    ]);
    expect(capped.availability.fileTree).toBe('available');
    expect(capped.availability.readme).toBe('available');
    expect(capped.availability.techStack).toBe('unavailable');
    expect(capped.availability.commitActivity).toBe('unavailable');
    expect(capped.availability.contributors).toBe('unavailable');

    const exhaustedBudget = createRequestBudget(DEFAULT_SCAN_REQUEST_BUDGET);
    while (exhaustedBudget.tryConsume('/dummy')) {
      // exhaust deterministically
    }
    await expect(
      analyzeRepo('acme', 'budget-repo', { budget: exhaustedBudget })
    ).rejects.toMatchObject({ name: 'GHError', code: 'budget_exhausted' });

    const quotaZeroPaths = [];
    server.use(
      http.get('https://api.github.com/repos/acme/quota-zero', ({ request }) => {
        quotaZeroPaths.push(new URL(request.url).pathname);
        return HttpResponse.json(
          { ...baseRepoPayload, full_name: 'acme/quota-zero' },
          { status: 200, headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '0' } }
        );
      })
    );
    const quotaStopped = await analyzeRepo('acme', 'quota-zero');
    expect(quotaZeroPaths).toEqual(['/repos/acme/quota-zero']);
    expect(quotaStopped.requestBudget.quotaExhausted).toBe(true);
    expect(quotaStopped.requestBudget.skippedCount).toBe(6);
  });

  it('stores ETags, sends If-None-Match on subsequent scans, handles HTTP 304 without error, and excludes private/sensitive responses', async () => {
    const seenIfNoneMatch = { repo: [], tree: [], priv: [], noStore: [] };
    let repoHits = 0;
    let treeHits = 0;

    server.use(
      http.get('https://api.github.com/repos/acme/cached-repo', ({ request }) => {
        repoHits += 1;
        seenIfNoneMatch.repo.push(request.headers.get('if-none-match'));
        if (request.headers.get('if-none-match') === '"etag-repo-1"') {
          return new HttpResponse(null, {
            status: 304,
            headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '59' },
          });
        }
        return HttpResponse.json(
          { ...baseRepoPayload, full_name: 'acme/cached-repo', private: false },
          { status: 200, headers: { ETag: '"etag-repo-1"' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/cached-repo/git/trees/HEAD', ({ request }) => {
        treeHits += 1;
        seenIfNoneMatch.tree.push(request.headers.get('if-none-match'));
        if (request.headers.get('if-none-match') === '"etag-tree-1"') {
          return new HttpResponse(null, { status: 304 });
        }
        return HttpResponse.json(
          { truncated: false, tree: [{ type: 'blob', path: 'src/main.js', sha: '111' }] },
          { status: 200, headers: { ETag: '"etag-tree-1"' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/cached-repo/languages', () =>
        HttpResponse.json({ JavaScript: 1000 }, { status: 200, headers: { 'Cache-Control': 'no-store', ETag: '"no-store-etag"' } })
      ),
      http.get('https://api.github.com/repos/acme/cached-repo/contributors', () => HttpResponse.json([])),
      http.get('https://api.github.com/repos/acme/cached-repo/commits', () =>
        HttpResponse.json([{ sha: '0123456789abcdef0123456789abcdef01234567' }])
      ),
      http.get('https://api.github.com/repos/acme/cached-repo/stats/commit_activity', () => HttpResponse.json([])),
      http.get('https://api.github.com/repos/acme/cached-repo/readme', () =>
        HttpResponse.json({ content: btoa('# Cached\nREADME cached test.') })
      )
    );

    const first = await analyzeRepo('acme', 'cached-repo');
    expect(repoHits).toBe(1);
    expect(treeHits).toBe(1);
    expect(first.requestBudget.cacheHits304).toBe(0);
    // repo + tree cached, but Cache-Control: no-store languages was excluded
    expect(getEtagCacheSize()).toBe(2);

    const second = await analyzeRepo('acme', 'cached-repo');
    expect(seenIfNoneMatch.repo).toEqual([null, '"etag-repo-1"']);
    expect(seenIfNoneMatch.tree).toEqual([null, '"etag-tree-1"']);
    expect(second.repoName).toBe('acme/cached-repo');
    expect(second.fileTree).toHaveLength(1);
    expect(second.requestBudget.cacheHits304).toBe(2);
    expect(sessionStorage.length).toBe(0);
    expect(localStorage.length).toBe(0);

    clearEtagCache();
    server.use(
      http.get('https://api.github.com/repos/acme/private-repo', ({ request }) => {
        seenIfNoneMatch.priv.push(request.headers.get('if-none-match'));
        return HttpResponse.json(
          { ...baseRepoPayload, full_name: 'acme/private-repo', private: true },
          { status: 200, headers: { ETag: '"priv-etag"', 'Cache-Control': 'private, max-age=60' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/private-repo/*', ({ request }) => {
        seenIfNoneMatch.noStore.push(request.headers.get('if-none-match'));
        return HttpResponse.json([], { status: 200, headers: { ETag: '"sub-priv-etag"' } });
      })
    );

    saveStoredPat('ghp_private_session_token', 'session');
    await analyzeRepo('acme', 'private-repo');
    await analyzeRepo('acme', 'private-repo');
    expect(getEtagCacheSize()).toBe(0);
    expect(seenIfNoneMatch.priv).toEqual([null, null]);
    expect(seenIfNoneMatch.noStore.every((v) => v === null)).toBe(true);
  });

  it('preserves full commit SHA and computes accurate contributor counts without subscribers_count', async () => {
    const fullSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    server.use(
      http.get('https://api.github.com/repos/acme/paginated-repo', () =>
        HttpResponse.json({ ...baseRepoPayload, full_name: 'acme/paginated-repo', subscribers_count: 999 })
      ),
      http.get('https://api.github.com/repos/acme/paginated-repo/languages', () => HttpResponse.json({ JavaScript: 500 })),
      http.get('https://api.github.com/repos/acme/paginated-repo/commits', () =>
        HttpResponse.json([{ sha: fullSha }])
      ),
      http.get('https://api.github.com/repos/acme/paginated-repo/stats/commit_activity', () => HttpResponse.json([])),
      http.get('https://api.github.com/repos/acme/paginated-repo/readme', () => HttpResponse.json({}, { status: 404 })),
      http.get('https://api.github.com/repos/acme/paginated-repo/git/trees/HEAD', () =>
        HttpResponse.json({ truncated: false, tree: [{ type: 'blob', path: 'index.js' }] })
      ),
      http.get('https://api.github.com/repos/acme/paginated-repo/contributors', ({ request }) => {
        const page = new URL(request.url).searchParams.get('page');
        if (page === '4') {
          return HttpResponse.json([
            { login: 'u16', contributions: 2 },
            { login: 'u17', contributions: 1 },
            { login: 'u18', contributions: 1 },
          ]);
        }
        return HttpResponse.json(
          Array.from({ length: 5 }, (_, idx) => ({ login: `u${idx + 1}`, contributions: 10 - idx })),
          {
            status: 200,
            headers: {
              Link: '<https://api.github.com/repos/acme/paginated-repo/contributors?per_page=5&anon=1&page=2>; rel="next", <https://api.github.com/repos/acme/paginated-repo/contributors?per_page=5&anon=1&page=4>; rel="last"',
            },
          }
        );
      })
    );

    const raw = await analyzeRepo('acme', 'paginated-repo');
    expect(raw.lastCommitSha).toBe(fullSha);
    expect(raw.lastCommitSha).toHaveLength(40);
    expect(raw.totalContributors).toBe(18);
    expect(raw.availability.contributors).toBe('available');
    expect(raw.contributorCountDetail).toBe('exact_paginated');
    expect(raw.requestBudget.used).toBe(8);

    const analysis = buildAnalysis(raw, { nowMs: Date.UTC(2026, 11, 24) });
    expect(analysis.lastCommitSha).toBe(fullSha);
    expect(analysis.contributors).toBe(18);
    expect(analysis.contributorsStatus).toBe('available');

    // Contributors error must return null (unavailable), never subscribers_count (999)
    server.use(
      http.get('https://api.github.com/repos/acme/paginated-repo/contributors', () =>
        HttpResponse.json({ message: 'Internal Server Error' }, { status: 500 })
      )
    );
    const failedContribRaw = await analyzeRepo('acme', 'paginated-repo');
    expect(failedContribRaw.totalContributors).toBeNull();
    expect(failedContribRaw.availability.contributors).toBe('unavailable');
    const failedAnalysis = buildAnalysis(failedContribRaw, { nowMs: Date.UTC(2026, 11, 24) });
    expect(failedAnalysis.contributors).toBeNull();
    expect(failedAnalysis.contributorsStatus).toBe('unavailable');
  });

  it('restores cached Link header on HTTP 304 for paginated contributors and clears ETag cache on PAT changes', async () => {
    server.use(
      http.get('https://api.github.com/repos/acme/link304-repo', ({ request }) => {
        if (request.headers.get('if-none-match') === '"repo-link304"') {
          return new HttpResponse(null, { status: 304 });
        }
        return HttpResponse.json(
          { ...baseRepoPayload, full_name: 'acme/link304-repo', private: false },
          { status: 200, headers: { ETag: '"repo-link304"' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/link304-repo/languages', () => HttpResponse.json({ JavaScript: 100 })),
      http.get('https://api.github.com/repos/acme/link304-repo/commits', () =>
        HttpResponse.json([{ sha: 'b'.repeat(40) }])
      ),
      http.get('https://api.github.com/repos/acme/link304-repo/stats/commit_activity', () => HttpResponse.json([])),
      http.get('https://api.github.com/repos/acme/link304-repo/readme', () => HttpResponse.json({}, { status: 404 })),
      http.get('https://api.github.com/repos/acme/link304-repo/git/trees/HEAD', () =>
        HttpResponse.json({ truncated: false, tree: [{ type: 'blob', path: 'index.js' }] })
      ),
      http.get('https://api.github.com/repos/acme/link304-repo/contributors', ({ request }) => {
        const page = new URL(request.url).searchParams.get('page');
        const ifNoneMatch = request.headers.get('if-none-match');
        if (page === '4') {
          if (ifNoneMatch === '"c-p4"') {
            return new HttpResponse(null, { status: 304 });
          }
          return HttpResponse.json(
            [
              { login: 'u16', contributions: 2 },
              { login: 'u17', contributions: 1 },
              { login: 'u18', contributions: 1 },
            ],
            { status: 200, headers: { ETag: '"c-p4"' } }
          );
        }
        if (ifNoneMatch === '"c-p1"') {
          // 304 omits Link header intentionally — cached Link must be restored
          return new HttpResponse(null, { status: 304 });
        }
        return HttpResponse.json(
          Array.from({ length: 5 }, (_, idx) => ({ login: `u${idx + 1}`, contributions: 10 - idx })),
          {
            status: 200,
            headers: {
              ETag: '"c-p1"',
              Link: '<https://api.github.com/repos/acme/link304-repo/contributors?per_page=5&anon=1&page=2>; rel="next", <https://api.github.com/repos/acme/link304-repo/contributors?per_page=5&anon=1&page=4>; rel="last"',
            },
          }
        );
      })
    );

    const scan1 = await analyzeRepo('acme', 'link304-repo');
    expect(scan1.totalContributors).toBe(18);
    expect(scan1.contributorCountDetail).toBe('exact_paginated');
    expect(getEtagCacheSize()).toBeGreaterThan(0);

    const scan2 = await analyzeRepo('acme', 'link304-repo');
    expect(scan2.totalContributors).toBe(18);
    expect(scan2.contributorCountDetail).toBe('exact_paginated');
    expect(scan2.requestBudget.cacheHits304).toBe(3);

    // PAT save & clear must flush cached ETag entries
    saveStoredPat('ghp_new_pat_clear_test', 'session');
    expect(getEtagCacheSize()).toBe(0);

    await analyzeRepo('acme', 'link304-repo');
    expect(getEtagCacheSize()).toBeGreaterThan(0);

    clearStoredPat();
    expect(getEtagCacheSize()).toBe(0);
  });

  it('handles rel="last" page=1 and reused quotaExhausted budgets without extra HTTP calls', async () => {
    let networkHits = 0;
    server.use(
      http.get('https://api.github.com/repos/acme/page1-repo', () => {
        networkHits += 1;
        return HttpResponse.json({ ...baseRepoPayload, full_name: 'acme/page1-repo' });
      }),
      http.get('https://api.github.com/repos/acme/page1-repo/languages', () => {
        networkHits += 1;
        return HttpResponse.json({ JavaScript: 500 });
      }),
      http.get('https://api.github.com/repos/acme/page1-repo/commits', () => {
        networkHits += 1;
        return HttpResponse.json([{ sha: 'c'.repeat(40) }]);
      }),
      http.get('https://api.github.com/repos/acme/page1-repo/stats/commit_activity', () => {
        networkHits += 1;
        return HttpResponse.json([]);
      }),
      http.get('https://api.github.com/repos/acme/page1-repo/readme', () => {
        networkHits += 1;
        return HttpResponse.json({}, { status: 404 });
      }),
      http.get('https://api.github.com/repos/acme/page1-repo/git/trees/HEAD', () => {
        networkHits += 1;
        return HttpResponse.json({ truncated: false, tree: [{ type: 'blob', path: 'index.js' }] });
      }),
      http.get('https://api.github.com/repos/acme/page1-repo/contributors', () => {
        networkHits += 1;
        return HttpResponse.json(
          [{ login: 'alice', contributions: 9 }, { login: 'bob', contributions: 4 }],
          {
            status: 200,
            headers: {
              Link: '<https://api.github.com/repos/acme/page1-repo/contributors?per_page=5&anon=1&page=1>; rel="last"',
            },
          }
        );
      })
    );

    const page1Res = await analyzeRepo('acme', 'page1-repo');
    expect(page1Res.totalContributors).toBe(2);
    expect(page1Res.availability.contributors).toBe('available');
    expect(page1Res.contributorCountDetail).toBe('exact');

    const hitsBeforeExhausted = networkHits;
    const quotaBudget = createRequestBudget(DEFAULT_SCAN_REQUEST_BUDGET);
    quotaBudget.markQuotaExhausted();

    const retryGraceful = await fetchCommitActivity('acme', 'page1-repo', { budget: quotaBudget });
    expect(retryGraceful.skippedByBudget).toBe(true);
    expect(retryGraceful.skipReason).toBe('rate_limit_exhausted');
    expect(retryGraceful.quotaExhausted).toBe(true);
    expect(retryGraceful.commitActivityStatus).toBe('unavailable');
    expect(networkHits).toBe(hitsBeforeExhausted);

    await expect(analyzeRepo('acme', 'page1-repo', { budget: quotaBudget })).rejects.toMatchObject({
      name: 'GHError',
      code: 'rate_limit',
    });
    expect(networkHits).toBe(hitsBeforeExhausted);
    const snap = quotaBudget.snapshot();
    expect(snap.quotaExhausted).toBe(true);
    expect(snap.skippedPaths.every((entry) => entry.reason === 'rate_limit_exhausted')).toBe(true);
  });

  it('keeps analyzeRepo within 8-request budget when contributors paginate (>100) and computes maintenance details within dedicated 5-request budget', async () => {
    const requestedUrls = [];
    server.use(
      http.get('https://api.github.com/repos/acme/maint-budget', () =>
        HttpResponse.json({
          full_name: 'acme/maint-budget',
          html_url: 'https://github.com/acme/maint-budget',
          description: 'Maintenance budget test repo',
          stargazers_count: 50,
          forks_count: 5,
          open_issues_count: 12,
          watchers_count: 50,
          language: 'JavaScript',
          license: { spdx_id: 'MIT' },
          private: false,
          fork: false,
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2026-05-20T00:00:00Z',
          pushed_at: '2026-05-20T00:00:00Z',
          default_branch: 'main',
          size: 500,
          topics: ['testing'],
          owner: { login: 'acme', type: 'Organization', avatar_url: null },
        })
      ),
      http.get('https://api.github.com/repos/acme/maint-budget/languages', ({ request }) => {
        requestedUrls.push(request.url);
        return HttpResponse.json({ JavaScript: 1200 });
      }),
      http.get('https://api.github.com/repos/acme/maint-budget/contributors', ({ request }) => {
        requestedUrls.push(request.url);
        const page = new URL(request.url).searchParams.get('page');
        if (page === '2') {
          return HttpResponse.json([{ login: 'tail-user', contributions: 1 }]);
        }
        return HttpResponse.json(
          [{ login: 'lead-user', contributions: 200 }],
          {
            headers: {
              Link: '<https://api.github.com/repos/acme/maint-budget/contributors?per_page=100&anon=1&page=2>; rel="next", <https://api.github.com/repos/acme/maint-budget/contributors?per_page=100&anon=1&page=2>; rel="last"',
            },
          }
        );
      }),
      http.get('https://api.github.com/repos/acme/maint-budget/commits', ({ request }) => {
        requestedUrls.push(request.url);
        return HttpResponse.json([
          { sha: 'abcdef1234567890abcdef1234567890abcdef12', author: { login: 'lead-user' } },
        ]);
      }),
      http.get('https://api.github.com/repos/acme/maint-budget/stats/commit_activity', ({ request }) => {
        requestedUrls.push(request.url);
        return HttpResponse.json([{ week: 1700000000, total: 3 }]);
      }),
      http.get('https://api.github.com/repos/acme/maint-budget/readme', ({ request }) => {
        requestedUrls.push(request.url);
        return new HttpResponse(null, { status: 404 });
      }),
      http.get('https://api.github.com/repos/acme/maint-budget/git/trees/HEAD', ({ request }) => {
        requestedUrls.push(request.url);
        return HttpResponse.json({ truncated: false, tree: [{ path: 'src/index.js', type: 'blob', size: 10 }] });
      }),
      http.get('https://api.github.com/repos/acme/maint-budget/pulls', ({ request }) => {
        requestedUrls.push(request.url);
        if (request.headers.get('if-none-match') === '"pulls-v1"') {
          return new HttpResponse(null, { status: 304 });
        }
        return HttpResponse.json(
          [{ created_at: '2026-05-01T00:00:00Z', merged_at: '2026-05-01T02:00:00Z' }],
          { headers: { ETag: '"pulls-v1"' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/maint-budget/issues', ({ request }) => {
        requestedUrls.push(request.url);
        const state = new URL(request.url).searchParams.get('state');
        if (state === 'closed') {
          if (request.headers.get('if-none-match') === '"closed-issues-v1"') {
            return new HttpResponse(null, { status: 304 });
          }
          return HttpResponse.json(
            [{ created_at: '2026-05-01T00:00:00Z', closed_at: '2026-05-01T05:00:00Z' }],
            { headers: { ETag: '"closed-issues-v1"' } }
          );
        }
        if (request.headers.get('if-none-match') === '"open-issues-v1"') {
          return new HttpResponse(null, { status: 304 });
        }
        return HttpResponse.json(
          [{ id: 1, updated_at: '2026-01-01T00:00:00Z' }],
          { headers: { ETag: '"open-issues-v1"' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/maint-budget/releases', ({ request }) => {
        requestedUrls.push(request.url);
        if (request.headers.get('if-none-match') === '"releases-v1"') {
          return new HttpResponse(null, { status: 304 });
        }
        return HttpResponse.json(
          [{ tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: '2026-05-01T00:00:00Z' }],
          { headers: { ETag: '"releases-v1"' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/maint-budget/community/profile', ({ request }) => {
        requestedUrls.push(request.url);
        if (request.headers.get('if-none-match') === '"community-v1"') {
          return new HttpResponse(null, { status: 304 });
        }
        return HttpResponse.json(
          { health_percentage: 90, files: { readme: {}, license: {} } },
          { headers: { ETag: '"community-v1"' } }
        );
      })
    );

    const initial = await analyzeRepo('acme', 'maint-budget');
    expect(initial.requestBudget.used).toBeLessThanOrEqual(8);
    expect(initial.contributorsHasNext).toBe(true);
    expect(initial.totalContributors).toBe(101);

    const details = await fetchMaintenanceDetails('acme', 'maint-budget', {
      nowMs: Date.parse('2026-06-01T00:00:00Z'),
      openIssues: 12,
      openIssuesAvailable: true,
    });
    expect(details.detailsStatus).toBe('completed');
    expect(details.budget.limit).toBe(5);
    expect(details.budget.used).toBe(5);

    const cachedDetails = await fetchMaintenanceDetails('acme', 'maint-budget', {
      nowMs: Date.parse('2026-06-01T00:00:00Z'),
      openIssues: 12,
      openIssuesAvailable: true,
    });
    expect(cachedDetails.budget.cacheHits304).toBe(5);
    expect(requestedUrls.some((u) => u.includes('pulls'))).toBe(true);
  });

  it('continues on single endpoint 500 in fetchMaintenanceDetails, halts immediately on 429, and honors AbortSignal', async () => {
    let issuesOpenCalled = 0;
    let releasesCalledAfterRateLimit = 0;

    server.use(
      http.get('https://api.github.com/repos/acme/maint-partial/pulls', () =>
        new HttpResponse(JSON.stringify({ message: 'Server Error' }), { status: 500 })
      ),
      http.get('https://api.github.com/repos/acme/maint-partial/issues', () => {
        issuesOpenCalled += 1;
        return HttpResponse.json([]);
      }),
      http.get('https://api.github.com/repos/acme/maint-partial/releases', () => HttpResponse.json([])),
      http.get('https://api.github.com/repos/acme/maint-partial/community/profile', () =>
        new HttpResponse(null, { status: 404 })
      )
    );

    const partial = await fetchMaintenanceDetails('acme', 'maint-partial', {
      nowMs: Date.parse('2026-06-01T00:00:00Z'),
      openIssues: 0,
      openIssuesAvailable: true,
    });
    expect(partial.detailsStatus).toBe('partial');
    expect(partial.endpoints.closedPulls.status).toBe('unavailable');
    expect(partial.endpoints.closedIssues.status).toBe('available');
    expect(partial.endpoints.openIssues.status).toBe('available');
    expect(partial.endpoints.openIssues.reason).toBe('zero_open_issues_confirmed');
    expect(partial.endpoints.communityProfile.reason).toBe('not_applicable_404');
    expect(issuesOpenCalled).toBe(1); // closed only; open skipped because openIssues === 0

    server.use(
      http.get('https://api.github.com/repos/acme/maint-rl/pulls', () =>
        new HttpResponse(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 429,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' },
        })
      ),
      http.get('https://api.github.com/repos/acme/maint-rl/releases', () => {
        releasesCalledAfterRateLimit += 1;
        return HttpResponse.json([]);
      })
    );

    const rlRes = await fetchMaintenanceDetails('acme', 'maint-rl', {
      nowMs: Date.parse('2026-06-01T00:00:00Z'),
    });
    expect(rlRes.detailsStatus).toBe('failed');
    expect(rlRes.budget.quotaExhausted).toBe(true);
    expect(rlRes.endpoints.releases.reason).toBe('rate_limit_exhausted');
    expect(releasesCalledAfterRateLimit).toBe(0);

    const abortController = new AbortController();
    abortController.abort();
    await expect(
      fetchMaintenanceDetails('acme', 'maint-rl', { signal: abortController.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('aborts analyzeRepo cleanly via AbortSignal, halts queued concurrency-3 calls on mid-burst 403 rate limit, preserves ETag on 403 rate limit vs 403 forbidden, resets stale quota on PAT changes, and times out stalled fetches', async () => {
    // 1. Pre-aborted AbortSignal aborts before hitting network
    const preAbort = new AbortController();
    preAbort.abort();
    await expect(analyzeRepo('acme', 'abort-repo', { signal: preAbort.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });

    // 2. Bounded concurrency stops queued optional calls (commit_activity, contributors, commits) on 403 rate limit
    expect(OPTIONAL_REQUEST_CONCURRENCY).toBe(3);
    const requestedPaths = [];
    server.use(
      http.get('https://api.github.com/repos/acme/burst-rl', ({ request }) => {
        requestedPaths.push(new URL(request.url).pathname);
        return HttpResponse.json(
          { ...baseRepoPayload, full_name: 'acme/burst-rl' },
          { status: 200, headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '5', ETag: '"repo-etag-1"' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/burst-rl/git/trees/HEAD', ({ request }) => {
        requestedPaths.push(new URL(request.url).pathname);
        return HttpResponse.json({ truncated: false, tree: [{ type: 'blob', path: 'index.js' }] });
      }),
      http.get('https://api.github.com/repos/acme/burst-rl/readme', ({ request }) => {
        requestedPaths.push(new URL(request.url).pathname);
        return HttpResponse.json(
          { message: 'API rate limit exceeded' },
          { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/burst-rl/languages', ({ request }) => {
        requestedPaths.push(new URL(request.url).pathname);
        return HttpResponse.json({ JavaScript: 100 });
      }),
      http.get('https://api.github.com/repos/acme/burst-rl/stats/commit_activity', ({ request }) => {
        requestedPaths.push(new URL(request.url).pathname);
        return HttpResponse.json([]);
      }),
      http.get('https://api.github.com/repos/acme/burst-rl/contributors', ({ request }) => {
        requestedPaths.push(new URL(request.url).pathname);
        return HttpResponse.json([]);
      }),
      http.get('https://api.github.com/repos/acme/burst-rl/commits', ({ request }) => {
        requestedPaths.push(new URL(request.url).pathname);
        return HttpResponse.json([]);
      })
    );

    const burstRes = await analyzeRepo('acme', 'burst-rl', { concurrency: 1 });
    expect(requestedPaths).toEqual([
      '/repos/acme/burst-rl',
      '/repos/acme/burst-rl/git/trees/HEAD',
      '/repos/acme/burst-rl/readme',
    ]);
    expect(burstRes.requestBudget.quotaExhausted).toBe(true);
    expect(burstRes.requestBudget.skippedCount).toBe(4);
    expect(burstRes.commitActivitySkipReason).toBe('rate_limit_exhausted');

    // 3. ETag cache preserved on 403 rate_limit so later retry hits 304, evicted on 403 forbidden
    let repo304Count = 0;
    server.use(
      http.get('https://api.github.com/repos/acme/etag-rl', ({ request }) => {
        if (request.headers.get('if-none-match') === '"etag-public-1"') {
          repo304Count += 1;
          if (repo304Count === 1) {
            return HttpResponse.json(
              { message: 'API rate limit exceeded' },
              { status: 403, headers: { 'x-ratelimit-remaining': '0' } }
            );
          }
          return new HttpResponse(null, { status: 304, headers: { 'x-ratelimit-remaining': '59' } });
        }
        return HttpResponse.json(
          { ...baseRepoPayload, full_name: 'acme/etag-rl', private: false },
          { status: 200, headers: { ETag: '"etag-public-1"' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/etag-rl/*', () => HttpResponse.json([]))
    );

    await analyzeRepo('acme', 'etag-rl');
    await expect(analyzeRepo('acme', 'etag-rl')).rejects.toMatchObject({ code: 'rate_limit' });
    const afterRecover = await analyzeRepo('acme', 'etag-rl');
    expect(afterRecover.requestBudget.cacheHits304).toBe(1);

    // 403 forbidden (remaining > 0) evicts cached ETag
    let sawIfNoneMatchAfterForbidden = 'unset';
    server.use(
      http.get('https://api.github.com/repos/acme/etag-forbidden', ({ request }) => {
        const inm = request.headers.get('if-none-match');
        if (inm === '"etag-forb-1"') {
          return HttpResponse.json(
            { message: 'Repository access blocked' },
            { status: 403, headers: { 'x-ratelimit-remaining': '55' } }
          );
        }
        sawIfNoneMatchAfterForbidden = inm;
        return HttpResponse.json(
          { ...baseRepoPayload, full_name: 'acme/etag-forbidden', private: false },
          { status: 200, headers: { ETag: '"etag-forb-1"' } }
        );
      }),
      http.get('https://api.github.com/repos/acme/etag-forbidden/*', () => HttpResponse.json([]))
    );
    await analyzeRepo('acme', 'etag-forbidden');
    await expect(analyzeRepo('acme', 'etag-forbidden')).rejects.toMatchObject({ code: 'forbidden' });
    await analyzeRepo('acme', 'etag-forbidden');
    expect(sawIfNoneMatchAfterForbidden).toBeNull();

    // 4. saveStoredPat/clearStoredPat clear stale rate limit and isRateLimitBlocked respects reset expiry
    expect(
      isRateLimitBlocked({ limit: 60, remaining: 0, resetAtMs: 2000 }, 1500)
    ).toBe(true);
    expect(
      isRateLimitBlocked({ limit: 60, remaining: 0, resetAtMs: 2000 }, 2001)
    ).toBe(false);
    saveStoredPat('ghp_new_pat_clear_quota', 'session');
    expect(getLatestRateLimit()).toBeNull();
    clearStoredPat();
    expect(getLatestRateLimit()).toBeNull();

    // 5. Request timeout maps cleanly to GHError code='timeout'
    server.use(
      http.get('https://api.github.com/repos/acme/timeout-repo', async () => {
        await new Promise((r) => setTimeout(r, 80));
        return HttpResponse.json(baseRepoPayload);
      })
    );
    await expect(
      analyzeRepo('acme', 'timeout-repo', { timeoutMs: 15 })
    ).rejects.toMatchObject({ name: 'GHError', status: 408, code: 'timeout' });

    // 6. Response headers arrive immediately but body parsing stalls -> full-response timeout vs AbortError
    const origFetch = globalThis.fetch;
    const stallFetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: () => new Promise(() => {}),
      })
    );
    try {
      await expect(
        analyzeRepo('acme', 'body-stall', { timeoutMs: 25 })
      ).rejects.toMatchObject({ name: 'GHError', status: 408, code: 'timeout' });

      const bodyAbortCtrl = new AbortController();
      setTimeout(() => bodyAbortCtrl.abort(), 15);
      await expect(
        analyzeRepo('acme', 'body-stall', { signal: bodyAbortCtrl.signal, timeoutMs: 5000 })
      ).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      stallFetchSpy.mockRestore();
      globalThis.fetch = origFetch;
    }
  });
});
