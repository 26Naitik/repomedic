import { sanitizeSourceText } from "../retrieval/sanitizer.ts";

function sanitizeDiffLine(line: string): string {
  return sanitizeSourceText(line).sanitizedText;
}

export const MAX_FIX_SOURCE_BYTES = 256 * 1024;
export const MAX_FIX_DIFF_BYTES = 16 * 1024;
export const MAX_FIX_CHANGED_LINES = 40;

const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|ico|bmp|svg|woff2?|ttf|eot|pdf|zip|gz|tar|tgz|wasm|exe|dll|so|dylib|class|pyc|jar)$/i;

export class FixGenerationError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 422) {
    super(message);
    this.name = "FixGenerationError";
    this.code = code;
    this.status = status;
  }
}

export interface GeneratedDeterministicFix {
  findingKind: "osv_upgrade" | "secret_env_extract";
  evidenceId: string;
  evidenceLevel: "VERIFIED" | "STATIC";
  filePath: string;
  baseCommitSha: string;
  title: string;
  rationale: string;
  diffPatch: string;
  patchedContent: string;
  metadataJson: Record<string, unknown>;
}

export function validateSafeRepoFilePath(rawPath: string): string {
  const clean = typeof rawPath === "string" ? rawPath.replace(/\\/g, "/").trim() : "";
  if (
    !clean ||
    clean.startsWith("/") ||
    clean.includes("\0") ||
    clean.split("/").some((seg) => !seg || seg === "." || seg === "..") ||
    clean.includes("node_modules/") ||
    clean.includes(".git/") ||
    clean.includes("vendor/") ||
    clean.includes("__pycache__/") ||
    BINARY_EXT_RE.test(clean)
  ) {
    throw new FixGenerationError(
      "invalid_file_path",
      `Target file path "${rawPath}" is unsafe or unsupported for deterministic fix generation.`
    );
  }
  const baseName = clean.split("/").pop()?.toLowerCase() || "";
  if (baseName === ".env" || baseName.startsWith(".env.")) {
    throw new FixGenerationError(
      "unsupported_env_file",
      "Direct modification of .env files is unsupported."
    );
  }
  return clean;
}

export function validateBaseCommitSha(sha: string): string {
  const clean = typeof sha === "string" ? sha.trim().toLowerCase() : "";
  if (!/^[a-f0-9]{40}$/.test(clean)) {
    throw new FixGenerationError(
      "invalid_base_sha",
      "A full 40-character base commit SHA is required to pin deterministic fix generation.",
      400
    );
  }
  return clean;
}

// ============================================================================
// PEP 440 & Semver Deterministic Comparators
// ============================================================================

export interface ParsedPep440 {
  epoch: number;
  release: number[];
  pre: { tag: "a" | "b" | "rc"; num: number } | null;
  post: number | null;
  dev: number | null;
  raw: string;
}

const PEP440_RE =
  /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|alpha|b|beta|c|rc|pre|preview)[-_.]?(\d*))?(?:[-_.]?(?:post|rev|r)[-_.]?(\d+)|-(\d+))?(?:[-_.]?dev(\d*))?(?:\+[a-z0-9._-]+)?$/i;

export function parsePep440Version(raw: string): ParsedPep440 | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const m = PEP440_RE.exec(trimmed);
  if (!m) return null;

  const epoch = m[1] ? Number.parseInt(m[1], 10) : 0;
  const release = m[2].split(".").map((n) => Number.parseInt(n, 10));
  if (release.some((n) => !Number.isFinite(n))) return null;

  let pre: ParsedPep440["pre"] = null;
  if (m[3]) {
    const low = m[3].toLowerCase();
    const tag: "a" | "b" | "rc" =
      low === "a" || low === "alpha"
        ? "a"
        : low === "b" || low === "beta"
          ? "b"
          : "rc";
    const num = m[4] ? Number.parseInt(m[4], 10) : 0;
    pre = { tag, num };
  }

  const post = m[5]
    ? Number.parseInt(m[5], 10)
    : m[6]
      ? Number.parseInt(m[6], 10)
      : null;
  const dev = m[7] !== undefined && m[0].toLowerCase().includes("dev")
    ? m[7]
      ? Number.parseInt(m[7], 10)
      : 0
    : null;

  return { epoch, release, pre, post, dev, raw: trimmed };
}

