import type { WebSource } from "../azure-client";
import { CASE_LAW_REFERENCE_PACK, referenceCases, referencePackForPrompt, type ReferenceCase } from "../case-law-reference-pack";
import type { Metric } from "./patent-analysis-prompt";
import type { PatentAnalysisInput } from "./patent-analysis-input";

export interface MetricOutput {
  /** Working notes that make the model weigh both sides before choosing. Never saved or shown. */
  caseForHigh?: string;
  caseForLow?: string;
  level: "HIGH" | "MEDIUM" | "LOW";
  rationale: string;
  drivers: Array<{ claimNumber: string; quote: string; note: string }>;
  sources: Array<{ title: string; url: string }>;
}

/** `message` is fixed text safe to log; `detail` may quote the output and goes only back to the model. */
export class SectionRejection extends Error {
  constructor(message: string, readonly detail = "") {
    super(message);
    this.name = "SectionRejection";
  }
}

const MAX_RATIONALE_WORDS = 300;
const MAX_DRIVERS = 3;
const MAX_SOURCES = 5;
const COURT_DOMAINS = [
  "supremecourt.gov", "uscourts.gov", "courtlistener.com", "justia.com", "law.cornell.edu", "govinfo.gov",
];

export function normalizeUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  for (const name of [...url.searchParams.keys()]) if (name.startsWith("utm_")) url.searchParams.delete(name);
  url.hash = "";
  url.hostname = url.hostname.replace(/^www\./, "");
  return url.toString().replace(/\/$/, "");
}

function isCourtSource(url: string): boolean {
  const host = new URL(url).hostname;
  return COURT_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

const URL_SOURCE = String.raw`https?:\/\/(?:[^\s()\]}>"”]|\([^\s()]*\))+`;
const URL_PATTERN = new RegExp(URL_SOURCE, "g");
const MARKDOWN_LINK = new RegExp(String.raw`\s*\(?\[([^\]]*)\]\(${URL_SOURCE}\)\)?`, "g");
const BARE_LINK = new RegExp(String.raw`\s*\(?${URL_SOURCE}\)?`, "g");

/** Search adds markdown links inside JSON text. They are removed from the prose and checked as sources. */
export function extractLinks(text: string): { text: string; urls: string[] } {
  const urls = (text.match(URL_PATTERN) ?? []).map((url) => url.replace(/[.,;:]+$/, ""));
  const cleaned = text
    .replace(MARKDOWN_LINK, (match, label: string) =>
      match.trimStart().startsWith("(") || /^[\w-]+(?:\.[\w-]+)+$/.test(label) ? "" : ` ${label}`)
    .replace(BARE_LINK, "")
    .replace(/[-]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return { text: cleaned, urls };
}

const normalizeText = (value: string) => value
  .replace(/[“”]/g, "\"").replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();

/** Language taken verbatim from a claim ("an invalid password") is not a conclusion about the patent. */
function withoutClaimQuotes(text: string, claimTexts: string[]): string {
  return normalizeText(text).replace(/"([^"]+)"|(?<!\w)'([^']+)'(?!\w)/g, (match, double?: string, single?: string) =>
    claimTexts.some((claim) => claim.includes((double ?? single ?? "").replace(/[.,;]$/, ""))) ? " " : match);
}

const FIRST_PERSON = new RegExp([
  "(?<!\\b(?:Group|Type|Class|Phase|Step|Part|Category|Stage|Level|Tier|Title|Article|Figure) )\\bI(?= [a-z])",
  "\\b(?:we|We|me|my|our|ours|us)\\b", "\\b(?:My|Our) (?=[a-z])",
].join("|"));

function checkPhrasing(text: string) {
  if (FIRST_PERSON.test(text)) throw new SectionRejection("First person is not allowed.");
  for (const match of text.matchAll(/(?<!\bnon-?)\binfring(?:e|es|ed|ing)\b/gi)) {
    const word = match[0].toLowerCase();
    const before = text.slice(0, match.index).split(/[.;!?\n]/).at(-1)!.trim().split(/\s+/).slice(-4).join(" ").toLowerCase();
    const conditional = /\b(?:could|may|might|would|can|potentially|likely to|whether|if|not)\b/.test(before);
    if (word === "infringes" || !conditional) {
      throw new SectionRejection("The text states infringement without conditional wording.");
    }
  }
  if (/\binvalid(?:ate[sd]?|ating|ity)?\b|\bunenforceab(?:le|ility)\b/i.test(text)) {
    throw new SectionRejection("The text contains a prohibited legal conclusion.");
  }
}

