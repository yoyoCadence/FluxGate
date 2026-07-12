import { z } from 'zod';
import { ToolCallSchema, ToolResultSchema } from './tool.js';
import { FluxGateErrorSchema } from './errors.js';
import { UsageSchema, RateLimitInfoSchema } from './usage.js';

/**
 * Event Protocol (protocol §5).
 * Events are append-only, totally ordered per run by `seq`, persisted before
 * fan-out, and replayable via `GET /v1/runs/:id/events?afterSeq=`.
 * Provider adapters never leak raw provider payloads to apps — they emit
 * normalized ProviderEvents which the run engine turns into these RunEvents.
 */
export const RUN_EVENT_TYPES = [
  'run.accepted',
  'run.queued',
  'run.started',
  'message.delta',
  'output.partial',
  'tool.requested',
  'tool.started',
  'tool.completed',
  'tool.failed',
  'approval.required',
  'approval.resolved',
  'output.validated',
  'usage.updated',
  'ratelimit.updated',
  'provider.switched',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'heartbeat'
] as const;
export type RunEventType = (typeof RUN_EVENT_TYPES)[number];

export const RunEventSchema = z.object({
  protocolVersion: z.string(),
  eventId: z.string(),
  runId: z.string(),
  /** Monotonic, gapless, starts at 1 per run. */
  seq: z.number().int().positive(),
  ts: z.string(),
  type: z.enum(RUN_EVENT_TYPES),
  payload: z.record(z.unknown()).default({}),
  trace: z
    .object({
      correlationId: z.string().optional(),
      sessionId: z.string().optional(),
      appId: z.string().optional()
    })
    .default({})
});
export type RunEvent = z.infer<typeof RunEventSchema>;

/* ── Typed payloads (documented shapes; payload is validated at emit time) ── */

export const EventPayloads = {
  'run.accepted': z.object({ taskId: z.string(), taskVersion: z.string(), idempotent: z.boolean().optional() }),
  'run.queued': z.object({ position: z.number().int().optional() }),
  'run.started': z.object({ providerId: z.string(), profileId: z.string(), model: z.string().optional(), attempt: z.number().int() }),
  'message.delta': z.object({ text: z.string(), channel: z.enum(['output', 'thinking']).default('output') }),
  'output.partial': z.object({ json: z.unknown() }),
  'tool.requested': z.object({ call: ToolCallSchema }),
  'tool.started': z.object({ callId: z.string(), name: z.string(), location: z.string() }),
  'tool.completed': z.object({ result: ToolResultSchema }),
  'tool.failed': z.object({ callId: z.string(), name: z.string(), error: z.string() }),
  'approval.required': z.object({
    approvalId: z.string(),
    reason: z.string(),
    subject: z.record(z.unknown()),
    expiresAt: z.string()
  }),
  'approval.resolved': z.object({ approvalId: z.string(), decision: z.enum(['approved', 'denied', 'timeout']), resolvedBy: z.string().optional() }),
  'output.validated': z.object({ ok: z.boolean(), errors: z.array(z.string()).optional(), repaired: z.boolean().optional() }),
  'usage.updated': z.object({ usage: UsageSchema }),
  'ratelimit.updated': z.object({ rateLimit: RateLimitInfoSchema }),
  'provider.switched': z.object({ fromProfileId: z.string().optional(), toProfileId: z.string(), reason: z.string() }),
  'run.completed': z.object({
    output: z.unknown(),
    outputMode: z.string(),
    usage: UsageSchema.optional(),
    providerId: z.string(),
    profileId: z.string(),
    model: z.string().optional()
  }),
  'run.failed': z.object({ error: FluxGateErrorSchema }),
  'run.cancelled': z.object({ reason: z.string().optional() }),
  heartbeat: z.object({ at: z.string() })
} as const;