function pepPhaseRank(v: ParsedPep440): number {
  if (v.dev !== null && v.pre === null && v.post === null) return 0; // final dev < pre < final < post
  if (v.pre !== null) {
    // dev on pre sits slightly below pre without dev, ordered via pre tag
    if (v.pre.tag === "a") return v.dev !== null ? 1 : 2;
    if (v.pre.tag === "b") return v.dev !== null ? 3 : 4;
    return v.dev !== null ? 5 : 6;
  }
  if (v.post !== null) return v.dev !== null ? 8 : 9;
  return 7; // final release
}

export function comparePep440(a: ParsedPep440, b: ParsedPep440): number {
  if (a.epoch !== b.epoch) return a.epoch - b.epoch;
  const len = Math.max(a.release.length, b.release.length);
  for (let i = 0; i < len; i += 1) {
    const av = a.release[i] ?? 0;
    const bv = b.release[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  const rankA = pepPhaseRank(a);
  const rankB = pepPhaseRank(b);
  if (rankA !== rankB) return rankA - rankB;

  if (a.pre && b.pre && a.pre.num !== b.pre.num) return a.pre.num - b.pre.num;
  if (a.post !== null && b.post !== null && a.post !== b.post) return a.post - b.post;
  if (a.dev !== null && b.dev !== null && a.dev !== b.dev) return a.dev - b.dev;
  return 0;
}

export function pickSafePythonFixedVersion(
  installedVersion: string,
  fixedVersions: string[]
): string | null {
  const current = parsePep440Version(installedVersion);
  if (!current || !Array.isArray(fixedVersions) || fixedVersions.length === 0) return null;

  const valid = fixedVersions
    .map((v) => parsePep440Version(v))
    .filter((v): v is ParsedPep440 => v !== null && comparePep440(v, current) > 0);
  if (valid.length === 0) return null;

  const stable = valid.filter((v) => v.pre === null && v.dev === null);
  const pool = stable.length > 0 ? stable : valid;
  pool.sort(comparePep440);
  return pool[0].raw;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  pre: string | null;
  raw: string;
}

const SEMVER_STRICT_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemverVersion(raw: string): ParsedSemver | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const m = SEMVER_STRICT_RE.exec(trimmed);
  if (!m) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
    pre: m[4] || null,
    raw: trimmed.replace(/^v/, ""),
  };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre === b.pre) return 0;
  if (a.pre === null) return 1;
  if (b.pre === null) return -1;
  return a.pre < b.pre ? -1 : 1;
}

export function pickSafeNpmFixedVersion(
  installedVersion: string,
  fixedVersions: string[]
): string | null {
  const current = parseSemverVersion(installedVersion);
  if (!current || !Array.isArray(fixedVersions) || fixedVersions.length === 0) return null;

  const valid = fixedVersions
    .map((v) => parseSemverVersion(v))
    .filter((v): v is ParsedSemver => v !== null && compareSemver(v, current) > 0);
  if (valid.length === 0) return null;

  const stable = valid.filter((v) => v.pre === null);
  const pool = stable.length > 0 ? stable : valid;
  const sameMajor = pool.filter((v) => v.major === current.major);
  const chosenPool = sameMajor.length > 0 ? sameMajor : pool;
  chosenPool.sort(compareSemver);
  return chosenPool[0].raw;
}

// ============================================================================
// Unified Diff Builder & Validator
// ============================================================================

