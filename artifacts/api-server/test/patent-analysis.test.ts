import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { AiUsageEventInput, AiUsageMonitor, AzureResponse, AzureResponsesClient, WebSource } from "../src/lib/ai/azure-client";
import { CASE_LAW_REFERENCE_PACK, packAllowsGeneration, packVersion, referenceCases, referencePackForPrompt } from "../src/lib/ai/case-law-reference-pack";
import { serializeCurrentAnalysis } from "../src/lib/ai/analysis-state";
import { analyzePatent, type AnalysisStore, type NewAnalysisRun } from "../src/lib/ai/patent-analysis-core";
import { webSearchCallLimit } from "../src/lib/ai/tasks/patent-analysis";
import { buildPatentAnalysisInput, claimVersionSnapshot, type AnalysisClaim } from "../src/lib/ai/tasks/patent-analysis-input";
import { PATENT_ANALYSIS_INSTRUCTIONS, patentAnalysisSchema, PROMPT_VERSION, SECTIONS } from "../src/lib/ai/tasks/patent-analysis-prompt";
import { extractLinks, SectionRejection, validateMetric, type MetricOutput } from "../src/lib/ai/tasks/metric-validation";
import { clientCanViewAnalysisRun } from "../src/lib/patent-monitor-security";

process.env.AZURE_OPENAI_DEPLOYMENT = "test-deployment";

const patent = {
  id: 2, patentNumber: "US12345678", title: "Test patent title", assignee: "Example Corp", patentStatus: "Active",
  sourceStatus: "Active", filingDate: "2020-01-02", issueDate: null, inventors: ["Test Inventor"],
};
const claim = (claimNumber: string, claimText: string, dependsOn: string | null, selected = false): AnalysisClaim => ({
  id: Number(claimNumber), publicId: `claim-${claimNumber}`, claimNumber, version: 1, claimText,
  claimType: dependsOn ? "DEPENDENT" : "INDEPENDENT", dependsOnClaimNumber: dependsOn, selectedForMonitoring: selected,
});
const claims = [
  claim("1", "A method comprising:\n  rejecting an invalid password after 3 attempts.", null, true),
  claim("2", "The method of claim 1, wherein we notify a user.", "1"),
  claim("3", "The method of claim 2.", "2"),
  claim("10", "A system not selected.", null),
  claim("11", "The system of claim 10.", "10"),
];
const citations = { count: 7, topAssignees: [{ assignee: "Acme", count: 4 }], dataThrough: "2025-12-31" };
const { input, provenance } = buildPatentAnalysisInput(patent, claims, citations);

const metric = (overrides: Partial<MetricOutput> = {}): MetricOutput => ({
  caseForHigh: "The message is visible.",
  caseForLow: "The counter is hidden.",
  level: "MEDIUM",
  rationale: "The password check could be observed by a user, but the counting logic is hidden.",
  drivers: [{ claimNumber: "1", quote: "rejecting an invalid password", note: "Visible to a user." }],
  sources: [],
  ...overrides,
});
const overview = {
  summary: "This invention, assigned to Example Corp, protects accounts by refusing repeated failed sign-ins.",
  attention: "LOW",
};
const reject = (overrides: Partial<MetricOutput>, sources: WebSource[] = []) =>
  assert.throws(() => validateMetric("claimScope", metric(overrides), input, sources), SectionRejection, JSON.stringify(overrides));
const accept = (overrides: Partial<MetricOutput>, sources: WebSource[] = []) => validateMetric("claimScope", metric(overrides), input, sources);

test("input holds selected independent claims and everything depending on them, and only public fields", () => {
  assert.deepEqual(input.claims.map((item) => item.claimNumber), ["1", "2", "3"]);
  assert.equal(input.claims[0].claimText, "A method comprising: rejecting an invalid password after 3 attempts.");
  assert.deepEqual(Object.keys(input), ["assignee", "patentStatus", "claims", "forwardCitations"]);
  assert.doesNotMatch(JSON.stringify(input), /Test patent title|12345678|Test Inventor|attorney|workspace/);
  assert.deepEqual(provenance.fields, Object.keys(input));
  assert.deepEqual(provenance.claimIdsAndVersions.map((item) => item.claimNumber), ["1", "2", "3"]);
  assert.equal(provenance.currentClaimVersions.length, 5);
  assert.equal(provenance.truncated, false);
});

