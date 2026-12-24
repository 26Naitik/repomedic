import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import {
  buildOsvQueries,
  clearOsvCache,
  computeInitialVulnerabilityScan,
  getOsvCacheSize,
  scanDependenciesWithOsv,
} from '../src/services/osvApi.js';

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: 'error' });
});

afterEach(() => {
  server.resetHandlers();
  clearOsvCache();
});

afterAll(() => {
  server.close();
});

function makeInventory(overrides = {}) {
  return {
    status: 'parsed',
    reason: null,
    treeState: 'complete',
    refUsed: 'a'.repeat(40),
    files: [{ path: 'package-lock.json', status: 'parsed', ecosystem: 'npm' }],
    manifestOnlyFiles: [],
    deferredLockfiles: [],
    skippedFiles: [],
    scannableDependencies: [
      {
        ecosystem: 'npm',
        name: 'lodash',
        version: '4.17.20',
        isDirect: true,
        scope: 'prod',
        sourceFiles: ['package-lock.json'],
        packagePaths: ['node_modules/lodash'],
        evidenceLevel: 'VERIFIED',
      },
      {
        ecosystem: 'PyPI',
        name: 'requests',
        version: '2.31.0',
        isDirect: null,
        scope: 'unknown',
        sourceFiles: ['requirements.txt'],
        packagePaths: ['requirements.txt:1'],
        evidenceLevel: 'VERIFIED',
      },
    ],
    unpinnedDependencies: [{ ecosystem: 'PyPI', name: 'uvicorn', version: null }],
    summary: {
      totalLockfilesDetected: 2,
      totalLockfilesParsed: 2,
      totalScannable: 2,
      totalUnpinned: 1,
      totalDirect: 1,
      totalTransitive: 0,
    },
    ...overrides,
  };
}

