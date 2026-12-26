import path from "node:path";
import type { StaticImportEdge, UnresolvedImport } from "../api/contracts.ts";
import type { FileAstExtraction } from "./extractors.ts";

const JS_TS_TRY_EXTS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
];

const ESM_TS_MAP: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".js", ".jsx"],
  ".jsx": [".tsx", ".jsx", ".ts", ".js"],
  ".mjs": [".mts", ".mjs"],
  ".cjs": [".cts", ".cjs"],
};

interface TsAliasConfig {
  configDir: string;
  baseUrlDir: string | null;
  paths: Array<{ pattern: string; targets: string[] }>;
}

interface PackageExportsConfig {
  pkgDir: string;
  name: string | null;
  exportsMap: unknown;
}

/** Strip // line comments, /* block comments * /, and trailing commas cleanly from tsconfig/jsconfig. */
function parseJsonc(raw: string): Record<string, any> | null {
  try {
    return JSON.parse(raw);
  } catch {
    let out = "";
    let inString = false;
    let escaped = false;
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      const next = raw[i + 1];
      if (inString) {
        out += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        out += ch;
        continue;
      }
      if (ch === "/" && next === "/") {
        while (i < raw.length && raw[i] !== "\n") i += 1;
        out += "\n";
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < raw.length - 1 && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
        i += 1;
        continue;
      }
      out += ch;
    }
    const noTrailingCommas = out.replace(/,\s*([}\]])/g, "$1");
    try {
      return JSON.parse(noTrailingCommas);
    } catch {
      return null;
    }
  }
}

function normalizePosix(p: string): string {
  const joined = path.posix.normalize(p.replace(/\\/g, "/"));
  return joined.startsWith("./") ? joined.slice(2) : joined;
}

function dirnamePosix(p: string): string {
  const dir = path.posix.dirname(p);
  return dir === "." ? "" : dir;
}

function joinPosix(dir: string, rel: string): string {
  return normalizePosix(dir ? `${dir}/${rel}` : rel);
}

function tryResolveJsTsCandidate(
  baseCandidate: string,
  fileSet: Set<string>
): { resolved: string; isBarrel: boolean } | null {
  const norm = normalizePosix(baseCandidate);
  if (!norm || norm.startsWith("..")) return null;

  if (fileSet.has(norm)) {
    const baseName = path.posix.basename(norm);
    return { resolved: norm, isBarrel: /^index\.[a-z]+$/i.test(baseName) };
  }

  // Handle TypeScript ESM specifier convention: import "./foo.js" -> "./foo.ts" / "./foo.tsx"
  const ext = path.posix.extname(norm).toLowerCase();
  if (ext && ESM_TS_MAP[ext]) {
    const stem = norm.slice(0, -ext.length);
    for (const altExt of ESM_TS_MAP[ext]) {
      const alt = `${stem}${altExt}`;
      if (fileSet.has(alt)) {
        return { resolved: alt, isBarrel: false };
      }
    }
  }

  // Extensionless file match
  for (const tryExt of JS_TS_TRY_EXTS) {
    const candidate = `${norm}${tryExt}`;
    if (fileSet.has(candidate)) {
      return { resolved: candidate, isBarrel: false };
    }
  }

  // Directory barrel index.* match
  for (const tryExt of JS_TS_TRY_EXTS) {
    const indexCandidate = `${norm}/index${tryExt}`;
    if (fileSet.has(indexCandidate)) {
      return { resolved: indexCandidate, isBarrel: true };
    }
  }

  return null;
}

function parseTsConfigs(configFiles: Map<string, string>): TsAliasConfig[] {
  const configs: TsAliasConfig[] = [];
  for (const [cfgPath, raw] of configFiles.entries()) {
    const base = path.posix.basename(cfgPath).toLowerCase();
    if (!base.startsWith("tsconfig") && base !== "jsconfig.json") continue;
    const parsed = parseJsonc(raw);
    const compiler = parsed?.compilerOptions;
    if (!compiler || typeof compiler !== "object") continue;

    const configDir = dirnamePosix(cfgPath);
    const baseUrlDir =
      typeof compiler.baseUrl === "string" && compiler.baseUrl.trim()
        ? normalizePosix(joinPosix(configDir, compiler.baseUrl.trim()))
        : null;

    const paths: Array<{ pattern: string; targets: string[] }> = [];
    if (compiler.paths && typeof compiler.paths === "object") {
      for (const [pattern, targetList] of Object.entries(compiler.paths)) {
        if (Array.isArray(targetList)) {
          const validTargets = targetList.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
          if (validTargets.length > 0) {
            paths.push({ pattern, targets: validTargets });
          }
        }
      }
    }

    if (baseUrlDir || paths.length > 0) {
      configs.push({ configDir, baseUrlDir, paths });
    }
  }
  // Prefer deeper (more specific) configs first when resolving inside packages
  configs.sort((a, b) => b.configDir.length - a.configDir.length);
  return configs;
}

