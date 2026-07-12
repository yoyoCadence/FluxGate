import { z } from 'zod';

/** Usage & rate-limit metadata (protocol §11). */
export const UsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  providerReported: z.boolean().default(true)
});
export type Usage = z.infer<typeof UsageSchema>;

export const RateLimitInfoSchema = z.object({
  source: z.enum(['gateway', 'provider']),
  limit: z.number().optional(),
  remaining: z.number().optional(),
  resetAt: z.string().optional(),
  detail: z.string().optional()
});
export type RateLimitInfo = z.infer<typeof RateLimitInfoSchema>;
