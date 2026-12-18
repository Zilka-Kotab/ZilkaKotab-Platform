import { logger } from "../logger";
import { AzureStructuredOutputError, type AiUsageEventInput, type AiUsageMonitor } from "./azure-client";

export interface DailyUsage {
  tokens: number;
  webSearchRequests: number;
}

export interface UsageStore {
  usageSince(since: Date): Promise<DailyUsage>;
  insert(event: AiUsageEventInput): Promise<void>;
}

function pausedError(message: string, cause?: unknown) {
  return new AzureStructuredOutputError("AI_PAUSED", `AI temporarily paused. ${message}`, cause);
}

function dailyLimit(env: Record<string, string | undefined>, name: string): number | null {
  const value = env[name]?.trim();
  if (!value) return null;
  // A mistyped limit must not silently become "no limit".
  if (!/^\d+$/.test(value)) throw pausedError(`${name} is not a whole number.`);
  return Number(value);
}

/**
 * Daily limits are checked before each call against recorded usage, so calls already
 * in flight (including on other instances) can overshoot a limit slightly.
 */
export function createUsageMonitor(
  store: UsageStore,
  options: { env?: Record<string, string | undefined>; now?: () => Date } = {},
): AiUsageMonitor {
  const now = options.now ?? (() => new Date());
  return {
    async assertWithinLimits() {
      const env = options.env ?? process.env;
      const tokenLimit = dailyLimit(env, "AI_DAILY_TOKEN_LIMIT");
      const searchLimit = dailyLimit(env, "AI_DAILY_WEB_SEARCH_LIMIT");
      if (tokenLimit === null && searchLimit === null) return;
      const midnight = now();
      midnight.setUTCHours(0, 0, 0, 0);
      let used: DailyUsage;
      try {
        used = await store.usageSince(midnight);
      } catch (error) {
        logger.error({ err: error }, "AI usage could not be read; refusing the call because a daily limit is set");
        throw pausedError("Today's usage could not be checked.", error);
      }
      if (tokenLimit !== null && used.tokens >= tokenLimit) throw pausedError("The daily token limit was reached.");
      if (searchLimit !== null && used.webSearchRequests >= searchLimit) {
        throw pausedError("The daily web search limit was reached.");
      }
    },
    async record(event) {
      try {
        await store.insert(event);
      } catch (error) {
        logger.error({ err: error, task: event.task, responseId: event.responseId }, "AI usage event could not be recorded");
      }
    },
  };
}
