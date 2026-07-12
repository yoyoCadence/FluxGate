import { z } from 'zod';
import { ToolDefinitionSchema } from './tool.js';

/**
 * App Manifest (protocol §1).
 * Each consuming application ("A app") registers a manifest describing its
 * identity, allowed surface (tasks, tools, profiles), quotas and pairing
 * policy. Credentials are always bound to an app and can only narrow the
 * manifest — never widen it.
 */
export const AppManifestSchema = z.object({
  protocolVersion: z.string().default('fluxgate/1.0'),
  appId: z.string().regex(/^[a-z][a-z0-9_-]{1,63}$/),
  name: z.string(),
  version: z.string().default('1.0.0'),
  description: z.string().optional(),
  /** Allowed browser origins for token-authenticated calls ('*' forbidden in prod). */
  origins: z.array(z.string()).default([]),
  /** Expected audience claim for backend-issued identities (optional). */
  audience: z.string().optional(),
  allowedProfiles: z.array(z.string()).default([]),
  allowedTasks: z.array(z.string()).default([]),
  /** Tools the app itself provides (executed on app backend/client). */
  registeredTools: z.array(ToolDefinitionSchema).default([]),
  /** Gateway tools the app may invoke, beyond task defaults. */
  allowedTools: z.array(z.string()).default([]),
  scopes: z.array(z.string()).default([]),
  quotas: z
    .object({
      maxConcurrentRuns: z.number().int().min(1).default(2),
      maxRunsPerDay: z.number().int().min(1).optional(),
      maxRequestsPerMinute: z.number().int().min(1).default(60)
    })
    .default({ maxConcurrentRuns: 2, maxRequestsPerMinute: 60 }),
  features: z.record(z.boolean()).default({}),
  pairing: z
    .object({
      allowDevicePairing: z.boolean().default(false),
      deviceCredentialTtlDays: z.number().int().min(1).default(90)
    })
    .default({ allowDevicePairing: false, deviceCredentialTtlDays: 90 }),
  environments: z.array(z.enum(['dev', 'test', 'prod'])).default(['dev']),
  contact: z.string().optional()
});
export type AppManifest = z.infer<typeof AppManifestSchema>;
