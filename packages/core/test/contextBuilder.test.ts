import { describe, expect, it } from 'vitest';
import { FluxGateError, type ContextItem, type TaskContract } from '@fluxgate/protocol';
import { buildPrompt } from '../src/contextBuilder.js';

const task = { taskId: 't', version: '1.0.0', protocolVersion: 'fluxgate/1.0', outputMode: 'text' } as unknown as TaskContract;
const item = (extra: Partial<ContextItem>): ContextItem => ({
  type: 'text', source: 'app', sensitivity: 'internal', persist: false,
  contains: { userData: false, projectData: false, secrets: false },
  redaction: { redactSecrets: true, patterns: [] },
  truncation: { maxChars: 32_000, strategy: 'tail' },
  ...extra
} as ContextItem);

describe('buildPrompt (FG-016)', () => {
  it('rejects an inline item without content as a context error instead of crashing', () => {
    for (const type of ['text', 'message_history'] as const) {
      let caught: unknown;
      try {
        buildPrompt({ task, input: 'hi', context: [item({ type, id: 'c1' })], providerId: 'mock' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(FluxGateError);
      expect((caught as FluxGateError).code).toBe('context.validation_failed');
      expect((caught as FluxGateError).message).toContain('c1');
    }
  });

  it('still renders text, json and references', () => {
    const built = buildPrompt({
      task, input: 'hi', providerId: 'mock',
      context: [item({ content: 'plain' }), item({ type: 'json', content: { a: 1 } }), item({ type: 'url', ref: 'https://example.com/doc' })]
    });
    expect(built.system).toContain('plain');
    expect(built.system).toContain('{"a":1}');
    expect(built.system).toContain('[reference:url] https://example.com/doc');
  });
});
