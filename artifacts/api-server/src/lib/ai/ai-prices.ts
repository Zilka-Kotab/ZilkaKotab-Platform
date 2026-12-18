export interface AiPrices {
  inputPerMillion: number;
  cachedInputPerMillion: number;
  outputPerMillion: number;
  webSearchPerThousand: number;
}

/**
 * US dollars, keyed by model as Azure reports it (the "model" column of ai_usage_events), or by
 * deployment name as a fallback. Fill in from the firm's Azure price sheet; reports leave dollars
 * blank for any call whose model and deployment are both unlisted. For example:
 *
 *   "gpt-6-luna": { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0, webSearchPerThousand: 0 },
 *   "gpt-6.1-terra": { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0, webSearchPerThousand: 0 },
 */
export const AI_PRICES: Record<string, AiPrices> = {};
