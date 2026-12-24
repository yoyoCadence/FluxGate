import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer } from '../src/testkit.js';
import { FluxGateClient, FluxGateApiError } from '../../sdk/src/index.js';
import type { RunEvent } from '@fluxgate/protocol';
import { WebSocket } from 'ws';

let server: Awaited<ReturnType<typeof startTestServer>>;
let credential: string;

async function adminApi<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`${server.baseUrl}/admin/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-admin-token': server.adminToken },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = (await res.json()) as any;
  if (!res.ok) throw new Error(`admin ${path}: ${JSON.stringify(data)}`);
  return data as T;
}

beforeAll(async () => {
  server = await startTestServer();
  // register a sample A app + credential via the admin API (spec 完成標準 4/5)
  await adminApi('/apps', 'POST', {
    appId: 'sample-a',
    name: 'Sample A',
    origins: ['http://localhost:5173'],
    allowedTasks: ['chat.basic', 'demo.summarize', 'demo.tools'],
    registeredTools: [
      {
        name: 'get_local_time',
        version: '1.0.0',
        description: 'client time',
        inputSchema: { type: 'object', additionalProperties: false },
        outputSchema: { type: 'object', required: ['iso'], properties: { iso: { type: 'string' } } },
        execution: { location: 'app_client' },
        sideEffects: false,
        requiredScopes: [],
        requiresApproval: false,
        idempotent: true,
        timeoutMs: 10000,
        retry: { maxAttempts: 1, backoffMs: 100 },
        parallelizable: true,
        audit: { logInput: true, logOutput: false }
      }
    ],
    scopes: ['notes:write', 'approvals:resolve'],
    quotas: { maxConcurrentRuns: 4, maxRequestsPerMinute: 600 },
    pairing: { allowDevicePairing: true, deviceCredentialTtlDays: 30 },
    environments: ['test']
  });
  const issued = await adminApi<{ token: string }>('/credentials', 'POST', { appId: 'sample-a', name: 'e2e' });
  credential = issued.token;
}, 30_000);

afterAll(async () => {
  await server.close();
});

describe('end-to-end sample A app (Direct Local Mode)', () => {
  it('streams a chat run over WS and returns the final output', async () => {
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential });
    const deltas: string[] = [];
    const events: RunEvent[] = [];
    const result = await client.run(
      { taskId: 'chat.basic', input: { message: 'hello e2e' } },
      {
        onEvent: (e) => {
          events.push(e);
          if (e.type === 'message.delta') deltas.push(String((e.payload as { text: string }).text));
        }
      }
    );
    expect(result.output).toBe('echo: hello e2e');
    expect(deltas.join('')).toBe('echo: hello e2e');
    expect(result.profileId).toBe('mock-default'); // API/subscription profiles unavailable in test env
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
  }, 15_000);

  it('exchanges a short-lived token and uses it', async () => {
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential });
    const { token } = await client.exchangeToken(120);
    expect(token.startsWith('fgt_')).toBe(true);
    const tokenClient = new FluxGateClient({ baseUrl: server.baseUrl, token });
    const meta = await tokenClient.meta();
    expect(meta.protocolVersion).toBe('fluxgate/1.0');
  });

  it('runs structured output and gets validated JSON', async () => {
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential });
    const result = await client.run({
      taskId: 'demo.summarize',
      input: { text: 'MOCK:JSON:{"title":"t","bullets":["a","b"],"sentiment":"neutral"}' }
    });
    expect(result.output).toEqual({ title: 't', bullets: ['a', 'b'], sentiment: 'neutral' });
    expect(result.outputMode).toBe('json');
  }, 15_000);

  it('serves a client tool via SDK toolHandlers', async () => {
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential });
    const result = await client.run(
      { taskId: 'demo.tools', input: { message: 'MOCK:TOOL:get_local_time:{}' } },
      { toolHandlers: { get_local_time: () => ({ iso: new Date().toISOString() }) } }
    );
    expect(String(result.output)).toContain('get_local_time=ok');
  }, 15_000);

  it('cancels a run via REST', async () => {
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential });
    const { run } = await client.createRun({ taskId: 'chat.basic', input: { message: 'MOCK:SLEEP:8000:late' } });
    await new Promise((r) => setTimeout(r, 150));
    await client.cancelRun(run.runId, 'e2e cancel');
    await expect(client.followRun(run.runId)).rejects.toMatchObject({ code: 'run.cancelled' });
  }, 15_000);

  it('replays events after the fact (crash/reconnect recovery path)', async () => {
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential });
    const result = await client.run({ taskId: 'chat.basic', input: { message: 'replay' } });
    const replay = await client.events(result.runId, 0);
    expect(replay.events.length).toBe(result.events.length);
    const tail = await client.events(result.runId, 2);
    expect(tail.events[0]!.seq).toBe(3);
    // followRun on a finished run resolves purely from replay
    const again = await client.followRun(result.runId);
    expect(again.output).toBe('echo: replay');
  }, 15_000);

  it('keeps the full error contract in the SDK on every path (run.failed, subscription, HTTP)', async () => {
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential });

    // run.failed event over WS
    const err = await client.run({ taskId: 'chat.basic', input: { message: 'MOCK:ERROR:provider.quota_exhausted:false' } }).catch((e) => e);
    expect(err).toBeInstanceOf(FluxGateApiError);
    expect(err.code).toBe('provider.quota_exhausted');
    expect(err.providerId).toBe('mock');
    expect(err.runId).toMatch(/^run_/);
    // ...and the same failure read back over REST carries the same fields
    const { run } = await client.getRun(err.runId);
    expect(run.error).toMatchObject({ code: err.code, message: err.message, retryable: err.retryable, providerId: err.providerId });

    // subscription error
    const sub = await client.followRun('run_does_not_exist').catch((e) => e);
    expect(sub).toBeInstanceOf(FluxGateApiError);
    expect(sub.code).toBe('run.not_found');
    expect(sub.runId).toBe('run_does_not_exist');

    // HTTP error keeps status and details
    const http = await client.getRun('run_does_not_exist').catch((e) => e);
    expect(http).toBeInstanceOf(FluxGateApiError);
    expect(http.code).toBe('run.not_found');
    expect(http.status).toBe(404);
  }, 15_000);
  it('replays more than one page of events without gaps (REST, SDK and live subscribe)', async () => {
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential });
    const result = await client.run({ taskId: 'chat.basic', input: { message: 'long' } });
    // stretch the run's log past two store pages
    for (let i = 0; i < 2100; i++) server.gw.bus.emit(result.runId, 'message.delta', { text: '.' });
    const lastSeq = (await client.events(result.runId, 0, 1)).lastSeq;
    expect(lastSeq).toBeGreaterThan(2100);
    const contiguous = (events: RunEvent[], from: number) => events.every((e, i) => e.seq === from + i);

    // REST: pages report hasMore until the high-water mark
    const first = await client.events(result.runId, 0);
    expect(first.events).toHaveLength(1000);
    expect(first.hasMore).toBe(true);
    expect(first.nextAfterSeq).toBe(1000);
    const all = await client.allEvents(result.runId, 0);
    expect(all).toHaveLength(lastSeq);
    expect(contiguous(all, 1)).toBe(true);
    const tail = await client.events(result.runId, lastSeq - 5);
    expect(tail.events).toHaveLength(5);
    expect(tail.hasMore).toBe(false);

    // bad cursors are rejected instead of silently replaying from an odd place
    for (const q of ['afterSeq=-1', 'afterSeq=abc', 'limit=0', 'limit=5000']) {
      const res = await fetch(`${server.baseUrl}/v1/runs/${result.runId}/events?${q}`, { headers: { authorization: `Bearer ${credential}` } });
      expect(res.status).toBe(400);
    }

    // live subscribe: the whole backlog, then the next live event with no jump in seq
    const seen: RunEvent[] = [];
    const unsub = server.gw.bus.subscribe(result.runId, (e) => seen.push(e), 0);
    expect(seen).toHaveLength(lastSeq);
    server.gw.bus.emit(result.runId, 'message.delta', { text: 'live' });
    unsub();
    expect(seen).toHaveLength(lastSeq + 1);
    expect(contiguous(seen, 1)).toBe(true);
  }, 30_000);

  it('honours Idempotency-Key headers', async () => {
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential });
    const a = await client.createRun({ taskId: 'chat.basic', input: { message: 'idem' }, idempotencyKey: 'e2e-key' });
    const b = await client.createRun({ taskId: 'chat.basic', input: { message: 'idem' }, idempotencyKey: 'e2e-key' });
    expect(b.run.runId).toBe(a.run.runId);
    expect(b.deduped).toBe(true);
  });

  it('rejects bad origins (CSRF/origin validation)', async () => {
    const res = await fetch(`${server.baseUrl}/v1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}`, origin: 'http://evil.example' },
      body: JSON.stringify({ taskId: 'chat.basic', input: { message: 'x' } })
    });
    expect(res.status).toBe(403);
    const data = (await res.json()) as any;
    expect(data.error.code).toBe('auth.origin_denied');
  });

  it('revokes credentials and immediately blocks access', async () => {
    const issued = await adminApi<{ token: string; credential: { credentialId: string } }>('/credentials', 'POST', {
      appId: 'sample-a',
      name: 'to-revoke'
    });
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential: issued.token });
    await client.meta(); // token is not required for meta, but exercise a call anyway
    await adminApi(`/credentials/${issued.credential.credentialId}/revoke`, 'POST');
    await expect(client.listTasks()).rejects.toMatchObject({ code: 'auth.revoked' });
  });

  it('pairs a device and uses the device credential', async () => {
    const { code } = await adminApi<{ code: string }>('/pairings', 'POST', { appId: 'sample-a' });
    const deviceCred = await FluxGateClient.pair(server.baseUrl, code, 'e2e-phone');
    expect(deviceCred.startsWith('fgk_')).toBe(true);
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential: deviceCred });
    const tasks = await client.listTasks();
    expect(tasks.tasks.length).toBeGreaterThan(0);
  });

  it('lists profiles with capability negotiation data', async () => {
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential });
    const { profiles } = await client.listProfiles();
    const mock = profiles.find((p) => p.profileId === 'mock-default') as { capabilities: Record<string, unknown>; available: boolean };
    expect(mock.available).toBe(true);
    expect(mock.capabilities.text).toBe(true);
    expect(mock.capabilities.structuredOutput).toBe('emulated');
  });

  it('uses the effective task/profile filters for discovery and routing', async () => {
    const issued = await adminApi<{ token: string }>('/credentials', 'POST', {
      appId: 'sample-a',
      name: 'discovery narrowed',
      allowedTasks: ['chat.basic'],
      allowedProfiles: ['mock-default']
    });
    const client = new FluxGateClient({ baseUrl: server.baseUrl, credential: issued.token });

    const { tasks } = await client.listTasks();
    expect(tasks.map((task) => task.taskId)).toEqual(['chat.basic']);
    const { profiles } = await client.listProfiles();
    expect(profiles.map((profile) => profile.profileId)).toEqual(['mock-default']);
    await expect(
      client.createRun({ taskId: 'demo.summarize', input: { text: 'not allowed' } })
    ).rejects.toMatchObject({ code: 'auth.scope_denied' });
  });

  it('does not recover a removed approval scope over HTTP', async () => {
    const issued = await adminApi<{ token: string }>('/credentials', 'POST', {
      appId: 'sample-a',
      name: 'no approval scope',
      scopes: ['notes:write']
    });
    const approvalId = 'apr_http_effective_permissions';
    server.gw.stores.approvals.insert({
      approvalId,
      runId: 'run_http_effective_permissions',
      appId: 'sample-a',
      kind: 'run_start',
      reason: 'effective permissions regression',
      subject: {},
      status: 'pending',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });

    const response = await fetch(`${server.baseUrl}/v1/approvals/${approvalId}/resolve`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${issued.token}`
      },
      body: JSON.stringify({ decision: 'approved' })
    });
    expect(response.status).toBe(403);
    expect((await response.json() as any).error.code).toBe('auth.scope_denied');
    expect(server.gw.stores.approvals.get(approvalId)?.status).toBe('pending');
  });

  it('uses the same effective approval scopes over WebSocket', async () => {
    const issued = await adminApi<{ token: string }>('/credentials', 'POST', {
      appId: 'sample-a',
      name: 'no ws approval scope',
      scopes: ['notes:write']
    });
    const approvalId = 'apr_ws_effective_permissions';
    server.gw.stores.approvals.insert({
      approvalId,
      runId: 'run_ws_effective_permissions',
      appId: 'sample-a',
      kind: 'run_start',
      reason: 'effective permissions regression',
      subject: {},
      status: 'pending',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });

    const ws = new WebSocket(`${server.baseUrl.replace('http:', 'ws:')}/v1/ws?token=${encodeURIComponent(issued.token)}`);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      const denied = waitForWsMessage(ws, (message) =>
        message.op === 'error' && (message.error as { code?: string } | undefined)?.code === 'auth.scope_denied'
      );
      ws.send(JSON.stringify({ op: 'approval', approvalId, decision: 'approved' }));
      expect(await denied).toMatchObject({ op: 'error', error: { code: 'auth.scope_denied' } });
      expect(server.gw.stores.approvals.get(approvalId)?.status).toBe('pending');
    } finally {
      ws.close();
    }
  });

  it('enforces the App rate limit even when the Credential limiter is wider', async () => {
    await adminApi('/apps', 'POST', {
      appId: 'rate-limit-app',
      name: 'Rate Limit App',
      quotas: { maxConcurrentRuns: 1, maxRequestsPerMinute: 2 },
      environments: ['test']
    });
    const issued = await adminApi<{ token: string }>('/credentials', 'POST', {
      appId: 'rate-limit-app',
      name: 'wide limiter',
      rateLimit: { requests: 100, perSeconds: 60 }
    });
    const request = () => fetch(`${server.baseUrl}/v1/tasks`, {
      headers: { authorization: `Bearer ${issued.token}` }
    });
    expect((await request()).status).toBe(200);
    expect((await request()).status).toBe(200);
    const limited = await request();
    expect(limited.status).toBe(429);
    expect((await limited.json() as any).error.code).toBe('auth.rate_limited');
  });
});

