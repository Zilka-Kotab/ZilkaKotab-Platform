import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AzureStructuredOutputError, type AiUsageEventInput, type AiUsageMonitor, type AzureResponse, type AzureResponsesClient, type WebSource } from "../src/lib/ai/azure-client";
import { CASE_LAW_REFERENCE_PACK, packAllowsGeneration, packVersion, referenceCases, referencePackForPrompt } from "../src/lib/ai/case-law-reference-pack";
import { serializeCurrentAnalysis } from "../src/lib/ai/analysis-state";
import { analyzePatent, type AnalysisPart, type AnalysisStore, type NewAnalysisRun } from "../src/lib/ai/patent-analysis-core";
import { webSearchCallLimit } from "../src/lib/ai/tasks/patent-analysis";
import { buildPatentAnalysisInput, claimVersionSnapshot, type AnalysisClaim } from "../src/lib/ai/tasks/patent-analysis-input";
import {
  METRICS_INSTRUCTIONS, METRICS_PROMPT_VERSION, OVERVIEW_INSTRUCTIONS, OVERVIEW_PROMPT_VERSION, patentAnalysisSchema, SECTIONS,
} from "../src/lib/ai/tasks/patent-analysis-prompt";
import { extractLinks, SectionRejection, validateMetric, type MetricOutput } from "../src/lib/ai/tasks/metric-validation";
import { clientCanViewAnalysisRun } from "../src/lib/patent-monitor-security";

process.env.AZURE_OPENAI_DEPLOYMENT = "test-deployment";
process.env.AZURE_OPENAI_DEPLOYMENT_OVERVIEW = "test-overview";
process.env.AZURE_OPENAI_DEPLOYMENT_METRICS = "test-metrics";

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
  assert.ok(METRICS_INSTRUCTIONS.endsWith(referencePackForPrompt()));
  // The overview call carries neither the pack nor the search rules.
  assert.doesNotMatch(OVERVIEW_INSTRUCTIONS, /Case-law reference pack|# Web search|Alice/);
});

test("search can be turned off, and a mistyped limit turns it off", () => {
  assert.equal(webSearchCallLimit(""), 4);
  assert.equal(webSearchCallLimit("2"), 2);
  assert.equal(webSearchCallLimit("0"), 0);
  assert.equal(webSearchCallLimit("two"), 0);
});


type StoredRun = NewAnalysisRun & { provider: string; createdAt: Date };
type Request = Parameters<AzureResponsesClient["responses"]["create"]>[0];

/** Responses are returned in call order: the overview call comes before the metrics call. */
function harness(
  responses: Array<Record<string, unknown> | Error | Partial<AzureResponse>>,
  options: { claims?: AnalysisClaim[]; failSave?: boolean; assertCanGenerateMetrics?: () => void } = {},
) {
  const stored: StoredRun[] = [];
  const saves: number[] = [];
  const events: AiUsageEventInput[] = [];
  const requests: Request[] = [];
  const timeouts: Array<number | undefined> = [];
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
  const client: AzureResponsesClient = { responses: { async create(params, requestOptions) {
    requests.push(params);
    timeouts.push(requestOptions?.timeout);
    const next = responses[requests.length - 1];
    if (!next) throw new Error("unexpected call");
    if (next instanceof Error) throw next;
    const searches = params.tools ? 1 : 0;
    return "output_text" in next
      ? { id: "resp", model: `${params.model}-model`, ...next } as AzureResponse
      : { id: `resp_${requests.length}`, model: `${params.model}-model`, output_text: JSON.stringify(next), tool_usage: { web_search: { num_requests: searches } } };
  } } };
  const run = (part?: AnalysisPart) => analyzePatent({
    patent, projectId: 1, createdById: 1, store, monitor, client, part,
    assertCanGenerateMetrics: options.assertCanGenerateMetrics ?? (() => {}),
    lock: async (_id, operation) => { state.locks += 1; return operation(); },
  });
  return { stored, saves, events, requests, timeouts, state, run };
}
const ov = () => ({ overview });
const metrics = (overrides: Record<string, unknown> = {}) => ({
  detectability: metric(), infringement: metric(), validity: metric(), claimScope: metric(), ...overrides,
});
const METRIC_SECTIONS = ["detectability", "infringement", "validity", "claimScope"];
const schemaSections = (request: Request) => Object.keys(request.text.format.schema.properties as object);
const down = () => Object.assign(new Error("down"), { status: 400 });
const changedClaims = () => claims.map((item) => item.claimNumber === "1"
  ? { ...item, id: 50, publicId: "claim-1b", version: 2, claimText: "A method comprising: rejecting an invalid password after 3 attempts and locking." }
  : item);

