import { z } from 'zod';

/**
 * Error Contract (protocol §12).
 * Every error surfaced to an app MUST be one of these codes with a
 * human-readable message and a machine-readable `retryable` hint.
 */
export const ERROR_CODES = [
  // request / auth
  'request.invalid',
  'auth.invalid_credential',
  'auth.expired',
  'auth.revoked',
  'auth.scope_denied',
  'auth.origin_denied',
  'auth.environment_denied',
  'auth.rate_limited',
  'auth.concurrency_exceeded',
  // catalog
  'app.not_found',
  'task.not_found',
  'task.version_incompatible',
  'task.environment_locked',
  'profile.not_found',
  'tool.not_found',
  // validation
  'input.validation_failed',
  'context.validation_failed',
  'output.validation_failed',
  'tool.validation_failed',
  'tool.result_validation_failed',
  // permissions / approval
  'tool.permission_denied',
  'approval.denied',
  'approval.timeout',
  // runtime
  'run.not_found',
  'run.cancelled',
  'run.timeout',
  'run.max_steps_exceeded',
  'run.max_tool_calls_exceeded',
  'run.retry_exhausted',
  'idempotency.conflict',
  'queue.rejected',
  // provider
  'provider.unavailable',
  'provider.not_installed',
  'provider.not_logged_in',
  'provider.disabled',
  'provider.quota_exhausted',
  'provider.rate_limited',
  'provider.timeout',
  'provider.error',
  'capability.unsupported',
  'routing.no_candidate',
  // infra
  'feature.disabled',
  'relay.unavailable',
  'gateway.offline',
  'internal.error'
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const FluxGateErrorSchema = z.object({
  code: z.enum(ERROR_CODES),
  message: z.string(),
  retryable: z.boolean(),
  providerId: z.string().optional(),
  runId: z.string().optional(),
  details: z.record(z.unknown()).optional()
});
export type FluxGateErrorShape = z.infer<typeof FluxGateErrorSchema>;

/** Error class used across gateway, SDK and adapters. */
export class FluxGateError extends Error {
  code: ErrorCode;
  retryable: boolean;
  providerId?: string;
  runId?: string;
  details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, opts?: {
    retryable?: boolean;
    providerId?: string;
    runId?: string;
    details?: Record<string, unknown>;
    cause?: unknown;
  }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'FluxGateError';
    this.code = code;
    this.retryable = opts?.retryable ?? DEFAULT_RETRYABLE.has(code);
    this.providerId = opts?.providerId;
    this.runId = opts?.runId;
    this.details = opts?.details;
  }

  toJSON(): FluxGateErrorShape {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      providerId: this.providerId,
      runId: this.runId,
      details: this.details
    };
  }

  static from(err: unknown, fallback: ErrorCode = 'internal.error'): FluxGateError {
    if (err instanceof FluxGateError) return err;
    const msg = err instanceof Error ? err.message : String(err);
    return new FluxGateError(fallback, msg, { cause: err });
  }
}

const DEFAULT_RETRYABLE = new Set<ErrorCode>([
  'auth.rate_limited',
  'auth.concurrency_exceeded',
  'provider.unavailable',
  'provider.rate_limited',
  'provider.timeout',
  'relay.unavailable',
  'gateway.offline',
  'queue.rejected'
]);
