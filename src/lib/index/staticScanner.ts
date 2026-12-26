import type { Node as SyntaxNode, Tree } from "web-tree-sitter";
import type { StaticFinding } from "../api/contracts.ts";
import type { SupportedAstLanguage } from "./treeSitterLoader.ts";

interface SecretRule {
  ruleId: string;
  title: string;
  severity: "CRITICAL" | "HIGH";
  regex: RegExp;
}

export const KNOWN_SECRET_RULES: SecretRule[] = [
  {
    ruleId: "SEC_PRIVATE_KEY",
    title: "Private key material literal",
    severity: "CRITICAL",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
  },
  {
    ruleId: "SEC_GITHUB_TOKEN",
    title: "GitHub personal access or app token literal",
    severity: "CRITICAL",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    ruleId: "SEC_AWS_ACCESS_KEY",
    title: "AWS access key ID literal",
    severity: "HIGH",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    ruleId: "SEC_STRIPE_SECRET_KEY",
    title: "Stripe live secret or restricted key literal",
    severity: "CRITICAL",
    regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g,
  },
  {
    ruleId: "SEC_GOOGLE_API_KEY",
    title: "Google API key literal",
    severity: "HIGH",
    regex: /\bAIza[0-9A-Za-z\-_]{35}\b/g,
  },
];

