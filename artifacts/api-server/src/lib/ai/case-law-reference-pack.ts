import { createHash } from "node:crypto";

/**
 * DRAFT. Not yet reviewed. Edit docs/ai/case-law-reference-pack.DRAFT.md, then run
 * `pnpm --filter @workspace/scripts run sync:case-law`. Do not edit the generated text below.
 */
export interface ReferenceCase {
  shortName: string;
  fullName: string;
}

/** Only the cases are sent to the model, not the editing notes above them. */
export function referencePackForPrompt(pack = CASE_LAW_REFERENCE_PACK): string {
  return pack.slice(Math.max(0, pack.indexOf("\n## "))).trim();
}

/** Changes when the cases change, so analyses written from older text are regenerated. */
export function packVersion(pack = CASE_LAW_REFERENCE_PACK): string {
  return createHash("sha256").update(referencePackForPrompt(pack)).digest("hex").slice(0, 8);
}

/** Outside development, nothing is generated until the pack's status line says APPROVED. */
export function packAllowsGeneration(
  pack = CASE_LAW_REFERENCE_PACK,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return /^\*\*Status: APPROVED\b/m.test(pack)
    || env.NODE_ENV === "development"
    || env.AI_ALLOW_DRAFT_PACK === "1";
}

export function referenceCases(pack = CASE_LAW_REFERENCE_PACK): ReferenceCase[] {
  return [...pack.matchAll(/^## (.+)\nShort name: (.+)$/gm)].map((match) => ({
    fullName: match[1].replace(/, \d+ (?:U\.S\.|F\.\dd|F\.\dth) .*$/, ""),
    shortName: match[2].trim(),
  }));
}

// BEGIN GENERATED PACK
export const CASE_LAW_REFERENCE_PACK = [
  "# Case-law reference pack",
  "",
  "**Status: APPROVED. Not yet reviewed by Ethan or Britten.** Summaries were drafted by an AI assistant from general knowledge and must be checked against the decisions before any backfill.",
  "",
  "How to edit: each case is one `## Full name, citation` heading, a `Short name:` line and a short summary. Only text below the first `##` heading is sent to the model. After editing, run `pnpm --filter @workspace/scripts run sync:case-law`. To approve, change the status line to start with `**Status: APPROVED` and sync; until then the published app generates no analyses. Changing a case regenerates the metrics, but changing the status does not. Avoid the words \"invalid\" and \"unenforceable\": the app rejects AI text that uses them.",
  "",
  "## Alice Corp. v. CLS Bank International, 573 U.S. 208 (2014)",
  "Short name: Alice",
  "Topic: abstract ideas, 35 U.S.C. § 101.",
  "Sets a two-step test: whether the claims are directed to an ineligible concept such as an abstract idea and, if so, whether the elements, alone or as an ordered combination, add an inventive concept. Using a generic computer to carry out intermediated settlement did not supply one.",
  "",
  "## Mayo Collaborative Services v. Prometheus Laboratories, Inc., 566 U.S. 66 (2012)",
  "Short name: Mayo",
  "Topic: laws of nature, 35 U.S.C. § 101.",
  "Claims relating drug metabolite levels to likely effectiveness or harm were ineligible because the added steps were well-understood, routine and conventional. Source of the framework applied in Alice.",
  "",
  "## Bilski v. Kappos, 561 U.S. 593 (2010)",
  "Short name: Bilski",
  "Topic: abstract ideas, 35 U.S.C. § 101.",
  "A method of hedging risk was an ineligible abstract idea. The machine-or-transformation test is a useful clue but not the only test, and limiting an abstract idea to one field of use does not make it eligible.",
  "",
  "## Enfish, LLC v. Microsoft Corp., 822 F.3d 1327 (Fed. Cir. 2016)",
  "Short name: Enfish",
  "Topic: software improvements, 35 U.S.C. § 101.",
  "Claims to a self-referential database table were eligible because they were directed to a specific improvement in how computers store and retrieve data, rather than to using a computer as a tool.",
  "",
  "## McRO, Inc. v. Bandai Namco Games America Inc., 837 F.3d 1299 (Fed. Cir. 2016)",
  "Short name: McRO",
  "Topic: specific rules, 35 U.S.C. § 101.",
  "Claims using a particular set of rules to automate lip synchronization in animation were eligible. The specific, limited rules improved the technique and did not simply automate what animators had done.",
  "",
  "## Berkheimer v. HP Inc., 881 F.3d 1360 (Fed. Cir. 2018)",
  "Short name: Berkheimer",
  "Topic: conventional activity, 35 U.S.C. § 101.",
  "Whether claim elements are well-understood, routine and conventional to a skilled artisan is a question of fact, so eligibility cannot always be decided on summary judgment. Claims reciting the asserted improvement were treated differently from those that did not.",
  "",
  "## Nautilus, Inc. v. Biosig Instruments, Inc., 572 U.S. 898 (2014)",
  "Short name: Nautilus",
  "Topic: definiteness, 35 U.S.C. § 112(b).",
  "A claim is indefinite if, read in light of the specification and prosecution history, it fails to inform a skilled artisan about the scope of the invention with reasonable certainty.",
  "",
  "## Williamson v. Citrix Online, LLC, 792 F.3d 1339 (Fed. Cir. 2015)",
  "Short name: Williamson",
  "Topic: means-plus-function, 35 U.S.C. § 112(f).",
  "The absence of the word \"means\" creates no strong presumption against § 112(f). The question is whether the words are understood by skilled artisans as the name for structure. \"Distributed learning control module\" was treated as a means-plus-function term, and without a disclosed algorithm the claims were indefinite."
].join("\n");
