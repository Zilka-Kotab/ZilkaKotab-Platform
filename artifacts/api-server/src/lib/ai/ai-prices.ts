export interface AiPrices {
  inputPerMillion: number;
  cachedInputPerMillion: number;
  outputPerMillion: number;
  webSearchPerThousand: number;
}

/**
 * US dollars, keyed by Azure deployment name. Fill in from the firm's Azure price sheet;
 * reports leave dollars blank for any deployment not listed. For example:
 *
 *   "deployment-name": { inputPerMillion: 0, cachedInputPerMillion: 0, outputPerMillion: 0, webSearchPerThousand: 0 },
 */
export const AI_PRICES: Record<string, AiPrices> = {};
