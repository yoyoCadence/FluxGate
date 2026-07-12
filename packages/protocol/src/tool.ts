import { z } from 'zod';

/**
 * Tool Protocol (protocol §4).
 * Tool definitions, calls and results are first-class protocol objects.
 * Model-emitted tool calls are never trusted: every call passes through the
 * seven-step pipeline (schema validation → permission → scope → approval →
 * execution → result validation → audit) implemented in @fluxgate/core.
 */
export const ToolExecutionLocationSchema = z.enum(['gateway', 'app_backend', 'app_client']);
export type ToolExecutionLocation = z.infer<typeof ToolExecutionLocationSchema>;

export const ToolDefinitionSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_.-]{1,63}$/),
  version: z.string().default('1.0.0'),
  description: z.string(),
  inputSchema: z.record(z.unknown()),
  outputSchema: z.record(z.unknown()).optional(),
  execution: z.object({
    location: ToolExecutionLocationSchema,
    /** For gateway tools: id of the registered handler. */
    handler: z.string().optional()
  }),
  sideEffects: z.boolean().default(false),
  requiredScopes: z.array(z.string()).default([]),
  /** true / false / 'if_side_effects' (resolved against sideEffects). */
  requiresApproval: z.union([z.boolean(), z.literal('if_side_effects')]).default('if_side_effects'),
  idempotent: z.boolean().default(false),
  timeoutMs: z.number().int().positive().default(30_000),
  retry: z
    .object({
      maxAttempts: z.number().int().min(1).max(5).default(1),
      backoffMs: z.number().int().nonnegative().default(500)
    })
    .default({ maxAttempts: 1, backoffMs: 500 }),
  parallelizable: z.boolean().default(false),
  audit: z
    .object({
      logInput: z.boolean().default(true),
      logOutput: z.boolean().default(false)
    })
    .default({ logInput: true, logOutput: false })
});
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

export const ToolCallSchema = z.object({
  callId: z.string(),
  name: z.string(),
  arguments: z.unknown(),
  /** Provider-native id, kept for session mapping. */
  providerCallId: z.string().optional()
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

export const ToolResultSchema = z.object({
  callId: z.string(),
  status: z.enum(['ok', 'error', 'denied', 'timeout']),
  output: z.unknown().optional(),
  error: z.string().optional()
});
export type ToolResult = z.infer<typeof ToolResultSchema>;

export function toolNeedsApproval(def: ToolDefinition): boolean {
  if (def.requiresApproval === 'if_side_effects') return def.sideEffects;
  return def.requiresApproval;
}
