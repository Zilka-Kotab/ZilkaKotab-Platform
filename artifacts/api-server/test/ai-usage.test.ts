import assert from "node:assert/strict";
import { test } from "node:test";
import { AzureStructuredOutputError, type AiUsageEventInput } from "../src/lib/ai/azure-client";
import { createUsageMonitor, type DailyUsage } from "../src/lib/ai/usage-events";
import { buildUsageReports, type UsageReportEvent } from "../src/lib/ai/usage-report";

const event: AiUsageEventInput = {
  task: "patent-overview", projectId: 1, patentId: 2, deployment: "d", model: "m-2026", promptVersion: "v",
  reasoningEffort: null, inputTokens: 10, cachedTokens: 0, outputTokens: 5, reasoningTokens: 0,
  maxOutputTokens: 100, webSearchRequests: 0, attempt: 1, durationMs: 1, outcome: "SAVED",
  outcomeReason: null, responseId: "r",
};

function monitorWith(used: DailyUsage | Error, env: Record<string, string>) {
  const since: Date[] = [];
  let reads = 0;
  const monitor = createUsageMonitor({
    async usageSince(date) { reads += 1; since.push(date); if (used instanceof Error) throw used; return used; },
    async insert() { throw new Error("insert failed"); },
  }, { env, now: () => new Date("2026-11-24T22:15:00Z") });
  return { monitor, since, reads: () => reads };
}

const paused = (error: unknown) => error instanceof AzureStructuredOutputError && error.code === "AI_PAUSED";

test("no limits configured means no usage lookup", async () => {
  const fake = monitorWith(new Error("should not be read"), {});
  await fake.monitor.assertWithinLimits();
  assert.equal(fake.reads(), 0);
});

test("either daily limit pauses calls, counted from midnight UTC", async () => {
  const tokens = monitorWith({ tokens: 1000, webSearchRequests: 0 }, { AI_DAILY_TOKEN_LIMIT: "1000" });
  await assert.rejects(tokens.monitor.assertWithinLimits(), paused);
  assert.equal(tokens.since[0].toISOString(), "2026-11-24T00:00:00.000Z");
  await assert.rejects(monitorWith({ tokens: 0, webSearchRequests: 5 }, { AI_DAILY_WEB_SEARCH_LIMIT: "5" }).monitor.assertWithinLimits(), paused);
  await monitorWith({ tokens: 999, webSearchRequests: 4 }, { AI_DAILY_TOKEN_LIMIT: "1000", AI_DAILY_WEB_SEARCH_LIMIT: "5" }).monitor.assertWithinLimits();
});

test("an unreadable or malformed limit refuses the call", async () => {
  await assert.rejects(monitorWith(new Error("db down"), { AI_DAILY_TOKEN_LIMIT: "10" }).monitor.assertWithinLimits(), paused);
  await assert.rejects(monitorWith({ tokens: 0, webSearchRequests: 0 }, { AI_DAILY_TOKEN_LIMIT: "1,000" }).monitor.assertWithinLimits(), paused);
});

test("a failed usage write never throws", async () => {
  await monitorWith({ tokens: 0, webSearchRequests: 0 }, {}).monitor.record(event);
});

const reportEvent = (overrides: Partial<UsageReportEvent>): UsageReportEvent => ({
  ...event, createdAt: new Date("2026-11-24T10:00:00Z"), ...overrides,
});

test("reports total by day and task, per patent, outcomes and ceiling use", () => {
  const files = buildUsageReports([
    reportEvent({ attempt: 1, outcome: "REJECTED", outcomeReason: "Bad, reason", inputTokens: 1_000_000, cachedTokens: 400_000, outputTokens: 100, maxOutputTokens: 100 }),
    reportEvent({ attempt: 2, inputTokens: 0, outputTokens: 50, webSearchRequests: 3 }),
    reportEvent({ createdAt: new Date("2026-11-25T01:00:00Z"), patentId: null }),
  ], { d: { inputPerMillion: 1, cachedInputPerMillion: 0.5, outputPerMillion: 10, webSearchPerThousand: 10 } });
  const daily = files["daily-by-task.csv"].trim().split("\n");
  assert.equal(daily.length, 3);
  // 600k input at $1 + 400k cached at $0.50 + 150 output at $10 + 3 searches at $10/1000.
  assert.match(daily[1], /^2026-11-24,patent-overview,d,m-2026,2,.*,0\.8315$/);
  const perPatent = files["per-patent.csv"].trim().split("\n");
  assert.match(perPatent[1], /^1,2,patent-overview,2,1,/);
  assert.match(files["outcomes.csv"], /"Bad, reason"/);
  const ceiling = files["output-ceiling.csv"].trim().split("\n");
  assert.ok(ceiling.some((line) => line.includes("100.0")));
});

test("dollars are blank when prices are not configured", () => {
  const files = buildUsageReports([reportEvent({})], {});
  assert.match(files["daily-by-task.csv"].trim().split("\n")[1], /,$/);
});

test("prices are found by model first, then by deployment", () => {
  const price = { inputPerMillion: 1_000_000, cachedInputPerMillion: 0, outputPerMillion: 0, webSearchPerThousand: 0 };
  const cell = (prices: Parameters<typeof buildUsageReports>[1], overrides: Partial<UsageReportEvent> = {}) =>
    files(prices, overrides)["daily-by-task.csv"].trim().split("\n")[1].split(",").at(-1);
  const files = (prices: Parameters<typeof buildUsageReports>[1], overrides: Partial<UsageReportEvent>) =>
    buildUsageReports([reportEvent({ inputTokens: 1, outputTokens: 0, ...overrides })], prices);
  assert.equal(cell({ "m-2026": price, d: { ...price, inputPerMillion: 0 } }), "1.0000");
  assert.equal(cell({ d: price }), "1.0000");
  assert.equal(cell({ d: price }, { model: null }), "1.0000");
  assert.equal(cell({ other: price }), "");
});