describe('M1.2 osvApi — query mapping, batching, caching, and normalization', () => {
  it('builds deduplicated npm/PyPI OSV queries and computes honest not_scanned reasons', () => {
    const built = buildOsvQueries([
      { ecosystem: 'npm', name: 'lodash', version: '4.17.20', isDirect: false },
      { ecosystem: 'npm', name: 'lodash', version: '4.17.20', isDirect: true },
      { ecosystem: 'PyPI', name: 'Flask_Login', version: '0.6.3' },
      { ecosystem: 'Rust', name: 'serde', version: '1.0.0' }, // unsupported skipped
      { ecosystem: 'npm', name: 'unpinned', version: null }, // null version skipped
    ]);

    expect(built.queries).toEqual([
      { package: { ecosystem: 'npm', name: 'lodash' }, version: '4.17.20' },
      { package: { ecosystem: 'PyPI', name: 'flask-login' }, version: '0.6.3' },
    ]);

    expect(computeInitialVulnerabilityScan({ status: 'no_lockfiles', manifestOnlyFiles: ['package.json'], summary: { totalUnpinned: 0 } })).toMatchObject({
      status: 'not_scanned',
      reason: 'no_lockfiles',
    });
    expect(computeInitialVulnerabilityScan({ status: 'parsed', scannableDependencies: [], summary: { totalUnpinned: 4, totalLockfilesParsed: 1 } })).toMatchObject({
      status: 'not_scanned',
      reason: 'no_scannable_dependencies',
      unpinnedPackages: 4,
    });
    expect(computeInitialVulnerabilityScan({ status: 'unavailable', reason: 'tree_unavailable' })).toMatchObject({
      status: 'not_scanned',
      reason: 'tree_unavailable',
    });
  });

  it('scans dependencies cleanly with 0 advisories and never skips unpinned count', async () => {
    let seenBody = null;
    server.use(
      http.post('https://api.osv.dev/v1/querybatch', async ({ request }) => {
        seenBody = await request.json();
        return HttpResponse.json({ results: [{ vulns: [] }, { vulns: [] }] });
      })
    );

    const res = await scanDependenciesWithOsv(makeInventory(), { nowMs: Date.UTC(2026, 11, 24) });
    expect(seenBody).toEqual({
      queries: [
        { package: { ecosystem: 'npm', name: 'lodash' }, version: '4.17.20' },
        { package: { ecosystem: 'PyPI', name: 'requests' }, version: '2.31.0' },
      ],
    });
    expect(res.vulnerabilities).toEqual([]);
    expect(res.vulnerabilityScan).toMatchObject({
      status: 'completed',
      reason: null,
      source: 'osv.dev',
      evidenceLevel: 'VERIFIED',
      queriedPackages: 2,
      unpinnedPackages: 1,
      advisoryCount: 0,
      batchCount: 1,
    });
  });

  it('hydrates unique advisories with {id, modified} cache, bounded concurrency, strict Decision 2 severity, and scoped fixedVersions', async () => {
    let detailCalls = 0;
    let maxInFlight = 0;
    let currentInFlight = 0;

    server.use(
      http.post('https://api.osv.dev/v1/querybatch', () =>
        HttpResponse.json({
          results: [
            {
              vulns: [
                { id: 'GHSA-shared-1', modified: '2026-01-01T00:00:00Z' },
                { id: 'GHSA-vector-only', modified: '2026-01-02T00:00:00Z' },
              ],
            },
            {
              vulns: [
                { id: 'GHSA-shared-1', modified: '2026-01-01T00:00:00Z' },
                { id: 'PYSEC-2024-99', modified: '2026-02-01T00:00:00Z' },
              ],
            },
          ],
        })
      ),
      http.get('https://api.osv.dev/v1/vulns/:id', async ({ params }) => {
        detailCalls += 1;
        currentInFlight += 1;
        maxInFlight = Math.max(maxInFlight, currentInFlight);
        await new Promise((r) => setTimeout(r, 10));
        currentInFlight -= 1;

        if (params.id === 'GHSA-shared-1') {
          return HttpResponse.json({
            id: 'GHSA-shared-1',
            aliases: ['CVE-2020-8203'],
            summary: 'Prototype pollution in lodash',
            severity: [{ type: 'CVSS_V3', score: '7.4' }],
            affected: [
              {
                package: { ecosystem: 'npm', name: 'lodash' },
                ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }],
              },
              {
                package: { ecosystem: 'npm', name: 'unrelated-pkg' },
                ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '9.9.9' }] }],
              },
            ],
            references: [
              { type: 'ADVISORY', url: 'https://nvd.nist.gov/vuln/detail/CVE-2020-8203' },
              { type: 'WEB', url: 'javascript:alert(1)' },
            ],
          });
        }
        if (params.id === 'GHSA-vector-only') {
          // Vector string ONLY without numeric score or database_specific -> must be UNKNOWN, never fabricated!
          return HttpResponse.json({
            id: 'GHSA-vector-only',
            summary: 'Vector only advisory',
            severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }],
            affected: [{ package: { ecosystem: 'npm', name: 'lodash' }, ranges: [] }],
          });
        }
        return HttpResponse.json({
          id: 'PYSEC-2024-99',
          aliases: ['CVE-2024-35195'],
          summary: 'Requests session verify issue',
          database_specific: { severity: 'MODERATE' },
          affected: [
            {
              package: { ecosystem: 'PyPI', name: 'Requests' },
              ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '2.32.0' }] }],
            },
          ],
        });
      })
    );

    const first = await scanDependenciesWithOsv(makeInventory(), { detailConcurrency: 2 });
    expect(detailCalls).toBe(3); // GHSA-shared-1 fetched once even though matched by 2 packages
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(getOsvCacheSize()).toBe(3);
    expect(first.vulnerabilityScan.status).toBe('completed');
    expect(first.vulnerabilities).toHaveLength(4);

    const sharedLodash = first.vulnerabilities.find((v) => v.id === 'GHSA-shared-1' && v.package === 'lodash');
    expect(sharedLodash).toMatchObject({
      severity: 'HIGH',
      cvssScore: 7.4,
      cveIds: ['CVE-2020-8203'],
      isDirect: true,
      fixedVersions: ['4.17.21'], // 9.9.9 from unrelated-pkg must NOT leak
      evidenceLevel: 'VERIFIED',
    });
    expect(sharedLodash.references).toEqual([
      { type: 'ADVISORY', url: 'https://nvd.nist.gov/vuln/detail/CVE-2020-8203' },
    ]);

    const vectorOnly = first.vulnerabilities.find((v) => v.id === 'GHSA-vector-only');
    expect(vectorOnly).toMatchObject({
      severity: 'UNKNOWN',
      cvssScore: null,
      cvssVector: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H',
      fixedVersions: [],
    });

    const pyFinding = first.vulnerabilities.find((v) => v.id === 'PYSEC-2024-99');
    expect(pyFinding).toMatchObject({
      severity: 'MEDIUM', // MODERATE -> MEDIUM
      cvssScore: null,
      fixedVersions: ['2.32.0'],
    });

    // Second run with identical modified timestamps hits cache with 0 detail requests
    const callsBefore = detailCalls;
    await scanDependenciesWithOsv(makeInventory());
    expect(detailCalls).toBe(callsBefore);

    // Changed modified timestamp invalidates cache cleanly
    server.use(
      http.post('https://api.osv.dev/v1/querybatch', () =>
        HttpResponse.json({
          results: [
            { vulns: [{ id: 'GHSA-shared-1', modified: '2026-12-01T00:00:00Z' }] },
            { vulns: [] },
          ],
        })
      )
    );
    await scanDependenciesWithOsv(makeInventory());
    expect(detailCalls).toBe(callsBefore + 1);
  });

  it('handles per-query next_page_token pagination, detail failure partial preservation, batch failure, and AbortSignal cancellation', async () => {
    let batchRound = 0;
    server.use(
      http.post('https://api.osv.dev/v1/querybatch', async ({ request }) => {
        const body = await request.json();
        batchRound += 1;
        if (batchRound === 1) {
          return HttpResponse.json({
            results: [
              {
                vulns: [{ id: 'GHSA-page-1', modified: '2026-01-01T00:00:00Z' }],
                next_page_token: 'tok-2',
              },
              { vulns: [] },
            ],
          });
        }
        expect(body.queries).toEqual([
          { package: { ecosystem: 'npm', name: 'lodash' }, version: '4.17.20', page_token: 'tok-2' },
        ]);
        return HttpResponse.json({
          results: [{ vulns: [{ id: 'GHSA-page-2', modified: '2026-01-02T00:00:00Z' }] }],
        });
      }),
      http.get('https://api.osv.dev/v1/vulns/GHSA-page-1', () =>
        HttpResponse.json({ id: 'GHSA-page-1', database_specific: { severity: 'HIGH' }, affected: [] })
      ),
      http.get('https://api.osv.dev/v1/vulns/GHSA-page-2', () =>
        HttpResponse.json({ message: 'Not Found' }, { status: 500 })
      )
    );

    const paginatedPartial = await scanDependenciesWithOsv(makeInventory());
    expect(batchRound).toBe(2);
    expect(paginatedPartial.vulnerabilityScan).toMatchObject({
      status: 'partial',
      reason: 'partial_detail_failures',
      advisoryCount: 2,
      detailSuccessCount: 1,
      detailFailureCount: 1,
    });
    const failedDetailFinding = paginatedPartial.vulnerabilities.find((v) => v.id === 'GHSA-page-2');
    expect(failedDetailFinding).toMatchObject({
      severity: 'UNKNOWN',
      detailStatus: 'partial_detail_unavailable',
      fixedVersions: [],
      evidenceLevel: 'VERIFIED',
    });

    // Querybatch error -> failed, never 0 clean vulns
    server.use(
      http.post('https://api.osv.dev/v1/querybatch', () =>
        HttpResponse.json({ error: 'internal' }, { status: 500 })
      )
    );
    const failedBatch = await scanDependenciesWithOsv(makeInventory());
    expect(failedBatch.vulnerabilityScan.status).toBe('failed');
    expect(failedBatch.vulnerabilityScan.reason).toBe('osv_request_failed');
    expect(failedBatch.vulnerabilities).toEqual([]);

    // Mismatched results array -> failed
    server.use(
      http.post('https://api.osv.dev/v1/querybatch', () =>
        HttpResponse.json({ results: [] })
      )
    );
    const mismatched = await scanDependenciesWithOsv(makeInventory());
    expect(mismatched.vulnerabilityScan.status).toBe('failed');

    // Truncated lockfile inventory -> partial even if 0 advisories
    server.use(
      http.post('https://api.osv.dev/v1/querybatch', () =>
        HttpResponse.json({ results: [{ vulns: [] }, { vulns: [] }] })
      )
    );
    const truncatedRes = await scanDependenciesWithOsv(
      makeInventory({ status: 'partial', reason: 'tree_truncated', treeState: 'truncated' })
    );
    expect(truncatedRes.vulnerabilityScan.status).toBe('partial');
    expect(truncatedRes.vulnerabilityScan.reason).toBe('tree_truncated');

    // AbortSignal cancellation rejects cleanly with AbortError
    const controller = new AbortController();
    controller.abort();
    await expect(
      scanDependenciesWithOsv(makeInventory(), { signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('tracks accurate queriedPackages on multi-batch partial failure, separates multi-branch affectedRanges, and enforces direct-priority detail cap', async () => {
    // 1. Multi-batch partial failure: maxBatchSize=1 across 2 deps, batch 1 succeeds, batch 2 returns HTTP 500
    let chunkCall = 0;
    server.use(
      http.post('https://api.osv.dev/v1/querybatch', () => {
        chunkCall += 1;
        if (chunkCall === 1) {
          return HttpResponse.json({ results: [{ vulns: [] }] });
        }
        return HttpResponse.json({ error: 'rate limited' }, { status: 500 });
      })
    );

    const partialMultiBatch = await scanDependenciesWithOsv(makeInventory(), { maxBatchSize: 1 });
    expect(chunkCall).toBe(2);
    expect(partialMultiBatch.vulnerabilityScan.status).toBe('partial');
    expect(partialMultiBatch.vulnerabilityScan.reason).toBe('osv_request_failed');
    expect(partialMultiBatch.vulnerabilityScan.queriedPackages).toBe(1);

    // 2. Multi-branch affectedRanges + direct-first detail fetch cap priority
    const fetchedDetailIds = [];
    server.use(
      http.post('https://api.osv.dev/v1/querybatch', () =>
        HttpResponse.json({
          results: [
            // Direct dep gets GHSA-zzz-direct (alphabetically AFTER GHSA-aaa-trans to verify priority sorting!)
            { vulns: [{ id: 'GHSA-zzz-direct', modified: '2026-03-01T00:00:00Z' }] },
            // Transitive dep gets GHSA-aaa-trans
            { vulns: [{ id: 'GHSA-aaa-trans', modified: '2026-03-01T00:00:00Z' }] },
          ],
        })
      ),
      http.get('https://api.osv.dev/v1/vulns/:id', ({ params }) => {
        fetchedDetailIds.push(params.id);
        return HttpResponse.json({
          id: params.id,
          database_specific: { severity: 'HIGH' },
          affected: [
            {
              package: { ecosystem: 'npm', name: 'lodash' },
              ranges: [
                {
                  type: 'SEMVER',
                  events: [
                    { introduced: '3.0.0' },
                    { fixed: '3.2.19' },
                    { introduced: '4.0.0' },
                    { fixed: '4.0.4' },
                  ],
                },
              ],
            },
          ],
        });
      })
    );

    const invWithTransitive = makeInventory({
      scannableDependencies: [
        {
          ecosystem: 'npm',
          name: 'lodash',
          version: '3.1.0',
          isDirect: true,
          scope: 'prod',
          sourceFiles: ['package-lock.json'],
          packagePaths: ['node_modules/lodash'],
          evidenceLevel: 'VERIFIED',
        },
        {
          ecosystem: 'PyPI',
          name: 'urllib3',
          version: '1.26.0',
          isDirect: false,
          scope: 'prod',
          sourceFiles: ['requirements.txt'],
          packagePaths: ['requirements.txt:1'],
          evidenceLevel: 'VERIFIED',
        },
      ],
    });

    const cappedDetailRes = await scanDependenciesWithOsv(invWithTransitive, { maxDetailFetches: 1 });
    expect(fetchedDetailIds).toEqual(['GHSA-zzz-direct']);
    expect(cappedDetailRes.vulnerabilityScan).toMatchObject({
      status: 'partial',
      reason: 'partial_detail_failures',
      queriedPackages: 2,
      detailSuccessCount: 1,
      detailFailureCount: 1,
    });

    const directFinding = cappedDetailRes.vulnerabilities.find((v) => v.id === 'GHSA-zzz-direct');
    expect(directFinding.detailStatus).toBe('loaded');
    expect(directFinding.fixedVersions).toEqual(['3.2.19', '4.0.4']);
    expect(directFinding.affectedRanges).toEqual([
      { type: 'SEMVER', introduced: '3.0.0', fixed: '3.2.19', lastAffected: null },
      { type: 'SEMVER', introduced: '4.0.0', fixed: '4.0.4', lastAffected: null },
    ]);

    const transFinding = cappedDetailRes.vulnerabilities.find((v) => v.id === 'GHSA-aaa-trans');
    expect(transFinding.detailStatus).toBe('partial_detail_unavailable');
    expect(transFinding.severity).toBe('UNKNOWN');
  });
});
