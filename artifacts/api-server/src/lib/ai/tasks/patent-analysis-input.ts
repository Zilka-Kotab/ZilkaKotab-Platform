import { createHash } from "node:crypto";

export interface AnalysisClaim {
  id: number;
  publicId: string;
  claimNumber: string;
  version: number;
  claimText: string;
  claimType: "INDEPENDENT" | "DEPENDENT" | "UNKNOWN";
  dependsOnClaimNumber: string | null;
  selectedForMonitoring: boolean;
}

export interface CitationInput {
  count: number;
  topAssignees: Array<{ assignee: string; count: number }>;
  dataThrough: string;
}

export interface PatentAnalysisInput {
  assignee: string | null;
  patentStatus: string;
  claims: Array<{ claimNumber: string; dependsOn: string | null; claimText: string }>;
  forwardCitations: CitationInput | null;
}

export interface PatentClaimVersionSnapshot {
  claimId: string;
  claimNumber: string;
  version: number;
  selectedForMonitoring: boolean;
  contentHash: string;
}

/** A USPTO refresh reissues every claim version, so claims are compared by content and selection. */
export function hasSamePatentClaimVersions(stored: unknown, current: PatentClaimVersionSnapshot[]): boolean {
  if (!Array.isArray(stored)) return false;
  const normalize = (entries: unknown[]) => {
    const keys: string[] = [];
    for (const entry of entries) {
      const record = entry as Partial<PatentClaimVersionSnapshot> | null;
      if (typeof record?.claimNumber !== "string" || typeof record.contentHash !== "string"
        || typeof record.selectedForMonitoring !== "boolean") return null;
      keys.push(JSON.stringify([record.claimNumber, record.contentHash, record.selectedForMonitoring]));
    }
    return JSON.stringify(keys.sort());
  };
  const storedKeys = normalize(stored);
  return storedKeys !== null && storedKeys === normalize(current);
}

const collapseWhitespace = (value: string) => value.replace(/\s+/g, " ").trim();

export function latestClaimVersions<T extends { claimNumber: string; version: number }>(claims: T[]): T[] {
  const latest = new Map<string, T>();
  for (const claim of claims) {
    const existing = latest.get(claim.claimNumber);
    if (!existing || claim.version > existing.version) latest.set(claim.claimNumber, claim);
  }
  return [...latest.values()].sort((a, b) => a.claimNumber.localeCompare(b.claimNumber, undefined, { numeric: true }));
}

export function claimVersionSnapshot(
  claims: Array<Pick<AnalysisClaim,
    "publicId" | "claimNumber" | "version" | "claimText" | "claimType" | "dependsOnClaimNumber" | "selectedForMonitoring">>,
): PatentClaimVersionSnapshot[] {
  return latestClaimVersions(claims).map((claim) => ({
    claimId: claim.publicId,
    claimNumber: claim.claimNumber,
    version: claim.version,
    selectedForMonitoring: claim.selectedForMonitoring,
    contentHash: createHash("sha256")
      .update(JSON.stringify([collapseWhitespace(claim.claimText), claim.claimType, claim.dependsOnClaimNumber]))
      .digest("hex").slice(0, 16),
  }));
}

const CLAIM_TEXT_CHARACTER_BUDGET = 24_000;
const MAX_CITING_ASSIGNEES = 5;

/**
 * Selected independent claims come first, then claims that depend on them while they fit.
 * An independent claim may be cut short; a dependent claim is sent whole or not at all.
 */
export function buildPatentAnalysisInput(
  patent: { assignee: string | null; patentStatus: string; sourceStatus: string | null },
  allClaims: AnalysisClaim[],
  citations: CitationInput | null,
) {
  const claims = latestClaimVersions(allClaims);
  const independent = claims.filter((claim) => claim.claimType === "INDEPENDENT" && claim.selectedForMonitoring);
  const included = new Set(independent.map((claim) => claim.claimNumber));
  const dependent: AnalysisClaim[] = [];
  for (let found = true; found;) {
    found = false;
    for (const claim of claims) {
      if (claim.claimType !== "DEPENDENT" || included.has(claim.claimNumber)) continue;
      if (!claim.dependsOnClaimNumber || !included.has(claim.dependsOnClaimNumber)) continue;
      included.add(claim.claimNumber);
      dependent.push(claim);
      found = true;
    }
  }
  dependent.sort((a, b) => a.claimNumber.localeCompare(b.claimNumber, undefined, { numeric: true }));

  let remaining = CLAIM_TEXT_CHARACTER_BUDGET;
  let truncated = false;
  const sent: Array<{ claim: AnalysisClaim; claimText: string }> = [];
  for (const claim of [...independent, ...dependent]) {
    const text = collapseWhitespace(claim.claimText);
    const fits = text.length <= remaining;
    const claimText = fits ? text : claim.claimType === "INDEPENDENT" ? text.slice(0, remaining).trim() : "";
    if (!fits) truncated = true;
    if (!claimText) continue;
    remaining -= claimText.length;
    sent.push({ claim, claimText });
  }

  const status = patent.sourceStatus ?? patent.patentStatus;
  const input: PatentAnalysisInput = {
    assignee: patent.assignee,
    patentStatus: status,
    claims: sent.map(({ claim, claimText }) => ({
      claimNumber: claim.claimNumber,
      dependsOn: claim.dependsOnClaimNumber,
      claimText,
    })),
    forwardCitations: citations && {
      count: citations.count,
      topAssignees: citations.topAssignees.slice(0, MAX_CITING_ASSIGNEES),
      dataThrough: citations.dataThrough,
    },
  };
  const provenance = {
    classification: "PUBLIC_SOURCE",
    fields: Object.keys(input),
    claimIdsAndVersions: sent.map(({ claim }) => ({
      claimId: claim.publicId,
      claimNumber: claim.claimNumber,
      version: claim.version,
    })),
    currentClaimVersions: claimVersionSnapshot(claims),
    truncated,
  };
  return { input, provenance };
}
