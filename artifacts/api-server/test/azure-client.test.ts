import assert from "node:assert/strict";
import { test } from "node:test";
import { APIConnectionTimeoutError } from "openai";
import {
  AzureStructuredOutputError,
  deploymentFor,
  generateStructured,
  isAzureConfigured,
  type AzureResponse,
  type AiUsageEventInput,
  type AiUsageMonitor,
  type AzureResponsesClient,
} from "../src/lib/ai/azure-client";

function fakeMonitor() {
  const events: AiUsageEventInput[] = [];
  const monitor: AiUsageMonitor = {
    async assertWithinLimits() {},
    async record(event) { events.push(event); },
  };
  return { events, monitor };
}

const schema = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: { type: "string" },
  },
  required: ["summary"],
};

test("reports configured and unconfigured Azure settings", () => {
  const previous = {
    baseUrl: process.env.AZURE_OPENAI_BASE_URL,
    apiKey: process.env.AZURE_OPENAI_API_KEY,
    deployment: process.env.AZURE_OPENAI_DEPLOYMENT,
  };
  delete process.env.AZURE_OPENAI_BASE_URL;
  delete process.env.AZURE_OPENAI_API_KEY;
  delete process.env.AZURE_OPENAI_DEPLOYMENT;
  assert.equal(isAzureConfigured(), false);

  process.env.AZURE_OPENAI_BASE_URL = "https://example.openai.azure.com/openai/v1";
  process.env.AZURE_OPENAI_API_KEY = "test-key";
  process.env.AZURE_OPENAI_DEPLOYMENT = "test-deployment";
  assert.equal(isAzureConfigured(), true);

  if (previous.baseUrl === undefined) delete process.env.AZURE_OPENAI_BASE_URL;
  else process.env.AZURE_OPENAI_BASE_URL = previous.baseUrl;
  if (previous.apiKey === undefined) delete process.env.AZURE_OPENAI_API_KEY;
  else process.env.AZURE_OPENAI_API_KEY = previous.apiKey;
  if (previous.deployment === undefined) delete process.env.AZURE_OPENAI_DEPLOYMENT;
  else process.env.AZURE_OPENAI_DEPLOYMENT = previous.deployment;
});

test("each task uses its own deployment setting and falls back to AZURE_OPENAI_DEPLOYMENT", () => {
  const env = (values: Record<string, string>) => values;
  assert.equal(deploymentFor("overview", env({ AZURE_OPENAI_DEPLOYMENT_OVERVIEW: "luna", AZURE_OPENAI_DEPLOYMENT: "old" })), "luna");
  assert.equal(deploymentFor("metrics", env({ AZURE_OPENAI_DEPLOYMENT_METRICS: " terra ", AZURE_OPENAI_DEPLOYMENT: "old" })), "terra");
  assert.equal(deploymentFor("overview", env({ AZURE_OPENAI_DEPLOYMENT_METRICS: "terra", AZURE_OPENAI_DEPLOYMENT: "old" })), "old");
  assert.equal(deploymentFor("metrics", env({ AZURE_OPENAI_DEPLOYMENT_METRICS: "  ", AZURE_OPENAI_DEPLOYMENT: "old" })), "old");
  assert.equal(deploymentFor("metrics", env({ AZURE_OPENAI_DEPLOYMENT_OVERVIEW: "luna" })), null);
});

