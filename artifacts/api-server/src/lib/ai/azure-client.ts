import OpenAI, { APIConnectionError, APIConnectionTimeoutError } from "openai";
import { logger } from "../logger";

export interface AzureUsage {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  webSearchRequests: number;
}

export type AiUsageOutcome = "SAVED" | "REJECTED" | "BUDGET_CUTOFF" | "ERROR";

/** One AI call. Must never carry prompt, claim or generated text. */
export interface AiUsageEventInput {
  task: string;
  projectId: number | null;
  patentId: number | null;
  deployment: string;
  /** The model Azure reports for the deployment; null when no response arrived. */
  model: string | null;
  promptVersion: string;
  reasoningEffort: string | null;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  maxOutputTokens: number;
  webSearchRequests: number;
  attempt: number;
  durationMs: number;
  outcome: AiUsageOutcome;
  outcomeReason: string | null;
  responseId: string | null;
}

export type AiCallRecord = Omit<AiUsageEventInput, "outcome" | "outcomeReason">;

export interface AiUsageMonitor {
  /** Throws AI_PAUSED when a daily limit is reached. */
  assertWithinLimits(): Promise<void>;
  /** Must not throw. */
  record(event: AiUsageEventInput): Promise<void>;
}

export type AzureErrorCode =
  | "AZURE_NOT_CONFIGURED"
  | "AZURE_SCHEMA_VIOLATION"
  | "AZURE_RATE_LIMITED"
  | "AZURE_OUTPUT_BUDGET"
  | "AZURE_API_ERROR"
  | "AI_PAUSED"
  | "AI_NOT_APPROVED";

export class AzureStructuredOutputError extends Error {
  constructor(
    readonly code: AzureErrorCode,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "AzureStructuredOutputError";
  }
}

export interface AzureResponse {
  id: string;
  model: string;
  output_text: string;
  status?: string;
  incomplete_details?: { reason?: string } | null;
  reasoning?: { effort?: string | null } | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  };
  output?: Array<{
    type: string;
    action?: { type?: string; sources?: Array<{ url: string }> | null; url?: string | null };
    content?: Array<{ annotations?: Array<{ type: string; url?: string; title?: string }> }>;
  }>;
  tool_usage?: { web_search?: { num_requests?: number } };
}

/** A page returned by the call's web search. Titles are known only for pages the model cited. */
export interface WebSource {
  url: string;
  title: string | null;
}

export interface AzureResponsesClient {
  responses: {
    create(params: {
      model: string;
      instructions: string;
      input: string | Array<{ role: "user" | "developer"; content: string }>;
      reasoning?: { effort: string };
      text: {
        format: {
          type: "json_schema";
          name: string;
          strict: true;
          schema: Record<string, unknown>;
        };
      };
      max_output_tokens: number;
      tools?: Array<{ type: "web_search"; search_context_size: "low" }>;
      max_tool_calls?: number;
      include?: string[];
    }, options?: { timeout?: number }): Promise<AzureResponse>;
  };
}

export interface GenerateStructuredOptions<T> {
  task: string;
  promptVersion: string;
  instructions: string;
  input: unknown;
  schema: Record<string, unknown>;
  maxOutputTokens: number;
  projectId?: number;
  patentId?: number;
  client?: AzureResponsesClient;
  monitor: AiUsageMonitor;
  /** Sent after the data so the cacheable instructions stay identical. */
  correction?: string;
  /** Number of the first call, when earlier calls were made for the same request. */
  firstAttempt?: number;
  /** Zero or unset means the call cannot search. */
  webSearchMaxCalls?: number;
  /** Azure deployment name. Unset uses AZURE_OPENAI_DEPLOYMENT. */
  deployment?: string;
  /** Per-call timeout. Unset uses the client default (AZURE_OPENAI_TIMEOUT_MS). */
  timeoutMs?: number;
  parseOutput?: (text: string) => T;
}

export interface GenerateStructuredResult<T> {
  data: T;
  usage: AzureUsage;
  model: string;
  responseId: string;
  sources: WebSource[];
  /** The caller records this once it knows whether the output was saved or rejected. */
  call: AiCallRecord;
}

