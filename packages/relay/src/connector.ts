import { request as httpRequest } from 'node:http';
import { WebSocket, type RawData } from 'ws';
import { RELAY_PROTOCOL_VERSION, sanitizeCloseCode, type RelayFrame } from './protocol.js';

export interface ConnectorOptions {
  relayUrl: string; // wss://relay.example/connector
  gatewayId: string;
  token: string;
  /** Local gateway HTTP address (always loopback). */
  localHost: string;
  localPort: number;
  log?: (level: string, msg: string) => void;
}

export interface ConnectorStatus {
  configured: boolean;
  state: 'disconnected' | 'connecting' | 'connected';
  relayUrl?: string;
  gatewayId?: string;
  since?: string;
  lastError?: string;
  reconnectAttempts: number;
}

/**
 * Outbound relay connector (spec 二). Runs inside the gateway process,
 * dials OUT to the relay, and re-issues tunnelled requests against the
 * local loopback listener — the home network exposes no inbound port.
 * Reconnects with exponential backoff + jitter.
 */
export class RelayConnector {
  private ws: WebSocket | null = null;
  private state: ConnectorStatus['state'] = 'disconnected';
  private since?: string;
  private lastError?: string;
  private attempts = 0;
  private stopped = false;
  private localWs = new Map<string, WebSocket>();
  private reconnectTimer?: NodeJS.Timeout;

  constructor(private opts: ConnectorOptions) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.ws?.terminate();
    for (const ws of this.localWs.values()) ws.terminate();
    this.localWs.clear();
    this.state = 'disconnected';
  }

  status(): ConnectorStatus {
    return {
      configured: true,
      state: this.state,
      relayUrl: this.opts.relayUrl,
      gatewayId: this.opts.gatewayId,
      since: this.since,
      lastError: this.lastError,
      reconnectAttempts: this.attempts
    };
  }

  private log(level: string, msg: string): void {
    this.opts.log?.(level, `[relay-connector] ${msg}`);
  }

  private connect(): void {
    if (this.stopped) return;
    this.state = 'connecting';
    const ws = new WebSocket(this.opts.relayUrl);
    this.ws = ws;

    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'register', gatewayId: this.opts.gatewayId, token: this.opts.token, version: RELAY_PROTOCOL_VERSION } satisfies RelayFrame));
    });

    ws.on('message', (data: RawData) => {
      let frame: RelayFrame;
      try {
        frame = JSON.parse(String(data));
      } catch {
        return;
      }
      switch (frame.t) {
        case 'registered':
          this.state = 'connected';
          this.since = new Date().toISOString();
          this.attempts = 0;
          this.lastError = undefined;
          this.log('info', `connected to ${this.opts.relayUrl} as ${this.opts.gatewayId}`);
          break;
        case 'reject':
          this.lastError = `relay rejected registration: ${frame.reason}`;
          this.log('error', this.lastError);
          this.stopped = true; // credentials wrong — don't hammer the relay
          ws.close();
          break;
        case 'ping':
          ws.send(JSON.stringify({ t: 'pong', at: new Date().toISOString() } satisfies RelayFrame));
          break;
        case 'req':
          this.forwardHttp(frame);
          break;
        case 'ws-open':
          this.openLocalWs(frame);
          break;
        case 'ws-msg': {
          const local = this.localWs.get(frame.id);
          const text = Buffer.from(frame.dataB64, 'base64').toString('utf8');
          if (local?.readyState === WebSocket.OPEN) local.send(text);
          else this.localWsQueues.get(frame.id)?.push(text); // buffer until open
          break;
        }
        case 'ws-close': {
          const local = this.localWs.get(frame.id);
          try { local?.close(sanitizeCloseCode(frame.code), frame.reason ?? ''); } catch { local?.terminate(); }
          this.localWs.delete(frame.id);
          this.localWsQueues.delete(frame.id);
          break;
        }
      }
    });

    const onDown = (why: string) => {
      if (this.ws !== ws) return;
      this.ws = null;
      const wasConnected = this.state === 'connected';
      this.state = 'disconnected';
      if (!this.stopped) {
        this.attempts++;
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.attempts, 5)) + Math.random() * 1000;
        if (wasConnected || this.attempts <= 1) this.log('warn', `${why}; reconnecting in ~${Math.round(delay / 1000)}s`);
        this.reconnectTimer = setTimeout(() => this.connect(), delay);
        this.reconnectTimer.unref();
      }
    };
    ws.on('close', () => onDown('relay connection closed'));
    ws.on('error', (err) => {
      this.lastError = err.message;
      onDown(`relay connection error: ${err.message}`);
    });
  }

  private send(frame: RelayFrame): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  private forwardHttp(frame: Extract<RelayFrame, { t: 'req' }>): void {
    const req = httpRequest(
      {
        host: this.opts.localHost,
        port: this.opts.localPort,
        method: frame.method,
        path: frame.path,
        headers: { ...frame.headers, 'x-fluxgate-via': 'relay' }
      },
      (res) => {
        this.send({ t: 'res-start', id: frame.id, status: res.statusCode ?? 502, headers: flattenHeaders(res.headers) });
        res.on('data', (chunk: Buffer) => this.send({ t: 'res-chunk', id: frame.id, dataB64: chunk.toString('base64') }));
        res.on('end', () => this.send({ t: 'res-end', id: frame.id }));
      }
    );
    req.on('error', (err) => this.send({ t: 'res-error', id: frame.id, message: err.message }));
    req.setTimeout(300_000, () => req.destroy(new Error('local gateway timeout')));
    if (frame.bodyB64) req.write(Buffer.from(frame.bodyB64, 'base64'));
    req.end();
  }

  private localWsQueues = new Map<string, string[]>();

  private openLocalWs(frame: Extract<RelayFrame, { t: 'ws-open' }>): void {
    const url = `ws://${this.opts.localHost}:${this.opts.localPort}${frame.path}`;
    const local = new WebSocket(url, { headers: frame.headers });
    this.localWs.set(frame.id, local);
    this.localWsQueues.set(frame.id, []);
    local.on('open', () => {
      this.send({ t: 'ws-open-ok', id: frame.id });
      // flush app frames that arrived while the local socket was connecting
      for (const buffered of this.localWsQueues.get(frame.id) ?? []) local.send(buffered);
      this.localWsQueues.delete(frame.id);
    });
    local.on('message', (data: RawData) =>
      this.send({ t: 'ws-msg', id: frame.id, dataB64: Buffer.from(String(data), 'utf8').toString('base64') })
    );
    local.on('close', (code, reason) => {
      this.localWs.delete(frame.id);
      this.send({ t: 'ws-close', id: frame.id, code, reason: String(reason) });
    });
    local.on('error', (err) => {
      this.localWs.delete(frame.id);
      this.send({ t: 'ws-open-fail', id: frame.id, message: err.message });
    });
  }
}

function flattenHeaders(h: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (typeof v === 'string') out[k] = v;
    else if (Array.isArray(v)) out[k] = v.join(', ');
  }
  return out;
}