test("a task is configured when its own deployment or the fallback is set", () => {
  const names = ["AZURE_OPENAI_BASE_URL", "AZURE_OPENAI_API_KEY", "AZURE_OPENAI_DEPLOYMENT", "AZURE_OPENAI_DEPLOYMENT_OVERVIEW", "AZURE_OPENAI_DEPLOYMENT_METRICS"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    process.env.AZURE_OPENAI_BASE_URL = "https://example.openai.azure.com/openai/v1";
    process.env.AZURE_OPENAI_API_KEY = "test-key";
    process.env.AZURE_OPENAI_DEPLOYMENT_OVERVIEW = "luna";
    assert.equal(isAzureConfigured(), true);
    assert.equal(isAzureConfigured("overview"), true);
    assert.equal(isAzureConfigured("metrics"), false);
    process.env.AZURE_OPENAI_DEPLOYMENT = "old";
    assert.equal(isAzureConfigured("metrics"), true);
    delete process.env.AZURE_OPENAI_API_KEY;
    assert.equal(isAzureConfigured("overview"), false);
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test("a call uses the deployment and timeout it is given, and records the model Azure reports", async () => {
  process.env.AZURE_OPENAI_DEPLOYMENT = "fallback-deployment";
  const seen: Array<{ model: string; timeout?: number }> = [];
  const client: AzureResponsesClient = {
    responses: {
      async create(params, options) {
        seen.push({ model: params.model, timeout: options?.timeout });
        return { id: "resp_model", model: "gpt-6-luna-2026-11-01", output_text: JSON.stringify({ summary: "ok" }) };
      },
    },
  };
  const options = {
    task: "test", promptVersion: "v1", instructions: "Return JSON.", input: {}, schema, maxOutputTokens: 100, client, monitor: fakeMonitor().monitor,
  };
  const chosen = await generateStructured({ ...options, deployment: "luna", timeoutMs: 5_000 });
  const fallback = await generateStructured(options);
  assert.deepEqual(seen, [{ model: "luna", timeout: 5_000 }, { model: "fallback-deployment", timeout: undefined }]);
  assert.equal(chosen.call.deployment, "luna");
  assert.equal(chosen.call.model, "gpt-6-luna-2026-11-01");
  assert.equal(fallback.call.deployment, "fallback-deployment");
});

test("parses a successful structured response", async () => {
  process.env.AZURE_OPENAI_DEPLOYMENT = "test-deployment";
  const client: AzureResponsesClient = {
    responses: {
      async create() {
        return {
          id: "resp_success",
          model: "gpt-5.4-mini",
          output_text: JSON.stringify({ summary: "Supported summary" }),
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        };
      },
    },
  };

  const result = await generateStructured<{ summary: string }>({
    task: "test_task",
    promptVersion: "test-v1",
    instructions: "Return JSON.",
    input: { patentNumber: "123" },
    schema,
    maxOutputTokens: 100,
    projectId: 1,
    patentId: 2,
    client,
    monitor: fakeMonitor().monitor,
  });

  assert.equal(result.data.summary, "Supported summary");
  assert.equal(result.responseId, "resp_success");
  assert.equal(result.model, "gpt-5.4-mini");
  assert.deepEqual(result.usage, {
    inputTokens: 10, cachedTokens: 0, outputTokens: 5, reasoningTokens: 0, totalTokens: 15, webSearchRequests: 0,
  });
});

test("returns a typed schema violation error", async () => {
  process.env.AZURE_OPENAI_DEPLOYMENT = "test-deployment";
  const client: AzureResponsesClient = {
    responses: {
      async create(): Promise<AzureResponse> {
        return {
          id: "resp_schema",
          model: "gpt-5.4-mini",
          output_text: JSON.stringify({ extra: true }),
        };
      },
    },
  };

  await assert.rejects(
    generateStructured({
      task: "test_task",
      promptVersion: "test-v1",
      instructions: "Return JSON.",
      input: {},
      schema,
      maxOutputTokens: 100,
      client,
      monitor: fakeMonitor().monitor,
    }),
    (error: unknown) => error instanceof AzureStructuredOutputError
      && error.code === "AZURE_SCHEMA_VIOLATION",
  );
});

test("retries a fake 429 and then succeeds", async () => {
  process.env.AZURE_OPENAI_DEPLOYMENT = "test-deployment";
  let attempts = 0;
  const client: AzureResponsesClient = {
    responses: {
      async create(): Promise<AzureResponse> {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("rate limited"), {
            status: 429,
            headers: { "retry-after": "0" },
          });
        }
        return {
          id: "resp_retry",
          model: "gpt-5.4-mini",
          output_text: JSON.stringify({ summary: "Retry succeeded" }),
        };
      },
    },
  };

  const result = await generateStructured<{ summary: string }>({
    task: "test_task",
    promptVersion: "test-v1",
    instructions: "Return JSON.",
    input: {},
    schema,
    maxOutputTokens: 100,
    client,
    monitor: fakeMonitor().monitor,
  });

  assert.equal(attempts, 2);
  assert.equal(result.data.summary, "Retry succeeded");
});

const baseOptions = {
  task: "test_task",
  promptVersion: "test-v1",
  instructions: "Return JSON.",
  input: { patent: "data" },
  schema,
  maxOutputTokens: 100,
  projectId: 1,
  patentId: 2,
};

function clientOf(create: AzureResponsesClient["responses"]["create"]): AzureResponsesClient {
  process.env.AZURE_OPENAI_DEPLOYMENT = "test-deployment";
  return { responses: { create } };
}

const okResponse: AzureResponse = {
  id: "resp_ok",
  model: "gpt-5.4-mini",
  output_text: JSON.stringify({ summary: "ok" }),
};

test("reports cached and reasoning tokens and the effort the API used", async () => {
  const { monitor } = fakeMonitor();
  const result = await generateStructured({
    ...baseOptions,
    monitor,
    client: clientOf(async () => ({
      ...okResponse,
      reasoning: { effort: "none" },
      usage: {
        input_tokens: 2000, output_tokens: 50, total_tokens: 2050,
        input_tokens_details: { cached_tokens: 1024 },
        output_tokens_details: { reasoning_tokens: 20 },
      },
    })),
  });
  assert.equal(result.usage.cachedTokens, 1024);
  assert.equal(result.usage.reasoningTokens, 20);
  assert.equal(result.call.reasoningEffort, "none");
  assert.equal(result.call.maxOutputTokens, 100);
});

test("reasoning effort is omitted by default and sent only when configured", async () => {
  const previous = process.env.AZURE_OPENAI_REASONING_EFFORT;
  const sent: unknown[] = [];
  const client = clientOf(async (params) => { sent.push(params.reasoning); return okResponse; });
  try {
    delete process.env.AZURE_OPENAI_REASONING_EFFORT;
    await generateStructured({ ...baseOptions, client, monitor: fakeMonitor().monitor });
    process.env.AZURE_OPENAI_REASONING_EFFORT = "low";
    await generateStructured({ ...baseOptions, client, monitor: fakeMonitor().monitor });
    assert.deepEqual(sent, [undefined, { effort: "low" }]);
  } finally {
    if (previous === undefined) delete process.env.AZURE_OPENAI_REASONING_EFFORT;
    else process.env.AZURE_OPENAI_REASONING_EFFORT = previous;
  }
});

test("a correction follows the data and leaves the instructions unchanged", async () => {
  let captured: Parameters<AzureResponsesClient["responses"]["create"]>[0] | undefined;
  await generateStructured({
    ...baseOptions,
    correction: "Fix the date.",
    monitor: fakeMonitor().monitor,
    client: clientOf(async (params) => { captured = params; return okResponse; }),
  });
  assert.equal(captured?.instructions, "Return JSON.");
  assert.deepEqual(captured?.input, [
    { role: "user", content: JSON.stringify({ patent: "data" }) },
    { role: "developer", content: "Fix the date." },
  ]);
});

test("an output-limit cutoff is a budget error, recorded once and not retried", async () => {
  const { events, monitor } = fakeMonitor();
  let calls = 0;
  await assert.rejects(generateStructured({
    ...baseOptions,
    monitor,
    client: clientOf(async () => {
      calls += 1;
      return {
        ...okResponse,
        output_text: "{\"summ",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        usage: { input_tokens: 10, output_tokens: 100, total_tokens: 110 },
      };
    }),
  }), (error: unknown) => error instanceof AzureStructuredOutputError && error.code === "AZURE_OUTPUT_BUDGET");
  assert.equal(calls, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, "BUDGET_CUTOFF");
  assert.equal(events[0].outputTokens, 100);
});

test("each rate-limited attempt is recorded and the success is left to the caller", async () => {
  const { events, monitor } = fakeMonitor();
  let calls = 0;
  const result = await generateStructured({
    ...baseOptions,
    monitor,
    client: clientOf(async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("secret provider detail"), { status: 429, headers: new Headers({ "retry-after": "0" }) });
      return okResponse;
    }),
  });
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].outcome, events[0].outcomeReason, events[0].attempt], ["ERROR", "HTTP_429", 1]);
  assert.equal(result.call.attempt, 2);
});

