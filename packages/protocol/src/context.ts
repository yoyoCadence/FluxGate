import { z } from 'zod';

/**
 * Context Protocol (protocol §3).
 * Context is never blindly concatenated into a prompt: every item carries
 * sensitivity, provider allow-list, persistence and truncation metadata, and
 * the gateway's context builder enforces them before anything reaches a
 * provider adapter.
 */
export const SensitivitySchema = z.enum(['public', 'internal', 'pii', 'secret']);
export type Sensitivity = z.infer<typeof SensitivitySchema>;

/** Types whose item points at external content (ref) instead of carrying it inline (content). */
const REFERENCE_TYPES = new Set(['file_ref', 'url']);

export const ContextItemSchema = z.object({
  id: z.string().optional(),
  /** e.g. 'text', 'json', 'message_history', 'file_ref', 'url' */
  type: z.enum(['text', 'json', 'message_history', 'file_ref', 'url']),
  /** Where this came from: 'user', 'app', 'gateway', 'tool:<name>' … */
  source: z.string().default('app'),
  /** Inline content. Exactly one of content / ref is set: ref for file_ref / url, content for the other types. */
  content: z.unknown().optional(),
  /** Reference to external content (artifact id, url, path). Resolved by tools, never auto-fetched. */
  ref: z.string().optional(),
  sensitivity: SensitivitySchema.default('internal'),
  sizeBytes: z.number().int().nonnegative().optional(),
  /** ISO timestamp after which the item must not be used. */
  expiresAt: z.string().datetime().optional(),
  /** May the gateway persist this item with the run record? */
  persist: z.boolean().default(false),
  /** If set, item may only be sent to these provider ids. */
  providerAllowlist: z.array(z.string()).optional(),
  /** Marks what the item contains, for retention / audit decisions. */
  contains: z
    .object({
      userData: z.boolean().default(false),
      projectData: z.boolean().default(false),
      secrets: z.boolean().default(false)
    })
    .default({ userData: false, projectData: false, secrets: false }),
  redaction: z
    .object({
      redactSecrets: z.boolean().default(true),
      patterns: z.array(z.string()).default([])
    })
    .default({ redactSecrets: true, patterns: [] }),
  truncation: z
    .object({
      maxChars: z.number().int().positive().default(32_000),
      strategy: z.enum(['head', 'tail', 'reject']).default('tail')
    })
    .default({ maxChars: 32_000, strategy: 'tail' })
}).superRefine((item, ctx) => {
  // Exactly one of content / ref, matching the type: references carry a ref, everything else inline content.
  const isReference = REFERENCE_TYPES.has(item.type);
  const hasContent = item.content !== undefined;
  const hasRef = typeof item.ref === 'string' && item.ref.length > 0;
  if (isReference && !hasRef) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['ref'], message: `a ${item.type} item needs a ref` });
  }
  if (isReference && hasContent) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['content'], message: `a ${item.type} item carries a ref, not inline content` });
  }
  if (!isReference && !hasContent) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['content'], message: `a ${item.type} item needs content` });
  }
  if (!isReference && item.ref !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['ref'], message: `a ${item.type} item carries inline content, not a ref; use type file_ref or url for references` });
  }
});
export type ContextItem = z.infer<typeof ContextItemSchema>;
