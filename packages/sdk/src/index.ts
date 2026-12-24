import type { RunEvent, RunRecord, ToolResult } from '@fluxgate/protocol';

/**
 * @fluxgate/sdk — client for A apps (Node 22+/browsers; zero dependencies,
 * uses global fetch/WebSocket, both injectable).
 *
 * Direct Local Mode:    new FluxGateClient({ baseUrl: 'http://127.0.0.1:8787', credential })
 * Remote Connector:     new FluxGateClient({ baseUrl: 'https://relay.example/g/home', credential })
 * Browser (short token):client.exchangeToken() on your backend, hand the fgt_ to the page.
 * The same protocol works over every transport (spec 二).
 */
export interface FluxGateClientOptions {
  baseUrl: string;
  /** fgk_… long-lived credential (backends/devices) */
  credential?: string;
  /** fgt_… short-lived token (browsers) */
  token?: string;
  fetchImpl?: typeof fetch;
  webSocketImpl?: typeof WebSocket;
}

export class FluxGateApiError extends Error {
  /** Provider that produced the error, when the gateway reported one. */
  providerId?: string;
  /** Run the error belongs to, when known. */
  runId?: string;

  constructor(
    public code: string,
    message: string,
    public retryable: boolean,
    public status?: number,
    public details?: unknown,
    extra: { providerId?: string; runId?: string } = {}
  ) {
    super(message);
    this.name = 'FluxGateApiError';
    this.providerId = extra.providerId;
    this.runId = extra.runId;
  }

  /**
   * Builds the error from the gateway's error shape. HTTP responses, `run.failed` events and WS subscription
   * errors all go through here, so the same failure carries the same fields whichever path reported it.
   */
  static fromShape(
    shape: { code?: string; message?: string; retryable?: boolean; details?: unknown; providerId?: string; runId?: string } | undefined,
    fallback: { code: string; message: string; status?: number; runId?: string }
  ): FluxGateApiError {
    const e = shape ?? {};
    return new FluxGateApiError(e.code ?? fallback.code, e.message ?? fallback.message, e.retryable ?? false, fallback.status, e.details, {
      providerId: e.providerId,
      runId: e.runId ?? fallback.runId
    });
  }
}

export type ToolHandler = (args: unknown) => Promise<unknown> | unknown;

/** The response body as JSON, or {} when it is not JSON (a proxy's HTML error page, an empty body). */
async function readJson<T>(res: Response): Promise<T> {
  return (await res.json().catch(() => ({}))) as T;
}

export interface RunOptions {
  onEvent?: (event: RunEvent) => void;
  /** Handlers for the app's client-executed tools (registered in the manifest). */
  toolHandlers?: Record<string, ToolHandler>;
  /** Called for approval.required events (e.g. show UI). Resolution itself may
   *  also happen in the FluxGate admin UI; this is informational unless you
   *  call resolveApproval (needs the approvals:resolve scope). */
  onApprovalRequired?: (payload: { approvalId: string; reason: string; expiresAt: string }) => void;
  signal?: AbortSignal;
  /** ms without any event/heartbeat before we consider the socket dead. */
  staleAfterMs?: number;
}

export interface RunResult {
  runId: string;
  status: 'completed';
  output: unknown;
  outputMode: string;
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
  providerId: string;
  profileId: string;
  model?: string;
  events: RunEvent[];
}

export class FluxGateClient {
  private baseUrl: string;
  private credential?: string;
  private token?: string;
  private fetchImpl: typeof fetch;
  private wsImpl: typeof WebSocket;

  constructor(opts: FluxGateClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.credential = opts.credential;
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.wsImpl = opts.webSocketImpl ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket!;
    if (!this.credential && !this.token) throw new Error('FluxGateClient: credential or token required');
  }

  /* ── low-level ────────────────────────────────────────────────────── */

  private get bearer(): string {
    return this.token ?? this.credential!;
  }

