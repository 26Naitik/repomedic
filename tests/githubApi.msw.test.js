import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import {
  analyzeRepo,
  classifyGitHubError,
  clearStoredPat,
  fetchCommitActivity,
  getLatestRateLimit,
  getStoredPatInfo,
  GHError,
  resetLatestRateLimit,
  saveStoredPat,
} from '../src/services/githubApi.js';

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: 'error' });
});

afterEach(() => {
  server.resetHandlers();
  clearStoredPat();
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
});
