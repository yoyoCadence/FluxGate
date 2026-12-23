import {
  FluxGateError,
  validateJson,
  type ContextItem,
  type ProviderMessage,
  type SessionRecord,
  type TaskContract
} from '@fluxgate/protocol';
import { redactText } from './redact.js';
import { nowIso } from './ids.js';

export interface BuiltPrompt {
  system?: string;
  messages: ProviderMessage[];
  /** Items excluded and why — surfaced in run diagnostics/audit. */
  notes: string[];
}

/**
 * Context Protocol enforcement (spec 四). Context is assembled item by item
 * with sensitivity, provider allow-list, expiry, truncation and redaction
 * rules applied. Secret-sensitivity items never reach a provider.
 */
export function buildPrompt(opts: {
  task: TaskContract;
  input: unknown;
  context: ContextItem[];
  session?: SessionRecord | null;
  providerId: string;
  structuredInstruction?: string;
}): BuiltPrompt {
  const { task, input, context } = opts;
  const notes: string[] = [];
  const blocks: string[] = [];

  for (const [i, item] of context.entries()) {
    const label = item.id ?? `context[${i}]`;
    if (item.sensitivity === 'secret') {
      throw new FluxGateError('context.validation_failed', `${label}: secret-sensitivity context must not be sent to providers; pass a ref and resolve it in a tool instead`);
    }
    if (item.expiresAt && item.expiresAt < nowIso()) {
      notes.push(`${label}: expired, skipped`);
      continue;
    }
    if (item.providerAllowlist && !item.providerAllowlist.includes(opts.providerId)) {
      notes.push(`${label}: not allowed for provider '${opts.providerId}', skipped`);
      continue;
    }
    if (item.type === 'file_ref' || item.type === 'url') {
      notes.push(`${label}: reference passed as citation only (gateway never auto-fetches)`);
      blocks.push(`[reference:${item.type}] ${item.ref ?? ''}`);
      continue;
    }
    if (task.contextSchema && item.type === 'json') {
      const check = validateJson(task.contextSchema, item.content);
      if (!check.ok) {
        throw new FluxGateError('context.validation_failed', `${label}: ${check.errors?.join('; ')}`);
      }
    }
    const serialized =
      item.type === 'json' || typeof item.content !== 'string'
        ? JSON.stringify(item.content, null, 0)
        : item.content;
    // the schema requires content for inline types; an item built without it must not crash the run
    if (typeof serialized !== 'string') {
      throw new FluxGateError('context.validation_failed', `${label}: a ${item.type} item needs content`);
    }
    let text = serialized;
    if (item.redaction.redactSecrets) text = redactText(text, item.redaction.patterns);
    const { maxChars, strategy } = item.truncation;
    if (text.length > maxChars) {
      if (strategy === 'reject') {
        throw new FluxGateError('context.validation_failed', `${label}: exceeds ${maxChars} chars (strategy=reject)`);
      }
      text = strategy === 'head' ? text.slice(0, maxChars) : text.slice(-maxChars);
      notes.push(`${label}: truncated to ${maxChars} chars (${strategy})`);
    }
    blocks.push(`[context:${item.type} source=${item.source}]\n${text}`);
  }

  const systemParts: string[] = [];
  if (task.systemPrompt) systemParts.push(task.systemPrompt);
  if (opts.structuredInstruction) systemParts.push(opts.structuredInstruction);
  if (blocks.length > 0) systemParts.push(`## Context\n${blocks.join('\n\n')}`);

  const messages: ProviderMessage[] = [];
  if (opts.session) {
    for (const m of opts.session.history.slice(-40)) {
      messages.push({ role: m.role, content: m.content });
    }
  }
  messages.push({ role: 'user', content: renderUserPrompt(task, input) });

  return {
    system: systemParts.length ? systemParts.join('\n\n') : undefined,
    messages,
    notes
  };
}

export function renderUserPrompt(task: TaskContract, input: unknown): string {
  if (task.promptTemplate) {
    return task.promptTemplate.replace(/\{\{\s*([a-zA-Z0-9_.[\]]+)\s*\}\}/g, (_, path: string) => {
      const v = lookup({ input }, path);
      return v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
    });
  }
  if (input && typeof input === 'object' && typeof (input as Record<string, unknown>).message === 'string') {
    return (input as Record<string, string>).message;
  }
  return typeof input === 'string' ? input : JSON.stringify(input);
}

function lookup(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.replace(/\[(\d+)\]/g, '.$1').split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
