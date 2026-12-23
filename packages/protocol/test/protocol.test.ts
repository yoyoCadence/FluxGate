import { describe, expect, it } from 'vitest';
import {
  AppManifestSchema,
  CapabilitySetSchema,
  ContextItemSchema,
  RunEventSchema,
  TaskContractSchema,
  ToolDefinitionSchema,
  capabilitySatisfied,
  emptyCapabilities,
  taskVersionCompatible,
  toolNeedsApproval,
  validateJson,
  checkSchemaCompiles
} from '../src/index.js';

describe('protocol schemas', () => {
  it('parses a minimal task contract with sane defaults', () => {
    const t = TaskContractSchema.parse({
      taskId: 'my.task',
      title: 'My task',
      inputSchema: { type: 'object' }
    });
    expect(t.version).toBe('1.0.0');
    expect(t.outputMode).toBe('text');
    expect(t.routing.allowFallback).toBe(false); // never silently fallback by default
    expect(t.approval.mode).toBe('tools_with_side_effects');
    expect(t.maxSteps).toBeGreaterThan(0);
  });

  it('rejects invalid task ids and versions', () => {
    expect(() => TaskContractSchema.parse({ taskId: 'Bad Id!', title: 'x', inputSchema: {} })).toThrow();
    expect(() => TaskContractSchema.parse({ taskId: 'ok.task', version: 'v1', title: 'x', inputSchema: {} })).toThrow();
  });

  it('checks task version compatibility by major', () => {
    expect(taskVersionCompatible(undefined, '1.2.3')).toBe(true);
    expect(taskVersionCompatible('1.0.0', '1.9.9')).toBe(true);
    expect(taskVersionCompatible('2.0.0', '1.9.9')).toBe(false);
  });

  it('parses manifests and rejects bad app ids', () => {
    const m = AppManifestSchema.parse({ appId: 'my-app', name: 'My App' });
    expect(m.quotas.maxConcurrentRuns).toBe(2);
    expect(() => AppManifestSchema.parse({ appId: 'Bad App', name: 'x' })).toThrow();
  });

  it('resolves tool approval policy', () => {
    const base = ToolDefinitionSchema.parse({
      name: 'tool_a',
      description: 'd',
      inputSchema: {},
      execution: { location: 'gateway' }
    });
    expect(toolNeedsApproval(base)).toBe(false); // if_side_effects + no side effects
    expect(toolNeedsApproval({ ...base, sideEffects: true })).toBe(true);
    expect(toolNeedsApproval({ ...base, requiresApproval: true })).toBe(true);
    expect(toolNeedsApproval({ ...base, sideEffects: true, requiresApproval: false })).toBe(false);
  });

  it('context items refuse unknown types and carry redaction defaults', () => {
    const c = ContextItemSchema.parse({ type: 'text', content: 'hello' });
    expect(c.redaction.redactSecrets).toBe(true);
    expect(c.persist).toBe(false);
    expect(() => ContextItemSchema.parse({ type: 'binary', content: 'x' })).toThrow();
  });

  it('context items carry exactly one of content / ref, matching their type (FG-016)', () => {
    expect(ContextItemSchema.safeParse({ type: 'text', content: 'hi' }).success).toBe(true);
    expect(ContextItemSchema.safeParse({ type: 'json', content: null }).success).toBe(true);
    expect(ContextItemSchema.safeParse({ type: 'file_ref', ref: 'artifact_1' }).success).toBe(true);
    expect(ContextItemSchema.safeParse({ type: 'url', ref: 'https://example.com/a' }).success).toBe(true);
    const bad: [unknown, string][] = [
      [{ type: 'text' }, 'content'],                                   // nothing at all
      [{ type: 'message_history' }, 'content'],
      [{ type: 'text', ref: 'x' }, 'content'],                         // ref on an inline type
      [{ type: 'text', content: 'a', ref: 'x' }, 'ref'],               // both
      [{ type: 'file_ref' }, 'ref'],
      [{ type: 'url', ref: '' }, 'ref'],
      [{ type: 'url', ref: 'https://example.com', content: 'x' }, 'content']
    ];
    for (const [item, path] of bad) {
      const r = ContextItemSchema.safeParse(item);
      expect(r.success, JSON.stringify(item)).toBe(false);
      if (!r.success) expect(r.error.issues.map((i) => i.path.join('.'))).toContain(path);
    }
  });

  it('validates run events strictly (gapless seq starts at 1)', () => {
    const ok = RunEventSchema.parse({
      protocolVersion: 'fluxgate/1.0',
      eventId: 'evt_1',
      runId: 'run_1',
      seq: 1,
      ts: new Date().toISOString(),
      type: 'run.accepted',
      payload: {}
    });
    expect(ok.trace).toEqual({});
    expect(() => RunEventSchema.parse({ ...ok, seq: 0 })).toThrow();
    expect(() => RunEventSchema.parse({ ...ok, type: 'nonsense' })).toThrow();
  });
});

describe('capability negotiation', () => {
  it('round-trips capability sets and checks satisfaction', () => {
    const caps = CapabilitySetSchema.parse(emptyCapabilities({ text: true, streaming: true, structuredOutput: 'emulated' }));
    expect(capabilitySatisfied(caps as never, ['text', 'streaming'])).toBe(true);
    expect(capabilitySatisfied(caps as never, ['structuredOutput'])).toBe(true); // emulated counts
    expect(capabilitySatisfied(caps as never, ['tools'])).toBe(false);
  });
});

describe('JSON Schema validation (draft-07 + 2020-12)', () => {
  it('validates against draft-07 by default', () => {
    const schema = { type: 'object', required: ['a'], properties: { a: { type: 'string', format: 'date-time' } } };
    expect(validateJson(schema, { a: new Date().toISOString() }).ok).toBe(true);
    const bad = validateJson(schema, { a: 5 });
    expect(bad.ok).toBe(false);
    expect(bad.errors!.length).toBeGreaterThan(0);
  });

  it('supports 2020-12 schemas', () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'array',
      prefixItems: [{ type: 'number' }, { type: 'string' }]
    };
    expect(validateJson(schema, [1, 'x']).ok).toBe(true);
    expect(validateJson(schema, ['x', 1]).ok).toBe(false);
  });

  it('reports uncompilable schemas instead of throwing', () => {
    expect(checkSchemaCompiles({ type: 'object' })).toBeNull();
    expect(checkSchemaCompiles({ type: 'object', properties: { x: { pattern: '[' } } })).toBeTruthy();
  });
});