const ENTROPY_ASSIGNMENT_REGEX =
  /\b([A-Za-z0-9_]*(?:secret|token|api[_-]?key|password|passwd|auth[_-]?key|private[_-]?key)[A-Za-z0-9_]*)\b\s*[:=]\s*["'`]([^\s"'`]{20,160})["'`]/gi;

const PLACEHOLDER_VALUE_REGEX =
  /^(?:your[_-]|example|placeholder|changeme|replace[_-]|test[_-]|dummy|mock|fake|sample|xxxx+|0000+|12345|sk_test_|pk_test_)/i;

/** Compute Shannon entropy in bits/character to catch random high-entropy secrets. */
export function shannonEntropy(str: string): number {
  if (!str) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < str.length; i += 1) {
    const c = str[i];
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / str.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** Mask secret literals so raw secrets never enter logs, DB/Redis cache, API payloads, or LLM prompts. */
export function maskSecret(secret: string): string {
  const clean = secret.trim();
  if (clean.length <= 8) return "****";
  if (clean.startsWith("-----BEGIN")) {
    return "-----BEGIN [REDACTED_PRIVATE_KEY]-----";
  }
  const underscoreIdx = clean.indexOf("_");
  const prefixLen =
    underscoreIdx > 0 && underscoreIdx <= 10 ? underscoreIdx + 1 : 4;
  const prefix = clean.slice(0, prefixLen);
  const suffix = clean.slice(-4);
  return `${prefix}****...${suffix}`;
}

export function maskLineSnippet(lineText: string, rawSecrets: string[]): string {
  let sanitized = lineText.trim().slice(0, 200);
  for (const secret of rawSecrets) {
    if (secret && sanitized.includes(secret)) {
      sanitized = sanitized.split(secret).join(maskSecret(secret));
    }
  }
  // Defense-in-depth pass against known patterns and multi-assignment entropy secrets on the same line
  for (const rule of KNOWN_SECRET_RULES) {
    rule.regex.lastIndex = 0;
    sanitized = sanitized.replace(rule.regex, (m) => maskSecret(m));
  }
  ENTROPY_ASSIGNMENT_REGEX.lastIndex = 0;
  sanitized = sanitized.replace(ENTROPY_ASSIGNMENT_REGEX, (full, _key, val: string) => {
    if (val && !PLACEHOLDER_VALUE_REGEX.test(val) && !val.startsWith("http") && !val.includes("/") && shannonEntropy(val) >= 3.7) {
      return full.replace(val, maskSecret(val));
    }
    return full;
  });
  return sanitized.slice(0, 200);
}

export function scanFileForSecrets(
  filePath: string,
  sourceText: string
): StaticFinding[] {
  const findings: StaticFinding[] = [];
  const lines = sourceText.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNum = idx + 1;
    const line = lines[idx];
    if (!line || line.length > 2000) continue;

    const matchedOnLine: string[] = [];

    for (const rule of KNOWN_SECRET_RULES) {
      rule.regex.lastIndex = 0;
      const m = rule.regex.exec(line);
      if (m) {
        matchedOnLine.push(m[0]);
        findings.push({
          id: "",
          source: "secret_scan",
          evidenceLevel: "STATIC",
          severity: rule.severity,
          ruleId: rule.ruleId,
          title: rule.title,
          filePath,
          startLine: lineNum,
          endLine: lineNum,
          maskedSnippet: maskLineSnippet(line, [m[0]]),
        });
      }
    }

    if (matchedOnLine.length === 0) {
      ENTROPY_ASSIGNMENT_REGEX.lastIndex = 0;
      let entMatch: RegExpExecArray | null;
      while ((entMatch = ENTROPY_ASSIGNMENT_REGEX.exec(line)) !== null) {
        const candidateValue = entMatch[2];
        if (!candidateValue || PLACEHOLDER_VALUE_REGEX.test(candidateValue)) continue;
        // Skip URLs or standard file paths mistaken for secrets
        if (candidateValue.startsWith("http") || candidateValue.includes("/")) continue;
        const entropy = shannonEntropy(candidateValue);
        if (entropy >= 3.7) {
          findings.push({
            id: "",
            source: "secret_scan",
            evidenceLevel: "STATIC",
            severity: "HIGH",
            ruleId: "SEC_HIGH_ENTROPY_CREDENTIAL",
            title: `High-entropy secret literal assigned to ${entMatch[1]}`,
            filePath,
            startLine: lineNum,
            endLine: lineNum,
            maskedSnippet: maskLineSnippet(line, [candidateValue]),
          });
          break;
        }
      }
    }
  }

  return findings;
}

function formatSafeSnippet(node: SyntaxNode, lines: string[]): string {
  const row = node.startPosition.row;
  const line = (lines[row] || node.text || "").trim();
  return maskLineSnippet(line, []);
}

export function scanTreeForDangerousSinks(
  filePath: string,
  language: SupportedAstLanguage,
  sourceText: string,
  tree: Tree
): StaticFinding[] {
  const findings: StaticFinding[] = [];
  const lines = sourceText.split(/\r?\n/);

  const stack: SyntaxNode[] = [tree.rootNode];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const t = node.type;
    const startLine = node.startPosition.row + 1;
    const endLine = node.endPosition.row + 1;

    if (language === "python") {
      if (t === "call") {
        const fnText = node.childForFieldName("function")?.text || "";
        const argsText = node.childForFieldName("arguments")?.text || "";

        if (fnText === "eval" || fnText === "exec") {
          findings.push({
            id: "",
            source: "pattern_scan",
            evidenceLevel: "STATIC",
            severity: "HIGH",
            ruleId: "SINK_PY_DYNAMIC_EXEC",
            title: `Dynamic Python code execution (${fnText})`,
            filePath,
            startLine,
            endLine,
            maskedSnippet: formatSafeSnippet(node, lines),
          });
        } else if (
          fnText.startsWith("subprocess.") &&
          /\bshell\s*=\s*True\b/.test(argsText)
        ) {
          findings.push({
            id: "",
            source: "pattern_scan",
            evidenceLevel: "STATIC",
            severity: "HIGH",
            ruleId: "SINK_PY_SUBPROCESS_SHELL",
            title: "Python subprocess invoked with shell=True",
            filePath,
            startLine,
            endLine,
            maskedSnippet: formatSafeSnippet(node, lines),
          });
        } else if (fnText === "os.system" || fnText === "pickle.loads") {
          findings.push({
            id: "",
            source: "pattern_scan",
            evidenceLevel: "STATIC",
            severity: "HIGH",
            ruleId: fnText === "os.system" ? "SINK_PY_OS_SYSTEM" : "SINK_PY_PICKLE_LOADS",
            title: `Potentially unsafe sink ${fnText}()`,
            filePath,
            startLine,
            endLine,
            maskedSnippet: formatSafeSnippet(node, lines),
          });
        } else if (
          fnText.endsWith(".execute") &&
          (/^\(\s*f["']/.test(argsText) || /[+%]\s*[A-Za-z_]/.test(argsText))
        ) {
          findings.push({
            id: "",
            source: "pattern_scan",
            evidenceLevel: "STATIC",
            severity: "HIGH",
            ruleId: "SINK_PY_DYNAMIC_SQL",
            title: "Dynamic SQL query string passed to .execute()",
            filePath,
            startLine,
            endLine,
            maskedSnippet: formatSafeSnippet(node, lines),
          });
        }
      }
    } else {
      // JS / TS / TSX sinks
      if (t === "call_expression") {
        const fnText = node.childForFieldName("function")?.text || "";
        if (fnText === "eval") {
          findings.push({
            id: "",
            source: "pattern_scan",
            evidenceLevel: "STATIC",
            severity: "HIGH",
            ruleId: "SINK_JS_EVAL",
            title: "Dynamic evaluation via eval()",
            filePath,
            startLine,
            endLine,
            maskedSnippet: formatSafeSnippet(node, lines),
          });
        } else if (
          fnText === "exec" ||
          fnText === "execSync" ||
          fnText === "child_process.exec" ||
          fnText === "child_process.execSync"
        ) {
          findings.push({
            id: "",
            source: "pattern_scan",
            evidenceLevel: "STATIC",
            severity: "HIGH",
            ruleId: "SINK_JS_SHELL_EXEC",
            title: `Shell command execution sink (${fnText})`,
            filePath,
            startLine,
            endLine,
            maskedSnippet: formatSafeSnippet(node, lines),
          });
        }
      } else if (t === "new_expression") {
        const ctor = node.childForFieldName("constructor")?.text;
        if (ctor === "Function") {
          findings.push({
            id: "",
            source: "pattern_scan",
            evidenceLevel: "STATIC",
            severity: "HIGH",
            ruleId: "SINK_JS_NEW_FUNCTION",
            title: "Dynamic code generation via new Function()",
            filePath,
            startLine,
            endLine,
            maskedSnippet: formatSafeSnippet(node, lines),
          });
        }
      } else if (t === "jsx_attribute") {
        const attrName = node.namedChildren[0]?.text;
        if (attrName === "dangerouslySetInnerHTML") {
          findings.push({
            id: "",
            source: "pattern_scan",
            evidenceLevel: "STATIC",
            severity: "MEDIUM",
            ruleId: "SINK_REACT_DANGEROUS_HTML",
            title: "React dangerouslySetInnerHTML usage",
            filePath,
            startLine,
            endLine,
            maskedSnippet: formatSafeSnippet(node, lines),
          });
        }
      } else if (t === "assignment_expression") {
        const left = node.childForFieldName("left")?.text || "";
        if (left.endsWith(".innerHTML") || left.endsWith(".outerHTML")) {
          findings.push({
            id: "",
            source: "pattern_scan",
            evidenceLevel: "STATIC",
            severity: "MEDIUM",
            ruleId: "SINK_DOM_INNER_HTML",
            title: "Direct DOM HTML injection sink (innerHTML/outerHTML)",
            filePath,
            startLine,
            endLine,
            maskedSnippet: formatSafeSnippet(node, lines),
          });
        }
      }
    }

    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child) stack.push(child);
    }
  }

  return findings;
}