test("a dependent claim over budget is left out whole", () => {
  const long = buildPatentAnalysisInput(patent, [claim("1", "x".repeat(23_990), null, true), claim("2", "y".repeat(50), "1")], null);
  assert.deepEqual(long.input.claims.map((item) => item.claimNumber), ["1"]);
  assert.equal(long.provenance.truncated, true);
});

test("a bad quote drops only its driver", () => {
  const result = accept({ drivers: [
    { claimNumber: "1", quote: "made up words", note: "x" },
    { claimNumber: "99", quote: "rejecting", note: "x" },
    { claimNumber: "Claim 1", quote: "rejecting an  invalid\npassword", note: "ok" },
  ] });
  assert.deepEqual(result.drivers, [{ claimNumber: "1", quote: "rejecting an invalid password", note: "ok" }]);
  assert.deepEqual(accept({ drivers: [{ claimNumber: "1", quote: "", note: "x" }] }).drivers, []);
});

test("banned phrasing is rejected, conditional wording and claim quotes are not", () => {
  for (const rationale of [
    "Amazon infringes the claims.", "Amazon is infringing the claims.", "Amazon is likely infringing the claims.",
    "Amazon and eBay infringe the claims.", "Amazon infringed claim 1 by selling carts.", "The claims are infringed by Amazon.",
    "Amazon has been infringing.", "Amazon is directly infringing.", "Amazon likely infringed the claims.", "Platforms infringing the claims exist.",
    "I think this is visible.", "My analysis is clear.", "This helps us.", "The claim is invalid.", "The claim was invalidated.", "The patent is unenforceable.",
    "We believe this is detectable.", "Our review found this.", "",
  ]) reject({ rationale });
  reject({ drivers: [{ claimNumber: "1", quote: "rejecting", note: "Amazon infringes this." }] });
  for (const rationale of [
    "Amazon could infringe the claims.", "Such a platform may potentially infringe.", "The claims are likely to be infringed by platforms.",
    "Potentially infringing products exist.", "Such products may be infringing.", "It could be a non-infringing alternative.",
    "It could apply in My Cart pages.", "Group I elements could be used.", "It could run in the US.", "Windows Me and Type I devices could apply.",
    "The step \"rejecting an invalid password\" is visible.", "Indefiniteness under 35 U.S.C. § 112(b) is possible.", "The I/O layer is hidden.",
  ]) accept({ rationale });
  accept({ rationale: "Long ".repeat(250) });
  reject({ rationale: "Long ".repeat(301) });
});

test("numbers and dates must come from the input, the pack or returned sources", () => {
  accept({ rationale: "Seven later patents cite it; the count is 7, and Acme has 4. See § 101 and § 112(f), and claim 3." });
  accept({ rationale: "Support for MP3, 5G and 4K devices could matter." });
  reject({ rationale: "It has 250 million users." });
  reject({ rationale: "It earns $5.5 billion." });
  reject({ rationale: "It launched on March 4, 2025." });
  accept({ rationale: "Data runs through December 31, 2025." });
  const source = [{ url: "https://example.com/report-250", title: "Report" }];
  accept({ rationale: "It may have 250 users.", sources: [{ title: "", url: source[0].url }] }, source);
});

test("sources must have been returned, and titles are never the model's", () => {
  const returned = [
    { url: "https://www.example.com/page?utm_source=openai", title: "Real title" },
    { url: "https://other.example.org/x", title: null },
  ];
  assert.deepEqual(accept({ sources: [
    { title: "Fake", url: "https://example.com/page" },
    { title: "Fake", url: "https://other.example.org/x/" },
  ] }, returned).sources, [
    { title: "Real title", url: returned[0].url },
    { title: "other.example.org", url: returned[1].url },
  ]);
  reject({ sources: [{ title: "x", url: "https://example.com/other" }] }, returned);
  reject({ sources: [{ title: "x", url: "javascript:alert(1)" }] }, [{ url: "javascript:alert(1)", title: null }]);
  reject({ rationale: "See https://invented.example.com/x for details." }, returned);
});

