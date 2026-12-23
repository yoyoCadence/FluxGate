import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  pickForwardHeaders, parseRelayFrame, sanitizeCloseCode, DEFAULT_MAX_FRAME_BYTES, RELAY_PROTOCOL_VERSION, type RelayFrame
} from './protocol.js';

interface Tunnel {
  ws: WebSocket;
  gatewayId: string;
  connectedAt: string;
  pendingRes: Map<string, ServerResponse>;
  pendingWs: Map<string, WebSocket>;
  lastPongAt: number;
}

export interface RelayServerOptions {
  port: number;
  host?: string;
  /** gatewayId → connector token. Keep this file/env out of git. */
  connectorTokens: Record<string, string>;
  maxBodyBytes?: number;
  /** Largest tunnel frame accepted from a connector (bytes). Larger frames close that connection (1009). */
  maxFrameBytes?: number;
}

/**
 * Standalone relay (spec 二). Deploy behind HTTPS (reverse proxy terminates
 * TLS). Responsibilities: authenticate connectors, route `/g/:gatewayId/*`
 * to the matching tunnel, stream responses, tunnel the app WebSocket.
 * It holds no task state and no provider credentials.
 */
export class RelayServer {
  readonly http: Server;
  private tunnels = new Map<string, Tunnel>();
  private wss: WebSocketServer;
  private sweeper: NodeJS.Timeout;

