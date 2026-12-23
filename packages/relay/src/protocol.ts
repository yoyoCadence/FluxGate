/**
 * Relay tunnel protocol (spec 二 Remote Connector Mode).
 *
 * The local gateway's CONNECTOR dials OUT to the relay over WSS — no inbound
 * port on the home network. The relay only authenticates connectors, routes
 * app requests to the right tunnel and forwards bytes; it never sees or
 * stores provider credentials (those never leave the local machine), and app
 * gateway-credentials merely transit TLS like at any HTTPS edge.
 *
 * Frames are JSON; response bodies travel as base64 chunks so streaming
 * (SSE / long responses) works end to end. A parallel set of ws-* frames
 * tunnels the app WebSocket (/v1/ws).
 */
export type RelayFrame =
  // connector lifecycle
  | { t: 'register'; gatewayId: string; token: string; version: string }
  | { t: 'registered' }
  | { t: 'reject'; reason: string }
  | { t: 'ping'; at: string }
  | { t: 'pong'; at: string }
  // HTTP tunnelling (relay → connector, responses flow back)
  | { t: 'req'; id: string; method: string; path: string; headers: Record<string, string>; bodyB64?: string }
  | { t: 'res-start'; id: string; status: number; headers: Record<string, string> }
  | { t: 'res-chunk'; id: string; dataB64: string }
  | { t: 'res-end'; id: string }
  | { t: 'res-error'; id: string; message: string }
  // WebSocket tunnelling
  | { t: 'ws-open'; id: string; path: string; headers: Record<string, string> }
  | { t: 'ws-open-ok'; id: string }
  | { t: 'ws-open-fail'; id: string; message: string }
  | { t: 'ws-msg'; id: string; dataB64: string }
  | { t: 'ws-close'; id: string; code?: number; reason?: string };

export const RELAY_PROTOCOL_VERSION = 'fluxgate-relay/1';

/** Headers forwarded through the tunnel (allowlist — everything else dropped). */
export const FORWARDED_HEADERS = [
  'authorization',
  'content-type',
  'idempotency-key',
  'origin',
  'accept',
  'x-fluxgate-client'
] as const;

/** Close codes 1004–1006 (and anything outside 1000–4999) may not be sent on the wire. */
export function sanitizeCloseCode(code: number | undefined): number {
  if (code === undefined || code < 1000 || code > 4999 || (code >= 1004 && code <= 1006)) return 1000;
  return code;
}

export function pickForwardHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const v = headers[name];
    if (typeof v === 'string') out[name] = v;
    else if (Array.isArray(v) && v[0]) out[name] = v[0];
  }
  return out;
}

/** Default cap on one tunnel frame. A request body travels base64 in one frame, so this sits above 4 MiB × 4/3. */
export const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
/** App WebSocket messages the connector holds while its local socket is still opening. */
export const MAX_QUEUED_WS_MESSAGES = 256;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isOptStr = (v: unknown) => v === undefined || isStr(v);
const isHeaders = (v: unknown): v is Record<string, string> => isObj(v) && Object.values(v).every(isStr);
const isStatus = (v: unknown) => Number.isInteger(v) && (v as number) >= 100 && (v as number) <= 599;
const isCloseCode = (v: unknown) => v === undefined || Number.isInteger(v);

/**
 * Parses one tunnel frame and checks its shape at runtime. Anything that is not a known frame with fields of the
 * right types returns null, so a peer (above all an unauthenticated one) can never make the reader throw.
 */
export function parseRelayFrame(text: string): RelayFrame | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(v) || !isStr(v.t)) return null;
  const ok = (() => {
    switch (v.t) {
      case 'register': return isStr(v.gatewayId) && isStr(v.token) && isStr(v.version);
      case 'registered': return true;
      case 'reject': return isStr(v.reason);
      case 'ping':
      case 'pong': return isStr(v.at);
      case 'req': return isStr(v.id) && isStr(v.method) && isStr(v.path) && isHeaders(v.headers) && isOptStr(v.bodyB64);
      case 'res-start': return isStr(v.id) && isStatus(v.status) && isHeaders(v.headers);
      case 'res-chunk':
      case 'ws-msg': return isStr(v.id) && isStr(v.dataB64);
      case 'res-end':
      case 'ws-open-ok': return isStr(v.id);
      case 'res-error':
      case 'ws-open-fail': return isStr(v.id) && isStr(v.message);
      case 'ws-open': return isStr(v.id) && isStr(v.path) && isHeaders(v.headers);
      case 'ws-close': return isStr(v.id) && isCloseCode(v.code) && isOptStr(v.reason);
      default: return false;
    }
  })();
  return ok ? (v as RelayFrame) : null;
}
