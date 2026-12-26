declare module "../../services/githubApi.js" {
  export function parseGitHubUrl(url: string): { owner: string; repo: string } | null;
  export function createRequestBudget(maxRequests?: number): {
    tryConsume(path: string): boolean;
    markQuotaExhausted(): void;
    recordCacheHit304(): void;
    isQuotaExhausted(): boolean;
    snapshot(): {
      maxRequests: number;
      used: number;
      remaining: number;
      quotaExhausted: boolean;
      cacheHits304: number;
      requests: string[];
    };
  };
  export class GHError extends Error {
    status: number;
    path: string;
    code: string;
    rateLimit: {
      limit: number | null;
      remaining: number | null;
      resetAtMs: number | null;
      retryAfterSeconds: number | null;
    };
  }
  export function analyzeRepo(
    owner: string,
    repo: string,
    options?: Record<string, unknown>
  ): Promise<Record<string, any>>;
  export function fetchMaintenanceDetails(
    owner: string,
    repo: string,
    options?: Record<string, unknown>
  ): Promise<Record<string, any>>;
}

declare module "../../services/osvApi.js" {
  export function scanDependenciesWithOsv(
    dependencyInventory: Record<string, any> | null | undefined,
    options?: Record<string, unknown>
  ): Promise<{
    vulnerabilityScan: Record<string, any>;
    vulnerabilities: Array<Record<string, any>>;
  }>;
}

declare module "../../services/scorecardApi.js" {
  export function fetchOpenSSFScorecard(
    owner: string,
    repo: string,
    options?: Record<string, unknown>
  ): Promise<Record<string, any>>;
}

declare module "../../services/repoInsights.js" {
  export function buildAnalysis(
    rawData?: Record<string, any>,
    options?: Record<string, unknown>
  ): Record<string, any>;
}

declare module "../../services/graphBuilder.js" {
  export function isTestFile(path: string): boolean;
}