test("links added by search are removed from the prose and kept as sources", () => {
  const returned = [{ url: "https://www.shop.example/help", title: "Help" }];
  const result = accept({ rationale: "A shop could show this message. ([shop.example](https://www.shop.example/help?utm_source=openai))" }, returned);
  assert.equal(result.rationale, "A shop could show this message.");
  assert.deepEqual(result.sources, [{ title: "Help", url: returned[0].url }]);
  assert.equal(extractLinks("Read [the guide](https://a.example/b) now.").text, "Read the guide now.");
});

test("court decisions must be in the pack or a returned court source", () => {
  for (const rationale of [
    "This resembles Alice Corp. v. CLS Bank International.", "Under Bilski v. Kappos this may be abstract.", "As in In re Bilski, it may be abstract.",
    "The Enfish decision is comparable.", "Unlike McRO, Inc. v. Bandai Namco Games America Inc., rules are absent.", "The Federal Circuit decision in Berkheimer matters.",
    "The Supreme Court case is relevant.", "Support on Android vs Windows could differ.",
    "Applications built on the React framework could be compared.", "The Jest test is a tool.", "As in Alice, the claims collect data.", "Under Section 101, the claims are abstract.",
    "Unlike Example Corp, others make claims.",
  ]) accept({ rationale });
  for (const rationale of [
    "This resembles Foobar Inc. v. Widget Co.", "Alice Corp. v. Widget Co. is close.", "See In re Foobar.", "The Foobar decision is close.",
    "Foo Corp. vs. Bar Inc. held similar claims eligible.", "As in Electric Power Group, the claims collect data.", "Under Foobar, the claims are abstract.",
    "In Foobar, the court held otherwise.", "The Foobar framework governs eligibility.",
  ]) reject({ rationale });
  const rationale = "Electric Power Group, LLC v. Alstom S.A. could be comparable.";
  accept({ rationale }, [{ url: "https://law.justia.com/cases/electric-power-group-v-alstom.html", title: null }]);
  reject({ rationale }, [{ url: "https://blog.example.com/electric-power-group-v-alstom", title: "Electric Power Group v. Alstom" }]);
  reject({ rationale }, [{ url: "https://notjustia.com/electric-power-group-v-alstom", title: null }]);
  reject({ rationale }, [{ url: "https://law.justia.com/cases/another-case.html", title: "Another v. Case" }]);
});

test("company names after a cue are not case names in the infringement section", () => {
  const value = metric({ rationale: "Platforms like Shopify, as in Amazon Go, could practice the claims." });
  validateMetric("infringement", value, input, []);
  assert.throws(() => validateMetric("infringement", metric({ rationale: "In Foobar, the court held otherwise." }), input, []), SectionRejection);
});

test("addresses containing parentheses are matched whole", () => {
  const returned = [{ url: "https://en.wikipedia.org/wiki/Cart_(software)", title: "Cart" }];
  const result = accept({ rationale: "A cart could do this. ([wiki.org](https://en.wikipedia.org/wiki/Cart_(software)))" }, returned);
  assert.equal(result.rationale, "A cart could do this.");
  assert.deepEqual(result.sources, [{ title: "Cart", url: returned[0].url }]);
  assert.equal(extractLinks("See (https://a.example/b).").urls[0], "https://a.example/b");
});

test("a rejection's loggable message never contains generated text", () => {
  try {
    accept({ rationale: "See Foobar Inc. v. Widget Co." });
    assert.fail();
  } catch (error) {
    assert.ok(error instanceof SectionRejection);
    assert.doesNotMatch(error.message, /Foobar/);
    assert.match(error.detail, /Foobar/);
  }
});

