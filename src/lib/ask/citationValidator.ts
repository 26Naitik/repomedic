import { RawAskAnswerSchema, type AskCitation, type RawAskAnswer } from "../api/contracts.ts";

export interface CitationValidationResult {
  answer: string;
  citations: AskCitation[];
  evidenceLevel: "AI_HYPOTHESIS";
  confidence: "high" | "medium" | "low";
  insufficientEvidence: boolean;
  fallbackReason: string | null;
  droppedCitationsCount: number;
}

function normalizeWhitespace(input: string): string {
  return input.replace(/\s+/g, " ").trim();
}

export function extractJsonObjectFromText(rawText: string): unknown | null {
  const trimmed = (rawText || "").trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Try extracting fenced JSON block or first outermost JSON object
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // fall through
    }
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Verifies every `{ path, startLine, endLine, quote }` citation against lines
 * genuinely read from the pinned commit during this turn via `read_file`.
 * Any citation referencing an unread path, out-of-range lines, or non-matching
 * quote is dropped. Zero verified citations trigger explicit insufficient-evidence
 * disclosure without fabricating line references.
 */
function extractReferencedSourcePaths(answerText: string): string[] {
  const regex =
    /(?:^|[\s`"'(])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:ts|tsx|js|jsx|mjs|cjs|py|json|ya?ml|toml|sql|md))(?=$|[\s`"',:;.)])/g;
  const paths = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = regex.exec(answerText)) !== null) {
    if (match[1]) paths.add(match[1]);
  }
  return Array.from(paths);
}

export function verifyAskCitations(
  rawResponseText: string,
  inspectedFiles: Map<string, Map<number, string>>
): CitationValidationResult {
  const parsedJson = extractJsonObjectFromText(rawResponseText);
  const zodParsed = parsedJson ? RawAskAnswerSchema.safeParse(parsedJson) : null;

  let candidate: RawAskAnswer;
  if (zodParsed && zodParsed.success) {
    candidate = zodParsed.data;
  } else if (rawResponseText && rawResponseText.trim().length >= 3) {
    return {
      answer:
        "Insufficient verified evidence: the model response did not conform to the structured citation schema, so unverified prose was suppressed.",
      citations: [],
      evidenceLevel: "AI_HYPOTHESIS",
      confidence: "low",
      insufficientEvidence: true,
      fallbackReason: "malformed_model_output",
      droppedCitationsCount: 0,
    };
  } else {
    return {
      answer:
        "Insufficient verified evidence: the model returned an empty or malformed response without readable source citations.",
      citations: [],
      evidenceLevel: "AI_HYPOTHESIS",
      confidence: "low",
      insufficientEvidence: true,
      fallbackReason: "malformed_model_output",
      droppedCitationsCount: 0,
    };
  }

  const verifiedCitations: AskCitation[] = [];
  let droppedCitationsCount = 0;

  for (const cite of candidate.citations) {
    const fileLines = inspectedFiles.get(cite.path);
    if (!fileLines || cite.startLine < 1 || cite.endLine < cite.startLine) {
      droppedCitationsCount += 1;
      continue;
    }

    const sliceParts: string[] = [];
    let allLinesPresent = true;
    for (let ln = cite.startLine; ln <= cite.endLine; ln += 1) {
      const lineText = fileLines.get(ln);
      if (typeof lineText !== "string") {
        allLinesPresent = false;
        break;
      }
      sliceParts.push(lineText);
    }

    if (!allLinesPresent) {
      droppedCitationsCount += 1;
      continue;
    }

    const normalizedSlice = normalizeWhitespace(sliceParts.join(" "));
    const normalizedQuote = normalizeWhitespace(cite.quote);

    if (normalizedQuote.length < 3 || !normalizedSlice.includes(normalizedQuote)) {
      droppedCitationsCount += 1;
      continue;
    }

    verifiedCitations.push({
      path: cite.path,
      startLine: cite.startLine,
      endLine: cite.endLine,
      quote: cite.quote.trim(),
    });
  }

  if (verifiedCitations.length === 0) {
    const fallbackReason =
      droppedCitationsCount > 0
        ? "all_citations_failed_verification"
        : candidate.insufficientEvidence
        ? "model_declared_insufficient_evidence"
        : "no_verified_citations";

    const safeAnswer =
      droppedCitationsCount === 0 && candidate.insufficientEvidence
        ? candidate.answer
        : "Insufficient verified repository evidence in the files inspected during this turn to support a line-cited answer. Try narrowing your question to a specific module or symbol.";

    return {
      answer: safeAnswer,
      citations: [],
      evidenceLevel: "AI_HYPOTHESIS",
      confidence: "low",
      insufficientEvidence: true,
      fallbackReason,
      droppedCitationsCount,
    };
  }

  // Prevent unsupported free-text claims from surviving partial citation failure:
  // strip unverified model prose conservatively when any citation failed check.
  if (droppedCitationsCount > 0) {
    const verifiedSummary = verifiedCitations
      .map((c) => `${c.path}:${c.startLine}-${c.endLine}`)
      .join(", ");
    return {
      answer: `Insufficient verified support for the full answer (${droppedCitationsCount} unverified citation(s) were rejected and unverified prose was suppressed). Verified references inspected: ${verifiedSummary}.`,
      citations: verifiedCitations,
      evidenceLevel: "AI_HYPOTHESIS",
      confidence: "low",
      insufficientEvidence: true,
      fallbackReason: "partial_citations_rejected_conservative_fallback",
      droppedCitationsCount,
    };
  }

  // Prevent unsupported file-path claims mentioned in prose without read_file inspection
  const prosePaths = extractReferencedSourcePaths(candidate.answer);
  const uninspectedProsePaths = prosePaths.filter((p) => !inspectedFiles.has(p));
  if (uninspectedProsePaths.length > 0) {
    const verifiedSummary = verifiedCitations
      .map((c) => `${c.path}:${c.startLine}-${c.endLine}`)
      .join(", ");
    return {
      answer: `Insufficient verified support for uninspected path claims in answer (${uninspectedProsePaths.join(", ")}). Verified references inspected: ${verifiedSummary}.`,
      citations: verifiedCitations,
      evidenceLevel: "AI_HYPOTHESIS",
      confidence: "low",
      insufficientEvidence: true,
      fallbackReason: "unsupported_file_claim_in_prose",
      droppedCitationsCount: 0,
    };
  }

  return {
    answer: candidate.answer,
    citations: verifiedCitations,
    evidenceLevel: "AI_HYPOTHESIS",
    confidence: candidate.confidence,
    insufficientEvidence: candidate.insufficientEvidence,
    fallbackReason: null,
    droppedCitationsCount: 0,
  };
}
