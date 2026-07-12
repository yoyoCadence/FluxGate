import { z } from 'zod';

/**
 * Connection Profile (protocol §10).
 * A profile binds a provider adapter to concrete connection settings.
 * API keys are referenced by name (env var or OS secret), never stored raw.
 */
export const ConnectionProfileKindSchema = z.enum([
  'official_api',
  'subscription_local',
  'custom_endpoint',
  'mock'
]);
export type ConnectionProfileKind = z.infer<typeof ConnectionProfileKindSchema>;

export const ConnectionProfileSchema = z.object({
  profileId: z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/),
  name: z.string(),
  providerId: z.string(),
  kind: ConnectionProfileKindSchema,
  model: z.string().optional(),
  /** Reference to a secret (env var name), e.g. "OPENAI_API_KEY". */
  apiKeyRef: z.string().optional(),
  baseUrl: z.string().url().optional(),
  params: z
    .object({
      temperature: z.number().min(0).max(2).optional(),
      maxOutputTokens: z.number().int().positive().optional(),
      reasoningEffort: z.enum(['minimal', 'low', 'medium', 'high']).optional()
    })
    .default({}),
  enabled: z.boolean().default(true),
  /** Human-visible compatibility / licensing warnings, e.g. for subscription runtimes. */
  warnings: z.array(z.string()).default([]),
  environments: z.array(z.enum(['dev', 'test', 'prod'])).default(['dev', 'test', 'prod'])
});
export type ConnectionProfile = z.infer<typeof ConnectionProfileSchema>;
