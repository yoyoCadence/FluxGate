import { z } from 'zod';
import { ContextItemSchema } from './context.js';
import { ToolDefinitionSchema } from './tool.js';
import { UsageSchema } from './usage.js';
import { FluxGateErrorSchema } from './errors.js';

/** Session & Run lifecycle (protocol §9). */
export const RunStatusSchema = z.enum([
  'accepted',
  'queued',
  'running',
  'awaiting_tool',
  'awaiting_approval',
  'completed',
  'failed',
  'cancelled'
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(['completed', 'failed', 'cancelled']);

export const RunRequestSchema = z.object({
  taskId: z.string(),
  /** Optional version pin; same-major versions are accepted. */
  taskVersion: z.string().optional(),
  input: z.unknown(),
  context: z.array(ContextItemSchema).default([]),
  sessionId: z.string().optional(),
  /** Required when the task's routing mode is 'user_selected'. */
  profileId: z.string().optional(),
  /**
   * Tools executed by the calling app for this run (location app_client /
   * app_backend). Must be pre-registered in the app manifest by name.
   */
  clientTools: z.array(ToolDefinitionSchema).default([]),
  metadata: z.record(z.string()).default({}),
  idempotencyKey: z.string().max(256).optional()
});
export type RunRequest = z.infer<typeof RunRequestSchema>;

export const RunRecordSchema = z.object({
  runId: z.string(),
  appId: z.string(),
  credentialId: z.string(),
  taskId: z.string(),
  taskVersion: z.string(),
  sessionId: z.string().optional(),
  status: RunStatusSchema,
  profileId: z.string().optional(),
  providerId: z.string().optional(),
  model: z.string().optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  outputMode: z.string().optional(),
  usage: UsageSchema.optional(),
  error: FluxGateErrorSchema.optional(),
  attempt: z.number().int().default(1),
  steps: z.number().int().default(0),
  toolCalls: z.number().int().default(0),
  createdAt: z.string(),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  deadlineAt: z.string().optional(),
  lastSeq: z.number().int().default(0),
  environment: z.string().default('dev'),
  metadata: z.record(z.string()).default({})
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const SessionRecordSchema = z.object({
  sessionId: z.string(),
  appId: z.string(),
  taskId: z.string().optional(),
  profileId: z.string().optional(),
  providerId: z.string().optional(),
  /** Provider-native session/thread id for resume (claude session, codex thread). */
  providerSessionId: z.string().optional(),
  /** Normalized transcript for API providers without native sessions. */
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant', 'system']),
        content: z.string(),
        at: z.string()
      })
    )
    .default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
  metadata: z.record(z.string()).default({})
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

export const ApprovalRecordSchema = z.object({
  approvalId: z.string(),
  runId: z.string(),
  appId: z.string(),
  kind: z.enum(['tool_call', 'run_start']),
  reason: z.string(),
  subject: z.record(z.unknown()),
  status: z.enum(['pending', 'approved', 'denied', 'timeout']),
  createdAt: z.string(),
  expiresAt: z.string(),
  resolvedAt: z.string().optional(),
  resolvedBy: z.string().optional(),
  note: z.string().optional()
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;
