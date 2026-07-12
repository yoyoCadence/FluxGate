import type { Server as HttpServer, IncomingMessage } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { FluxGateError, ToolResultSchema } from '@fluxgate/protocol';
import type { AuthContext, Gateway } from '@fluxgate/core';
import { redactText } from '@fluxgate/core';
import { effectiveOrigin } from './http.js';

/**
 * Bidirectional realtime channel.
 *   /v1/ws     — apps: subscribe to run events (with replay), submit tool
 *                results and approvals. Auth: fgt_/fgk_ via ?token= or header.
 *   /admin/ws  — admin UI: live feed of ALL run events. Auth: admin token.
 *
 * Client → server ops: subscribe | unsubscribe | tool_result | approval | ping
 * Server → client ops: hello | subscribed | event | error | pong | heartbeat
 * Heartbeat frames are transport-level (not persisted run events).
 */
export function attachWebSockets(server: HttpServer, gw: Gateway, adminToken: string): void {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname === '/v1/ws') {
      let auth: AuthContext;
      try {
        auth = authenticate(gw, req, url);
      } catch (err) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => handleAppSocket(gw, ws, auth));
    } else if (url.pathname === '/admin/ws') {
      const token = url.searchParams.get('token') ?? '';
      if (token !== adminToken) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => handleAdminSocket(gw, ws));
    } else {
      socket.destroy();
    }
  });
}

function authenticate(gw: Gateway, req: IncomingMessage, url: URL): AuthContext {
  const header = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
  const raw = url.searchParams.get('token') ?? (header?.startsWith('Bearer ') ? header.slice(7) : undefined);
  if (!raw) throw new FluxGateError('auth.invalid_credential', 'missing token');
  const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
  const ctx = gw.auth.authenticate(`Bearer ${raw}`, effectiveOrigin(req, origin));
  return ctx;
}

function handleAppSocket(gw: Gateway, ws: WebSocket, auth: AuthContext): void {
  const subs = new Map<string, () => void>();
  let alive = true;

  const send = (msg: unknown) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  send({ op: 'hello', appId: auth.app.appId, env: auth.credential.environment });

  const heartbeat = setInterval(() => {
    if (!alive) { ws.terminate(); return; }
    alive = false;
    ws.ping();
    send({ op: 'heartbeat', at: new Date().toISOString() });
  }, 25_000);
  heartbeat.unref();
  ws.on('pong', () => { alive = true; });

  ws.on('message', (data) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(data));
    } catch {
      send({ op: 'error', error: { code: 'request.invalid', message: 'invalid JSON frame' } });
      return;
    }
    try {
      switch (msg.op) {
        case 'ping':
          alive = true;
          send({ op: 'pong', at: new Date().toISOString() });
          break;
        case 'subscribe': {
          const runId = String(msg.runId ?? '');
          const run = gw.stores.runs.get(runId);
          if (!run || run.appId !== auth.app.appId) throw new FluxGateError('run.not_found', 'run not found');
          subs.get(runId)?.();
          const afterSeq = Number(msg.afterSeq ?? 0);
          const unsub = gw.bus.subscribe(runId, (event) => send({ op: 'event', event }), afterSeq);
          subs.set(runId, unsub);
          send({ op: 'subscribed', runId, afterSeq });
          break;
        }
        case 'unsubscribe': {
          const runId = String(msg.runId ?? '');
          subs.get(runId)?.();
          subs.delete(runId);
          break;
        }
        case 'tool_result': {
          const runId = String(msg.runId ?? '');
          const parsed = ToolResultSchema.safeParse(msg.result);
          if (!parsed.success) throw new FluxGateError('request.invalid', 'invalid tool result payload');
          gw.engine.submitToolResult(auth, runId, parsed.data);
          break;
        }
        case 'approval': {
          const scopes = new Set([...auth.app.scopes, ...auth.credential.scopes]);
          if (!scopes.has('approvals:resolve')) throw new FluxGateError('auth.scope_denied', "scope 'approvals:resolve' required");
          const approval = gw.stores.approvals.get(String(msg.approvalId ?? ''));
          if (!approval || approval.appId !== auth.app.appId) throw new FluxGateError('run.not_found', 'approval not found');
          const decision = msg.decision === 'approved' ? 'approved' : 'denied';
          gw.approvals.resolve(approval.approvalId, decision, `app:${auth.app.appId}`, typeof msg.note === 'string' ? msg.note : undefined);
          break;
        }
        default:
          send({ op: 'error', error: { code: 'request.invalid', message: `unknown op '${String(msg.op)}'` } });
      }
    } catch (err) {
      const e = FluxGateError.from(err);
      send({ op: 'error', ref: msg.op, error: { code: e.code, message: redactText(e.message), retryable: e.retryable } });
    }
  });

  ws.on('close', () => {
    clearInterval(heartbeat);
    for (const unsub of subs.values()) unsub();
    subs.clear();
  });
}

function handleAdminSocket(gw: Gateway, ws: WebSocket): void {
  const send = (msg: unknown) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  send({ op: 'hello', role: 'admin' });
  const unsub = gw.bus.subscribeAll((event) => send({ op: 'event', event }));
  const heartbeat = setInterval(() => send({ op: 'heartbeat', at: new Date().toISOString() }), 25_000);
  heartbeat.unref();
  ws.on('close', () => {
    clearInterval(heartbeat);
    unsub();
  });
}
