import { describe, expect, it } from 'vitest';
import { buildGraphData, computeImpactAnalysis, detectCircularDeps } from '../src/services/graphBuilder.js';

describe('graphBuilder', () => {
  const sampleRawData = {
    repoName: 'acme/dashboard',
    language: 'JavaScript',
    stars: 250,
    ownerLogin: 'acme',
    ownerAvatar: 'https://avatars.githubusercontent.com/u/1?v=4',
    fileTree: [
      { type: 'blob', path: 'src/services/githubApi.js', sha: '111' },
      { type: 'blob', path: 'src/components/Dashboard.jsx', sha: '222' },
      { type: 'blob', path: 'tests/githubApi.test.js', sha: '333' },
      { type: 'blob', path: 'README.md', sha: '444' },
    ],
    techStack: [{ name: 'JavaScript', bytes: 12000, pct: 100 }],
    contributorList: [{ login: 'alice', contributions: 20 }],
    architecture: {
      hasCI: true,
      hasTests: true,
      hasDocker: false,
      hasDocs: false,
      isMonorepo: false,
    },
  };

  it('constructs root, directory, file, language, pattern, and contributor nodes with containment/dependency edges', () => {
    const graph = buildGraphData(sampleRawData);

    expect(graph.nodes.some((n) => n.id === 'root' && n.type === 'repoRoot')).toBe(true);
    expect(graph.nodes.some((n) => n.type === 'directory')).toBe(true);
    expect(graph.nodes.some((n) => n.type === 'file' && n.data.path === 'src/services/githubApi.js')).toBe(true);
    expect(graph.nodes.some((n) => n.type === 'language' && n.data.name === 'JavaScript')).toBe(true);
    expect(graph.nodes.some((n) => n.type === 'pattern' && n.data.label === 'CI/CD Pipeline')).toBe(true);
    expect(graph.nodes.some((n) => n.type === 'contributor' && n.data.login === 'alice')).toBe(true);

    expect(graph.edges.some((e) => e.data?.edgeType === 'contains')).toBe(true);
    expect(graph.stats.hasFullTree).toBe(true);
    expect(graph.stats.fileCount).toBe(4);
  });

  it('handles repositories without file trees gracefully', () => {
    const graph = buildGraphData({
      ...sampleRawData,
      fileTree: [],
    });

    expect(graph.nodes.some((n) => n.id === 'root')).toBe(true);
    expect(graph.stats.hasFullTree).toBe(false);
    expect(graph.stats.fileCount).toBe(0);
  });

  it('computes impact analysis and detects circular dependencies', () => {
    const graph = buildGraphData(sampleRawData);
    const serviceNode = graph.nodes.find((n) => n.data?.path === 'src/services/githubApi.js');
    expect(serviceNode).toBeTruthy();

    const impact = computeImpactAnalysis(serviceNode.id, graph.nodes, graph.edges);
    expect(impact).not.toBeNull();
    expect(impact.node.id).toBe(serviceNode.id);
    expect(impact.couplingScore).toBeGreaterThanOrEqual(0);
    expect(impact.impactPrediction).toContain('githubApi.js');
    expect(computeImpactAnalysis('nonexistent-id', graph.nodes, graph.edges)).toBeNull();

    const cyclicNodes = [
      { id: 'f1', type: 'file', data: { path: 'src/a.js', label: 'a.js' } },
      { id: 'f2', type: 'file', data: { path: 'src/b.js', label: 'b.js' } },
    ];
    const cyclicEdges = [
      { id: 'e1', source: 'f1', target: 'f2', data: { edgeType: 'depends-on' } },
      { id: 'e2', source: 'f2', target: 'f1', data: { edgeType: 'depends-on' } },
    ];
    const cycles = detectCircularDeps(cyclicNodes, cyclicEdges);
    expect(cycles.length).toBeGreaterThan(0);
  });

  it("overlays real STATIC AST import edges when staticCodeIndex is provided while preserving HEURISTIC fallback", () => {
    const baseData = {
      repoName: 'acme/app',
      owner: 'acme',
      repo: 'app',
      fileTree: [
        { type: 'blob', path: 'src/index.ts', sha: '1' },
        { type: 'blob', path: 'src/customModule.ts', sha: '2' },
        { type: 'blob', path: 'tests/custom.test.ts', sha: '3' },
      ],
      techStack: [{ name: 'TypeScript', pct: 100, bytes: 1000 }],
      architecture: { hasTests: true },
    };

    const heuristicGraph = buildGraphData(baseData);
    expect(heuristicGraph.stats.edgeEvidence).toBe('HEURISTIC');

    const staticGraph = buildGraphData({
      ...baseData,
      staticCodeIndex: {
        resolvedCommitSha: 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111',
        stats: {
          importEdgesCount: 1,
          unresolvedImportsCount: 2,
          deadModuleCount: 0,
        },
        files: [
          { path: 'src/index.ts', lines: 20, maxComplexity: 3, isDeadModuleCandidate: false },
          { path: 'src/customModule.ts', lines: 45, maxComplexity: 6, isDeadModuleCandidate: false },
        ],
        importEdges: [
          {
            sourcePath: 'src/index.ts',
            targetPath: 'src/customModule.ts',
            specifier: './customModule',
            kind: 'relative',
            line: 1,
            evidenceLevel: 'STATIC',
          },
        ],
      },
    });

    expect(staticGraph.stats.edgeEvidence).toBe('STATIC');
    expect(staticGraph.stats.unresolvedImportsCount).toBe(2);
    const staticEdges = staticGraph.edges.filter((e) => e.data?.evidenceLevel === 'STATIC');
    expect(staticEdges.length).toBe(1);
    expect(staticEdges[0].data.label).toContain('./customModule');
  });
});