test("the built-in reference pack matches the editable draft and lists every case", () => {
  const draft = readFileSync(new URL("../../../docs/ai/case-law-reference-pack.DRAFT.md", import.meta.url), "utf8");
  assert.equal(CASE_LAW_REFERENCE_PACK, draft.trim(), "Run: pnpm --filter @workspace/scripts run sync:case-law");
  assert.deepEqual(referenceCases().map((item) => item.shortName),
    ["Alice", "Mayo", "Bilski", "Enfish", "McRO", "Berkheimer", "Nautilus", "Williamson"]);
  assert.equal(referenceCases()[0].fullName, "Alice Corp. v. CLS Bank International");
  assert.doesNotMatch(referencePackForPrompt(), /DRAFT|\binvalid\b|unenforceable/i);
  assert.ok(PATENT_ANALYSIS_INSTRUCTIONS.endsWith(referencePackForPrompt()));
});

test("search can be turned off, and a mistyped limit turns it off", () => {
  assert.equal(webSearchCallLimit(""), 4);
  assert.equal(webSearchCallLimit("2"), 2);
  assert.equal(webSearchCallLimit("0"), 0);
  assert.equal(webSearchCallLimit("two"), 0);
});

type StoredRun = NewAnalysisRun & { provider: string; createdAt: Date };

function harness(responses: Array<Record<string, unknown> | Error | Partial<AzureResponse>>, options: { claims?: AnalysisClaim[]; failSave?: boolean; assertCanGenerate?: () => void } = {}) {
  const stored: StoredRun[] = [];
  const saves: number[] = [];
  const events: AiUsageEventInput[] = [];
  const requests: Array<Parameters<AzureResponsesClient["responses"]["create"]>[0]> = [];
  const state = { claims: options.claims ?? claims, locks: 0 };
  const store: AnalysisStore<StoredRun> = {
    async claims() { return state.claims; },
    async citations() { return citations; },
    async runs() { return [...stored]; },
    async save(_context, runs) {
      if (options.failSave) throw new Error("db down");
      saves.push(runs.length);
      stored.push(...runs.map((run) => ({ ...run, provider: "ZK_MANAGED_AI", createdAt: new Date(Date.now() + stored.length) })));
    },
  };
  const monitor: AiUsageMonitor = { async assertWithinLimits() {}, async record(event) { events.push(event); } };
  const client: AzureResponsesClient = { responses: { async create(params) {
    requests.push(params);
    const next = responses[requests.length - 1];
    if (!next) throw new Error("unexpected call");
    if (next instanceof Error) throw next;
    return "output_text" in next
      ? { id: "resp", model: "m", ...next } as AzureResponse
      : { id: `resp_${requests.length}`, model: "m", output_text: JSON.stringify(next), tool_usage: { web_search: { num_requests: 1 } } };
  } } };
  const run = () => analyzePatent({
    patent, projectId: 1, createdById: 1, store, assertCanGenerate: options.assertCanGenerate ?? (() => {}), monitor, client,
    lock: async (_id, operation) => { state.locks += 1; return operation(); },
  });
  return { stored, saves, events, requests, state, run };
}
const all = (overrides: Record<string, unknown> = {}) => ({
  overview, detectability: metric(), infringement: metric(), validity: metric(), claimScope: metric(), ...overrides,
});
const schemaSections = (request: Parameters<AzureResponsesClient["responses"]["create"]>[0]) =>
  Object.keys(request.text.format.schema.properties as object);

test("one valid call saves five rows sharing a response id, and a repeat reuses them", async () => {
  const h = harness([all()]);
  const result = await h.run();
  assert.deepEqual(result.missing, []);
  assert.deepEqual(h.saves, [5]);
  assert.deepEqual(h.stored.map((run) => run.analysisType).sort(), ["CLAIM_SCOPE", "DETECTABILITY", "INFRINGEMENT", "OVERVIEW", "VALIDITY"]);
  assert.deepEqual([...new Set(h.stored.map((run) => run.providerProvenance.responseId))], ["resp_1"]);
  assert.equal(h.stored[0].providerProvenance.promptVersion, PROMPT_VERSION);
  assert.equal(h.stored[0].providerProvenance.webSearchRequests, 1);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].outcome, "SAVED");
  const repeat = await h.run();
  assert.deepEqual(repeat.created, []);
  assert.equal(Object.keys(repeat.runs).length, 5);
  assert.equal(h.requests.length, 1);
  assert.equal(h.state.locks, 1);
});

