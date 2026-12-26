import { KNOWN_SECRET_RULES, maskSecret, shannonEntropy } from "../index/staticScanner.ts";

export interface SanitizationResult {
  sanitizedText: string;
  redactionCount: number;
  redactedCategories: string[];
}

const PRIVATE_KEY_BLOCK_REGEX =
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g;

const SLACK_TOKEN_REGEX = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;

const BEARER_OR_AUTH_REGEX =
  /\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+|Bearer\s+)([A-Za-z0-9\-._~+/=]{12,})\b/gi;

const DB_URI_CRED_REGEX =
  /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?):\/\/)([^:\s/@"'`<>]+):([^@\s"'`<>]+)@/gi;

const GENERIC_ASSIGNMENT_REGEX =
  /\b([A-Za-z0-9_]*(?:secret|token|api[_-]?key|password|passwd|auth[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?key)[A-Za-z0-9_]*)\b(\s*[:=]\s*)(["'`]?)([^\s"'`;,}{)]{10,180})\3/gi;

const JWT_LITERAL_REGEX =
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

const PLACEHOLDER_REGEX =
  /^(?:your[_-]|example|placeholder|changeme|replace[_-]|test[_-]|dummy|mock|fake|sample|xxxx+|0000+|12345|sk_test_|pk_test_|redacted|masked)/i;

function applyKnownSecretRules(
  input: string,
  categories: Set<string>,
  onRedact: () => void
): string {
  let text = input;
  for (const rule of KNOWN_SECRET_RULES) {
    const flags = rule.regex.flags.includes("g") ? rule.regex.flags : `${rule.regex.flags}g`;
    const re = new RegExp(rule.regex.source, flags);
    text = text.replace(re, (match) => {
      onRedact();
      categories.add(rule.ruleId);
      return maskSecret(match);
    });
  }
  return text;
}

/**
 * Aggressive sanitizer for repository source files and triage context snippets.
 * Redacts private keys, known token prefixes, auth headers, DB credentials,
 * JWTs, and high-entropy credential assignments before LLM/cache/logs.
 */
export function sanitizeSourceText(rawText: string): SanitizationResult {
  if (typeof rawText !== "string" || rawText.length === 0) {
    return { sanitizedText: "", redactionCount: 0, redactedCategories: [] };
  }

  let redactionCount = 0;
  const categories = new Set<string>();
  const bump = () => {
    redactionCount += 1;
  };

  let out = rawText;

  out = out.replace(PRIVATE_KEY_BLOCK_REGEX, () => {
    bump();
    categories.add("PRIVATE_KEY_BLOCK");
    return "-----BEGIN [REDACTED_PRIVATE_KEY]-----\n[REDACTED]\n-----END [REDACTED_PRIVATE_KEY]-----";
  });

  out = applyKnownSecretRules(out, categories, bump);

  out = out.replace(SLACK_TOKEN_REGEX, (match) => {
    bump();
    categories.add("SLACK_TOKEN");
    return maskSecret(match);
  });

  out = out.replace(DB_URI_CRED_REGEX, (_full, scheme: string, user: string) => {
    bump();
    categories.add("DB_CONNECTION_CREDENTIALS");
    return `${scheme}${user}:[REDACTED_PASSWORD]@`;
  });

  out = out.replace(BEARER_OR_AUTH_REGEX, (_full, prefix: string, secret: string) => {
    bump();
    categories.add("AUTH_HEADER");
    return `${prefix}${maskSecret(secret)}`;
  });

  out = out.replace(JWT_LITERAL_REGEX, (match) => {
    bump();
    categories.add("JWT_LITERAL");
    return maskSecret(match);
  });

  out = out.replace(
    GENERIC_ASSIGNMENT_REGEX,
    (full, key: string, sep: string, quote: string, val: string) => {
      if (PLACEHOLDER_REGEX.test(val)) return full;
      // In source code, mask quoted values OR unquoted high-entropy values
      if (quote || val.length >= 16 || shannonEntropy(val) >= 3.2) {
        bump();
        categories.add("SECRET_ASSIGNMENT");
        return `${key}${sep}${quote}${maskSecret(val)}${quote}`;
      }
      return full;
    }
  );

  return {
    sanitizedText: out,
    redactionCount,
    redactedCategories: Array.from(categories),
  };
}

/**
 * Targeted sanitizer for user-submitted chat questions before Postgres storage,
 * logs, and Gemini prompts. Preserves normal technical identifiers (e.g.,
 * `validateToken`, `DATABASE_URL`, `api_key` param names) while stripping
 * real secrets, Bearer tokens, DB URI passwords, and pasted PEM blocks.
 */
export function sanitizeUserChatMessage(rawMessage: string): SanitizationResult {
  if (typeof rawMessage !== "string" || rawMessage.length === 0) {
    return { sanitizedText: "", redactionCount: 0, redactedCategories: [] };
  }

  let redactionCount = 0;
  const categories = new Set<string>();
  const bump = () => {
    redactionCount += 1;
  };

  let out = rawMessage;

  out = out.replace(PRIVATE_KEY_BLOCK_REGEX, () => {
    bump();
    categories.add("PRIVATE_KEY_BLOCK");
    return "[REDACTED_PRIVATE_KEY]";
  });

  out = applyKnownSecretRules(out, categories, bump);

  out = out.replace(SLACK_TOKEN_REGEX, (match) => {
    bump();
    categories.add("SLACK_TOKEN");
    return maskSecret(match);
  });

  out = out.replace(DB_URI_CRED_REGEX, (_full, scheme: string, user: string) => {
    bump();
    categories.add("DB_CONNECTION_CREDENTIALS");
    return `${scheme}${user}:[REDACTED_PASSWORD]@`;
  });

  out = out.replace(BEARER_OR_AUTH_REGEX, (_full, prefix: string, secret: string) => {
    bump();
    categories.add("AUTH_HEADER");
    return `${prefix}${maskSecret(secret)}`;
  });

  out = out.replace(JWT_LITERAL_REGEX, (match) => {
    bump();
    categories.add("JWT_LITERAL");
    return maskSecret(match);
  });

  out = out.replace(
    GENERIC_ASSIGNMENT_REGEX,
    (full, key: string, sep: string, quote: string, val: string) => {
      if (PLACEHOLDER_REGEX.test(val)) return full;
      // Only strip explicit key=value secrets pasted in chat, preserving bare identifiers
      if (val.length >= 10) {
        bump();
        categories.add("CHAT_SECRET_ASSIGNMENT");
        return `${key}${sep}${quote}[REDACTED]${quote}`;
      }
      return full;
    }
  );

  return {
    sanitizedText: out,
    redactionCount,
    redactedCategories: Array.from(categories),
  };
}
