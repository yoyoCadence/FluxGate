import { z } from 'zod';
import { CAPABILITY_KEYS } from './capability.js';
import { checkSchemaCompiles } from './jsonSchema.js';

/** Routing Policy (protocol §6). */
export const RoutingPolicySchema = z.object({
  /**
   * explicit        — exactly profiles[0]; anything else is an error.
   * preferred       — try profiles in order; fallback only if allowFallback.
   * capability      — first enabled profile satisfying requiredCapabilities.
   * user_selected   — the run request must name a profile (from profiles[]).
   */
  mode: z.enum(['explicit', 'preferred', 'capability', 'user_selected']).default('preferred'),
  profiles: z.array(z.string()).default([]),
  requiredCapabilities: z.array(z.enum(CAPABILITY_KEYS)).default([]),
  /** Never silently fallback: switches always emit provider.switched events. */
  allowFallback: z.boolean().default(false),
  /** Skip candidates whose availability check fails. */
  availabilityAware: z.boolean().default(true)
});
export type RoutingPolicy = z.infer<typeof RoutingPolicySchema>;

export const OutputModeSchema = z.enum(['text', 'stream_text', 'json', 'composite']);
export type OutputMode = z.infer<typeof OutputModeSchema>;

export const RetryPolicySchema = z.object({
  maxAttempts: z.number().int().min(1).max(5).default(1),
  backoffMs: z.number().int().nonnegative().default(1000),
  /** Only errors whose code is listed (or marked retryable) are retried. */
  retryOn: z.array(z.string()).default(['provider.unavailable', 'provider.timeout', 'provider.rate_limited'])
});
export type RetryPolicy = z.infer<typeof RetryPolicySchema>;

/** Task Contract (protocol §2). */
export const TaskContractSchema = z.object({
  protocolVersion: z.string().default('fluxgate/1.0'),
  taskId: z.string().regex(/^[a-z][a-z0-9_.-]{1,63}$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/).default('1.0.0'),
  title: z.string(),
  description: z.string().optional(),
  /** JSON Schema for run input. */
  inputSchema: z.record(z.unknown()),
  /** Optional JSON Schema constraining context items' inline content. */
  contextSchema: z.record(z.unknown()).optional(),
  outputMode: OutputModeSchema.default('text'),
  /** Required when outputMode is 'json' or 'composite' with json part. */
  outputSchema: z.record(z.unknown()).optional(),
  /** Tool names this task may use; anything else is a permission error. */
  allowedTools: z.array(z.string()).default([]),
  routing: RoutingPolicySchema.default({}),
  /** Prompt assembly, kept in the contract so behaviour is versioned. */
  systemPrompt: z.string().optional(),
  /** Template with {{input.field}} placeholders; default: JSON of input. */
  promptTemplate: z.string().optional(),
  timeoutMs: z.number().int().positive().default(120_000),
  maxSteps: z.number().int().min(1).max(50).default(8),
  maxToolCalls: z.number().int().min(0).max(100).default(16),
  retry: RetryPolicySchema.default({}),
  idempotency: z
    .object({
      mode: z.enum(['none', 'dedupe']).default('dedupe'),
      ttlMs: z.number().int().positive().default(10 * 60_000)
    })
    .default({ mode: 'dedupe', ttlMs: 600_000 }),
  approval: z
    .object({
      mode: z.enum(['never', 'tools_with_side_effects', 'always']).default('tools_with_side_effects'),
      timeoutMs: z.number().int().positive().default(5 * 60_000)
    })
    .default({ mode: 'tools_with_side_effects', timeoutMs: 300_000 }),
  dataRetention: z
    .object({
      storeInput: z.boolean().default(true),
      storeOutput: z.boolean().default(true),
      retentionDays: z.number().int().min(0).default(30)
    })
    .default({ storeInput: true, storeOutput: true, retentionDays: 30 }),
  /** Structured-output repair loop budget for providers without native support. */
  repairAttempts: z.number().int().min(0).max(3).default(1),
  /** Which environments may run this exact version. */
  environments: z.array(z.enum(['dev', 'test', 'prod'])).default(['dev', 'test', 'prod']),
  /** Contract-embedded test cases, runnable from the Task Test Console. */
  tests: z
    .array(
      z.object({
        name: z.string(),
        input: z.unknown(),
        /** 'completes' | 'fails' | 'matches_schema' */
        expect: z.enum(['completes', 'fails', 'matches_schema']).default('completes')
      })
    )
    .default([])
});
export type TaskContract = z.infer<typeof TaskContractSchema>;

/** Semver-ish compatibility: same major = compatible. */
export function taskVersionCompatible(requested: string | undefined, actual: string): boolean {
  if (!requested) return true;
  if (requested === actual) return true;
  const [reqMajor] = requested.split('.');
  const [actMajor] = actual.split('.');
  return reqMajor === actMajor;
}

/** Protocol versions this gateway accepts in a Task Contract. */
export const SUPPORTED_TASK_PROTOCOL = /^fluxgate\/1\.\d+$/;

/**
 * Problems that make a Task Contract unsafe to store. Checked when a task is written, not when one is read, so
 * tasks already in a database keep loading. An empty list means the contract can be stored.
 */
export function taskContractProblems(task: TaskContract): string[] {
  const problems: string[] = [];
  if (!SUPPORTED_TASK_PROTOCOL.test(task.protocolVersion)) {
    problems.push(`protocolVersion '${task.protocolVersion}' is not supported (expected fluxgate/1.x)`);
  }
  if (task.outputMode === 'json' && !task.outputSchema) problems.push("outputMode 'json' needs an outputSchema");
  for (const [label, schema] of [
    ['inputSchema', task.inputSchema],
    ['outputSchema', task.outputSchema],
    ['contextSchema', task.contextSchema]
  ] as const) {
    if (!schema) continue;
    const err = checkSchemaCompiles(schema);
    if (err) problems.push(`${label} does not compile: ${err}`);
  }
  return problems;
}

/** Orders x.y.z versions numerically (1.10.0 after 1.9.0). */
export function compareTaskVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Picks the stored version that serves a request. No request → the newest version. A request for a version
 * that exists → that version. Otherwise the newest version with the same major that is not older than the
 * request; never one from another major. Returns null when nothing compatible is stored.
 */
export function resolveTaskVersion(available: string[], requested?: string): string | null {
  const sorted = [...available].sort(compareTaskVersions).reverse();
  if (!requested) return sorted[0] ?? null;
  if (available.includes(requested)) return requested;
  const [major] = requested.split('.');
  return sorted.find((v) => v.split('.')[0] === major && compareTaskVersions(v, requested) >= 0) ?? null;
}
