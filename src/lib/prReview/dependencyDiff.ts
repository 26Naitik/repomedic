import {
  MAX_LOCKFILE_BYTES,
  normalizeDependencies,
  parsePackageLock,
  parseRequirementsTxt,
} from "../../services/lockfiles.js";
import { scanDependenciesWithOsv } from "../../services/osvApi.js";

export interface ChangedDepPackage {
  ecosystem: "npm" | "PyPI";
  name: string;
  version: string;
  previousVersion: string | null;
  changeType: "added" | "upgraded";
  direct: boolean;
  sourceFile: string;
}

export interface PrDependencyFinding {
  evidenceId: string;
  advisoryId: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN";
  ecosystem: string;
  packageName: string;
  installedVersion: string;
  previousVersion: string | null;
  changeType: "added" | "upgraded";
  fixedVersions: string[];
  summary: string;
  advisoryUrl: string | null;
  sourceFile: string;
  evidenceLevel: "VERIFIED";
}

export interface PrDependencyCheckResult {
  status:
    | "completed"
    | "not_applicable"
    | "disabled_by_privacy_policy"
    | "failed"
    | "partial";
  reason: string | null;
  lockfilesChecked: string[];
  changedPackagesCount: number;
  queriedPackages: number;
  findings: PrDependencyFinding[];
  message: string;
}

export function isSupportedPrLockfile(filePath: string): "npm" | "pypi" | null {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (
    !normalized ||
    normalized.includes("node_modules/") ||
    normalized.includes(".git/") ||
    normalized.includes("vendor/") ||
    normalized.includes("__pycache__/")
  ) {
    return null;
  }
  const base = normalized.split("/").pop() || "";
  if (base === "package-lock.json") return "npm";
  if (base === "requirements.txt") return "pypi";
  if (/(?:^|\/)requirements\/[^/]+\.txt$/.test(normalized)) return "pypi";
  return null;
}

function parseSingleLockfile(content: string, path: string, kind: "npm" | "pypi") {
  if (kind === "npm") return parsePackageLock(content, path);
  return parseRequirementsTxt(content, path);
}

/**
 * Compute exact added or upgraded pinned dependencies between base and head lockfiles
 * reusing RepoMedic M1.1 lockfile parsers and normalization logic cleanly.
 */
export function computeLockfileDependencyDelta(
  pairs: Array<{
    path: string;
    kind: "npm" | "pypi";
    baseContent: string | null;
    headContent: string;
  }>
): {
  changedPackages: ChangedDepPackage[];
  warnings: string[];
} {
  const headParsed = [];
  const baseParsed = [];
  const warnings: string[] = [];

  for (const item of pairs) {
    if (Buffer.byteLength(item.headContent, "utf8") > MAX_LOCKFILE_BYTES) {
      warnings.push(`${item.path} exceeds 2 MB limit and was skipped.`);
      continue;
    }
    headParsed.push(parseSingleLockfile(item.headContent, item.path, item.kind));
    if (typeof item.baseContent === "string") {
      if (Buffer.byteLength(item.baseContent, "utf8") <= MAX_LOCKFILE_BYTES) {
        baseParsed.push(parseSingleLockfile(item.baseContent, item.path, item.kind));
      } else {
        warnings.push(`Base ${item.path} exceeds 2 MB limit; treating head packages as added.`);
      }
    }
  }

  const headNorm = normalizeDependencies(headParsed);
  const baseNorm = normalizeDependencies(baseParsed);

  const baseVersionsByPkg = new Map<string, Set<string>>();
  for (const dep of baseNorm.scannableDependencies) {
    const pkgKey = `${dep.ecosystem}::${dep.name.toLowerCase()}`;
    const set = baseVersionsByPkg.get(pkgKey) || new Set<string>();
    set.add(dep.version);
    baseVersionsByPkg.set(pkgKey, set);
  }

  const changed: ChangedDepPackage[] = [];
  const seenKey = new Set<string>();

  for (const dep of headNorm.scannableDependencies) {
    const pkgKey = `${dep.ecosystem}::${dep.name.toLowerCase()}`;
    const prevSet = baseVersionsByPkg.get(pkgKey);
    if (prevSet && prevSet.has(dep.version)) {
      continue; // unchanged exact version
    }
    const dedupeKey = `${pkgKey}@${dep.version}`;
    if (seenKey.has(dedupeKey)) continue;
    seenKey.add(dedupeKey);

    const prevVersions = prevSet ? Array.from(prevSet).sort() : [];
    changed.push({
      ecosystem: dep.ecosystem as "npm" | "PyPI",
      name: dep.name,
      version: dep.version,
      previousVersion: prevVersions.length > 0 ? prevVersions.join(", ") : null,
      changeType: prevVersions.length > 0 ? "upgraded" : "added",
      direct: Boolean(dep.isDirect),
      sourceFile:
        Array.isArray(dep.sourceFiles) && dep.sourceFiles.length > 0
          ? String(dep.sourceFiles[0])
          : "",
    });
  }

  return { changedPackages: changed, warnings };
}

