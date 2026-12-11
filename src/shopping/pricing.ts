import { z } from 'zod';

// https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/ (2026-12-11).
// Integer nanodollars per token; never discount cached input at admission.
export const PRICE = {
  version: 'gemma-4-26b-a4b-it-2026-12-11',
  model: '@cf/google/gemma-4-26b-a4b-it',
  context: 256_000,
  output: 2048,
  inputRate: 100,
  outputRate: 300,
} as const;
export const MONTHLY_CAP = 20_000_000_000;
export const RESERVATION =
  PRICE.context * PRICE.inputRate + PRICE.output * PRICE.outputRate;
export const usageSchema = z.object({
  prompt_tokens: z.number().int().min(0).max(PRICE.context),
  completion_tokens: z.number().int().min(0).max(PRICE.output),
});
export type Usage = z.infer<typeof usageSchema>;
export function usageCost(usage: Usage) {
  const valid = usageSchema.parse(usage);
  return (
    valid.prompt_tokens * PRICE.inputRate +
    valid.completion_tokens * PRICE.outputRate
  );
}