test("timeouts are not retried", async () => {
  const { events, monitor } = fakeMonitor();
  let calls = 0;
  await assert.rejects(generateStructured({
    ...baseOptions,
    monitor,
    client: clientOf(async () => {
      calls += 1;
      throw new APIConnectionTimeoutError();
    }),
  }));
  assert.equal(calls, 1);
  assert.equal(events[0].outcomeReason, "TIMEOUT");
});

test("server errors are retried once", async () => {
  let calls = 0;
  await assert.rejects(generateStructured({
    ...baseOptions,
    monitor: fakeMonitor().monitor,
    client: clientOf(async () => {
      calls += 1;
      throw Object.assign(new Error("down"), { status: 503, headers: { "retry-after": "0" } });
    }),
  }));
  assert.equal(calls, 2);
});

test("when a daily limit is reached nothing is sent", async () => {
  let calls = 0;
  await assert.rejects(generateStructured({
    ...baseOptions,
    monitor: {
      async assertWithinLimits() { throw new AzureStructuredOutputError("AI_PAUSED", "AI temporarily paused."); },
      async record() {},
    },
    client: clientOf(async () => { calls += 1; return okResponse; }),
  }), (error: unknown) => error instanceof AzureStructuredOutputError && error.code === "AI_PAUSED");
  assert.equal(calls, 0);
});