test("the overview and the metrics are two calls, each on its own deployment, version, ceiling and tools", async () => {
  const h = harness([ov(), metrics()]);
  const result = await h.run();
  assert.deepEqual(result.missing, []);
  assert.deepEqual(h.saves, [1, 4]);
  const [overviewCall, metricsCall] = h.requests;
  assert.deepEqual(schemaSections(overviewCall), ["overview"]);
  assert.equal(overviewCall.model, "test-overview");
  assert.equal(overviewCall.instructions, OVERVIEW_INSTRUCTIONS);
  assert.equal(overviewCall.max_output_tokens, 4_000);
  assert.equal(overviewCall.tools, undefined);
  assert.deepEqual(schemaSections(metricsCall), METRIC_SECTIONS);
  assert.equal(metricsCall.model, "test-metrics");
  assert.equal(metricsCall.instructions, METRICS_INSTRUCTIONS);
  assert.equal(metricsCall.max_output_tokens, 12_000);
  assert.deepEqual(metricsCall.tools?.map((tool) => tool.type), ["web_search"]);
  assert.deepEqual(h.timeouts, [60_000, 120_000]);

  const byType = new Map(h.stored.map((row) => [row.analysisType, row.providerProvenance]));
  assert.equal(byType.get("OVERVIEW")?.promptVersion, OVERVIEW_PROMPT_VERSION);
  assert.equal(byType.get("OVERVIEW")?.deployment, "test-overview");
  assert.equal(byType.get("OVERVIEW")?.model, "test-overview-model");
  assert.equal(byType.get("OVERVIEW")?.webSearchRequests, 0);
  for (const type of ["DETECTABILITY", "INFRINGEMENT", "VALIDITY", "CLAIM_SCOPE"]) {
    assert.equal(byType.get(type)?.promptVersion, METRICS_PROMPT_VERSION);
    assert.equal(byType.get(type)?.deployment, "test-metrics");
    assert.equal(byType.get(type)?.responseId, "resp_2");
  }
  assert.deepEqual(h.events.map((event) => [event.task, event.deployment, event.model, event.outcome]), [
    ["patent-overview", "test-overview", "test-overview-model", "SAVED"],
    ["patent-metrics", "test-metrics", "test-metrics-model", "SAVED"],
  ]);

  const repeat = await h.run();
  assert.deepEqual(repeat.created, []);
  assert.equal(Object.keys(repeat.runs).length, 5);
  assert.equal(h.requests.length, 2);
  assert.equal(h.state.locks, 1);
});

test("each task falls back to AZURE_OPENAI_DEPLOYMENT when its own setting is unset", async () => {
  const saved = { overview: process.env.AZURE_OPENAI_DEPLOYMENT_OVERVIEW, metrics: process.env.AZURE_OPENAI_DEPLOYMENT_METRICS };
  delete process.env.AZURE_OPENAI_DEPLOYMENT_OVERVIEW;
  process.env.AZURE_OPENAI_DEPLOYMENT_METRICS = "  ";
  try {
    const h = harness([ov(), metrics()]);
    await h.run();
    assert.deepEqual(h.requests.map((request) => request.model), ["test-deployment", "test-deployment"]);
  } finally {
    process.env.AZURE_OPENAI_DEPLOYMENT_OVERVIEW = saved.overview;
    process.env.AZURE_OPENAI_DEPLOYMENT_METRICS = saved.metrics;
  }
});

test("a part requests only its own sections", async () => {
  const h = harness([metrics(), ov()]);
  assert.deepEqual((await h.run("metrics")).missing, []);
  assert.deepEqual(schemaSections(h.requests[0]), METRIC_SECTIONS);
  assert.equal(h.stored.some((row) => row.analysisType === "OVERVIEW"), false);
  assert.deepEqual((await h.run("overview")).missing, []);
  assert.deepEqual(schemaSections(h.requests[1]), ["overview"]);
  assert.deepEqual((await h.run("metrics")).created, []);
  assert.equal(h.requests.length, 2);
});

test("a rejected metric gets one targeted retry on the metrics call while the rest are already saved", async () => {
  const h = harness([ov(), metrics({ validity: metric({ rationale: "The claim is invalid." }) }), { validity: metric() }]);
  const result = await h.run();
  assert.deepEqual(h.saves, [1, 3, 1]);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(schemaSections(h.requests[2]), ["validity"]);
  assert.equal(h.requests[2].instructions, h.requests[1].instructions);
  assert.equal(h.requests[2].model, "test-metrics");
  assert.match(JSON.stringify(h.requests[2].input), /Return only these sections: validity/);
  assert.match(h.events[1].outcomeReason ?? "", /^validity: /);
  assert.equal(h.events[2].attempt, 2);
});

