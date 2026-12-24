import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionProfile, ProviderRunSpec } from '@fluxgate/protocol';
import { AnthropicProvider } from '../src/anthropic.js';
import { collect, fakeApi } from './fakeApi.js';

let api: Awaited<ReturnType<typeof fakeApi>> | undefined;
afterEach(async () => {
  await api?.close();
  api = undefined;
});

const adapter = new AnthropicProvider((name) => (name === 'TEST_ANTHROPIC_KEY' ? 'ak-test' : undefined));
const profile = (baseUrl: string): ConnectionProfile => ({
  profileId: 'anthropic-test',
  name: 'Anthropic test',
  providerId: 'anthropic',
  kind: 'official_api',
  model: 'claude-test',
  apiKeyRef: 'TEST_ANTHROPIC_KEY',
  baseUrl,
  params: {},
  enabled: true,
  warnings: [],
  environments: ['test']
});
const spec = (baseUrl: string, patch: Partial<ProviderRunSpec> = {}): ProviderRunSpec => ({
  runId: 'run_test',
  profile: profile(baseUrl),
  model: 'claude-test',
  system: 'be brief',
  messages: [
    { role: 'system', content: 'ignored here, sent as top-level system' },
    { role: 'user', content: 'hello' }
  ],
  tools: [],
  stream: true,
  timeoutMs: 5000,
  ...patch
});
const ctx = (signal = new AbortController().signal) => ({ signal, env: 'test' as const, log: () => {} });

/** A Messages API stream: message_start → blocks → message_delta(stop_reason) → message_stop. */
function stream(blocks: Array<{ type: 'text'; text: string[] } | { type: 'tool_use'; id: string; name: string; json: string[] }>, stopReason: string) {
  const ev = (event: string, data: Record<string, unknown>) => ({ event, data: { type: event, ...data } });
  const out = [ev('message_start', { message: { id: 'msg_1', model: 'claude-test-2026', usage: { input_tokens: 21, output_tokens: 1 } } })];
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      out.push(ev('content_block_start', { index, content_block: { type: 'text', text: '' } }));
      for (const t of b.text) out.push(ev('content_block_delta', { index, delta: { type: 'text_delta', text: t } }));
    } else {
      out.push(ev('content_block_start', { index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } }));
      for (const j of b.json) out.push(ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: j } }));
    }
    out.push(ev('content_block_stop', { index }));
  });
  out.push(ev('message_delta', { delta: { stop_reason: stopReason }, usage: { output_tokens: 9 } }));
  out.push(ev('message_stop', {}));
  return out;
}

describe('Anthropic adapter (Messages API fixtures)', () => {
  it('streams text, reports model and usage, and ends with exactly one done', async () => {
    api = await fakeApi(() => ({ sse: stream([{ type: 'text', text: ['Hel', 'lo'] }], 'end_turn') }));
    const events = await collect(adapter.execute(spec(api.url), ctx()));
    expect(events.filter((e) => e.type === 'text_delta').map((e: any) => e.text).join('')).toBe('Hello');
    expect(events).toContainEqual({ type: 'model', model: 'claude-test-2026' });
    expect(events).toContainEqual({ type: 'usage', usage: { inputTokens: 21, outputTokens: 9, providerReported: true } });
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: 'done', finalText: 'Hello', stopReason: 'end' });

    const req = api.requests[0]!;
    expect(req.path).toBe('/v1/messages');
    expect(req.headers['x-api-key']).toBe('ak-test');
    expect(req.body).toMatchObject({ model: 'claude-test', system: 'be brief', stream: true, messages: [{ role: 'user', content: 'hello' }] });
  });

  it('assembles tool calls from streamed JSON fragments and replays tool rounds', async () => {
    api = await fakeApi(() => ({
      sse: stream(
        [
          { type: 'text', text: ['Looking it up'] },
          { type: 'tool_use', id: 'toolu_1', name: 'lookup', json: ['{"q":', '"x"}'] }
        ],
        'tool_use'
      )
    }));
    const events = await collect(
      adapter.execute(
        spec(api.url, {
          tools: [{ name: 'lookup', description: 'look up', inputSchema: { type: 'object' } } as any],
          toolRounds: [
            {
              assistantText: 'first',
              exchanges: [
                { call: { callId: 'toolu_0', name: 'lookup', arguments: { q: 'y' } }, result: { callId: 'toolu_0', status: 'error', error: 'nope' } }
              ]
            }
          ]
        }),
        ctx()
      )
    );
    const calls = events.filter((e) => e.type === 'tool_call').map((e: any) => e.call);
    expect(calls).toEqual([{ callId: 'toolu_1', providerCallId: 'toolu_1', name: 'lookup', arguments: { q: 'x' } }]);
    expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'tool_calls', finalText: 'Looking it up' });

    const body = api.requests[0]!.body;
    expect(body.tools).toEqual([{ name: 'lookup', description: 'look up', input_schema: { type: 'object' } }]);
    expect(body.messages.slice(1)).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'first' }, { type: 'tool_use', id: 'toolu_0', name: 'lookup', input: { q: 'y' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_0', content: '{"error":"nope","status":"error"}', is_error: true }] }
    ]);
  });

  it('reports max_tokens as its own stop reason', async () => {
    api = await fakeApi(() => ({ sse: stream([{ type: 'text', text: ['cut o'] }], 'max_tokens') }));
    const events = await collect(adapter.execute(spec(api.url), ctx()));
    expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'max_tokens' });
  });

  it.each([
    [401, { type: 'error', error: { type: 'authentication_error', message: 'bad key' } }, 'provider.not_logged_in', false],
    [429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, 'provider.rate_limited', true],
    [529, { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }, 'provider.unavailable', true],
    [400, { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } }, 'provider.error', false]
  ])('maps HTTP %i to its closed error code', async (status, json, code, retryable) => {
    api = await fakeApi(() => ({ status, json, headers: { 'retry-after': '0' } }));
    const events = await collect(adapter.execute(spec(api.url), ctx()));
    expect(events).toEqual([expect.objectContaining({ type: 'error', code, retryable })]);
  }, 30_000);

  it('reports a missing API key without calling the API', async () => {
    api = await fakeApi(() => ({ sse: [] }));
    const keyless = new AnthropicProvider(() => undefined);
    const events = await collect(keyless.execute(spec(api.url), ctx()));
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'provider.not_logged_in' })]);
    expect(api.requests).toHaveLength(0);
  });
});