function parsePackageConfigs(configFiles: Map<string, string>): PackageExportsConfig[] {
  const pkgs: PackageExportsConfig[] = [];
  for (const [cfgPath, raw] of configFiles.entries()) {
    if (path.posix.basename(cfgPath).toLowerCase() !== "package.json") continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.exports) {
        pkgs.push({
          pkgDir: dirnamePosix(cfgPath),
          name: typeof parsed.name === "string" ? parsed.name.trim() : null,
          exportsMap: parsed.exports,
        });
      }
    } catch {
      // Ignore malformed package.json
    }
  }
  pkgs.sort((a, b) => b.pkgDir.length - a.pkgDir.length);
  return pkgs;
}

function pickExportConditionTarget(entry: unknown, depth = 0): string | null {
  if (depth > 4) return null;
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const obj = entry as Record<string, unknown>;
    for (const key of ["import", "default", "module", "require", "browser", "node", "types"]) {
      if (key in obj) {
        const picked = pickExportConditionTarget(obj[key], depth + 1);
        if (picked) return picked;
      }
    }
  }
  return null;
}

function resolvePackageExportsTarget(
  subpath: string, // e.g. "." or "./utils"
  exportsMap: unknown
): string | null {
  if (typeof exportsMap === "string") {
    return subpath === "." ? exportsMap : null;
  }
  if (!exportsMap || typeof exportsMap !== "object" || Array.isArray(exportsMap)) {
    return null;
  }
  const mapObj = exportsMap as Record<string, unknown>;
  if (subpath in mapObj) {
    return pickExportConditionTarget(mapObj[subpath]);
  }
  // Direct condition object for root "."
  if (subpath === "." && !Object.keys(mapObj).some((k) => k.startsWith("."))) {
    return pickExportConditionTarget(mapObj);
  }
  // Wildcard matching e.g. "./*": "./src/*.ts"
  for (const [key, val] of Object.entries(mapObj)) {
    if (!key.includes("*")) continue;
    const starIdx = key.indexOf("*");
    const prefix = key.slice(0, starIdx);
    const suffix = key.slice(starIdx + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
      const wildcardVal = subpath.slice(prefix.length, subpath.length - suffix.length);
      const rawTarget = pickExportConditionTarget(val);
      if (rawTarget) {
        return rawTarget.replace(/\*/g, wildcardVal);
      }
    }
  }
  return null;
}

function resolveTsAlias(
  sourcePath: string,
  specifier: string,
  tsConfigs: TsAliasConfig[],
  fileSet: Set<string>
): { resolved: string } | null {
  const sourceDir = dirnamePosix(sourcePath);

  for (const cfg of tsConfigs) {
    if (
      cfg.configDir &&
      sourceDir !== cfg.configDir &&
      !sourceDir.startsWith(`${cfg.configDir}/`)
    ) {
      continue;
    }
    const baseRoot = cfg.baseUrlDir ?? cfg.configDir;

    for (const entry of cfg.paths) {
      const starIdx = entry.pattern.indexOf("*");
      let matchedStem: string | null = null;

      if (starIdx === -1) {
        if (specifier === entry.pattern) matchedStem = "";
      } else {
        const prefix = entry.pattern.slice(0, starIdx);
        const suffix = entry.pattern.slice(starIdx + 1);
        if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
          matchedStem = specifier.slice(prefix.length, specifier.length - suffix.length);
        }
      }

      if (matchedStem !== null) {
        for (const target of entry.targets) {
          const substituted = target.replace(/\*/g, matchedStem);
          const candidate = joinPosix(baseRoot, substituted);
          const hit = tryResolveJsTsCandidate(candidate, fileSet);
          if (hit) return { resolved: hit.resolved };
        }
      }
    }

    if (cfg.baseUrlDir) {
      const candidate = joinPosix(cfg.baseUrlDir, specifier);
      const hit = tryResolveJsTsCandidate(candidate, fileSet);
      if (hit) return { resolved: hit.resolved };
    }
  }

  return null;
}