  async request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.bearer}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const data = await readJson<{ error?: Parameters<typeof FluxGateApiError.fromShape>[0] }>(res);
    if (!res.ok) {
      throw FluxGateApiError.fromShape(data.error, { code: 'internal.error', message: `HTTP ${res.status}`, status: res.status });
    }
    return data as T;
  }

  /* ── auth ─────────────────────────────────────────────────────────── */

  /** Exchange the long-lived credential for a short-lived fgt_ token. */
  async exchangeToken(ttlSeconds = 900): Promise<{ token: string; expiresAt: string }> {
    if (!this.credential) throw new Error('exchangeToken requires a credential');
    const res = await this.fetchImpl(`${this.baseUrl}/v1/auth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credential: this.credential, ttlSeconds })
    });
    const data = await readJson<{ token?: string; expiresAt?: string; error?: { code?: string; message?: string } }>(res);
    if (!res.ok || !data.token) throw new FluxGateApiError(data.error?.code ?? 'auth.invalid_credential', data.error?.message ?? 'token exchange failed', false, res.status);
    this.token = data.token;
    return { token: data.token, expiresAt: data.expiresAt! };
  }

  /** Redeem a pairing code (device flow) for a device credential. */
  static async pair(baseUrl: string, code: string, deviceName: string, fetchImpl: typeof fetch = fetch): Promise<string> {
    const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName })
    });
    const data = await readJson<{ credential?: string; error?: { code?: string; message?: string } }>(res);
    if (!res.ok || !data.credential) throw new FluxGateApiError(data.error?.code ?? 'auth.invalid_credential', data.error?.message ?? 'pairing failed', false, res.status);
    return data.credential;
  }

  /* ── discovery / sessions ─────────────────────────────────────────── */

  meta() { return this.request<{ name: string; protocolVersion: string; env: string }>('GET', '/v1/meta'); }
  listTasks() { return this.request<{ tasks: Array<Record<string, unknown>> }>('GET', '/v1/tasks'); }
  listProfiles() { return this.request<{ profiles: Array<Record<string, unknown>> }>('GET', '/v1/profiles'); }
  createSession(sessionId?: string) { return this.request<{ sessionId: string }>('POST', '/v1/sessions', { sessionId }); }
  getSession(sessionId: string) { return this.request<{ session: Record<string, unknown> }>('GET', `/v1/sessions/${sessionId}`); }

  /* ── runs ─────────────────────────────────────────────────────────── */

  async createRun(req: {
    taskId: string;
    input: unknown;
    taskVersion?: string;
    sessionId?: string;
    profileId?: string;
    context?: unknown[];
    idempotencyKey?: string;
    metadata?: Record<string, string>;
  }): Promise<{ run: RunRecord; deduped: boolean }> {
    return this.request('POST', '/v1/runs', req);
  }

  getRun(runId: string) { return this.request<{ run: RunRecord }>('GET', `/v1/runs/${runId}`); }
  listRuns(limit = 50) { return this.request<{ runs: RunRecord[] }>('GET', `/v1/runs?limit=${limit}`); }
  cancelRun(runId: string, reason?: string) { return this.request<{ run: RunRecord }>('POST', `/v1/runs/${runId}/cancel`, { reason }); }

  /** Replay one page of persisted events (works after restarts — events are append-only). */
  events(runId: string, afterSeq = 0, limit?: number) {
    const q = `afterSeq=${afterSeq}` + (limit ? `&limit=${limit}` : '');
    return this.request<{ events: RunEvent[]; lastSeq: number; status: string; nextAfterSeq?: number; hasMore?: boolean }>(
      'GET',
      `/v1/runs/${runId}/events?${q}`
    );
  }

  /** Replay every persisted event after `afterSeq`, following pages until the server reports no more. */
  async allEvents(runId: string, afterSeq = 0): Promise<RunEvent[]> {
    const out: RunEvent[] = [];
    let cursor = afterSeq;
    for (;;) {
      const page = await this.events(runId, cursor);
      out.push(...page.events);
      const next = page.nextAfterSeq ?? (page.events.length ? page.events[page.events.length - 1]!.seq : cursor);
      // older servers send no hasMore: one page is all they offer
      if (!page.hasMore || next <= cursor) return out;
      cursor = next;
    }
  }

  submitToolResult(runId: string, result: ToolResult) {
    return this.request('POST', `/v1/runs/${runId}/tool-results`, result);
  }

  resolveApproval(approvalId: string, decision: 'approved' | 'denied', note?: string) {
    return this.request('POST', `/v1/approvals/${approvalId}/resolve`, { decision, note });
  }

  /**
   * Create a run and stream it to completion over WebSocket, with automatic
   * reconnect + replay (afterSeq) and client-tool execution.
   */
  async run(req: Parameters<FluxGateClient['createRun']>[0], opts: RunOptions = {}): Promise<RunResult> {
    const { run } = await this.createRun(req);
    return this.followRun(run.runId, opts);
  }

  /** Attach to an existing run (e.g. after your process restarted). */
  async followRun(runId: string, opts: RunOptions = {}): Promise<RunResult> {
    const events: RunEvent[] = [];
    let lastSeq = 0;
    const staleAfterMs = opts.staleAfterMs ?? 60_000;

    const self = this;
    return await new Promise<RunResult>((resolve, reject) => {
      let ws: WebSocket | null = null;
      let closed = false;
      let staleTimer: ReturnType<typeof setTimeout> | null = null;
      let reconnects = 0;

      const finish = (fn: () => void) => {
        if (closed) return;
        closed = true;
        if (staleTimer) clearTimeout(staleTimer);
        opts.signal?.removeEventListener('abort', onAbort);
        try { ws?.close(); } catch { /* already closed */ }
        fn();
      };

      const touch = () => {
        if (staleTimer) clearTimeout(staleTimer);
        staleTimer = setTimeout(() => { try { ws?.close(); } catch { /* noop */ } }, staleAfterMs);
      };

      function onAbort() {
        if (closed) return;
        void self.cancelRun(runId, 'aborted by client').catch(() => {});
        finish(() => reject(new FluxGateApiError('run.cancelled', 'aborted by client', false, undefined, undefined, { runId })));
      }
      // a signal that was aborted before we started never fires 'abort' again
      if (opts.signal?.aborted) { onAbort(); return; }
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      // a reply that cannot be sent (the socket closed meanwhile) is not an error of the run: the server asks again
      const send = (frame: unknown) => { try { ws?.send(JSON.stringify(frame)); } catch { /* reconnect replays the request */ } };

      const handleEvent = (event: RunEvent) => {
        if (event.seq <= lastSeq) return;
        lastSeq = event.seq;
        events.push(event);
        touch();
        opts.onEvent?.(event);

        if (event.type === 'tool.requested') {
          const call = (event.payload as { call: { callId: string; name: string; arguments: unknown } }).call;
          const handler = opts.toolHandlers?.[call.name];
          if (handler) {
            void (async () => {
              try {
                const output = await handler(call.arguments);
                send({ op: 'tool_result', runId, result: { callId: call.callId, status: 'ok', output } });
              } catch (err) {
                send({ op: 'tool_result', runId, result: { callId: call.callId, status: 'error', error: err instanceof Error ? err.message : String(err) } });
              }
            })();
          }
        } else if (event.type === 'approval.required') {
          opts.onApprovalRequired?.(event.payload as never);
        } else if (event.type === 'run.completed') {
          const p = event.payload as Record<string, never>;
          finish(() =>
            resolve({
              runId,
              status: 'completed',
              output: p.output,
              outputMode: p.outputMode,
              usage: p.usage,
              providerId: p.providerId,
              profileId: p.profileId,
              model: p.model,
              events
            })
          );
        } else if (event.type === 'run.failed') {
          const e = (event.payload as { error?: Parameters<typeof FluxGateApiError.fromShape>[0] }).error;
          finish(() => reject(FluxGateApiError.fromShape(e, { code: 'internal.error', message: 'run failed', runId })));
        } else if (event.type === 'run.cancelled') {
          const reason = String((event.payload as { reason?: string }).reason ?? 'cancelled');
          finish(() => reject(new FluxGateApiError('run.cancelled', reason, false, undefined, undefined, { runId })));
        }
      };

      const connect = () => {
        if (closed) return;
        const wsUrl = this.baseUrl.replace(/^http/, 'ws') + `/v1/ws?token=${encodeURIComponent(this.bearer)}`;
        ws = new this.wsImpl(wsUrl);
        ws.onopen = () => {
          reconnects = 0;
          touch();
          ws!.send(JSON.stringify({ op: 'subscribe', runId, afterSeq: lastSeq }));
        };
        ws.onmessage = (msg: MessageEvent) => {
          touch();
          let frame: { op: string; event?: RunEvent; error?: Parameters<typeof FluxGateApiError.fromShape>[0] & { code: string } };
          try { frame = JSON.parse(String(msg.data)); } catch { return; }
          if (frame.op === 'event' && frame.event) handleEvent(frame.event);
          else if (frame.op === 'error' && frame.error) {
            // subscription errors are fatal; run errors arrive as events
            if (frame.error.code === 'run.not_found' || frame.error.code.startsWith('auth.')) {
              finish(() => reject(FluxGateApiError.fromShape(frame.error, { code: 'internal.error', message: 'subscription failed', runId })));
            }
          }
        };
        ws.onclose = () => {
          if (closed) return;
          // Reconnect with backoff, then replay via afterSeq. Also poll REST
          // once per gap in case the run finished while we were offline.
          reconnects++;
          const delay = Math.min(15_000, 500 * 2 ** Math.min(reconnects, 5)) + Math.random() * 300;
          setTimeout(() => {
            if (closed) return;
            void this.allEvents(runId, lastSeq)
              .then((list) => {
                for (const e of list) handleEvent(e);
                if (!closed) connect();
              })
              .catch(() => { if (!closed) connect(); });
          }, delay);
        };
        ws.onerror = () => { /* onclose follows */ };
      };

      connect();
    });
  }
}