  constructor(private opts: RelayServerOptions) {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES });
    this.http = createServer((req, res) => {
      // an aborted upload or a dead socket must never become an unhandled rejection that ends the relay
      this.handleHttp(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
        if (!res.writableEnded) res.end(JSON.stringify({ error: { code: 'request.invalid', message: 'request could not be read' } }));
      });
    });
    this.http.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://relay');
      if (url.pathname === '/connector') {
        this.wss.handleUpgrade(req, socket, head, (ws) => this.handleConnector(ws));
        return;
      }
      const m = url.pathname.match(/^\/g\/([^/]+)(\/.*)$/);
      if (m) {
        const tunnel = this.tunnels.get(m[1]!);
        if (!tunnel) {
          socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
          socket.destroy();
          return;
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => this.handleAppWs(ws, tunnel, m[2]! + url.search, req));
        return;
      }
      socket.destroy();
    });
    this.sweeper = setInterval(() => {
      for (const t of this.tunnels.values()) {
        if (Date.now() - t.lastPongAt > 90_000) t.ws.terminate();
        else t.ws.send(JSON.stringify({ t: 'ping', at: new Date().toISOString() } satisfies RelayFrame));
      }
    }, 30_000);
    this.sweeper.unref();
  }

  listen(): Promise<void> {
    return new Promise((resolve) => this.http.listen(this.opts.port, this.opts.host ?? '0.0.0.0', resolve));
  }

  close(): void {
    clearInterval(this.sweeper);
    for (const t of this.tunnels.values()) t.ws.terminate();
    this.http.close();
  }

  status(): Record<string, unknown> {
    return {
      gateways: [...this.tunnels.values()].map((t) => ({ gatewayId: t.gatewayId, connectedAt: t.connectedAt }))
    };
  }

  /* ── connector side ───────────────────────────────────────────────── */

  private handleConnector(ws: WebSocket): void {
    let tunnel: Tunnel | null = null;
    const registerTimer = setTimeout(() => { if (!tunnel) ws.terminate(); }, 10_000);

    // e.g. a frame over maxPayload: ws closes the connection itself (1009). Terminating here would race that
    // close frame; the listener only exists because an unhandled 'error' event would end the relay process.
    ws.on('error', () => undefined);
    ws.on('message', (data: RawData) => {
      try {
        const frame = parseRelayFrame(String(data));
        if (!frame) {
          // before registration anything unexpected ends the connection; afterwards one bad frame is ignored
          if (!tunnel) ws.terminate();
          return;
        }
        if (!tunnel) {
          if (frame.t !== 'register') {
            ws.terminate();
            return;
          }
          if (frame.version !== RELAY_PROTOCOL_VERSION) {
            ws.send(JSON.stringify({ t: 'reject', reason: `unsupported protocol version (relay speaks ${RELAY_PROTOCOL_VERSION})` } satisfies RelayFrame));
            ws.close(4002, 'protocol version');
            return;
          }
          // own keys only: a gatewayId such as "__proto__" or "toString" must not reach Object.prototype
          const expected = Object.hasOwn(this.opts.connectorTokens, frame.gatewayId)
            ? this.opts.connectorTokens[frame.gatewayId]
            : undefined;
          if (typeof expected !== 'string' || !expected || !safeEqual(expected, frame.token)) {
            ws.send(JSON.stringify({ t: 'reject', reason: 'bad gatewayId or token' } satisfies RelayFrame));
            ws.close(4001, 'unauthorized');
            return;
          }
          // one active tunnel per gateway — newest wins
          this.tunnels.get(frame.gatewayId)?.ws.terminate();
          tunnel = {
            ws,
            gatewayId: frame.gatewayId,
            connectedAt: new Date().toISOString(),
            pendingRes: new Map(),
            pendingWs: new Map(),
            lastPongAt: Date.now()
          };
          this.tunnels.set(frame.gatewayId, tunnel);
          clearTimeout(registerTimer);
          ws.send(JSON.stringify({ t: 'registered' } satisfies RelayFrame));
          return;
        }
        this.onTunnelFrame(tunnel, frame);
      } catch {
        // a peer can never take the relay down: whatever went wrong, only this connection ends
        ws.terminate();
      }
    });

    ws.on('close', () => {
      if (!tunnel) return;
      for (const res of tunnel.pendingRes.values()) {
        if (!res.headersSent) res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'relay.unavailable', message: 'gateway disconnected', retryable: true } }));
      }
      for (const app of tunnel.pendingWs.values()) app.close(1011, 'gateway disconnected');
      if (this.tunnels.get(tunnel.gatewayId)?.ws === ws) this.tunnels.delete(tunnel.gatewayId);
    });
  }

  /** Frames from a registered connector. The frame was already shape-checked by parseRelayFrame. */
  private onTunnelFrame(tunnel: Tunnel, frame: RelayFrame): void {
    switch (frame.t) {
      case 'pong':
        tunnel.lastPongAt = Date.now();
        break;
      case 'res-start': {
        const res = tunnel.pendingRes.get(frame.id);
        if (res && !res.headersSent) res.writeHead(frame.status, frame.headers);
        break;
      }
      case 'res-chunk': {
        const res = tunnel.pendingRes.get(frame.id);
        res?.write(Buffer.from(frame.dataB64, 'base64'));
        break;
      }
      case 'res-end': {
        const res = tunnel.pendingRes.get(frame.id);
        res?.end();
        tunnel.pendingRes.delete(frame.id);
        break;
      }
      case 'res-error': {
        const res = tunnel.pendingRes.get(frame.id);
        if (res) {
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'relay.unavailable', message: 'gateway error over tunnel', retryable: true } }));
        }
        tunnel.pendingRes.delete(frame.id);
        break;
      }
      case 'ws-open-ok': {
        // app socket already tracked; nothing to do
        break;
      }
      case 'ws-open-fail': {
        const app = tunnel.pendingWs.get(frame.id);
        app?.close(1011, 'gateway rejected websocket');
        tunnel.pendingWs.delete(frame.id);
        break;
      }
      case 'ws-msg': {
        const app = tunnel.pendingWs.get(frame.id);
        if (app?.readyState === WebSocket.OPEN) app.send(Buffer.from(frame.dataB64, 'base64').toString('utf8'));
        break;
      }
      case 'ws-close': {
        const app = tunnel.pendingWs.get(frame.id);
        try { app?.close(sanitizeCloseCode(frame.code), frame.reason ?? ''); } catch { app?.terminate(); }
        tunnel.pendingWs.delete(frame.id);
        break;
      }
    }
  }

  /* ── app side ─────────────────────────────────────────────────────── */

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://relay');
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, protocol: RELAY_PROTOCOL_VERSION, ...this.status() }));
      return;
    }
    const m = url.pathname.match(/^\/g\/([^/]+)(\/.*)$/);
    if (!m) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'request.invalid', message: 'use /g/{gatewayId}/v1/…' } }));
      return;
    }
    const tunnel = this.tunnels.get(m[1]!);
    if (!tunnel) {
      res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '10' });
      res.end(JSON.stringify({ error: { code: 'gateway.offline', message: 'gateway connector is not connected', retryable: true } }));
      return;
    }

    const max = this.opts.maxBodyBytes ?? 4 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > max) {
        res.writeHead(413);
        res.end();
        return;
      }
      chunks.push(c as Buffer);
    }

    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    tunnel.pendingRes.set(id, res);
    req.on('close', () => {
      // client went away — drop the pending mapping (connector chunks are discarded)
      if (tunnel.pendingRes.get(id) === res && res.writableEnded) tunnel.pendingRes.delete(id);
    });
    const frame: RelayFrame = {
      t: 'req',
      id,
      method: req.method ?? 'GET',
      path: m[2]! + url.search,
      headers: pickForwardHeaders(req.headers),
      bodyB64: chunks.length ? Buffer.concat(chunks).toString('base64') : undefined
    };
    tunnel.ws.send(JSON.stringify(frame));
  }

  private handleAppWs(app: WebSocket, tunnel: Tunnel, pathWithQuery: string, req: IncomingMessage): void {
    const id = `ws-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    tunnel.pendingWs.set(id, app);
    app.on('error', () => undefined); // ws closes the socket itself; an unhandled 'error' event would end the relay
    tunnel.ws.send(
      JSON.stringify({ t: 'ws-open', id, path: pathWithQuery, headers: pickForwardHeaders(req.headers) } satisfies RelayFrame)
    );
    app.on('message', (data: RawData) => {
      tunnel.ws.send(JSON.stringify({ t: 'ws-msg', id, dataB64: Buffer.from(String(data), 'utf8').toString('base64') } satisfies RelayFrame));
    });
    app.on('close', (code, reason) => {
      tunnel.pendingWs.delete(id);
      tunnel.ws.send(JSON.stringify({ t: 'ws-close', id, code, reason: String(reason) } satisfies RelayFrame));
    });
  }
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
