import { z } from "zod";

export const MAX_REPOMEDIC_CONFIG_BYTES = 16 * 1024; // 16 KB hard cap

const SafeIgnorePatternSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (s) => !s.includes("..") && !s.startsWith("/") && !s.includes("\0"),
    "Invalid ignore path pattern."
  );

export const RepomedicConfigSchema = z
  .object({
    prReview: z
      .object({
        enabled: z.boolean().default(true),
        commentMode: z
          .enum(["comment_and_check", "check_only", "comment_only"])
          .default("comment_and_check"),
        maxFiles: z.number().int().min(1).max(100).default(40),
        severityThreshold: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]).default("LOW"),
      })
      .strict()
      .default({
        enabled: true,
        commentMode: "comment_and_check",
        maxFiles: 40,
        severityThreshold: "LOW",
      }),
    dependencyCheck: z
      .object({
        enabled: z.boolean().default(true),
      })
      .strict()
      .default({ enabled: true }),
    badge: z
      .object({
        enabled: z.boolean().default(true),
        metric: z.enum(["health", "risk", "security"]).default("health"),
      })
      .strict()
      .default({ enabled: true, metric: "health" }),
    ignorePaths: z.array(SafeIgnorePatternSchema).max(30).default([]),
  })
  .strict();

export type RepomedicRepoConfig = z.infer<typeof RepomedicConfigSchema>;

export const DEFAULT_REPOMEDIC_CONFIG: RepomedicRepoConfig = RepomedicConfigSchema.parse({});

export class UnsafeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeConfigError";
  }
}

const DISALLOWED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null" || trimmed === "~") return null;
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number.parseFloat(trimmed);

  // Reject unsafe YAML tags, anchors, aliases
  if (/^(?:![\w!]|&[\w-]+|\*[\w-]+)/.test(trimmed)) {
    throw new UnsafeConfigError(`Disallowed YAML directive or tag in value: ${trimmed.slice(0, 32)}`);
  }

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => parseScalar(part));
  }

  return trimmed;
}

function stripYamlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Bounded, strict safe subset YAML parser for `.repomedic.yml`:
 * - Rejects files > 16 KB, YAML anchors (`&`), aliases (`*`), merge keys (`<<`),
 *   custom tags (`!!` / `!tag`), multi-document markers (`---`/`...`), tabs, and prototype keys.
 * - Falls back to DEFAULT_REPOMEDIC_CONFIG with explicit `error` on invalid syntax/schema.
 */
export function parseRepomedicConfigYaml(rawContent: string): {
  valid: boolean;
  config: RepomedicRepoConfig;
  error: string | null;
} {
  if (typeof rawContent !== "string") {
    return { valid: false, config: DEFAULT_REPOMEDIC_CONFIG, error: "Config content must be text." };
  }
  const byteLen = Buffer.byteLength(rawContent, "utf8");
  if (byteLen > MAX_REPOMEDIC_CONFIG_BYTES) {
    return {
      valid: false,
      config: DEFAULT_REPOMEDIC_CONFIG,
      error: `.repomedic.yml exceeds 16 KB size cap (${byteLen} bytes).`,
    };
  }

  try {
    const root: Record<string, unknown> = Object.create(null);
    let currentSection: string | null = null;
    let currentListKey: string | null = null;

    const lines = rawContent.replace(/\r\n?/g, "\n").split("\n");
    for (let idx = 0; idx < lines.length; idx += 1) {
      const noComment = stripYamlComment(lines[idx]);
      if (!noComment.trim()) continue;
      if (/\t/.test(noComment.match(/^(\s*)/)?.[1] || "")) {
        throw new UnsafeConfigError(`Tabs are forbidden in .repomedic.yml (line ${idx + 1}).`);
      }
      const trimmed = noComment.trim();
      if (trimmed === "---" || trimmed === "..." || trimmed.startsWith("<<:")) {
        throw new UnsafeConfigError(`Disallowed YAML document or merge directive (line ${idx + 1}).`);
      }
      if (/(?:^|\s)!!|&[A-Za-z0-9_-]+|\*[A-Za-z0-9_-]+/.test(trimmed)) {
        throw new UnsafeConfigError(`YAML tags, anchors, and aliases are disallowed (line ${idx + 1}).`);
      }

      const indent = (noComment.match(/^(\s*)/)?.[1] || "").length;
      if (trimmed.startsWith("- ")) {
        if (!currentListKey) {
          throw new UnsafeConfigError(`Unexpected YAML list item at line ${idx + 1}.`);
        }
        const arr = (
          currentSection
            ? (root[currentSection] as Record<string, unknown>)[currentListKey]
            : root[currentListKey]
        ) as unknown[];
        arr.push(parseScalar(trimmed.slice(2)));
        continue;
      }

      const colonIdx = trimmed.indexOf(":");
      if (colonIdx <= 0) {
        throw new UnsafeConfigError(`Malformed YAML entry at line ${idx + 1}.`);
      }
      const rawKey = trimmed.slice(0, colonIdx).trim();
      const rawVal = trimmed.slice(colonIdx + 1).trim();

      if (DISALLOWED_KEYS.has(rawKey) || !/^[A-Za-z0-9_]+$/.test(rawKey)) {
        throw new UnsafeConfigError(`Invalid or unsafe configuration key "${rawKey}" at line ${idx + 1}.`);
      }

      if (indent === 0) {
        currentListKey = null;
        if (rawVal === "") {
          if (rawKey === "ignorePaths") {
            root[rawKey] = [];
            currentSection = null;
            currentListKey = "ignorePaths";
          } else {
            root[rawKey] = Object.create(null);
            currentSection = rawKey;
          }
        } else {
          currentSection = null;
          root[rawKey] = parseScalar(rawVal);
        }
      } else {
        if (!currentSection) {
          throw new UnsafeConfigError(`Nested key "${rawKey}" has no parent section at line ${idx + 1}.`);
        }
        const parent = root[currentSection] as Record<string, unknown>;
        if (rawVal === "") {
          parent[rawKey] = [];
          currentListKey = rawKey;
        } else {
          currentListKey = null;
          parent[rawKey] = parseScalar(rawVal);
        }
      }
    }

    const plain = JSON.parse(JSON.stringify(root)) as unknown;
    const parsed = RepomedicConfigSchema.safeParse(plain);
    if (!parsed.success) {
      return {
        valid: false,
        config: DEFAULT_REPOMEDIC_CONFIG,
        error: parsed.error.issues[0]?.message || "Invalid .repomedic.yml schema.",
      };
    }

    return { valid: true, config: parsed.data, error: null };
  } catch (err) {
    return {
      valid: false,
      config: DEFAULT_REPOMEDIC_CONFIG,
      error: err instanceof Error ? err.message : "Failed to parse .repomedic.yml.",
    };
  }
}

export function isIgnoredRepoPath(filePath: string, ignorePaths: string[]): boolean {
  if (!ignorePaths || ignorePaths.length === 0) return false;
  const clean = filePath.replace(/^\/+/, "").toLowerCase();
  for (const rawPat of ignorePaths) {
    const pat = rawPat.replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();
    if (!pat) continue;
    if (pat.endsWith("/**")) {
      const prefix = pat.slice(0, -3);
      if (clean === prefix || clean.startsWith(`${prefix}/`)) return true;
    } else if (pat.includes("*")) {
      const regexStr =
        "^" +
        pat
          .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\*\*/g, ".*")
          .replace(/\*/g, "[^/]*") +
        "$";
      if (new RegExp(regexStr).test(clean)) return true;
    } else if (clean === pat || clean.startsWith(`${pat}/`)) {
      return true;
    }
  }
  return false;
}