function splitLinesPreserveEol(text: string): { lines: string[]; eol: string; trailingEol: boolean } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const trailingEol = text.endsWith("\n") || text.endsWith("\r\n");
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (trailingEol && lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return { lines, eol, trailingEol };
}

function joinLines(lines: string[], eol: string, trailingEol: boolean): string {
  return lines.join(eol) + (trailingEol ? eol : "");
}

function buildMinimalUnifiedDiff(
  filePath: string,
  oldDisplayLines: string[],
  newDisplayLines: string[],
  startLineIdx0: number,
  oldSpanLen: number,
  newSpanLen: number,
  contextLines = 2,
  sanitizeTargetLines = true
): string {
  const ctxStart = Math.max(0, startLineIdx0 - contextLines);
  const ctxEndOld = Math.min(oldDisplayLines.length, startLineIdx0 + oldSpanLen + contextLines);
  const preCount = startLineIdx0 - ctxStart;
  const postCount = ctxEndOld - (startLineIdx0 + oldSpanLen);

  const oldCount = preCount + oldSpanLen + postCount;
  const newCount = preCount + newSpanLen + postCount;
  const headerOldStart = ctxStart + 1;
  const headerNewStart = ctxStart + 1;

  const hunks: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${headerOldStart},${oldCount} +${headerNewStart},${newCount} @@`,
  ];

  for (let i = ctxStart; i < startLineIdx0; i += 1) {
    hunks.push(` ${sanitizeDiffLine(oldDisplayLines[i])}`);
  }
  for (let i = startLineIdx0; i < startLineIdx0 + oldSpanLen; i += 1) {
    hunks.push(
      `-${sanitizeTargetLines ? sanitizeDiffLine(oldDisplayLines[i]) : oldDisplayLines[i]}`
    );
  }
  for (let i = startLineIdx0; i < startLineIdx0 + newSpanLen; i += 1) {
    hunks.push(
      `+${sanitizeTargetLines ? sanitizeDiffLine(newDisplayLines[i]) : newDisplayLines[i]}`
    );
  }
  for (let i = startLineIdx0 + oldSpanLen; i < ctxEndOld; i += 1) {
    hunks.push(` ${sanitizeDiffLine(oldDisplayLines[i])}`);
  }

  return hunks.join("\n");
}

export function validateUnifiedDiffConstraints(
  diffPatch: string,
  filePath: string
): void {
  const cleanPath = validateSafeRepoFilePath(filePath);
  if (typeof diffPatch !== "string" || !diffPatch.trim()) {
    throw new FixGenerationError("empty_diff", "Generated fix produced an empty diff.");
  }
  if (Buffer.byteLength(diffPatch, "utf8") > MAX_FIX_DIFF_BYTES) {
    throw new FixGenerationError(
      "diff_too_large",
      `Generated diff exceeds ${MAX_FIX_DIFF_BYTES} byte cap.`
    );
  }
  const lines = diffPatch.split("\n");
  if (!lines[0].startsWith(`--- a/${cleanPath}`) || !lines[1]?.startsWith(`+++ b/${cleanPath}`)) {
    throw new FixGenerationError("invalid_diff_header", "Unified diff header mismatch.");
  }
  const fileHeaderCount = lines.filter((l) => l.startsWith("--- a/")).length;
  if (fileHeaderCount !== 1) {
    throw new FixGenerationError(
      "multi_file_diff_rejected",
      "Fix generator only permits single-file diffs."
    );
  }
  const changedCount = lines.filter(
    (l) => (l.startsWith("+") && !l.startsWith("+++ ")) || (l.startsWith("-") && !l.startsWith("--- "))
  ).length;
  if (changedCount === 0 || changedCount > MAX_FIX_CHANGED_LINES) {
    throw new FixGenerationError(
      "invalid_diff_line_count",
      `Changed diff lines (${changedCount}) outside allowed range (1-${MAX_FIX_CHANGED_LINES}).`
    );
  }
}

// ============================================================================
// Fix Generator A1 — Python requirements.txt exact `==` upgrade
// ============================================================================

function normalizePep503Name(name: string): string {
  return name.trim().replace(/[-_.]+/g, "-").toLowerCase();
}

export function generatePythonRequirementsFix(input: {
  filePath: string;
  fileContent: string;
  baseCommitSha: string;
  packageName: string;
  installedVersion: string;
  fixedVersions: string[];
  advisoryId: string;
  evidenceId: string;
}): GeneratedDeterministicFix {
  const filePath = validateSafeRepoFilePath(input.filePath);
  const baseCommitSha = validateBaseCommitSha(input.baseCommitSha);
  const baseName = filePath.split("/").pop()?.toLowerCase() || "";
  if (baseName !== "requirements.txt" && !/(?:^|\/)requirements\/[^/]+\.txt$/.test(filePath)) {
    throw new FixGenerationError(
      "unsupported_python_manifest",
      `File "${filePath}" is not a supported requirements.txt lockfile.`
    );
  }
  if (Buffer.byteLength(input.fileContent, "utf8") > MAX_FIX_SOURCE_BYTES) {
    throw new FixGenerationError("file_too_large", "Source file exceeds 256 KB fix limit.");
  }

  const targetVersion = pickSafePythonFixedVersion(input.installedVersion, input.fixedVersions);
  if (!targetVersion) {
    throw new FixGenerationError(
      "no_safe_fixed_version",
      `No safe PEP 440 fixed version strictly above ${input.installedVersion} is available from OSV.`
    );
  }

  const wantedPkg = normalizePep503Name(input.packageName);
  const { lines, eol, trailingEol } = splitLinesPreserveEol(input.fileContent);

  const matchIndices: number[] = [];
  const lineRe =
    /^(\s*)([A-Za-z0-9][A-Za-z0-9._-]*)(\s*(?:\[[^\]]+\])?)(\s*\(?\s*===\s*|\s*\(?\s*==\s*)([^\s;#)\\]+)(\s*\)?)(\s*(?:;[^#]*)?)(\s*(?:#.*)?)$/;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("-")) continue;

    const pkgHead = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(trimmed);
    if (pkgHead && normalizePep503Name(pkgHead[1]) === wantedPkg && /--hash=/.test(rawLine)) {
      throw new FixGenerationError(
        "requirements_hash_pinning_unsupported",
        `Refusing deterministic bump in "${filePath}" because --hash pinning is present and hashes cannot be verified safely.`
      );
    }

    const m = lineRe.exec(rawLine);
    if (!m) continue;
    if (normalizePep503Name(m[2]) !== wantedPkg) continue;

    const currentSpecVer = m[5].trim();
    const parsedCur = parsePep440Version(currentSpecVer);
    const parsedExpected = parsePep440Version(input.installedVersion);
    if (
      currentSpecVer !== input.installedVersion &&
      (!parsedCur || !parsedExpected || comparePep440(parsedCur, parsedExpected) !== 0)
    ) {
      throw new FixGenerationError(
        "stale_evidence",
        `Version in ${filePath}:${i + 1} (${currentSpecVer}) does not match OSV finding (${input.installedVersion}).`
      );
    }
    matchIndices.push(i);
  }

  if (matchIndices.length !== 1) {
    throw new FixGenerationError(
      matchIndices.length === 0 ? "stale_evidence" : "ambiguous_target",
      matchIndices.length === 0
        ? `Pinned dependency ${input.packageName}==${input.installedVersion} was not found in ${filePath}.`
        : `Multiple pinned entries matched ${input.packageName} in ${filePath}; refusing ambiguous fix.`
    );
  }

  const lineIdx = matchIndices[0];
  const m = lineRe.exec(lines[lineIdx])!;
  const updatedLine = `${m[1]}${m[2]}${m[3]}${m[4]}${targetVersion}${m[6]}${m[7]}${m[8]}`;
  const updatedLines = [...lines];
  updatedLines[lineIdx] = updatedLine;

  const diffPatch = buildMinimalUnifiedDiff(filePath, lines, updatedLines, lineIdx, 1, 1);
  validateUnifiedDiffConstraints(diffPatch, filePath);

  return {
    findingKind: "osv_upgrade",
    evidenceId: input.evidenceId,
    evidenceLevel: "VERIFIED",
    filePath,
    baseCommitSha,
    title: `Upgrade ${input.packageName} from ${input.installedVersion} to ${targetVersion} (${input.advisoryId})`,
    rationale: `Deterministic PEP 440 upgrade from ${input.packageName}==${input.installedVersion} to minimum safe OSV fixed version ${targetVersion} for ${input.advisoryId}.`,
    diffPatch,
    patchedContent: joinLines(updatedLines, eol, trailingEol),
    metadataJson: {
      ecosystem: "PyPI",
      packageName: input.packageName,
      advisoryId: input.advisoryId,
      installedVersion: input.installedVersion,
      fixedVersion: targetVersion,
      lockfileSyncRequired: false,
      rotationWarning: null,
      lineNumber: lineIdx + 1,
    },
  };
}

// ============================================================================
// Fix Generator A2 — npm package.json dependency bump (no lockfile fabrication)
// ============================================================================

export function generateNpmPackageJsonFix(input: {
  filePath: string;
  fileContent: string;
  baseCommitSha: string;
  packageName: string;
  installedVersion: string;
  fixedVersions: string[];
  advisoryId: string;
  evidenceId: string;
}): GeneratedDeterministicFix {
  const filePath = validateSafeRepoFilePath(input.filePath);
  const baseCommitSha = validateBaseCommitSha(input.baseCommitSha);
  if (filePath !== "package.json" && !filePath.endsWith("/package.json")) {
    throw new FixGenerationError(
      "unsupported_npm_manifest",
      "npm dependency fixes target package.json manifests cleanly rather than fabricating package-lock.json integrity hashes."
    );
  }
  if (Buffer.byteLength(input.fileContent, "utf8") > MAX_FIX_SOURCE_BYTES) {
    throw new FixGenerationError("file_too_large", "package.json exceeds 256 KB fix limit.");
  }

  let parsedPkg: Record<string, any>;
  try {
    parsedPkg = JSON.parse(input.fileContent) as Record<string, any>;
  } catch {
    throw new FixGenerationError("invalid_package_json", "Target package.json is not valid JSON.");
  }

  const targetVersion = pickSafeNpmFixedVersion(input.installedVersion, input.fixedVersions);
  if (!targetVersion) {
    throw new FixGenerationError(
      "no_safe_fixed_version",
      `No safe semver fixed version strictly above ${input.installedVersion} is available from OSV.`
    );
  }

  const depSections = ["dependencies", "devDependencies", "optionalDependencies"] as const;
  let currentSpec: string | null = null;
  let matchedCount = 0;

  for (const sec of depSections) {
    const map = parsedPkg?.[sec];
    if (map && typeof map === "object" && Object.prototype.hasOwnProperty.call(map, input.packageName)) {
      const val = map[input.packageName];
      if (typeof val === "string") {
        currentSpec = val.trim();
        matchedCount += 1;
      }
    }
  }

  if (matchedCount !== 1 || !currentSpec) {
    throw new FixGenerationError(
      matchedCount === 0 ? "transitive_or_missing_manifest_dep" : "ambiguous_target",
      matchedCount === 0
        ? `Package "${input.packageName}" is not a direct manifest entry in ${filePath}; lockfile transitive upgrades require running npm update in CI.`
        : `Multiple dependency blocks declare "${input.packageName}" in ${filePath}; refusing ambiguous bump.`
    );
  }

  const specMatch = /^(\^|~|=)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(currentSpec);
  if (!specMatch) {
    throw new FixGenerationError(
      "unsupported_version_constraint",
      `Unsupported or ambiguous version range "${currentSpec}" for "${input.packageName}" in ${filePath}.`
    );
  }

  const prefix = specMatch[1] || "";
  const nextSpec = `${prefix}${targetVersion}`;

  const { lines, eol, trailingEol } = splitLinesPreserveEol(input.fileContent);
  const escapedName = input.packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedSpec = currentSpec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const jsonLineRe = new RegExp(`^(\\s*"${escapedName}"\\s*:\\s*")${escapedSpec}("\\s*,?\\s*)$`);

  const matchingLineIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (jsonLineRe.test(lines[i])) matchingLineIndices.push(i);
  }
  if (matchingLineIndices.length !== 1) {
    throw new FixGenerationError(
      "ambiguous_target",
      `Could not isolate unique line for "${input.packageName}": "${currentSpec}" in ${filePath}.`
    );
  }

  const lineIdx = matchingLineIndices[0];
  const lm = jsonLineRe.exec(lines[lineIdx])!;
  const updatedLines = [...lines];
  updatedLines[lineIdx] = `${lm[1]}${nextSpec}${lm[2]}`;

  const diffPatch = buildMinimalUnifiedDiff(filePath, lines, updatedLines, lineIdx, 1, 1);
  validateUnifiedDiffConstraints(diffPatch, filePath);

  return {
    findingKind: "osv_upgrade",
    evidenceId: input.evidenceId,
    evidenceLevel: "VERIFIED",
    filePath,
    baseCommitSha,
    title: `Update ${input.packageName} to ${nextSpec} in ${filePath} (${input.advisoryId})`,
    rationale: `Updates direct npm constraint from "${currentSpec}" to "${nextSpec}" for ${input.advisoryId}. Lockfile hashes are NOT fabricated; run npm install or let repository CI refresh package-lock.json.`,
    diffPatch,
    patchedContent: joinLines(updatedLines, eol, trailingEol),
    metadataJson: {
      ecosystem: "npm",
      packageName: input.packageName,
      advisoryId: input.advisoryId,
      installedVersion: input.installedVersion,
      previousSpec: currentSpec,
      fixedVersion: targetVersion,
      nextSpec,
      lockfileSyncRequired: true,
      rotationWarning: null,
      lineNumber: lineIdx + 1,
    },
  };
}

// ============================================================================
// Fix Generator B — Hard-Coded Secret -> Env Var (Zero Raw Secret Retention)
// ============================================================================

export function deriveSafeEnvVarName(identifier: string, ruleId: string): string {
  const cleanIdent = identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");

  if (cleanIdent && cleanIdent.length >= 3 && !/^\d/.test(cleanIdent)) {
    return cleanIdent.slice(0, 48);
  }
  const cleanRule = ruleId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `REPOMEDIC_${cleanRule || "SECRET"}`.slice(0, 48);
}

const JS_SECRET_ASSIGN_RE =
  /^(\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*[^=]+)?=\s*)(['"`])((?:\\.|(?!\3).)*)\3(\s*;?\s*(?:\/\/.*)?)$/;

