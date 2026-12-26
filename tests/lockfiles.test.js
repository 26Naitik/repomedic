import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import {
  detectLockfiles,
  fetchRepoLockfiles,
  MAX_LOCKFILE_BYTES,
  MAX_LOCKFILES_PER_SCAN,
  normalizeDependencies,
  normalizePyPiName,
  parsePackageLock,
  parseRequirementsTxt,
} from '../src/services/lockfiles.js';
import {
  analyzeRepo,
  clearEtagCache,
  clearStoredPat,
  resetLatestRateLimit,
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

describe('M1.1 detectLockfiles', () => {
  it('prioritizes root -> shallowest -> alphabetical, respects Python patterns, ignores vendor/node_modules, and caps at 5', () => {
    const fileTree = [
      { type: 'blob', path: 'node_modules/pkg/package-lock.json', size: 100 },
      { type: 'blob', path: 'vendor/package-lock.json', size: 100 },
      { type: 'blob', path: '.venv/requirements.txt', size: 100 },
      { type: 'blob', path: 'dev-requirements.txt', size: 100 }, // unsupported naming pattern
      { type: 'blob', path: 'packages/z-app/package-lock.json', size: 100 },
      { type: 'blob', path: 'packages/a-app/package-lock.json', size: 100 },
      { type: 'blob', path: 'apps/web/requirements.txt', size: 100 },
      { type: 'blob', path: 'requirements/prod.txt', size: 100 },
      { type: 'blob', path: 'requirements/dev.txt', size: 100 },
      { type: 'blob', path: 'requirements.txt', size: 100 },
      { type: 'blob', path: 'package-lock.json', size: 150 },
      { type: 'blob', path: 'package.json', size: 50 }, // covered by root package-lock.json
      { type: 'blob', path: 'packages/no-lock/package.json', size: 50 }, // manifest-only
      { type: 'blob', path: 'yarn.lock', size: 100 }, // deferred
    ];

    const result = detectLockfiles(fileTree);
    expect(MAX_LOCKFILES_PER_SCAN).toBe(5);
    expect(result.selected.map((f) => f.path)).toEqual([
      'package-lock.json',
      'requirements.txt',
      'requirements/dev.txt',
      'requirements/prod.txt',
      'apps/web/requirements.txt',
    ]);
    expect(result.overflowSkipped).toEqual([
      { path: 'packages/a-app/package-lock.json', reason: 'max_lockfiles_exceeded' },
      { path: 'packages/z-app/package-lock.json', reason: 'max_lockfiles_exceeded' },
    ]);
    expect(result.manifestOnlyFiles).toEqual(['packages/no-lock/package.json']);
    expect(result.deferredLockfiles).toEqual(['yarn.lock']);
  });
});

describe('M1.1 parsePackageLock (npm v2/v3)', () => {
  it('parses v2/v3 packages, excludes root, detects hoisted vs direct, aliases, scoped names, dev/optional, and rejects non-registry', () => {
    const lockV3 = JSON.stringify({
      name: 'demo-app',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': {
          name: 'demo-app',
          version: '1.0.0',
          dependencies: {
            lodash: '^4.17.21',
            '@babel/core': '^7.24.0',
            'lodash-legacy': 'npm:lodash@4.17.20',
          },
          devDependencies: {
            vitest: '^2.0.0',
          },
          optionalDependencies: {
            fsevents: '^2.3.3',
          },
        },
        'packages/local-pkg': {
          version: '0.1.0',
        },
        'node_modules/linked-lib': {
          resolved: '../linked-lib',
          link: true,
        },
        'node_modules/lodash': {
          version: '4.17.21',
          resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz',
        },
        'node_modules/@babel/core': {
          version: '7.24.5',
        },
        'node_modules/lodash-legacy': {
          name: 'lodash',
          version: '4.17.20',
        },
        // Hoisted top-level transitive dependency (NOT in root dependencies)
        'node_modules/ansi-styles': {
          version: '6.2.1',
          dev: true,
        },
        // Nested transitive dependency matching root lodash version or duplicate version
        'node_modules/helper/node_modules/lodash': {
          version: '4.17.20',
        },
        'node_modules/vitest': {
          version: '2.0.5',
          dev: true,
        },
        'node_modules/fsevents': {
          version: '2.3.3',
          optional: true,
        },
        // Non-registry / range / missing entries
        'node_modules/git-pkg': {
          version: 'git+https://github.com/acme/git-pkg.git',
        },
        'node_modules/git-resolved-pkg': {
          version: '1.2.3',
          resolved: 'git+ssh://git@github.com/acme/private.git#abc',
        },
        'node_modules/range-pkg': {
          version: '^1.4.0',
        },
        'node_modules/no-ver-pkg': {},
        // Prototype key safety test
        'node_modules/__proto__': {
          version: '1.0.0',
        },
      },
    });

    const parsed = parsePackageLock(lockV3, 'package-lock.json');
    expect(parsed.status).toBe('parsed');
    expect(parsed.lockfileVersion).toBe(3);

    const normalized = normalizeDependencies([parsed]);
    const scannable = normalized.scannableDependencies;

    // Root "" and workspace/link entries excluded
    expect(scannable.some((d) => d.name === 'demo-app' || d.name === '' || d.name === 'linked-lib')).toBe(false);

    // Separate versions of lodash preserved; nested duplicate lodash@4.17.20 merged cleanly with direct alias
    const lodash421 = scannable.find((d) => d.name === 'lodash' && d.version === '4.17.21');
    const lodash420 = scannable.find((d) => d.name === 'lodash' && d.version === '4.17.20');
    expect(lodash421).toMatchObject({ isDirect: true, scope: 'prod', evidenceLevel: 'VERIFIED' });
    expect(lodash420).toMatchObject({
      isDirect: true,
      scope: 'prod',
      packagePaths: ['node_modules/lodash-legacy', 'node_modules/helper/node_modules/lodash'],
    });

    expect(scannable.find((d) => d.name === '@babel/core')).toMatchObject({
      version: '7.24.5',
      isDirect: true,
      scope: 'prod',
    });
    expect(scannable.find((d) => d.name === 'ansi-styles')).toMatchObject({
      isDirect: false, // hoisted transitive must not be marked direct
      scope: 'dev',
    });
    expect(scannable.find((d) => d.name === 'vitest')).toMatchObject({ isDirect: true, scope: 'dev' });
    expect(scannable.find((d) => d.name === 'fsevents')).toMatchObject({ isDirect: true, scope: 'optional' });

    // Non-registry / unpinned captured explicitly
    expect(normalized.unpinnedDependencies.map((u) => u.name)).toEqual([
      'git-pkg',
      'git-resolved-pkg',
      'range-pkg',
      'no-ver-pkg',
    ]);
    expect(normalized.unpinnedDependencies.every((u) => u.version === null && u.versionStatus === 'version_unknown')).toBe(true);

    // lockfileVersion v2 also supported
    const lockV2 = JSON.stringify({
      lockfileVersion: 2,
      packages: {
        '': { dependencies: { express: '^4.19.0' } },
        'node_modules/express': { version: '4.19.2' },
      },
    });
    const parsedV2 = parsePackageLock(lockV2, 'package-lock.json');
    expect(parsedV2.status).toBe('parsed');
    expect(parsedV2.lockfileVersion).toBe(2);
    expect(parsedV2.scannable).toHaveLength(1);
  });

  it('rejects lockfileVersion 1, malformed JSON, and empty content without silent zeroing', () => {
    const v1 = parsePackageLock(JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0' } } }));
    expect(v1.status).toBe('unsupported_version');
    expect(v1.scannable).toEqual([]);

    const malformed = parsePackageLock('{not valid json');
    expect(malformed.status).toBe('malformed');

    const empty = parsePackageLock('   ');
    expect(empty.status).toBe('malformed');
  });
});