let activeCalls = 0;
const callQueue: Array<() => void> = [];

async function withConcurrencyLimit<T>(operation: () => Promise<T>): Promise<T> {
  if (activeCalls >= 3) {
    await new Promise<void>((resolve) => callQueue.push(resolve));
  }
  activeCalls += 1;
  try {
    return await operation();
  } finally {
    activeCalls -= 1;
    callQueue.shift()?.();
  }
}

export type AiDeploymentTask = "overview" | "metrics";

const TASK_DEPLOYMENT_SETTINGS: Record<AiDeploymentTask, string> = {
  overview: "AZURE_OPENAI_DEPLOYMENT_OVERVIEW",
  metrics: "AZURE_OPENAI_DEPLOYMENT_METRICS",
};

/** The task's own deployment, else AZURE_OPENAI_DEPLOYMENT, else null. Swapping a model is a settings change. */
export function deploymentFor(task: AiDeploymentTask, env: Record<string, string | undefined> = process.env): string | null {
  return env[TASK_DEPLOYMENT_SETTINGS[task]]?.trim() || env.AZURE_OPENAI_DEPLOYMENT?.trim() || null;
}

/** With a task, whether that task can run; without one, whether any task can. */
export function isAzureConfigured(task?: AiDeploymentTask): boolean {
  if (!process.env.AZURE_OPENAI_BASE_URL?.trim() || !process.env.AZURE_OPENAI_API_KEY?.trim()) return false;
  return task ? Boolean(deploymentFor(task)) : Boolean(deploymentFor("overview") || deploymentFor("metrics"));
}

export function warnIfAzureUnconfigured(): void {
  if (!isAzureConfigured()) {
    logger.warn(
      { code: "AZURE_AI_NOT_CONFIGURED" },
      "Azure AI is not configured. Set AZURE_OPENAI_BASE_URL, AZURE_OPENAI_API_KEY, and AZURE_OPENAI_DEPLOYMENT (or the per-task AZURE_OPENAI_DEPLOYMENT_OVERVIEW and AZURE_OPENAI_DEPLOYMENT_METRICS) to enable it.",
    );
  }
}

const DEFAULT_TIMEOUT_MS = 120_000;

/** The client default and the metrics call's timeout (AZURE_OPENAI_TIMEOUT_MS, default 120 s). */
export function azureTimeoutMilliseconds(): number {
  const value = Number(process.env.AZURE_OPENAI_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 1_000 ? value : DEFAULT_TIMEOUT_MS;
}

function createDefaultClient(): AzureResponsesClient | null {
  if (!isAzureConfigured()) return null;
  return new OpenAI({
    apiKey: process.env.AZURE_OPENAI_API_KEY,
    baseURL: process.env.AZURE_OPENAI_BASE_URL,
    timeout: azureTimeoutMilliseconds(),
    // Retries happen in generateStructured so that every attempt is recorded.
    maxRetries: 0,
  }) as unknown as AzureResponsesClient;
}

function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { status?: unknown; statusCode?: unknown };
  return typeof candidate.status === "number"
    ? candidate.status
    : typeof candidate.statusCode === "number"
      ? candidate.statusCode
      : undefined;
}

const MAX_RETRY_WAIT_MS = 30_000;