function numbersIn(text: string): number[] {
  // Digits inside a product name (MP3) or a short suffix (5G, 4K, 3D) are names, not figures.
  return (text.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/(?<![A-Za-z\d.])\d+(?:\.\d+)?(?!\d|[GKD]\b)/g) ?? []).map(Number);
}

const STATUTE_NUMBERS = [35, 101, 112];
const MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December";

function datesIn(text: string): string[] {
  const dates = [...text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)].map((match) => match[0]);
  const months = MONTHS.split("|").map((name) => name.toLowerCase());
  for (const match of text.matchAll(new RegExp(`\\b(${MONTHS})\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, "gi"))) {
    const month = String(months.indexOf(match[1].toLowerCase()) + 1).padStart(2, "0");
    dates.push(`${match[3]}-${month}-${match[2].padStart(2, "0")}`);
  }
  return dates;
}

function sourceText(source: WebSource): string {
  let url = source.url;
  try {
    url = decodeURIComponent(source.url);
  } catch {
    // Keep the encoded form.
  }
  return `${source.title ?? ""} ${url}`;
}

function checkNumbers(text: string, input: PatentAnalysisInput, returned: WebSource[]) {
  const evidence = [JSON.stringify(input), referencePackForPrompt(), ...returned.map(sourceText)].join(" ");
  // Evidence is read loosely, because addresses and file names glue digits to letters.
  const supported = new Set([
    ...STATUTE_NUMBERS,
    ...(evidence.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/\d+(?:\.\d+)?/g) ?? []).map(Number),
  ]);
  if (numbersIn(text).some((number) => !supported.has(number))) throw new SectionRejection("The text contains an unsupported number.");
  const supportedDates = new Set(datesIn(evidence));
  if (datesIn(text).some((date) => !supportedDates.has(date))) throw new SectionRejection("The text contains an unsupported date.");
}

const GENERIC_PARTY_WORDS = new Set([
  "the", "in", "re", "corp", "corporation", "inc", "llc", "ltd", "co", "company", "international", "america", "americas",
  "group", "games", "services", "systems", "technologies", "technology", "laboratories", "labs", "united", "states",
  "under", "like", "unlike", "see", "as", "and", "of", "court", "supreme", "federal", "circuit", "by", "with", "from", "online",
]);
const partyWords = (value: string) => (value.toLowerCase().match(/[a-z0-9]+/g) ?? [])
  .filter((word) => word.length > 1 && !GENERIC_PARTY_WORDS.has(word));

function mentionsParty(haystack: string, party: string): boolean {
  const words = new Set(haystack.toLowerCase().match(/[a-z0-9]+/g) ?? []);
  return partyWords(party).some((word) => words.has(word));
}

const NAME = "[A-Z][\\w&.'’-]*";
const PARTY = `${NAME}(?:,? (?:of |the |and |& )?${NAME})*`;
const NOT_CASE_NAMES = new Set([
  "The", "This", "That", "A", "An", "Any", "Such", "Each", "Its", "Court", "Circuit", "Use", "Edge", "Test", "In",
  "Section", "Federal", "Supreme", "Business", "Claim", "One", "No", "These", "Those", "Title", "Step", "Both", "U", "USPTO", "Office", "Figure", "It", "If", "Similar", "Other", "Both",
]);

const COMPANY_SUFFIX = /\b(?:Corp|Inc|LLC|Ltd|Co|L\.L\.C|S\.A|GmbH|Company|Corporation)\b/;
const LEGAL_CONTEXT = /\b(?:courts?|held|holding|eligib\w*|ineligib\w*|abstract|precedent|indefinite\w*|inventive concept|claims)\b/i;

function checkCaseNames(metric: Metric, text: string, input: PatentAnalysisInput, returned: WebSource[], cases: ReferenceCase[]) {
  const courtSources = returned.filter((source) => {
    const url = normalizeUrl(source.url);
    return url !== null && isCourtSource(url);
  }).map(sourceText);
  const reject = (name: string): never => {
    throw new SectionRejection("The text names a court decision that is not in the reference pack or a returned court source whose title or address names the parties. Cite the CourtListener opinion page for a searched decision, or remove the case name.", name);
  };
  for (const match of text.matchAll(new RegExp(`(${PARTY}) (v\\.?|vs\\.?) (${PARTY})`, "g"))) {
    const [whole, left, separator, right] = match;
    // "Android vs Windows" is a comparison; "Foo Corp. vs. Bar" reads as a case.
    if (separator === "vs" && !COMPANY_SUFFIX.test(whole)) continue;
    const inPack = cases.some((item) => {
      const [packLeft = "", packRight = ""] = item.fullName.split(" v. ");
      return mentionsParty(packLeft, left) && mentionsParty(packRight, right);
    });
    if (!inPack && !courtSources.some((source) => mentionsParty(source, left) && mentionsParty(source, right))) reject(whole);
  }
  for (const match of text.matchAll(new RegExp(`\\b[Ii]n re:? (${PARTY})`, "g"))) {
    const inPack = cases.some((item) => partyWords(match[1])[0] === item.shortName.toLowerCase());
    if (!inPack && !courtSources.some((source) => mentionsParty(source, match[1]))) reject(match[0]);
  }
  const known = (name: string) => cases.some((item) => mentionsParty(item.fullName, name) || mentionsParty(item.shortName, name))
    || courtSources.some((source) => mentionsParty(source, name));
  for (const sentence of text.split(/(?<=[.;!?])\s+(?=[A-Z])|\n/)) {
    const legal = LEGAL_CONTEXT.test(sentence);
    for (const match of sentence.matchAll(/\b([A-Z][A-Za-z]+)(?:'s|’s)? (decision(?! (?:engine|logic|tree|module|making))|holding(?! (?:station|area|position))|line of cases|case|court|framework|test)\b/g)) {
      const [whole, name, noun] = match;
      const alwaysLegal = noun === "decision" || noun === "holding" || noun === "line of cases";
      if (NOT_CASE_NAMES.has(name) || !(alwaysLegal || legal)) continue;
      if (!known(name)) reject(whole);
    }
    if (!legal) continue;
    // Elsewhere a name after "like" or "as in" is usually a company or product.
    const aboutLaw = metric === "validity" || metric === "claimScope" || /\b(?:court|held|holding)\b/i.test(sentence);
    if (!aboutLaw) continue;
    const cue = new RegExp(`\\b(?:[Aa]s in|[Ii]n|[Uu]nder|[Ss]ee|[Pp]er|[Ff]ollowing|[Uu]nlike|[Cc]ompare|[Cc]f\\.|[Ss]imilar to|[Cc]onsistent with) (${PARTY})`, "g");
    for (const match of sentence.matchAll(cue)) {
      const name = match[1];
      if (NOT_CASE_NAMES.has(name.split(/[\s.]/)[0]) || /^[A-Z.]+$/.test(name)) continue;
      if (!known(name) && !mentionsParty(JSON.stringify(input), name)) reject(match[0]);
    }
  }
}

/** Returns the section as it should be saved, or throws SectionRejection. */
export function validateMetric(
  metric: Metric,
  output: MetricOutput,
  input: PatentAnalysisInput,
  returned: WebSource[],
): MetricOutput {
  const { text: rationale, urls } = extractLinks(output.rationale);
  if (!rationale) throw new SectionRejection("The rationale is empty.");
  if (rationale.split(/\s+/).length > MAX_RATIONALE_WORDS) throw new SectionRejection("The rationale is far longer than requested.");

  const returnedByUrl = new Map<string, WebSource>();
  for (const source of returned) {
    const url = normalizeUrl(source.url);
    if (url && (!returnedByUrl.get(url)?.title || source.title)) returnedByUrl.set(url, source);
  }
  const sources = new Map<string, { title: string; url: string }>();
  const drivers: MetricOutput["drivers"] = [];
  const noteUrls: string[] = [];
  for (const driver of output.drivers) {
    const claim = input.claims.find((item) => item.claimNumber === driver.claimNumber.replace(/^claim\s+/i, "").trim());
    const quote = normalizeText(driver.quote);
    if (!claim || !quote || !normalizeText(claim.claimText).includes(quote) || drivers.length >= MAX_DRIVERS) continue;
    const note = extractLinks(driver.note);
    noteUrls.push(...note.urls);
    drivers.push({ claimNumber: claim.claimNumber, quote, note: note.text });
  }
  for (const value of [...output.sources.map((source) => source.url), ...urls, ...noteUrls]) {
    const url = normalizeUrl(value);
    const match = url ? returnedByUrl.get(url) : undefined;
    if (!url || !match) throw new SectionRejection("A source address was not returned by the search.", value);
    // The model's own title is not trusted.
    sources.set(url, { title: match.title?.trim() || new URL(url).hostname, url: match.url });
  }

  const claimTexts = input.claims.map((claim) => normalizeText(claim.claimText));
  const prose = withoutClaimQuotes([rationale, ...drivers.map((driver) => driver.note)].join("\n"), claimTexts);
  checkPhrasing(prose);
  checkNumbers(prose, input, returned);
  checkCaseNames(metric, prose, input, returned, referenceCases(CASE_LAW_REFERENCE_PACK));
  return { level: output.level, rationale, drivers, sources: [...sources.values()].slice(0, MAX_SOURCES) };
}