describe('M1.1 parseRequirementsTxt (Python)', () => {
  it('parses pinned == with PEP 503 normalization, extras, markers, hashes, continuations, and isolates unpinned/VCS/directives', () => {
    const reqTxt = `
# Main application dependencies
requests[security]==2.32.3 ; python_version >= "3.8" # HTTP client
Flask_Login==0.6.3 \\
  --hash=sha256:abcdef1234567890
numpy==1.26.*
packaging===24.1custom
pydantic>=2.0,<3.0
pytest~=8.0
fastapi
mylib @ https://example.com/mylib-1.0.whl
git+https://github.com/org/repo.git@main#egg=repo
-e ./local-pkg
-r base.txt
--index-url https://pypi.org/simple
Django==4.2.0
django==4.2.0
django==5.0.0
`;

    expect(normalizePyPiName('Flask_Login.API')).toBe('flask-login-api');
    const parsed = parseRequirementsTxt(reqTxt, 'requirements.txt');
    expect(parsed.status).toBe('parsed');
    expect(parsed.skippedCount).toBe(2); // -r and --index-url
    expect(parsed.scannable[0].hasMarker).toBe(true);

    const normalized = normalizeDependencies([parsed]);
    expect(normalized.scannableDependencies).toEqual([
      expect.objectContaining({ ecosystem: 'PyPI', name: 'requests', version: '2.32.3', evidenceLevel: 'VERIFIED' }),
      expect.objectContaining({ ecosystem: 'PyPI', name: 'flask-login', version: '0.6.3', evidenceLevel: 'VERIFIED' }),
      expect.objectContaining({ ecosystem: 'PyPI', name: 'django', version: '4.2.0', packagePaths: ['requirements.txt:16', 'requirements.txt:17'] }),
      expect.objectContaining({ ecosystem: 'PyPI', name: 'django', version: '5.0.0', packagePaths: ['requirements.txt:18'] }),
    ]);

    expect(normalized.unpinnedDependencies.map((u) => [u.name, u.reason])).toEqual([
      ['numpy', 'range_or_unpinned'],
      ['packaging', 'arbitrary_equality'],
      ['pydantic', 'range_or_unpinned'],
      ['pytest', 'range_or_unpinned'],
      ['fastapi', 'unpinned'],
      ['mylib', 'url_or_vcs'],
      [null, 'url_or_vcs'],
      [null, 'url_or_vcs'],
    ]);
    expect(normalized.unpinnedDependencies.every((u) => u.version === null && u.versionStatus === 'version_unknown')).toBe(true);

    const empty = parseRequirementsTxt('');
    expect(empty.status).toBe('parsed');
    expect(empty.scannable).toEqual([]);
  });
});