function retryAfterMilliseconds(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const headers = (error as { headers?: unknown }).headers;
  const value = headers instanceof Headers
    ? headers.get("retry-after")
    : (headers as Record<string, string | undefined> | undefined)?.["retry-after"];
  if (!value) return null;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

function failureReason(error: unknown): string {
  // A timed-out call may still be billed, so it is reported separately and not retried.
  if (error instanceof APIConnectionTimeoutError) return "TIMEOUT";
  const status = statusOf(error);
  if (status !== undefined) return `HTTP_${status}`;
  return error instanceof APIConnectionError ? "CONNECTION" : "UNKNOWN";
}

function maxRetriesFor(error: unknown): number {
  if (error instanceof APIConnectionTimeoutError) return 0;
  const status = statusOf(error);
  if (status === 429) return 3;
  if (status !== undefined) return status >= 500 ? 1 : 0;
  return error instanceof APIConnectionError ? 1 : 0;
}

async function wait(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function matchesSchema(value: unknown, schema: Record<string, unknown>, path = "root"): boolean {
  const type = typeof schema.type === "string" ? schema.type : undefined;
  if (type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    const properties = schema.properties && typeof schema.properties === "object"
      ? schema.properties as Record<string, Record<string, unknown>>
      : {};
    const required = Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === "string")
      : [];
    if (required.some((key) => !(key in record))) return false;
    if (schema.additionalProperties === false) {
      if (Object.keys(record).some((key) => !(key in properties))) return false;
    }
    return Object.entries(properties).every(([key, property]) => !(key in record) || matchesSchema(record[key], property, `${path}.${key}`));
  }
  if (type === "array") {
    if (!Array.isArray(value)) return false;
    const item = schema.items && typeof schema.items === "object"
      ? schema.items as Record<string, unknown>
      : null;
    return !item || value.every((entry) => matchesSchema(entry, item, `${path}[]`));
  }
  if (type === "string") {
    if (typeof value !== "string") return false;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
    return typeof schema.minLength !== "number" || value.length >= schema.minLength;
  }
  if (type === "number" || type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) return false;
    if (type === "integer" && !Number.isInteger(value)) return false;
  }
  if (type === "boolean" && typeof value !== "boolean") return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => entry === value)) return false;
  return true;
}

function usageOf(response: AzureResponse): AzureUsage {
  return {
    inputTokens: response.usage?.input_tokens ?? 0,
    cachedTokens: response.usage?.input_tokens_details?.cached_tokens ?? 0,
    outputTokens: response.usage?.output_tokens ?? 0,
    reasoningTokens: response.usage?.output_tokens_details?.reasoning_tokens ?? 0,
    totalTokens: response.usage?.total_tokens ?? 0,
    webSearchRequests: response.tool_usage?.web_search?.num_requests ?? 0,
  };
}

function sourcesOf(response: AzureResponse): WebSource[] {
  const sources = new Map<string, WebSource>();
  const add = (url: string | null | undefined, title: string | null) => {
    if (url && (title || !sources.has(url))) sources.set(url, { url, title });
  };
  for (const item of response.output ?? []) {
    if (item.type === "web_search_call") for (const source of item.action?.sources ?? []) add(source.url, null);
    for (const content of item.content ?? []) {
      for (const annotation of content.annotations ?? []) {
        if (annotation.type === "url_citation") add(annotation.url, annotation.title ?? null);
      }
    }
  }
  return [...sources.values()];
}

const NO_USAGE: AzureUsage = {
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
  webSearchRequests: 0,
};

/**
 * Records every unsuccessful call itself. A successful call is returned unrecorded,
 * because only the caller knows whether its content is saved or rejected.
 */