describe('admin UI', () => {
  it('opens its WebSockets with wss:// when served over HTTPS', async () => {
    const html = await (await fetch(`${server.baseUrl}/admin`)).text();
    expect(html).not.toContain('`ws://${location.host}');
    const line = html.split('\n').find((l) => l.startsWith('const WS_ORIGIN='))!;
    expect(line).toBeTruthy();
    const origin = (protocol: string) => new Function('location', `${line}; return WS_ORIGIN;`)({ protocol, host: 'gw.example:8443' });
    expect(origin('https:')).toBe('wss://gw.example:8443');
    expect(origin('http:')).toBe('ws://gw.example:8443');
  });
});

describe('admin API guard', () => {
  it('rejects wrong admin tokens', async () => {
    const res = await fetch(`${server.baseUrl}/admin/api/overview`, { headers: { 'x-admin-token': 'nope' } });
    expect(res.status).toBe(401);
  });
});

describe('connection test as a real run', () => {
  it('creates a run, completes on mock, and records usage', async () => {
    const { runId } = await adminApi<{ runId: string }>('/providers/test', 'POST', { profileId: 'mock-default' });
    expect(runId).toMatch(/^run_/);
    const deadline = Date.now() + 10_000;
    let run: { status: string; output?: unknown } = { status: 'accepted' };
    while (Date.now() < deadline) {
      run = (await adminApi<{ run: { status: string; output?: unknown } }>(`/runs/${runId}`)).run;
      if (['completed', 'failed', 'cancelled'].includes(run.status)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(run.status).toBe('completed');
    // events recorded and replayable
    const ev = await adminApi<{ events: Array<{ type: string }> }>(`/runs/${runId}/events`);
    expect(ev.events.some((e) => e.type === 'run.completed')).toBe(true);
    // usage snapshot recorded for the console app
    const usage = await adminApi<{ usage: Array<{ app_id: string; profile_id: string }> }>('/usage');
    expect(usage.usage.some((u) => u.app_id === 'fluxgate-console' && u.profile_id === 'mock-default')).toBe(true);
  }, 15_000);
});

describe('same-origin exemption (admin playground)', () => {
  it('allows requests whose Origin equals the gateway host', async () => {
    const origin = server.baseUrl; // e.g. http://127.0.0.1:PORT — same as Host
    const res = await fetch(`${server.baseUrl}/v1/tasks`, {
      headers: { authorization: `Bearer ${credential}`, origin }
    });
    expect(res.status).toBe(200);
  });

  it('still rejects real cross-origin requests', async () => {
    const res = await fetch(`${server.baseUrl}/v1/tasks`, {
      headers: { authorization: `Bearer ${credential}`, origin: 'http://evil.example' }
    });
    expect(res.status).toBe(403);
  });
});

describe('OpenAI-compatible facade (partial)', () => {
  it('answers chat completions and flags partial compat', async () => {
    const res = await fetch(`${server.baseUrl}/compat/openai/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      body: JSON.stringify({ model: 'mock-default', messages: [{ role: 'user', content: 'facade hi' }] })
    });
    expect(res.headers.get('x-fluxgate-compat')).toBe('partial');
    const data = (await res.json()) as any;
    expect(data.choices[0].message.content).toContain('facade hi');
    expect(data.usage.total_tokens).toBeGreaterThan(0);
  }, 15_000);

  it('refuses unsupported features instead of faking them', async () => {
    const res = await fetch(`${server.baseUrl}/compat/openai/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      body: JSON.stringify({ model: 'mock-default', messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function' }] })
    });
    expect(res.status).toBe(409);
    const data = (await res.json()) as any;
    expect(data.error.code).toBe('capability.unsupported');
  });

  it('streams SSE chunks', async () => {
    const res = await fetch(`${server.baseUrl}/compat/openai/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      body: JSON.stringify({ model: 'mock-default', stream: true, messages: [{ role: 'user', content: 'sse test' }] })
    });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('chat.completion.chunk');
    expect(text.trim().endsWith('data: [DONE]')).toBe(true);
  }, 15_000);
});

function waitForWsMessage(
  ws: WebSocket,
  predicate: (message: Record<string, unknown>) => boolean,
  timeoutMs = 2_000
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('timed out waiting for WebSocket message'));
    }, timeoutMs);
    const onMessage = (data: WebSocket.RawData) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
    };
    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}
