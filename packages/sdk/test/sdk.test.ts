import { describe, expect, it, vi } from 'vitest';
import { FluxGateApiError, FluxGateClient } from '../src/index.js';

type Call = { url: string; init?: RequestInit };

/** A fetch that answers from a list of [status, body] and records what was asked. */
function fakeFetch(...answers: Array<[number, unknown]>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const [status, body] = answers.shift() ?? [200, {}];
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return new Response(text, { status, headers: { 'content-type': typeof body === 'string' ? 'text/html' : 'application/json' } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

/** A WebSocket stand-in: the test drives it with open(), emit() and drop(). */
class FakeSocket {
  static all: FakeSocket[] = [];
  sent: unknown[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((msg: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeSocket.all.push(this); }
  send(data: string) { if (this.closed) throw new Error('InvalidStateError'); this.sent.push(JSON.parse(data)); }
  close() { if (!this.closed) { this.closed = true; this.onclose?.(); } }
  open() { this.onopen?.(); }
  emit(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  drop() { this.closed = true; this.onclose?.(); }
}

const event = (seq: number, type: string, payload: unknown = {}) => ({ op: 'event', event: { seq, type, payload, runId: 'run_1', at: '' } });

function client(fetchImpl: typeof fetch) {
  FakeSocket.all = [];
  return new FluxGateClient({ baseUrl: 'https://relay.example/g/home/', credential: 'fgk_x', fetchImpl, webSocketImpl: FakeSocket as unknown as typeof WebSocket });
}

describe('requests', () => {
  it('sends the bearer, trims the base URL and maps the gateway error shape', async () => {
    const f = fakeFetch([200, { tasks: [] }], [429, { error: { code: 'quota.exceeded', message: 'slow down', retryable: true, providerId: 'openai' } }]);
    const c = client(f.impl);
    await c.listTasks();
    expect(f.calls[0]!.url).toBe('https://relay.example/g/home/v1/tasks');
    expect((f.calls[0]!.init!.headers as Record<string, string>).authorization).toBe('Bearer fgk_x');
    const err = await c.getRun('run_9').catch((e) => e);
    expect(err).toBeInstanceOf(FluxGateApiError);
    expect([err.code, err.message, err.retryable, err.status, err.providerId]).toEqual(['quota.exceeded', 'slow down', true, 429, 'openai']);
  });

  it('turns a non-JSON error page into an API error, for requests, token exchange and pairing alike', async () => {
    const page = '<html>502 Bad Gateway</html>';
    const f = fakeFetch([502, page], [502, page], [502, page]);
    const c = client(f.impl);
    const viaRequest = await c.meta().catch((e) => e);
    expect([viaRequest.code, viaRequest.status]).toEqual(['internal.error', 502]);
    const viaToken = await c.exchangeToken().catch((e) => e);
    expect(viaToken).toBeInstanceOf(FluxGateApiError);
    expect([viaToken.code, viaToken.status]).toEqual(['auth.invalid_credential', 502]);
    const viaPair = await FluxGateClient.pair('https://gw.example/', '123456', 'phone', f.impl).catch((e) => e);
    expect(viaPair).toBeInstanceOf(FluxGateApiError);
    expect(viaPair.status).toBe(502);
  });

  it('exchangeToken switches the client to the short token', async () => {
    const f = fakeFetch([200, { token: 'fgt_short', expiresAt: '2030-01-01T00:00:00Z' }], [200, { runs: [] }]);
    const c = client(f.impl);
    expect(await c.exchangeToken(60)).toEqual({ token: 'fgt_short', expiresAt: '2030-01-01T00:00:00Z' });
    expect(JSON.parse(String(f.calls[0]!.init!.body))).toEqual({ credential: 'fgk_x', ttlSeconds: 60 });
    await c.listRuns(5);
    expect(f.calls[1]!.url).toBe('https://relay.example/g/home/v1/runs?limit=5');
    expect((f.calls[1]!.init!.headers as Record<string, string>).authorization).toBe('Bearer fgt_short');
  });

  it('allEvents follows pages until the server has no more', async () => {
    const f = fakeFetch(
      [200, { events: [{ seq: 1 }, { seq: 2 }], lastSeq: 3, status: 'running', nextAfterSeq: 2, hasMore: true }],
      [200, { events: [{ seq: 3 }], lastSeq: 3, status: 'running', hasMore: false }]
    );
    const all = await client(f.impl).allEvents('run_1');
    expect(all.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(f.calls.map((c) => c.url.split('?')[1])).toEqual(['afterSeq=0', 'afterSeq=2']);
  });

  it('needs a credential or a token', () => {
    expect(() => new FluxGateClient({ baseUrl: 'http://x' })).toThrow(/credential or token/);
  });
});

describe('followRun', () => {
  it('streams to completion, skips repeated events and answers client tools', async () => {
    const c = client(fakeFetch().impl);
    const seen: number[] = [];
    const done = c.followRun('run_1', { onEvent: (e) => seen.push(e.seq), toolHandlers: { add: (a) => (a as { x: number }).x + 1 } });
    const ws = FakeSocket.all[0]!;
    expect(ws.url).toBe('wss://relay.example/g/home/v1/ws?token=fgk_x');
    ws.open();
    expect(ws.sent[0]).toEqual({ op: 'subscribe', runId: 'run_1', afterSeq: 0 });
    ws.emit(event(1, 'run.started'));
    ws.emit(event(1, 'run.started'));
    ws.emit(event(2, 'tool.requested', { call: { callId: 'c1', name: 'add', arguments: { x: 41 } } }));
    await vi.waitFor(() => expect(ws.sent).toHaveLength(2));
    expect(ws.sent[1]).toEqual({ op: 'tool_result', runId: 'run_1', result: { callId: 'c1', status: 'ok', output: 42 } });
    ws.emit(event(3, 'run.completed', { output: 'hi', outputMode: 'text', providerId: 'mock', profileId: 'p' }));
    const result = await done;
    expect([result.output, result.providerId, result.events.length]).toEqual(['hi', 'mock', 3]);
    expect(seen).toEqual([1, 2, 3]);
    expect(ws.closed).toBe(true);
  });

  it('rejects with the run error, and with a subscription error', async () => {
    const c = client(fakeFetch().impl);
    const failed = c.followRun('run_1');
    FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.emit(event(1, 'run.failed', { error: { code: 'provider.timeout', message: 'too slow', retryable: true } }));
    const err = await failed.catch((e) => e);
    expect([err.code, err.retryable, err.runId]).toEqual(['provider.timeout', true, 'run_1']);

    const missing = c.followRun('run_2');
    FakeSocket.all[1]!.open();
    FakeSocket.all[1]!.emit({ op: 'error', error: { code: 'run.not_found', message: 'no such run' } });
    expect((await missing.catch((e) => e)).code).toBe('run.not_found');
  });

  it('an already aborted signal cancels at once and opens no socket', async () => {
    const f = fakeFetch([200, { run: {} }]);
    const c = client(f.impl);
    const err = await c.followRun('run_1', { signal: AbortSignal.abort() }).catch((e) => e);
    expect(err.code).toBe('run.cancelled');
    expect(FakeSocket.all).toHaveLength(0);
    await vi.waitFor(() => expect(f.calls.map((x) => x.url)).toEqual(['https://relay.example/g/home/v1/runs/run_1/cancel']));
  });

  it('aborting after the run has finished sends no cancel', async () => {
    const f = fakeFetch();
    const c = client(f.impl);
    const ctl = new AbortController();
    const done = c.followRun('run_1', { signal: ctl.signal });
    FakeSocket.all[0]!.open();
    FakeSocket.all[0]!.emit(event(1, 'run.completed', { output: 1 }));
    await done;
    ctl.abort();
    await new Promise((r) => setTimeout(r, 10));
    expect(f.calls).toHaveLength(0);
  });

  it('a tool answer for a socket that closed meanwhile does not throw', async () => {
    const c = client(fakeFetch().impl);
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    let release!: () => void;
    const done = c.followRun('run_1', { toolHandlers: { slow: () => new Promise<void>((r) => { release = r; }) } });
    const ws = FakeSocket.all[0]!;
    ws.open();
    ws.emit(event(1, 'tool.requested', { call: { callId: 'c1', name: 'slow', arguments: {} } }));
    ws.closed = true;          // the connection went away while the tool ran
    release();
    await new Promise((r) => setTimeout(r, 20));
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
    // finish the run so nothing keeps waiting
    ws.closed = false;
    ws.emit(event(2, 'run.completed', { output: null }));
    await done;
  });

  it('after a dropped connection it replays missed events over REST and resubscribes from there', async () => {
    vi.useFakeTimers();
    try {
      const f = fakeFetch([200, { events: [{ seq: 2, type: 'run.progress', payload: {} }], lastSeq: 2, status: 'running', hasMore: false }]);
      const c = client(f.impl);
      const done = c.followRun('run_1');
      FakeSocket.all[0]!.open();
      FakeSocket.all[0]!.emit(event(1, 'run.started'));
      FakeSocket.all[0]!.drop();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.calls[0]!.url).toContain('/v1/runs/run_1/events?afterSeq=1');
      const second = FakeSocket.all[1]!;
      second.open();
      expect(second.sent[0]).toEqual({ op: 'subscribe', runId: 'run_1', afterSeq: 2 });
      second.emit(event(3, 'run.completed', { output: 'ok' }));
      expect((await done).events.map((e) => e.seq)).toEqual([1, 2, 3]);
    } finally {
      vi.useRealTimers();
    }
  });
});
