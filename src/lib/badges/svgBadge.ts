import type { PublicBadgeSummary } from "../db/repositories.ts";

export type BadgeMetric = "health" | "risk" | "security";

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function measureTextWidth(text: string): number {
  return Math.max(40, Math.round(text.length * 6.8) + 14);
}

function pickBadgeColor(metric: BadgeMetric, score: number | null | undefined, status: string): string {
  if (typeof score !== "number" || !Number.isFinite(score)) {
    return "#6E7681"; // neutral gray for unmeasured / unavailable
  }
  if (metric === "risk") {
    if (score <= 25) return "#2EA043";
    if (score <= 55) return "#D29922";
    return "#CF222E";
  }
  if (status === "partial") {
    return score >= 60 ? "#D29922" : "#CF222E";
  }
  if (score >= 80) return "#2EA043";
  if (score >= 55) return "#D29922";
  return "#CF222E";
}

export function renderDeterministicBadgeSvg(
  summary: PublicBadgeSummary,
  metric: BadgeMetric = "health"
): string {
  const leftLabel =
    metric === "risk"
      ? "RepoMedic Risk"
      : metric === "security"
        ? "RepoMedic Security"
        : "RepoMedic Health";

  let rightLabel = "Unavailable";
  let rightColor = "#6E7681";

  if (summary.status === "available") {
    const score =
      metric === "risk"
        ? summary.riskScore
        : metric === "security"
          ? summary.securityScore
          : summary.healthScore;
    if (typeof score === "number" && Number.isFinite(score)) {
      const partialTag = summary.runStatus === "partial" ? " (partial)" : "";
      rightLabel = `${Math.round(score)}/100${partialTag}`;
      rightColor = pickBadgeColor(metric, score, summary.runStatus || "completed");
    } else {
      rightLabel = "Unmeasured";
      rightColor = "#6E7681";
    }
  }

  const leftW = measureTextWidth(leftLabel);
  const rightW = measureTextWidth(rightLabel);
  const totalW = leftW + rightW;
  const leftX = Math.round(leftW / 2);
  const rightX = Math.round(leftW + rightW / 2);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="20" role="img" aria-label="${escapeXml(leftLabel)}: ${escapeXml(rightLabel)}">`,
    `<title>${escapeXml(leftLabel)}: ${escapeXml(rightLabel)}</title>`,
    `<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>`,
    `<clipPath id="r"><rect width="${totalW}" height="20" rx="3" fill="#fff"/></clipPath>`,
    `<g clip-path="url(#r)">`,
    `<rect width="${leftW}" height="20" fill="#24232B"/>`,
    `<rect x="${leftW}" width="${rightW}" height="20" fill="${rightColor}"/>`,
    `<rect width="${totalW}" height="20" fill="url(#s)"/>`,
    `</g>`,
    `<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="11">`,
    `<text x="${leftX}" y="14" fill="#fff">${escapeXml(leftLabel)}</text>`,
    `<text x="${rightX}" y="14" fill="#fff" font-weight="bold">${escapeXml(rightLabel)}</text>`,
    `</g>`,
    `</svg>`,
  ].join("");
}

export function buildPublicBadgeCacheKey(
  owner: string,
  repo: string,
  metric: BadgeMetric
): string {
  return `repomedic:badge:v1:${owner.toLowerCase()}/${repo.toLowerCase()}:${metric}`;
}
