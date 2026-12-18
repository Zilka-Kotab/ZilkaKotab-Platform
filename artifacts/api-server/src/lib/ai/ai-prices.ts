export interface AiPrices {
  inputPerMillion: number;
  cachedInputPerMillion: number;
  outputPerMillion: number;
  webSearchPerThousand: number;
}

/**
 * US dollars, keyed by model as Azure reports it (the "model" column of ai_usage_events), or by
 * deployment name as a fallback. Reports leave dollars blank for any call whose model and
 * deployment are both unlisted.
 *
 * UNCONFIRMED (2026-12-17): Data Zone Standard (US) list prices taken from third-party price
 * trackers, not from Microsoft's price page or the firm's Azure price sheet. Data Zone is about 10%
 * above Global Standard. Web search is the reported Azure rate per 1,000 calls; the page text that
 * search adds is already counted in input tokens. Replace these with the official figures and
 * remove this note.
 */
export const AI_PRICES: Record<string, AiPrices> = {
  "gpt-6-luna": { inputPerMillion: 0.11, cachedInputPerMillion: 0.011, outputPerMillion: 0.55, webSearchPerThousand: 14 },
  "gpt-6.1-terra": { inputPerMillion: 1.1, cachedInputPerMillion: 0.055, outputPerMillion: 5.5, webSearchPerThousand: 14 },
};