test("a rejected section gets one targeted retry while the rest are already saved", async () => {
  const h = harness([all({ validity: metric({ rationale: "The claim is invalid." }) }), { validity: metric() }]);
  const result = await h.run();
  assert.deepEqual(h.saves, [4, 1]);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(schemaSections(h.requests[1]), ["validity"]);
  assert.equal(h.requests[1].instructions, h.requests[0].instructions);
  assert.match(JSON.stringify(h.requests[1].input), /Return only these sections: validity/);
  assert.match(h.events[0].outcomeReason ?? "", /^validity: /);
  assert.equal(h.events[1].attempt, 2);
});

test("a section failing twice stays missing, never blocks the overview, and is requested alone later", async () => {
  const bad = metric({ rationale: "See Foobar Inc. v. Widget Co." });
  const h = harness([all({ claimScope: bad }), { claimScope: bad }, { claimScope: metric() }]);
  const first = await h.run();
  assert.deepEqual(first.missing, ["claimScope"]);
  assert.equal(h.stored.length, 4);
  assert.doesNotMatch(JSON.stringify(h.events), /Foobar/);
  const later = await h.run();
  assert.deepEqual(schemaSections(h.requests[2]), ["claimScope"]);
  assert.deepEqual(later.missing, []);
});

test("a failed retry keeps what was saved; a failed first call saves nothing", async () => {
  const down = Object.assign(new Error("down"), { status: 400 });
  const partial = harness([all({ validity: metric({ rationale: "" }) }), down]);
  assert.deepEqual((await partial.run()).missing, ["validity"]);
  assert.equal(partial.stored.length, 4);
  const failed = harness([down]);
  await assert.rejects(failed.run());
  assert.equal(failed.stored.length, 0);
});

test("an output-limit cutoff is a budget error and is not retried", async () => {
  const h = harness([{ output_text: "{", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }]);
  await assert.rejects(h.run(), (error: unknown) => (error as { code?: string }).code === "AZURE_OUTPUT_BUDGET");
  assert.equal(h.requests.length, 1);
  assert.equal(h.events[0].outcome, "BUDGET_CUTOFF");
});

test("malformed output gets one retry", async () => {
  const h = harness([{ output_text: "{}" }, all()]);
  assert.deepEqual((await h.run()).missing, []);
  assert.equal(h.requests.length, 2);
});

test("a failed save is recorded as an error, not as saved", async () => {
  const h = harness([all()], { failSave: true });
  await assert.rejects(h.run(), /db down/);
  assert.deepEqual(h.events.map((event) => [event.outcome, event.outcomeReason]), [["ERROR", "SAVE_FAILED"]]);
});

test("claim changes and prompt changes make metrics stale", async () => {
  const { overview: _overview, ...metricsOnly } = all();
  const h = harness([all(), metricsOnly]);
  await h.run();
  h.state.claims = claims.map((item) => item.claimNumber === "1" ? { ...item, id: 50, publicId: "claim-1b", version: 2, claimText: "A method comprising: rejecting an invalid password after 3 attempts and locking." } : item);
  await h.run();
  assert.equal(h.requests.length, 2);
  const snapshot = claimVersionSnapshot(claims);
  const fresh = serializeCurrentAnalysis(h.stored, snapshot, true);
  assert.deepEqual(fresh.missing, []);
  const old = h.stored.map((run) => ({ ...run, providerProvenance: { ...run.providerProvenance, promptVersion: "overview-v2" } }));
  assert.deepEqual(serializeCurrentAnalysis(old, snapshot, true).missing, SECTIONS.filter((section) => section !== "overview"));
  assert.notEqual(PROMPT_VERSION, "overview-v2");
});