const PY_SECRET_ASSIGN_RE =
  /^(\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[^=]+)?=\s*)(['"])((?:\\.|(?!\3).)*)\3(\s*(?:#.*)?)$/;

function detectSourceKind(filePath: string): "js" | "python" | null {
  const low = filePath.toLowerCase();
  if (/\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/.test(low)) return "js";
  if (/\.py$/.test(low)) return "python";
  return null;
}

function findPythonImportInsertIndex(lines: string[]): number {
  let idx = 0;
  // Skip shebang / encoding / leading blanks / module docstring / __future__ imports
  if (lines[0]?.startsWith("#!")) idx = 1;
  while (idx < lines.length && (!lines[idx].trim() || lines[idx].trim().startsWith("#"))) {
    idx += 1;
  }
  const firstTrim = lines[idx]?.trim() || "";
  if (firstTrim.startsWith('"""') || firstTrim.startsWith("'''")) {
    const quote = firstTrim.slice(0, 3);
    if (firstTrim.length >= 6 && firstTrim.endsWith(quote)) {
      idx += 1;
    } else {
      idx += 1;
      while (idx < lines.length && !lines[idx].includes(quote)) {
        idx += 1;
      }
      if (idx < lines.length) idx += 1;
    }
  }
  while (
    idx < lines.length &&
    (!lines[idx].trim() ||
      lines[idx].trim().startsWith("#") ||
      lines[idx].trim().startsWith("from __future__"))
  ) {
    idx += 1;
  }
  return idx;
}

function hasPythonOsImport(lines: string[]): boolean {
  return lines.some((l) => /^\s*import\s+(?:[A-Za-z0-9_,\s]+\s*,\s*)?os(?:\s*,|\s*$|\s+as\b)/.test(l));
}

export function generateSecretEnvExtractFix(input: {
  filePath: string;
  fileContent: string;
  baseCommitSha: string;
  startLine: number;
  endLine: number;
  ruleId: string;
  evidenceId: string;
}): GeneratedDeterministicFix {
  const filePath = validateSafeRepoFilePath(input.filePath);
  const baseCommitSha = validateBaseCommitSha(input.baseCommitSha);
  const kind = detectSourceKind(filePath);
  if (!kind) {
    throw new FixGenerationError(
      "unsupported_secret_language",
      `Hard-coded secret remediation only supports JS, TS, and Python files cleanly (received "${filePath}").`
    );
  }
  if (Buffer.byteLength(input.fileContent, "utf8") > MAX_FIX_SOURCE_BYTES) {
    throw new FixGenerationError("file_too_large", "Source file exceeds 256 KB fix limit.");
  }

  const { lines, eol, trailingEol } = splitLinesPreserveEol(input.fileContent);
  if (
    !Number.isInteger(input.startLine) ||
    !Number.isInteger(input.endLine) ||
    input.startLine < 1 ||
    input.endLine > lines.length ||
    input.startLine !== input.endLine
  ) {
    throw new FixGenerationError(
      "unsupported_multiline_secret",
      "Safe deterministic secret replacement requires an unambiguous single-line assignment span."
    );
  }

  const lineIdx = input.startLine - 1;
  const targetLine = lines[lineIdx];
  const match =
    kind === "js" ? JS_SECRET_ASSIGN_RE.exec(targetLine) : PY_SECRET_ASSIGN_RE.exec(targetLine);
  if (!match) {
    throw new FixGenerationError(
      "unsupported_secret_expression",
      "Secret expression cannot be safely extracted deterministically (only direct single-line variable assignments are supported)."
    );
  }

  const prefix = match[1];
  const ident = match[2];
  const quote = match[3];
  const rawSecretLiteral = match[4];
  const suffix = match[5] || "";

  if (quote === "`" && rawSecretLiteral.includes("${")) {
    throw new FixGenerationError(
      "unsupported_template_secret",
      "Template literals with dynamic interpolation cannot be safely extracted automatically."
    );
  }
  if (!rawSecretLiteral || rawSecretLiteral.length < 8) {
    throw new FixGenerationError(
      "stale_or_invalid_secret",
      "Target literal does not contain a verifiable secret value at the expected line."
    );
  }

  const envVarName = deriveSafeEnvVarName(ident, input.ruleId);
  const replacementExpr =
    kind === "js" ? `process.env.${envVarName}` : `os.environ.get("${envVarName}", "")`;
  const safeSuffix = suffix ? sanitizeDiffLine(suffix) : "";

  // Scrubbed lines used ONLY for unified diff display/storage so raw secret NEVER enters DB/logs/UI
  const redactedLines = [...lines];
  redactedLines[lineIdx] = `${prefix}"[REDACTED_SECRET]"${safeSuffix}`;

  const updatedLines = [...lines];
  updatedLines[lineIdx] = `${prefix}${replacementExpr}${safeSuffix}`;

  let diffPatch: string;
  let patchedLinesFinal = [...lines];
  patchedLinesFinal[lineIdx] = `${prefix}${replacementExpr}${suffix}`;

  if (kind === "python" && !hasPythonOsImport(lines)) {
    const insertAt = findPythonImportInsertIndex(lines);
    patchedLinesFinal = [
      ...patchedLinesFinal.slice(0, insertAt),
      "import os",
      ...patchedLinesFinal.slice(insertAt),
    ];
    // Build dual-hunk unified diff cleanly with strictly redacted secret line & sanitized context
    if (insertAt === lineIdx) {
      diffPatch = [
        `--- a/${filePath}`,
        `+++ b/${filePath}`,
        `@@ -${lineIdx + 1},1 +${lineIdx + 1},2 @@`,
        `-${redactedLines[lineIdx]}`,
        `+import os`,
        `+${updatedLines[lineIdx]}`,
      ].join("\n");
    } else {
      const ctxEndImport = Math.min(lines.length, insertAt + 1);
      const hunk1 = [
        `@@ -${insertAt + 1},${ctxEndImport - insertAt} +${insertAt + 1},${ctxEndImport - insertAt + 1} @@`,
        `+import os`,
        ...lines.slice(insertAt, ctxEndImport).map((l) => ` ${sanitizeDiffLine(l)}`),
      ];
      const ctxStartLine = Math.max(0, lineIdx - 1);
      const ctxEndLine = Math.min(lines.length, lineIdx + 2);
      const hunk2 = [
        `@@ -${ctxStartLine + 1},${ctxEndLine - ctxStartLine} +${ctxStartLine + 2},${ctxEndLine - ctxStartLine} @@`,
        ...redactedLines
          .slice(ctxStartLine, lineIdx)
          .map((l) => ` ${sanitizeDiffLine(l)}`),
        `-${redactedLines[lineIdx]}`,
        `+${updatedLines[lineIdx]}`,
        ...redactedLines
          .slice(lineIdx + 1, ctxEndLine)
          .map((l) => ` ${sanitizeDiffLine(l)}`),
      ];
      diffPatch = [`--- a/${filePath}`, `+++ b/${filePath}`, ...hunk1, ...hunk2].join("\n");
    }
  } else {
    diffPatch = buildMinimalUnifiedDiff(
      filePath,
      redactedLines,
      updatedLines,
      lineIdx,
      1,
      1,
      2,
      false
    );
  }

  validateUnifiedDiffConstraints(diffPatch, filePath);

  const patchedContent = joinLines(patchedLinesFinal, eol, trailingEol);
  const rotationWarning =
    "IMPORTANT: Removing a committed secret from the latest commit does NOT revoke it from Git history. Rotate or revoke this credential immediately.";
  const title = `Extract hard-coded secret in ${filePath}:${input.startLine} to env var ${envVarName}`;
  const rationale = `Replaces hard-coded credential literal (${input.ruleId}) cleanly with ${replacementExpr}. ${rotationWarning}`;

  // Final defense-in-depth invariant: raw secret literal must NEVER leak into any generated artifact
  for (const field of [diffPatch, patchedContent, title, rationale]) {
    if (field.includes(rawSecretLiteral)) {
      throw new FixGenerationError(
        "secret_redaction_invariant_failed",
        "Aborted fix generation cleanly because secret redaction invariant failed."
      );
    }
  }

  return {
    findingKind: "secret_env_extract",
    evidenceId: input.evidenceId,
    evidenceLevel: "STATIC",
    filePath,
    baseCommitSha,
    title,
    rationale,
    diffPatch,
    patchedContent,
    metadataJson: {
      ruleId: input.ruleId,
      language: kind,
      envVarName,
      lineNumber: input.startLine,
      lockfileSyncRequired: false,
      rotationRequired: true,
      rotationWarning,
    },
  };
}