export async function runPrDependencyDeltaCheck(
  changedLockfiles: Array<{
    path: string;
    kind: "npm" | "pypi";
    baseContent: string | null;
    headContent: string;
  }>,
  options: {
    allowOsvLookup: boolean;
    scanOsvFn?: typeof scanDependenciesWithOsv;
    signal?: AbortSignal;
    nowMs?: number;
  }
): Promise<PrDependencyCheckResult> {
  if (changedLockfiles.length === 0) {
    return {
      status: "not_applicable",
      reason: "no_changed_lockfiles",
      lockfilesChecked: [],
      changedPackagesCount: 0,
      queriedPackages: 0,
      findings: [],
      message: "No supported dependency lockfiles changed in this pull request.",
    };
  }

  const lockfilesChecked = changedLockfiles.map((l) => l.path);
  const { changedPackages, warnings } = computeLockfileDependencyDelta(changedLockfiles);

  if (changedPackages.length === 0) {
    return {
      status: warnings.length > 0 ? "partial" : "completed",
      reason: warnings.length > 0 ? "lockfile_limit_exceeded" : null,
      lockfilesChecked,
      changedPackagesCount: 0,
      queriedPackages: 0,
      findings: [],
      message:
        warnings.length > 0
          ? warnings.join(" ")
          : "No newly added or updated pinned dependencies detected.",
    };
  }

  if (!options.allowOsvLookup) {
    return {
      status: "disabled_by_privacy_policy",
      reason: "osv_lookup_opted_out",
      lockfilesChecked,
      changedPackagesCount: changedPackages.length,
      queriedPackages: 0,
      findings: [],
      message: `Skipped OSV lookup for ${changedPackages.length} changed dependency version(s) because dependency metadata sharing is opted out.`,
    };
  }

  const scanFn = options.scanOsvFn || scanDependenciesWithOsv;
  const pseudoInventory = {
    status: "available",
    scannableDependencies: changedPackages.map((c) => ({
      ecosystem: c.ecosystem,
      name: c.name,
      version: c.version,
      isDirect: c.direct,
      scope: c.direct ? "direct" : "transitive",
      sourceFiles: [c.sourceFile],
    })),
    unpinnedCount: 0,
  };

  try {
    const osvRes = await scanFn(pseudoInventory, {
      signal: options.signal,
      nowMs: options.nowMs,
    });

    const scanStatus = osvRes?.vulnerabilityScan?.status;
    if (scanStatus === "failed" || scanStatus === "unavailable") {
      return {
        status: "failed",
        reason: osvRes?.vulnerabilityScan?.reason || "osv_request_failed",
        lockfilesChecked,
        changedPackagesCount: changedPackages.length,
        queriedPackages: osvRes?.vulnerabilityScan?.queriedPackages ?? 0,
        findings: [],
        message:
          osvRes?.vulnerabilityScan?.message ||
          "OSV vulnerability lookup failed for changed PR dependencies; clean status cannot be asserted.",
      };
    }

    const changeLookup = new Map<string, ChangedDepPackage>();
    for (const c of changedPackages) {
      changeLookup.set(`${c.ecosystem.toLowerCase()}::${c.name.toLowerCase()}@${c.version}`, c);
    }

    const findings: PrDependencyFinding[] = [];
    const vulns = Array.isArray(osvRes?.vulnerabilities) ? osvRes.vulnerabilities : [];
    for (const v of vulns) {
      const vulnPkg = String(v.package || "");
      const pkgKey = `${String(v.ecosystem || "").toLowerCase()}::${vulnPkg.toLowerCase()}@${String(v.installedVersion || "")}`;
      const match = changeLookup.get(pkgKey);
      const sev =
        v.severity === "CRITICAL" ||
        v.severity === "HIGH" ||
        v.severity === "MEDIUM" ||
        v.severity === "LOW"
          ? v.severity
          : "UNKNOWN";
      findings.push({
        evidenceId: `OSV-${v.id}-${vulnPkg}@${v.installedVersion}`,
        advisoryId: String(v.id),
        severity: sev,
        ecosystem: String(v.ecosystem || match?.ecosystem || "npm"),
        packageName: vulnPkg,
        installedVersion: String(v.installedVersion),
        previousVersion: match?.previousVersion ?? null,
        changeType: match?.changeType ?? "added",
        fixedVersions: Array.isArray(v.fixedVersions) ? v.fixedVersions : [],
        summary: String(v.summary || v.details || "Known vulnerability reported by OSV.dev"),
        advisoryUrl: typeof v.advisoryUrl === "string" ? v.advisoryUrl : null,
        sourceFile: match?.sourceFile || (Array.isArray(v.sourceFiles) ? v.sourceFiles[0] : null) || lockfilesChecked[0],
        evidenceLevel: "VERIFIED",
      });
    }

    return {
      status: scanStatus === "partial" || warnings.length > 0 ? "partial" : "completed",
      reason: scanStatus === "partial" ? osvRes?.vulnerabilityScan?.reason || "osv_partial" : null,
      lockfilesChecked,
      changedPackagesCount: changedPackages.length,
      queriedPackages: osvRes?.vulnerabilityScan?.queriedPackages ?? changedPackages.length,
      findings,
      message:
        findings.length > 0
          ? `OSV.dev identified ${findings.length} vulnerability advisory(ies) in ${changedPackages.length} changed dependency version(s).`
          : `OSV.dev checked ${osvRes?.vulnerabilityScan?.queriedPackages ?? changedPackages.length} changed dependency version(s); 0 advisories returned.`,
    };
  } catch (err) {
    return {
      status: "failed",
      reason: "osv_exception",
      lockfilesChecked,
      changedPackagesCount: changedPackages.length,
      queriedPackages: 0,
      findings: [],
      message:
        err instanceof Error
          ? `OSV dependency check failed: ${err.message}`
          : "OSV dependency check failed unexpectedly.",
    };
  }
}
