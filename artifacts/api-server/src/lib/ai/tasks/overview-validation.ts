import type { PatentAnalysisInput } from "./patent-analysis-input";

/** What the overview may draw on. Status, citation data and claim numbers are deliberately left out. */
export interface OverviewFacts {
  assignee: string | null;
  claimTexts: string[];
}

export function overviewFacts(input: PatentAnalysisInput): OverviewFacts {
  return {
    assignee: input.assignee,
    claimTexts: input.claims.map((claim) => claim.claimText),
  };
}

export interface PatentOverviewOutput {
  summary: string;
  attention: "HIGH" | "MEDIUM" | "LOW";
}

export interface ProhibitedPatentDetail {
  label: string;
  value: string;
}

const MAX_SUMMARY_WORDS = 300;

const STATUS_SENTENCE = new RegExp([
  "\\bmaintenance fee", "\\bUSPTO\\b", "Patent and Trademark Office", "\\b\\d+(?:\\.\\d+)?-year fee\\b",
  "^(?:The|This) patent (?:is|was|has|remains|expired|lapsed)\\b.*\\b(?:active|pending|issued|patented|granted|expired|lapsed|abandoned|nonpayment)\\b",
  "\\bpatented case\\b", "^The (?:current |USPTO )?record (?:currently )?(?:shows|lists|states|indicates)\\b",
  "^(?:The|This) patent (?:expired|lapsed)\\b",
].join("|"), "i");

/** Status and fees change, and the dashboard shows both live. Overviews saved earlier still contain them. */
export function withoutStatusSentences(summary: string): string {
  const [first, ...rest] = summary.split(/(?<=[.!?])(?<!\bU\.S\.)\s+(?=[A-Z“])/);
  return [first, ...rest.filter((sentence) => !STATUS_SENTENCE.test(sentence))].join(" ");
}

export function validatePatentOverviewOutput(
  output: PatentOverviewOutput,
  input: OverviewFacts,
  prohibitedDetails: ProhibitedPatentDetail[] = [],
) {
  const summary = output.summary.trim();
  const wordCount = summary.split(/\s+/).filter(Boolean).length;
  if (wordCount > MAX_SUMMARY_WORDS) {
    throw new Error(`Patent overview summary is far longer than requested (received ${wordCount} words).`);
  }
  if (/[\r\n•]/.test(summary) || /^\s*(?:[-*]|\d+[.)])\s/m.test(summary)) {
    throw new Error("Patent overview must be one paragraph without bullets.");
  }
  if (!/^This invention\b/i.test(summary)) {
    throw new Error("Patent overview must begin with “This invention”.");
  }
  if (input.assignee) {
    if (!summary.toLowerCase().startsWith(`this invention, assigned to ${input.assignee.toLowerCase()},`)) {
      throw new Error("Patent overview must identify the current assignee.");
    }
  }
  if (/\b(?:i|we|me|us|my|our|ours)\b/i.test(summary)) {
    throw new Error("Patent overview must not use first person.");
  }
  if (/\bsupplied\b|\bprovided data\b/i.test(summary)) {
    throw new Error("Patent overview contains disallowed source wording.");
  }
  if (/\bmaintenance fee/i.test(summary)) {
    throw new Error("Patent overview must not mention maintenance fees.");
  }
  if (/\bexpiration date\b|\bexpires?\s+(?:on|in|by|around)\b|\bexpiry\s+(?:on|in|by|around)\b/i.test(summary)) {
    throw new Error("Patent overview must not calculate or estimate expiration.");
  }
  if (/\b(?:validity|valid|invalid|enforceability|enforceable|infringement|infringes|infringed)\b/i.test(summary)) {
    throw new Error("Patent overview contains a prohibited legal conclusion.");
  }
  const normalizedSummary = summary.toLowerCase();
  const claimText = input.claimTexts.join(" ").toLowerCase();
  for (const { label, value } of prohibitedDetails) {
    if (!value) continue;
    const normalized = value.trim().toLowerCase();
    // A generic title ("Wafer aligner") can be the claims' own name for the invention.
    if (label === "patent title" && claimText.includes(normalized)) continue;
    if (normalized && normalized.length > 2 && normalizedSummary.includes(normalized)) {
      throw new Error(`Patent overview repeats a prohibited ${label}.`);
    }
  }
  const numberTokens = (value: string) =>
    (value.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/g) ?? []).map((number) => Math.abs(Number(number)));
  const supported = new Set(numberTokens(JSON.stringify(input)));
  const outputNumbers = numberTokens(summary);
  if (outputNumbers.some((number) => !supported.has(number))) {
    throw new Error("Patent overview contains an unsupported number.");
  }

  const normalizeDate = (year: number, month: number, day: number) => {
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    return date.toISOString().slice(0, 10);
  };
  const extractDates = (value: string) => {
    const dates = new Set<string>();
    for (const match of value.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
      const date = normalizeDate(Number(match[1]), Number(match[2]), Number(match[3]));
      if (date) dates.add(date);
    }
    const months = new Map([
      ["january", 1], ["february", 2], ["march", 3], ["april", 4],
      ["may", 5], ["june", 6], ["july", 7], ["august", 8],
      ["september", 9], ["october", 10], ["november", 11], ["december", 12],
    ]);
    for (const match of value.matchAll(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),?\s+(\d{4})\b/gi)) {
      const month = months.get(match[1].toLowerCase());
      const date = month ? normalizeDate(Number(match[3]), month, Number(match[2])) : null;
      if (date) dates.add(date);
    }
    return dates;
  };
  const supportedDates = extractDates(JSON.stringify(input));
  const outputDates = extractDates(summary);
  const prohibitedDates = extractDates(prohibitedDetails.map((detail) => detail.value).join(" "));
  if ([...outputDates].some((date) => prohibitedDates.has(date))) {
    throw new Error("Patent overview repeats a prohibited bibliographic date.");
  }
  if ([...outputDates].some((date) => !supportedDates.has(date))) {
    throw new Error("Patent overview contains an unsupported date.");
  }
}