test("the overview is generated once: claim and prompt changes regenerate only the metrics", async () => {
  const { overview: _overview, ...metricsOnly } = all();
  const h = harness([all(), metricsOnly]);
  await h.run();
  h.state.claims = claims.map((item) => item.claimNumber === "1" ? { ...item, id: 50, publicId: "claim-1b", version: 2, claimText: "A method comprising: rejecting an invalid password after 3 attempts and locking." } : item);
  await h.run();
  assert.deepEqual(schemaSections(h.requests[1]), ["detectability", "infringement", "validity", "claimScope"]);
  assert.equal(h.stored.filter((run) => run.analysisType === "OVERVIEW").length, 1);
});

test("an overview saved by an earlier version still counts, but a manual one does not", () => {
  const earlier = (provider: string) => [{
    provider, analysisType: "OVERVIEW", triage: "LOW", summary: "Saved earlier.", evidence: [],
    inputProvenance: {}, providerProvenance: { promptVersion: "overview-v1" }, createdAt: new Date("2026-11-18"),
  }];
  const saved = serializeCurrentAnalysis(earlier("ZK_MANAGED_AI"), claimVersionSnapshot(claims), true);
  assert.equal(saved.overview?.summary, "Saved earlier.");
  assert.equal(saved.missing.includes("overview"), false);
  assert.equal(serializeCurrentAnalysis(earlier("MANUAL"), claimVersionSnapshot(claims), true).overview, null);
});

test("the level is decided after the evidence and the case for each side", () => {
  const metricSchema = (patentAnalysisSchema(["validity"]).properties as Record<string, { properties: object }>).validity;
  assert.deepEqual(Object.keys(metricSchema.properties), ["drivers", "caseForHigh", "caseForLow", "level", "rationale", "sources"]);
});

test("without a selected independent claim nothing is requested", async () => {
  const h = harness([], { claims: claims.map((item) => ({ ...item, selectedForMonitoring: false })) });
  assert.deepEqual((await h.run()).missing, []);
  assert.equal(h.requests.length, 0);
});

test("clients see Firm AI metrics but not manual or other unreviewed runs", () => {
  const view = (analysisType: string, provider: string) =>
    clientCanViewAnalysisRun({ reviewStatus: "UNREVIEWED", analysisType, provider }, [], []);
  for (const type of ["DETECTABILITY", "INFRINGEMENT", "VALIDITY", "CLAIM_SCOPE"]) {
    assert.equal(view(type, "ZK_MANAGED_AI"), true);
    assert.equal(view(type, "MANUAL"), false);
  }
  assert.equal(view("GENERAL", "ZK_MANAGED_AI"), false);
});

test("an unapproved reference pack sends nothing, but saved results stay readable", async () => {
  let blocked = false;
  const h = harness([all()], { assertCanGenerate: () => { if (blocked) throw new Error("not approved"); } });
  blocked = true;
  await assert.rejects(h.run(), /not approved/);
  assert.equal(h.requests.length, 0);
  blocked = false;
  await h.run();
  blocked = true;
  assert.equal(Object.keys((await h.run()).runs).length, 5);
});

test("a draft pack is usable only in development or when explicitly allowed", () => {
  const draft = "**Status: DRAFT.**\n\n## A v. B, 1 U.S. 1 (2000)\nShort name: A";
  const approved = draft.replace("DRAFT", "APPROVED by E.S.");
  assert.equal(packAllowsGeneration(approved, {}), true);
  assert.equal(packAllowsGeneration(draft, {}), false);
  assert.equal(packAllowsGeneration(draft, { NODE_ENV: "production" }), false);
  assert.equal(packAllowsGeneration(draft, { NODE_ENV: "development" }), true);
  assert.equal(packAllowsGeneration(draft, { NODE_ENV: "production", AI_ALLOW_DRAFT_PACK: "1" }), true);
});

test("the prompt version changes with the cases, not with the approval note", () => {
  const pack = "**Status: DRAFT.**\n\n## A v. B, 1 U.S. 1 (2000)\nShort name: A";
  assert.equal(packVersion(pack), packVersion(pack.replace("DRAFT", "APPROVED")));
  assert.notEqual(packVersion(pack), packVersion(pack.replace("Short name: A", "Short name: A\nFixed.")));
  assert.ok(PROMPT_VERSION.endsWith(packVersion()));
  assert.ok(PROMPT_VERSION.length <= 80);
});