test("a metric failing twice stays missing, never blocks the overview, and is requested alone later", async () => {
  const bad = metric({ rationale: "See Foobar Inc. v. Widget Co." });
  const h = harness([ov(), metrics({ claimScope: bad }), { claimScope: bad }, { claimScope: metric() }]);
  const first = await h.run();
  assert.deepEqual(first.missing, ["claimScope"]);
  assert.equal(h.stored.length, 4);
  assert.doesNotMatch(JSON.stringify(h.events), /Foobar/);
  const later = await h.run();
  assert.deepEqual(schemaSections(h.requests[3]), ["claimScope"]);
  assert.deepEqual(later.missing, []);
});

test("a failed overview never blocks the metrics, and a failed metrics call keeps the overview", async () => {
  const overviewDown = harness([down(), metrics()]);
  assert.deepEqual((await overviewDown.run()).missing, ["overview"]);
  assert.equal(overviewDown.stored.length, 4);
  const metricsDown = harness([ov(), down()]);
  assert.deepEqual((await metricsDown.run()).missing, METRIC_SECTIONS);
  assert.equal(metricsDown.stored.length, 1);
});

test("a failed retry keeps what was saved; when both calls fail nothing is saved and the error is raised", async () => {
  const partial = harness([ov(), metrics({ validity: metric({ rationale: "" }) }), down()]);
  assert.deepEqual((await partial.run()).missing, ["validity"]);
  assert.equal(partial.stored.length, 4);
  const failed = harness([down(), down()]);
  await assert.rejects(failed.run());
  assert.equal(failed.stored.length, 0);
});

test("an output-limit cutoff is a budget error and is not retried", async () => {
  const cutoff = { output_text: "{", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };
  const h = harness([cutoff, cutoff]);
  await assert.rejects(h.run(), (error: unknown) => (error as { code?: string }).code === "AZURE_OUTPUT_BUDGET");
  assert.equal(h.requests.length, 2);
  assert.deepEqual(h.events.map((event) => [event.task, event.outcome]), [["patent-overview", "BUDGET_CUTOFF"], ["patent-metrics", "BUDGET_CUTOFF"]]);
});

test("a daily limit stops the remaining calls and nothing is sent", async () => {
  const h = harness([ov(), metrics()]);
  let calls = 0;
  const result = analyzePatent({
    patent, projectId: 1, createdById: 1, assertCanGenerateMetrics: () => {},
    store: { claims: async () => claims, citations: async () => citations, runs: async () => [], save: async () => {} },
    monitor: {
      async assertWithinLimits() { calls += 1; throw new AzureStructuredOutputError("AI_PAUSED", "AI temporarily paused."); },
      async record() {},
    },
    client: { responses: { create: async () => { throw new Error("must not be called"); } } },
    lock: async (_id, operation) => operation(),
  });
  await assert.rejects(result, (error: unknown) => (error as { code?: string }).code === "AI_PAUSED");
  // Checked once for the overview; the metrics call is not attempted.
  assert.equal(calls, 1);
  assert.equal(h.requests.length, 0);
});

test("malformed output gets one retry", async () => {
  const h = harness([{ output_text: "{}" }, ov(), metrics()]);
  assert.deepEqual((await h.run()).missing, []);
  assert.equal(h.requests.length, 3);
});

test("a failed save is recorded as an error and stops the remaining calls", async () => {
  const h = harness([ov(), metrics()], { failSave: true });
  await assert.rejects(h.run(), /db down/);
  assert.deepEqual(h.events.map((event) => [event.outcome, event.outcomeReason]), [["ERROR", "SAVE_FAILED"]]);
  assert.equal(h.requests.length, 1);
});