export async function generateStructured<T>({
  task,
  promptVersion,
  instructions,
  input,
  schema,
  maxOutputTokens,
  projectId,
  patentId,
  client,
  monitor,
  correction,
  firstAttempt = 1,
  webSearchMaxCalls = 0,
  deployment: requestedDeployment,
  timeoutMs,
  parseOutput,
}: GenerateStructuredOptions<T>): Promise<GenerateStructuredResult<T>> {
  const selectedClient = client ?? createDefaultClient();
  if (!selectedClient) {
    throw new AzureStructuredOutputError("AZURE_NOT_CONFIGURED", "Azure AI is not configured.");
  }
  const deployment = requestedDeployment?.trim() || process.env.AZURE_OPENAI_DEPLOYMENT?.trim();
  if (!deployment) {
    throw new AzureStructuredOutputError("AZURE_NOT_CONFIGURED", "Azure AI deployment is not configured.");
  }
  const requestedEffort = process.env.AZURE_OPENAI_REASONING_EFFORT?.trim() || null;
  const data = JSON.stringify(input);

  for (let retry = 0; ; retry += 1) {
    let startedAt = Date.now();
    const callRecord = (response?: AzureResponse): AiCallRecord => {
      const { totalTokens: _totalTokens, ...usage } = response ? usageOf(response) : NO_USAGE;
      return {
        task,
        projectId: projectId ?? null,
        patentId: patentId ?? null,
        deployment,
        model: response?.model ?? null,
        promptVersion,
        reasoningEffort: response?.reasoning?.effort ?? requestedEffort,
        ...usage,
        maxOutputTokens,
        attempt: firstAttempt + retry,
        durationMs: Date.now() - startedAt,
        responseId: response?.id ?? null,
      };
    };
    const finish = async (record: AiCallRecord, outcome: "ERROR" | "BUDGET_CUTOFF" | null, reason: string | null) => {
      logger.info({ ...record, outcome: outcome ?? "RECEIVED", outcomeReason: reason }, "Azure structured AI call completed");
      if (outcome) await monitor.record({ ...record, outcome, outcomeReason: reason });
    };

    let response: AzureResponse;
    try {
      response = await withConcurrencyLimit(async () => {
        await monitor.assertWithinLimits();
        startedAt = Date.now();
        return selectedClient.responses.create({
          model: deployment,
          instructions,
          input: correction
            ? [{ role: "user", content: data }, { role: "developer", content: correction }]
            : data,
          ...(requestedEffort ? { reasoning: { effort: requestedEffort } } : {}),
          text: {
            format: {
              type: "json_schema",
              name: task.replace(/[^a-zA-Z0-9_-]/g, "_"),
              strict: true,
              schema,
            },
          },
          max_output_tokens: maxOutputTokens,
          ...(webSearchMaxCalls > 0 ? {
            tools: [{ type: "web_search" as const, search_context_size: "low" as const }],
            max_tool_calls: webSearchMaxCalls,
            include: ["web_search_call.action.sources"],
          } : {}),
        }, timeoutMs ? { timeout: timeoutMs } : undefined);
      });
    } catch (error) {
      // Thrown by assertWithinLimits: nothing was sent.
      if (error instanceof AzureStructuredOutputError) throw error;
      await finish(callRecord(), "ERROR", failureReason(error));
      const delay = Math.max(retryAfterMilliseconds(error) ?? 0, 250 * (2 ** retry));
      if (retry < maxRetriesFor(error) && delay <= MAX_RETRY_WAIT_MS) {
        await wait(delay);
        continue;
      }
      throw statusOf(error) === 429
        ? new AzureStructuredOutputError("AZURE_RATE_LIMITED", "Azure AI is temporarily rate limited.", error)
        : new AzureStructuredOutputError("AZURE_API_ERROR", "Azure AI could not complete the request.", error);
    }

    const call = callRecord(response);
    if (response.status === "incomplete") {
      if (response.incomplete_details?.reason === "max_output_tokens") {
        await finish(call, "BUDGET_CUTOFF", "MAX_OUTPUT_TOKENS");
        throw new AzureStructuredOutputError("AZURE_OUTPUT_BUDGET", "Azure AI reached the output limit before finishing.");
      }
      await finish(call, "ERROR", "INCOMPLETE");
      throw new AzureStructuredOutputError("AZURE_API_ERROR", "Azure AI returned an incomplete response.");
    }
    let parsed: unknown;
    try {
      parsed = parseOutput ? parseOutput(response.output_text) : JSON.parse(response.output_text);
      if (!matchesSchema(parsed, schema)) throw new Error("Parsed output does not match the strict JSON schema");
    } catch (error) {
      await finish(call, "ERROR", "SCHEMA_VIOLATION");
      throw new AzureStructuredOutputError(
        "AZURE_SCHEMA_VIOLATION",
        "Azure AI returned output that did not match the required schema.",
        error,
      );
    }
    await finish(call, null, null);
    return {
      data: parsed as T,
      usage: usageOf(response),
      model: response.model,
      responseId: response.id,
      sources: sourcesOf(response),
      call,
    };
  }
}
