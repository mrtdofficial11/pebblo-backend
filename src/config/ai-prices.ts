/**
 * Claude prices in US dollars per million tokens (input, output), for the admin console's cost estimates.
 * Anthropic bills in USD. Unknown models use the Opus 5.5 price. Update when prices change.
 */
export const AI_PRICES: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-fable-5-2": { input: 8, output: 40 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
};
const FALLBACK = AI_PRICES["claude-opus-5-5"]!;

/** Estimated cost in US dollars of one call. Prompt caching and long-prompt pricing are not counted. */
export function aiCostUsd(model: string | null | undefined, inputTokens: number | null | undefined, outputTokens: number | null | undefined) {
  const p = (model && AI_PRICES[model]) || FALLBACK;
  return ((inputTokens ?? 0) * p.input + (outputTokens ?? 0) * p.output) / 1_000_000;
}
