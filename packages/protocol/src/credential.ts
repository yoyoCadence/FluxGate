import { z } from 'zod';

/**
 * Gateway Credentials (protocol §7).
 * FluxGate issues per-app credentials (`fgk_…`), shown once and stored
 * hashed. They are FluxGate access credentials only — never OpenAI/Anthropic
 * keys, and never usable against provider APIs. Browsers and paired devices
 * use short-lived access tokens (`fgt_…`) exchanged from a credential.
 */
export const CredentialKindSchema = z.enum(['app_backend', 'device']);
export type CredentialKind = z.infer<typeof CredentialKindSchema>;

export const CredentialStatusSchema = z.enum(['active', 'disabled', 'revoked']);

export const CredentialSpecSchema = z.object({
  credentialId: z.string(),
  appId: z.string(),
  name: z.string(),
  kind: CredentialKindSchema.default('app_backend'),
  /** Narrowing allowlists. Empty array = no additional restriction. */
  allowedTasks: z.array(z.string()).default([]),
  allowedTools: z.array(z.string()).default([]),
  allowedProfiles: z.array(z.string()).default([]),
  /** Grant sets. Empty array = no grant; effective grants are App ∩ Credential. */
  origins: z.array(z.string()).default([]),
  scopes: z.array(z.string()).default([]),
  workspace: z.string().optional(),
  environment: z.enum(['dev', 'test', 'prod']).default('dev'),
  maxConcurrentRuns: z.number().int().min(1).optional(),
  rateLimit: z
    .object({ requests: z.number().int().min(1), perSeconds: z.number().int().min(1) })
    .optional(),
  expiresAt: z.string().optional(),
  deviceId: z.string().optional(),
  status: CredentialStatusSchema.default('active'),
  createdAt: z.string().optional(),
  lastUsedAt: z.string().optional(),
  rotatedFrom: z.string().optional()
});
export type CredentialSpec = z.infer<typeof CredentialSpecSchema>;

/** Claims carried by a short-lived access token. */
export const AccessTokenClaimsSchema = z.object({
  sub: z.string(), // credentialId
  app: z.string(),
  env: z.enum(['dev', 'test', 'prod']),
  exp: z.number(), // unix seconds
  iat: z.number(),
  jti: z.string()
});
export type AccessTokenClaims = z.infer<typeof AccessTokenClaimsSchema>;
