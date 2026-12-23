import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionProfile, ProviderRunSpec } from '@fluxgate/protocol';
import { OpenAIProvider } from '../src/openai.js';
import { collect, fakeApi } from './fakeApi.js';

let api: Awaited<ReturnType<typeof fakeApi>> | undefined;
afterEach(async () => {
  await api?.close();
  api = undefined;
});

const adapter = new OpenAIProvider((name) => (name === 'TEST_OPENAI_KEY' ? 'sk-test' : undefined));
const profile = (baseUrl: string): ConnectionProfile => ({
  profileId: 'openai-test',
  name: 'OpenAI test',
  providerId: 'openai',
  kind: 'official_api',
  model: 'gpt-test',
  apiKeyRef: 'TEST_OPENAI_KEY',
  baseUrl,
  params: {},
  enabled: true,
  warnings: [],
  environments: ['test']
});
const spec = (baseUrl: string, patch: Partial<ProviderRunSpec> = {}): ProviderRunSpec => ({
  runId: 'run_test',
  profile: profile(baseUrl),
  model: 'gpt-test',
  system: 'be brief',
  messages: [{ role: 'user', content: 'hello' }],
  tools: [],
  stream: true,
  timeoutMs: 5000,
  ...patch
});
const ctx = (signal = new AbortController().signal) => ({ signal, env: 'test' as const, log: () => {} });

const completed = (usage = { input_tokens: 12, output_tokens: 3 }) => ({
  event: 'response.completed',
  data: { type: 'response.completed', response: { model: 'gpt-test-2026', usage } }
});

describe('OpenAI adapter (Responses API fixtures)', () => {
  it('streams text, reports model and usage, and ends with exactly one done', async () => {
    api = await fakeApi(() => ({
      sse: [
        { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'Hel' } },
        { event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'lo' } },
        completed()
      ]
    }));
    const events = await collect(adapter.execute(spec(api.url), ctx()));
    expect(events.filter((e) => e.type === 'text_delta').map((e: any) => e.text).join('')).toBe('Hello');
    expect(events).toContainEqual({ type: 'model', model: 'gpt-test-2026' });
    expect(events).toContainEqual({ type: 'usage', usage: { inputTokens: 12, outputTokens: 3, providerReported: true } });
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: 'done', finalText: 'Hello', stopReason: 'end' });

    // the request the SDK sent
    const req = api.requests[0]!;
    expect(req.path).toBe('/responses');
    expect(req.headers.authorization).toBe('Bearer sk-test');
    expect(req.body).toMatchObject({ model: 'gpt-test', instructions: 'be brief', stream: true, input: [{ role: 'user', content: 'hello' }] });
  });

  it('turns function_call items into tool calls and replays tool rounds as call/output pairs', async () => {
    api = await fakeApi(() => ({
      sse: [
        {
          event: 'response.output_item.done',
          data: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' } }
        },
        {
          event: 'response.output_item.done',
          data: { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_2', name: 'broken', arguments: '{not json' } }
        },
        completed()
      ]
    }));
    const tool = {
      name: 'lookup',
      description: 'look up',
      inputSchema: { type: 'object' }
    } as any;
    const events = await collect(
      adapter.execute(
        spec(api.url, {
          tools: [tool],
          toolRounds: [
            {
              exchanges: [
                { call: { callId: 'call_0', name: 'lookup', arguments: { q: 'y' } }, result: { callId: 'call_0', status: 'ok', output: { a: 1 } } }
              ]
            }
          ]
        }),
        ctx()
      )
    );
    const calls = events.filter((e) => e.type === 'tool_call').map((e: any) => e.call);
    expect(calls[0]).toMatchObject({ callId: 'call_1', name: 'lookup', arguments: { q: 'x' } });
    expect(calls[1]).toMatchObject({ callId: 'call_2', name: 'broken', arguments: { _raw: '{not json' } });
    expect(events.at(-1)).toMatchObject({ type: 'done', stopReason: 'tool_calls' });

    const body = api.requests[0]!.body;
    expect(body.tools).toEqual([{ type: 'function', name: 'lookup', description: 'look up', parameters: { type: 'object' }, strict: false }]);
    expect(body.input.slice(1)).toEqual([
      { type: 'function_call', call_id: 'call_0', name: 'lookup', arguments: '{"q":"y"}' },
      { type: 'function_call_output', call_id: 'call_0', output: '{"a":1}' }
    ]);
  });

  it('sends a JSON schema when structured output is requested', async () => {
    api = await fakeApi(() => ({ sse: [completed()] }));
    await collect(adapter.execute(spec(api.url, { outputSchema: { type: 'object' }, maxOutputTokens: 64, temperature: 0.2 }), ctx()));
    expect(api.requests[0]!.body).toMatchObject({
      max_output_tokens: 64,
      temperature: 0.2,
      text: { format: { type: 'json_schema', name: 'output', schema: { type: 'object' } } }
    });
  });

  it('maps a failed response event to a closed provider error', async () => {
    api = await fakeApi(() => ({ sse: [{ event: 'response.failed', data: { type: 'response.failed', response: { error: { message: 'boom' } } } }] }));
    const events = await collect(adapter.execute(spec(api.url), ctx()));
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'provider.error', retryable: false });
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });

  it.each([
    [401, { error: { message: 'bad key' } }, 'provider.not_logged_in', false],
    [429, { error: { message: 'slow down' } }, 'provider.rate_limited', true],
    [429, { error: { message: 'no quota', code: 'insufficient_quota', type: 'insufficient_quota' } }, 'provider.quota_exhausted', false],
    [503, { error: { message: 'down' } }, 'provider.unavailable', true]
  ])('maps HTTP %i to its closed error code', async (status, json, code, retryable) => {
    api = await fakeApi(() => ({ status, json, headers: { 'retry-after': '0' } }));
    const quick = new OpenAIProvider((n) => (n === 'TEST_OPENAI_KEY' ? 'sk-test' : undefined));
    const events = await collect(quick.execute(spec(api.url), ctx()));
    expect(events).toEqual([expect.objectContaining({ type: 'error', code, retryable })]);
  }, 30_000);

  it('reports a missing API key without calling the API', async () => {
    api = await fakeApi(() => ({ sse: [] }));
    const keyless = new OpenAIProvider(() => undefined);
    const events = await collect(keyless.execute(spec(api.url), ctx()));
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'provider.not_logged_in' })]);
    expect(api.requests).toHaveLength(0);
  });

  it('stops without a terminal event when the run is aborted mid-stream', async () => {
    const controller = new AbortController();
    api = await fakeApi(() => ({
      sse: [{ event: 'response.output_text.delta', data: { type: 'response.output_text.delta', delta: 'partial' } }],
      hangUpAfter: 1
    }));
    const events: any[] = [];
    for await (const e of adapter.execute(spec(api.url), ctx(controller.signal))) {
      events.push(e);
      controller.abort();
    }
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });
});