test("web search is sent only when allowed, and returned sources and billed searches are collected", async () => {
  const sent: Array<Parameters<AzureResponsesClient["responses"]["create"]>[0]> = [];
  const client = clientOf(async (params) => {
    sent.push(params);
    return {
      ...okResponse,
      output: [
        { type: "reasoning" },
        { type: "web_search_call", action: { type: "search", sources: [{ url: "https://a.example/1" }, { url: "https://b.example/2" }] } },
        { type: "message", content: [{ annotations: [{ type: "url_citation", url: "https://b.example/2", title: "B title" }] }] },
      ],
      tool_usage: { web_search: { num_requests: 3 } },
    };
  });
  await generateStructured({ ...baseOptions, client, monitor: fakeMonitor().monitor });
  const result = await generateStructured({ ...baseOptions, client, monitor: fakeMonitor().monitor, webSearchMaxCalls: 2 });
  assert.equal(sent[0].tools, undefined);
  assert.deepEqual(sent[1].tools, [{ type: "web_search", search_context_size: "low" }]);
  assert.equal(sent[1].max_tool_calls, 2);
  assert.deepEqual(sent[1].include, ["web_search_call.action.sources"]);
  assert.deepEqual(result.sources, [{ url: "https://a.example/1", title: null }, { url: "https://b.example/2", title: "B title" }]);
  assert.equal(result.call.webSearchRequests, 3);
});

test("Retry-After: 0 still backs off between rate-limit retries", async () => {
  const times: number[] = [];
  await assert.rejects(generateStructured({
    ...baseOptions,
    monitor: fakeMonitor().monitor,
    client: clientOf(async () => {
      times.push(Date.now());
      throw Object.assign(new Error("limited"), { status: 429, headers: { "retry-after": "0" } });
    }),
  }));
  assert.equal(times.length, 4);
  assert.ok(times[3] - times[0] >= 1600);
});