test("a claim change regenerates both parts; each version bump makes only its own sections stale", async () => {
  const h = harness([ov(), metrics(), ov(), metrics()]);
  await h.run();
  h.state.claims = changedClaims();
  const second = await h.run();
  assert.deepEqual([...second.created].sort(), [...SECTIONS].sort());
  assert.equal(h.requests.length, 4);

  const snapshot = claimVersionSnapshot(changedClaims());
  const latest = h.stored.slice(5);
  assert.deepEqual(serializeCurrentAnalysis(latest, snapshot, true).missing, []);
  const bump = (type: "OVERVIEW" | "METRIC", promptVersion: string) => latest.map((row) =>
    (row.analysisType === "OVERVIEW") === (type === "OVERVIEW")
      ? { ...row, providerProvenance: { ...row.providerProvenance, promptVersion } }
      : row);
  assert.deepEqual(serializeCurrentAnalysis(bump("METRIC", "metrics-v0"), snapshot, true).missing, METRIC_SECTIONS);
  assert.deepEqual(serializeCurrentAnalysis(bump("OVERVIEW", "overview-v2"), snapshot, true).missing, ["overview"]);
  assert.notEqual(OVERVIEW_PROMPT_VERSION, "overview-v2");
});

test("a stale Firm AI overview stays visible while it is regenerated, but a manual one is never shown", () => {
  const earlier = (provider: string) => [{
    provider, analysisType: "OVERVIEW", triage: "LOW", summary: "Saved earlier.", evidence: [],
    inputProvenance: {}, providerProvenance: { promptVersion: "overview-v2" }, createdAt: new Date("2026-11-18"),
  }];
  const saved = serializeCurrentAnalysis(earlier("ZK_MANAGED_AI"), claimVersionSnapshot(claims), true);
  assert.equal(saved.overview?.summary, "Saved earlier.");
  assert.equal(saved.missing.includes("overview"), true);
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

test("an unapproved reference pack blocks only the metrics; saved results stay readable", async () => {
  let blocked = true;
  const h = harness([ov(), metrics()], { assertCanGenerateMetrics: () => { if (blocked) throw new Error("not approved"); } });
  const first = await h.run();
  assert.deepEqual(first.created, ["overview"]);
  assert.deepEqual(first.missing, METRIC_SECTIONS);
  assert.deepEqual(h.requests.map(schemaSections), [["overview"]]);
  await assert.rejects(h.run(), /not approved/);
  await assert.rejects(h.run("metrics"), /not approved/);
  assert.equal(h.requests.length, 1);
  blocked = false;
  assert.deepEqual((await h.run()).missing, []);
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

test("the metrics version changes with the cases, not with the approval note; the overview version does not", () => {
  const pack = "**Status: DRAFT.**\n\n## A v. B, 1 U.S. 1 (2000)\nShort name: A";
  assert.equal(packVersion(pack), packVersion(pack.replace("DRAFT", "APPROVED")));
  assert.notEqual(packVersion(pack), packVersion(pack.replace("Short name: A", "Short name: A\nFixed.")));
  assert.equal(OVERVIEW_PROMPT_VERSION, "overview-v3");
  assert.equal(METRICS_PROMPT_VERSION, `metrics-v1-${packVersion()}`);
  assert.ok(METRICS_PROMPT_VERSION.length <= 80);
});

const COURTLISTENER = "https://www.courtlistener.com/opinion/5034106/universal-secure-registry-llc-v-apple-inc/";
const JUSTIA_DOCKET = "https://law.justia.com/cases/federal/appellate-courts/cafc/20-2044/20-2044-2021-08-26.html";
const SEARCHED_CASE = "In Universal Secure Registry v. Apple, the court treated similar payment claims as ineligible.";

test("the metrics instructions send searched decisions to CourtListener, whose addresses name the parties", () => {
  assert.match(METRICS_INSTRUCTIONS, /courtlistener\.com/);
  assert.match(METRICS_INSTRUCTIONS, /docket number/);
  assert.doesNotMatch(OVERVIEW_INSTRUCTIONS, /courtlistener/i);
});

test("a searched decision is accepted from a CourtListener address naming the parties, not from a docket-number address", () => {
  accept({ rationale: SEARCHED_CASE, sources: [{ title: "x", url: COURTLISTENER }] }, [{ url: COURTLISTENER, title: null }]);
  reject({ rationale: SEARCHED_CASE, sources: [{ title: "x", url: JUSTIA_DOCKET }] }, [{ url: JUSTIA_DOCKET, title: null }]);
});

test("the case-name rejection tells the model how to fix it, without quoting generated text", () => {
  try {
    accept({ rationale: SEARCHED_CASE, sources: [{ title: "x", url: JUSTIA_DOCKET }] }, [{ url: JUSTIA_DOCKET, title: null }]);
    assert.fail();
  } catch (error) {
    assert.ok(error instanceof SectionRejection);
    assert.match(error.message, /CourtListener/);
    assert.doesNotMatch(error.message, /Universal/);
  }
});
