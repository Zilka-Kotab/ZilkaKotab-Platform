import type { AiPrices } from "./ai-prices";
import type { AiUsageEventInput } from "./azure-client";

export type UsageReportEvent = Omit<AiUsageEventInput, "outcome"> & { outcome: string; createdAt: Date };

type Cell = string | number | null;

function csv(rows: Cell[][]): string {
  const cell = (value: Cell) => {
    const text = value === null ? "" : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return `${rows.map((row) => row.map(cell).join(",")).join("\n")}\n`;
}

function groupBy(events: UsageReportEvent[], keyOf: (event: UsageReportEvent) => Cell[]) {
  const groups = new Map<string, { key: Cell[]; events: UsageReportEvent[] }>();
  for (const event of events) {
    const key = keyOf(event);
    const id = JSON.stringify(key);
    const group = groups.get(id) ?? { key, events: [] };
    group.events.push(event);
    groups.set(id, group);
  }
  return [...groups.values()];
}

const sum = (events: UsageReportEvent[], valueOf: (event: UsageReportEvent) => number) =>
  events.reduce((total, event) => total + valueOf(event), 0);

/** Prices are listed by model; a deployment name also works, e.g., for calls with no response. */
function priceFor(event: UsageReportEvent, prices: Record<string, AiPrices>): AiPrices | undefined {
  return (event.model ? prices[event.model] : undefined) ?? prices[event.deployment];
}

/** Cached tokens are part of input tokens, and reasoning tokens are part of output tokens. */
function estimatedDollars(events: UsageReportEvent[], prices: Record<string, AiPrices>): string | null {
  let total = 0;
  for (const event of events) {
    const price = priceFor(event, prices);
    if (!price) return null;
    total += ((event.inputTokens - event.cachedTokens) * price.inputPerMillion
      + event.cachedTokens * price.cachedInputPerMillion
      + event.outputTokens * price.outputPerMillion) / 1_000_000
      + event.webSearchRequests * price.webSearchPerThousand / 1_000;
  }
  return total.toFixed(4);
}

const USAGE_HEADER = ["input_tokens", "cached_tokens", "output_tokens", "reasoning_tokens", "web_searches", "estimated_usd"];

function usageCells(events: UsageReportEvent[], prices: Record<string, AiPrices>): Cell[] {
  return [
    sum(events, (event) => event.inputTokens),
    sum(events, (event) => event.cachedTokens),
    sum(events, (event) => event.outputTokens),
    sum(events, (event) => event.reasoningTokens),
    sum(events, (event) => event.webSearchRequests),
    estimatedDollars(events, prices),
  ];
}

export function buildUsageReports(events: UsageReportEvent[], prices: Record<string, AiPrices>) {
  return {
    "daily-by-task.csv": csv([
      ["date_utc", "task", "deployment", "model", "calls", ...USAGE_HEADER],
      ...groupBy(events, (event) => [event.createdAt.toISOString().slice(0, 10), event.task, event.deployment, event.model])
        .map(({ key, events: group }) => [...key, group.length, ...usageCells(group, prices)]),
    ]),
    "per-patent.csv": csv([
      ["project_id", "patent_id", "task", "calls", "retries", ...USAGE_HEADER],
      ...groupBy(events, (event) => [event.projectId, event.patentId, event.task])
        .map(({ key, events: group }) => [
          ...key,
          group.length,
          group.filter((event) => event.attempt > 1).length,
          ...usageCells(group, prices),
        ]),
    ]),
    "outcomes.csv": csv([
      ["task", "prompt_version", "reasoning_effort", "outcome", "reason", "calls", "average_seconds"],
      ...groupBy(events, (event) => [event.task, event.promptVersion, event.reasoningEffort, event.outcome, event.outcomeReason])
        .map(({ key, events: group }) => [
          ...key,
          group.length,
          (sum(group, (event) => event.durationMs) / group.length / 1000).toFixed(1),
        ]),
    ]),
    "output-ceiling.csv": csv([
      ["created_at", "task", "patent_id", "output_tokens", "reasoning_tokens", "max_output_tokens", "percent_of_ceiling", "outcome"],
      ...events
        .map((event) => ({ event, percent: event.maxOutputTokens > 0 ? event.outputTokens / event.maxOutputTokens * 100 : 0 }))
        .sort((left, right) => right.percent - left.percent)
        .map(({ event, percent }) => [
          event.createdAt.toISOString(), event.task, event.patentId, event.outputTokens,
          event.reasoningTokens, event.maxOutputTokens, percent.toFixed(1), event.outcome,
        ]),
    ]),
  };
}