describe('M1.1 fetchRepoLockfiles & pipeline integration', () => {
  it('enforces 2 MB tree pre-check and response size cap, handles 404/500/truncated/unavailable/private, and uses SHA or branch fallback', async () => {
    let rawCalls = 0;
    server.use(
      http.get('https://raw.githubusercontent.com/acme/oversized/deadbeef1234/requirements.txt', () => {
        rawCalls += 1;
        return HttpResponse.text('requests==2.32.3\n', { status: 200 });
      }),
      http.get('https://raw.githubusercontent.com/acme/oversized/deadbeef1234/sub/requirements.txt', () => {
        rawCalls += 1;
        // Larger than custom 50-byte cap
        return HttpResponse.text('a==1.0.0\nb==1.0.0\nc==1.0.0\nd==1.0.0\ne==1.0.0\nf==1.0.0\n', { status: 200 });
      })
    );

    const oversizedTreeRes = await fetchRepoLockfiles({
      owner: 'acme',
      repo: 'oversized',
      lastCommitSha: 'deadbeef1234',
      defaultBranch: 'main',
      fileTreeState: 'complete',
      maxBytes: 50,
      fileTree: [
        { type: 'blob', path: 'package-lock.json', size: MAX_LOCKFILE_BYTES + 10 }, // skipped pre-fetch
        { type: 'blob', path: 'requirements.txt', size: 20 },
        { type: 'blob', path: 'sub/requirements.txt', size: 10 }, // lied in tree size, caught on body
      ],
    });

    expect(rawCalls).toBe(2); // package-lock.json was skipped before fetch
    expect(oversizedTreeRes.status).toBe('partial');
    expect(oversizedTreeRes.refUsed).toBe('deadbeef1234');
    expect(oversizedTreeRes.files.find((f) => f.path === 'package-lock.json')?.status).toBe('too_large');
    expect(oversizedTreeRes.files.find((f) => f.path === 'sub/requirements.txt')?.status).toBe('too_large');
    expect(oversizedTreeRes.scannableDependencies).toHaveLength(1);

    // Fallback to defaultBranch when lastCommitSha is null; 404 vs 500 handling
    server.use(
      http.get('https://raw.githubusercontent.com/acme/branch-repo/develop/requirements.txt', () =>
        new HttpResponse(null, { status: 404 })
      ),
      http.get('https://raw.githubusercontent.com/acme/branch-repo/develop/package-lock.json', () =>
        new HttpResponse('Server Error', { status: 500 })
      )
    );
    const branchFallback = await fetchRepoLockfiles({
      owner: 'acme',
      repo: 'branch-repo',
      lastCommitSha: null,
      defaultBranch: 'develop',
      fileTreeState: 'complete',
      fileTree: [
        { type: 'blob', path: 'package-lock.json', size: 100 },
        { type: 'blob', path: 'requirements.txt', size: 100 },
      ],
    });
    expect(branchFallback.refUsed).toBe('develop');
    expect(branchFallback.status).toBe('unavailable');
    expect(branchFallback.files.find((f) => f.path === 'requirements.txt')?.status).toBe('missing_404');
    expect(branchFallback.files.find((f) => f.path === 'package-lock.json')?.status).toBe('unavailable');

    // Truncated & unavailable & private guards make 0 fetches
    const truncated = await fetchRepoLockfiles({
      owner: 'acme',
      repo: 'trunc',
      defaultBranch: 'main',
      fileTreeState: 'truncated',
      fileTree: [{ type: 'blob', path: 'src/index.js', size: 10 }],
    });
    expect(truncated.status).toBe('partial');
    expect(truncated.reason).toBe('tree_truncated');

    const unavailable = await fetchRepoLockfiles({
      owner: 'acme',
      repo: 'down',
      defaultBranch: 'main',
      fileTreeState: 'unavailable',
      fileTree: [],
    });
    expect(unavailable.status).toBe('unavailable');
    expect(unavailable.reason).toBe('tree_unavailable');

    const priv = await fetchRepoLockfiles({
      owner: 'acme',
      repo: 'priv',
      defaultBranch: 'main',
      fileTreeState: 'complete',
      isPrivate: true,
      fileTree: [{ type: 'blob', path: 'package-lock.json', size: 100 }],
    });
    expect(priv.status).toBe('unavailable');
    expect(priv.reason).toBe('private_repo_unsupported');

    // Enforce MAX_LOCKFILES_PER_SCAN = 5 during fetchRepoLockfiles
    let capCalls = 0;
    server.use(
      http.get('https://raw.githubusercontent.com/acme/many-locks/sha1/*', () => {
        capCalls += 1;
        return HttpResponse.text('requests==2.32.3\n', { status: 200 });
      })
    );
    const capped = await fetchRepoLockfiles({
      owner: 'acme',
      repo: 'many-locks',
      lastCommitSha: 'sha1',
      defaultBranch: 'main',
      fileTreeState: 'complete',
      fileTree: [
        { type: 'blob', path: 'requirements.txt', size: 20 },
        { type: 'blob', path: 'a/requirements.txt', size: 20 },
        { type: 'blob', path: 'b/requirements.txt', size: 20 },
        { type: 'blob', path: 'c/requirements.txt', size: 20 },
        { type: 'blob', path: 'd/requirements.txt', size: 20 },
        { type: 'blob', path: 'e/requirements.txt', size: 20 },
      ],
    });
    expect(capCalls).toBe(5);
    expect(capped.status).toBe('partial');
    expect(capped.skippedFiles).toEqual([{ path: 'e/requirements.txt', reason: 'max_lockfiles_exceeded' }]);
  });

  it('integrates into analyzeRepo and buildAnalysis without consuming GitHub API request budget or marking CVEs scanned', async () => {
    const fullSha = 'd'.repeat(40);
    server.use(
      http.get('https://api.github.com/repos/acme/full-m11', () =>
        HttpResponse.json({
          full_name: 'acme/full-m11',
          html_url: 'https://github.com/acme/full-m11',
          description: 'M1.1 lockfile integration repo.',
          stargazers_count: 40,
          forks_count: 5,
          open_issues_count: 1,
          watchers_count: 40,
          language: 'JavaScript',
          license: { spdx_id: 'MIT' },
          private: false,
          fork: false,
          created_at: '2025-01-01T00:00:00Z',
          updated_at: '2026-12-20T00:00:00Z',
          pushed_at: '2026-12-20T00:00:00Z',
          default_branch: 'main',
          size: 200,
          topics: ['security'],
          homepage: null,
          owner: { login: 'acme', avatar_url: 'https://example.com/a.png', type: 'Organization' },
        })
      ),
      http.get('https://api.github.com/repos/acme/full-m11/languages', () =>
        HttpResponse.json({ JavaScript: 5000, Python: 1000 })
      ),
      http.get('https://api.github.com/repos/acme/full-m11/contributors', () =>
        HttpResponse.json([{ login: 'alice', contributions: 10 }])
      ),
      http.get('https://api.github.com/repos/acme/full-m11/commits', () =>
        HttpResponse.json([{ sha: fullSha }])
      ),
      http.get('https://api.github.com/repos/acme/full-m11/stats/commit_activity', () =>
        HttpResponse.json([{ week: 1700000000, total: 3 }])
      ),
      http.get('https://api.github.com/repos/acme/full-m11/readme', () =>
        HttpResponse.json({ content: btoa('# Full M1.1\nClean repository README text for scoring.') })
      ),
      http.get('https://api.github.com/repos/acme/full-m11/git/trees/HEAD', () =>
        HttpResponse.json({
          truncated: false,
          tree: [
            { type: 'blob', path: 'package-lock.json', size: 220 },
            { type: 'blob', path: 'requirements.txt', size: 40 },
            { type: 'blob', path: 'src/index.js', size: 120 },
          ],
        })
      ),
      http.get(`https://raw.githubusercontent.com/acme/full-m11/${fullSha}/package-lock.json`, () =>
        HttpResponse.json({
          lockfileVersion: 3,
          packages: {
            '': { dependencies: { ms: '^2.1.3' } },
            'node_modules/ms': { version: '2.1.3' },
          },
        })
      ),
      http.get(`https://raw.githubusercontent.com/acme/full-m11/${fullSha}/requirements.txt`, () =>
        HttpResponse.text('requests==2.32.3\nuvicorn>=0.20\n')
      )
    );

    const raw = await analyzeRepo('acme', 'full-m11');
    expect(raw.requestBudget.used).toBe(7); // raw.githubusercontent.com did not consume API budget
    expect(raw.requestBudget.remaining).toBe(1);
    expect(raw.dependencyInventory.status).toBe('parsed');
    expect(raw.dependencyInventory.refUsed).toBe(fullSha);
    expect(raw.dependencyInventory.summary).toEqual({
      totalLockfilesDetected: 2,
      totalLockfilesParsed: 2,
      totalScannable: 2,
      totalUnpinned: 1,
      totalDirect: 1,
      totalTransitive: 0,
    });

    const analysis = buildAnalysis(raw, { nowMs: Date.UTC(2026, 11, 24) });
    expect(analysis.vulnerabilityScan.status).toBe('not_scanned');
    expect(analysis.vulnerabilities).toEqual([]);
    expect(analysis.dependencyInventory).toEqual(raw.dependencyInventory);

    // Failed git/trees request in analyzeRepo produces unavailable inventory cleanly
    server.use(
      http.get('https://api.github.com/repos/acme/full-m11/git/trees/HEAD', () =>
        HttpResponse.json({ message: 'Server error' }, { status: 500 })
      )
    );
    const failedTreeRaw = await analyzeRepo('acme', 'full-m11');
    expect(failedTreeRaw.dependencyInventory.status).toBe('unavailable');
    expect(failedTreeRaw.dependencyInventory.reason).toBe('tree_unavailable');
  });

  it('covers targeted fixes: PEP 508 parens, no-space editables, custom tarballs, workspace-nested deps, Content-Length abort, and maxFiles=0/maxBytes normalization', async () => {
    // 1. Parenthesized PEP 508 & editable flags
    const pyRes = parseRequirementsTxt(
      [
        'requests (==2.32.3)',
        'urllib3 (>=1.26,<3.0)',
        'flask ((==2.0.0))',
        '-e./local-pkg',
        '-egit+https://github.com/org/repo.git@main#egg=repo',
        '--editable=./editable-eq',
        '--editablefoo',
      ].join('\n'),
      'requirements.txt'
    );
    expect(pyRes.scannable.map((d) => [d.name, d.version])).toEqual([['requests', '2.32.3']]);
    expect(pyRes.unpinned.map((u) => [u.rawSpec, u.reason])).toEqual([
      ['urllib3 (>=1.26,<3.0)', 'range_or_unpinned'],
      ['-e./local-pkg', 'url_or_vcs'],
      ['-egit+https://github.com/org/repo.git@main#egg=repo', 'url_or_vcs'],
      ['--editable=./editable-eq', 'url_or_vcs'],
    ]);
    expect(pyRes.skippedCount).toBe(2); // double parens + malformed --editablefoo

    // 2. Workspace-nested node_modules & custom third-party tarballs vs npm registries
    const npmRes = parsePackageLock(
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { dependencies: { lodash: '^4.17.21' } },
          'packages/web': { version: '1.0.0' },
          'packages/web/node_modules/react': {
            version: '19.0.0',
            resolved: 'https://registry.npmjs.org/react/-/react-19.0.0.tgz',
          },
          'node_modules/mirror-pkg': {
            version: '1.0.0',
            resolved: 'https://registry.npmmirror.com/mirror-pkg/-/mirror-pkg-1.0.0.tgz',
          },
          'node_modules/custom-tarball': {
            version: '1.2.3',
            resolved: 'https://example.com/custom-pkg.tgz',
          },
          'node_modules/gh-archive': {
            version: '2.0.0',
            resolved: 'https://github.com/org/repo/archive/refs/tags/v2.0.0.tar.gz',
          },
          'node_modules/insecure-tarball': {
            version: '1.0.0',
            resolved: 'http://registry.npmjs.org/foo/-/foo-1.0.0.tgz',
          },
        },
      }),
      'package-lock.json'
    );
    expect(npmRes.scannable).toEqual([
      expect.objectContaining({ name: 'react', version: '19.0.0', isDirect: false }),
      expect.objectContaining({ name: 'mirror-pkg', version: '1.0.0', isDirect: false }),
    ]);
    expect(npmRes.unpinned.map((u) => [u.name, u.reason])).toEqual([
      ['custom-tarball', 'custom_tarball_url'],
      ['gh-archive', 'custom_tarball_url'],
      ['insecure-tarball', 'custom_tarball_url'],
    ]);

    // 3. Oversized Content-Length aborts before res.text() is called
    let textCalled = false;
    const abortRes = await fetchRepoLockfiles({
      owner: 'acme',
      repo: 'hdr-abort',
      lastCommitSha: 'sha123',
      defaultBranch: 'main',
      fileTreeState: 'complete',
      maxBytes: 100,
      fileTree: [{ type: 'blob', path: 'requirements.txt', size: 50 }],
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? '5000' : null) },
        async text() {
          textCalled = true;
          return 'requests==2.32.3';
        },
      }),
    });
    expect(textCalled).toBe(false);
    expect(abortRes.status).toBe('partial');
    expect(abortRes.files[0]).toMatchObject({ path: 'requirements.txt', status: 'too_large', bytes: 5000 });

    // 4. maxBytes invalid falls back to MAX_LOCKFILE_BYTES, and maxFiles=0 preserves totalDetected/overflowSkipped
    const zeroMaxFiles = await fetchRepoLockfiles({
      owner: 'acme',
      repo: 'zero-max',
      lastCommitSha: 'sha123',
      defaultBranch: 'main',
      fileTreeState: 'complete',
      maxBytes: null,
      maxFiles: 0,
      fileTree: [{ type: 'blob', path: 'package-lock.json', size: MAX_LOCKFILE_BYTES + 1 }],
      fetchFn: async () => {
        throw new Error('Should not fetch when maxFiles === 0');
      },
    });
    expect(zeroMaxFiles.status).toBe('partial');
    expect(zeroMaxFiles.reason).toBe('max_lockfiles_exceeded');
    expect(zeroMaxFiles.summary.totalLockfilesDetected).toBe(1);
    expect(zeroMaxFiles.skippedFiles).toEqual([
      { path: 'package-lock.json', reason: 'max_lockfiles_exceeded' },
    ]);

    // 5. AbortSignal propagates AbortError cleanly and timeoutMs marks lockfile unavailable without throwing
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await expect(
      fetchRepoLockfiles({
        owner: 'acme',
        repo: 'abort-lock',
        lastCommitSha: 'sha123',
        fileTreeState: 'complete',
        fileTree: [{ type: 'blob', path: 'package-lock.json', size: 100 }],
        signal: abortCtrl.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    const timeoutRes = await fetchRepoLockfiles({
      owner: 'acme',
      repo: 'timeout-lock',
      lastCommitSha: 'sha123',
      fileTreeState: 'complete',
      timeoutMs: 15,
      fileTree: [{ type: 'blob', path: 'package-lock.json', size: 100 }],
      fetchFn: (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            reject(e);
          });
        }),
    });
    expect(timeoutRes.status).toBe('unavailable');
    expect(timeoutRes.files[0].error).toMatch(/timed out/i);

    // 6. Lockfile response headers resolve immediately while res.text() stalls -> full-response timeout vs AbortError
    const hangingBodyFetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: () => new Promise(() => {}),
    });
    const bodyTimeoutRes = await fetchRepoLockfiles({
      owner: 'acme',
      repo: 'body-timeout-lock',
      lastCommitSha: 'sha123',
      fileTreeState: 'complete',
      timeoutMs: 20,
      fileTree: [{ type: 'blob', path: 'package-lock.json', size: 100 }],
      fetchFn: hangingBodyFetch,
    });
    expect(bodyTimeoutRes.status).toBe('unavailable');
    expect(bodyTimeoutRes.files[0].error).toMatch(/timed out/i);

    const bodyAbort = new AbortController();
    setTimeout(() => bodyAbort.abort(), 15);
    await expect(
      fetchRepoLockfiles({
        owner: 'acme',
        repo: 'body-abort-lock',
        lastCommitSha: 'sha123',
        fileTreeState: 'complete',
        timeoutMs: 5000,
        signal: bodyAbort.signal,
        fileTree: [{ type: 'blob', path: 'package-lock.json', size: 100 }],
        fetchFn: hangingBodyFetch,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