function resolvePackageImport(
  specifier: string,
  pkgConfigs: PackageExportsConfig[],
  fileSet: Set<string>
): { resolved: string } | null {
  for (const pkg of pkgConfigs) {
    if (!pkg.name) continue;
    if (specifier !== pkg.name && !specifier.startsWith(`${pkg.name}/`)) continue;

    const subpath = specifier === pkg.name ? "." : `.${specifier.slice(pkg.name.length)}`;
    const targetRel = resolvePackageExportsTarget(subpath, pkg.exportsMap);
    if (targetRel) {
      const candidate = joinPosix(pkg.pkgDir, targetRel);
      const hit = tryResolveJsTsCandidate(candidate, fileSet);
      if (hit) return { resolved: hit.resolved };
    }
  }
  return null;
}

function tryResolvePythonModuleCandidate(
  moduleBasePosix: string,
  fileSet: Set<string>
): string | null {
  const norm = normalizePosix(moduleBasePosix);
  if (!norm || norm.startsWith("..")) return null;
  for (const candidate of [`${norm}.py`, `${norm}.pyw`, `${norm}/__init__.py`]) {
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

function resolvePythonImport(
  sourcePath: string,
  specifier: string,
  fileSet: Set<string>,
  pythonRoots: string[]
): { resolved: string | null; isInternalCandidate: boolean } {
  const dotMatch = /^(\.+)(.*)$/.exec(specifier);
  if (dotMatch) {
    const dots = dotMatch[1].length;
    const remainder = (dotMatch[2] || "").replace(/\./g, "/");
    let baseDir = dirnamePosix(sourcePath);
    for (let i = 1; i < dots; i += 1) {
      baseDir = dirnamePosix(baseDir);
    }
    const candidate = remainder ? joinPosix(baseDir, remainder) : baseDir;
    const resolved = tryResolvePythonModuleCandidate(candidate, fileSet);
    return { resolved, isInternalCandidate: true };
  }

  const modPath = specifier.replace(/\./g, "/");
  for (const rootPrefix of ["", ...pythonRoots]) {
    const candidate = rootPrefix ? joinPosix(rootPrefix, modPath) : modPath;
    const resolved = tryResolvePythonModuleCandidate(candidate, fileSet);
    if (resolved) {
      return { resolved, isInternalCandidate: true };
    }
  }

  // Only treat dotted/local top-level package names as unresolved if a local Python package/dir matches
  const topPkg = modPath.split("/")[0];
  const looksInternal = ["", ...pythonRoots].some((r) => {
    const prefix = r ? `${r}/${topPkg}` : topPkg;
    return fileSet.has(`${prefix}/__init__.py`) ||
      Array.from(fileSet).some((p) => p.startsWith(`${prefix}/`) && p.endsWith(".py"));
  });
  return { resolved: null, isInternalCandidate: looksInternal };
}

function isLikelyInternalAliasOrRelative(specifier: string): boolean {
  return (
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith("/") ||
    specifier.startsWith("@/") ||
    specifier.startsWith("~/") ||
    specifier.startsWith("#")
  );
}

export function isEntrypointOrNonDeadCandidate(filePath: string, isTest: boolean): boolean {
  if (isTest) return true;
  const lower = filePath.toLowerCase();
  const base = path.posix.basename(lower);
  if (
    /^(main|app|index|server|cli|manage|setup|wsgi|asgi|__main__|__init__)\.[a-z0-9]+$/.test(base)
  ) {
    return true;
  }
  if (/^(api|pages|app|routes|scripts|tests?|e2e)\//i.test(lower)) {
    return true;
  }
  if (/\.(config|rc)\.[a-z0-9]+$/i.test(base)) {
    return true;
  }
  return false;
}

export interface ImportResolutionOutput {
  importEdges: StaticImportEdge[];
  unresolvedImports: UnresolvedImport[];
  deadModuleCandidates: string[];
  inboundCounts: Map<string, number>;
  outboundCounts: Map<string, number>;
  testedSourcesByFile: Map<string, string[]>;
}

export function resolveRepositoryImports(
  extractions: FileAstExtraction[],
  allKnownFilePaths: string[],
  configFiles: Map<string, string>,
  isTestFn: (p: string) => boolean
): ImportResolutionOutput {
  const fileSet = new Set<string>(allKnownFilePaths.map((p) => normalizePosix(p)));
  for (const ext of extractions) {
    fileSet.add(normalizePosix(ext.path));
  }

  const tsConfigs = parseTsConfigs(configFiles);
  const pkgConfigs = parsePackageConfigs(configFiles);
  const pythonRoots = ["src", "app", "lib"].filter((dir) =>
    allKnownFilePaths.some((p) => p.startsWith(`${dir}/`))
  );

  const importEdges: StaticImportEdge[] = [];
  const unresolvedImports: UnresolvedImport[] = [];
  const edgeDedup = new Set<string>();
  const inboundCounts = new Map<string, number>();
  const outboundCounts = new Map<string, number>();
  const testedSourcesByFile = new Map<string, string[]>();

  for (const ext of extractions) {
    const srcNorm = normalizePosix(ext.path);
    const srcDir = dirnamePosix(srcNorm);
    const isTest = isTestFn(srcNorm);
    const testedSet = new Set<string>();

    for (const imp of ext.imports) {
      let targetPath: string | null = null;
      let edgeKind: StaticImportEdge["kind"] | null = null;

      if (ext.language === "python") {
        const pyRes = resolvePythonImport(srcNorm, imp.specifier, fileSet, pythonRoots);
        if (pyRes.resolved && pyRes.resolved !== srcNorm) {
          targetPath = pyRes.resolved;
          edgeKind = "python";
        } else if (!pyRes.resolved && pyRes.isInternalCandidate) {
          unresolvedImports.push({
            sourcePath: srcNorm,
            specifier: imp.specifier,
            line: imp.line,
            ecosystem: "python",
            reason: "python_module_not_found",
          });
        }
      } else {
        // JS/TS resolution order: relative -> TS path alias -> package.json exports
        if (imp.specifier.startsWith("./") || imp.specifier.startsWith("../")) {
          const hit = tryResolveJsTsCandidate(joinPosix(srcDir, imp.specifier), fileSet);
          if (hit && hit.resolved !== srcNorm) {
            targetPath = hit.resolved;
            edgeKind = hit.isBarrel ? "barrel" : "relative";
          } else if (!hit) {
            unresolvedImports.push({
              sourcePath: srcNorm,
              specifier: imp.specifier,
              line: imp.line,
              ecosystem: "js_ts",
              reason: "relative_import_not_found",
            });
          }
        } else {
          const aliasHit = resolveTsAlias(srcNorm, imp.specifier, tsConfigs, fileSet);
          if (aliasHit && aliasHit.resolved !== srcNorm) {
            targetPath = aliasHit.resolved;
            edgeKind = "alias";
          } else {
            const pkgHit = resolvePackageImport(imp.specifier, pkgConfigs, fileSet);
            if (pkgHit && pkgHit.resolved !== srcNorm) {
              targetPath = pkgHit.resolved;
              edgeKind = "exports";
            } else if (isLikelyInternalAliasOrRelative(imp.specifier)) {
              unresolvedImports.push({
                sourcePath: srcNorm,
                specifier: imp.specifier,
                line: imp.line,
                ecosystem: "js_ts",
                reason: "alias_or_subpath_not_found",
              });
            }
          }
        }
      }

      if (targetPath && edgeKind) {
        const dedupKey = `${srcNorm}=>${targetPath}:${edgeKind}`;
        if (!edgeDedup.has(dedupKey)) {
          edgeDedup.add(dedupKey);
          importEdges.push({
            sourcePath: srcNorm,
            targetPath,
            specifier: imp.specifier,
            kind: edgeKind,
            line: imp.line,
            evidenceLevel: "STATIC",
          });
          outboundCounts.set(srcNorm, (outboundCounts.get(srcNorm) || 0) + 1);
          inboundCounts.set(targetPath, (inboundCounts.get(targetPath) || 0) + 1);
          if (isTest && !isTestFn(targetPath)) {
            testedSet.add(targetPath);
          }
        }
      }
    }

    if (testedSet.size > 0) {
      testedSourcesByFile.set(srcNorm, Array.from(testedSet));
    }
  }

  const deadModuleCandidates: string[] = [];
  for (const ext of extractions) {
    const p = normalizePosix(ext.path);
    const inCount = inboundCounts.get(p) || 0;
    if (inCount === 0 && !isEntrypointOrNonDeadCandidate(p, isTestFn(p))) {
      deadModuleCandidates.push(p);
    }
  }

  return {
    importEdges,
    unresolvedImports,
    deadModuleCandidates,
    inboundCounts,
    outboundCounts,
    testedSourcesByFile,
  };
}
