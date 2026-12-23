import type { IncomingMessage, ServerResponse } from 'node:http';
import { FluxGateError, type ErrorCode } from '@fluxgate/protocol';
import { redactText } from '@fluxgate/core';

export interface HttpContext {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  origin?: string;
  authorization?: string;
}

export type Handler = (ctx: HttpContext) => Promise<unknown | void> | unknown | void;

interface Route {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

/**
 * HTTP status for every code in the closed Error Contract. Typed as Record<ErrorCode, …> so adding a code
 * without a status fails the typecheck instead of quietly answering 500.
 */
export const ERROR_STATUS: Record<ErrorCode, number> = {
  'request.invalid': 400,
  'input.validation_failed': 422,
  'context.validation_failed': 422,
  'output.validation_failed': 422,
  'idempotency.conflict': 409,
  'auth.invalid_credential': 401,
  'auth.expired': 401,
  'auth.revoked': 401,
  'auth.scope_denied': 403,
  'auth.origin_denied': 403,
  'auth.environment_denied': 403,
  'auth.rate_limited': 429,
  'auth.concurrency_exceeded': 429,
  'queue.rejected': 429,
  'app.not_found': 404,
  'task.not_found': 404,
  'run.not_found': 404,
  'profile.not_found': 404,
  'tool.not_found': 404,
  'task.environment_locked': 403,
  'feature.disabled': 403,
  'provider.quota_exhausted': 429,
  'provider.rate_limited': 429,
  'provider.not_logged_in': 502,
  'provider.unavailable': 502,
  'provider.timeout': 504,
  'provider.error': 502,
  'routing.no_candidate': 409,
  'capability.unsupported': 409,
  'gateway.offline': 503,
  'relay.unavailable': 503,
  'task.version_incompatible': 409,
  'tool.validation_failed': 422,
  'tool.result_validation_failed': 422,
  'tool.permission_denied': 403,
  'approval.denied': 403,
  'approval.timeout': 408,
  'run.cancelled': 409,
  'run.timeout': 504,
  'run.max_steps_exceeded': 422,
  'run.max_tool_calls_exceeded': 422,
  'run.retry_exhausted': 502,
  'provider.not_installed': 503,
  'provider.disabled': 503,
  'internal.error': 500
};

/** Minimal dependency-free router with JSON bodies and protocol error mapping. */
export class Router {
  private routes: Route[] = [];

  on(method: string, path: string, handler: Handler): this {
    const keys: string[] = [];
    const pattern = new RegExp(
      '^' +
        path
          .split('/')
          .map((seg) => {
            if (seg.startsWith(':')) {
              keys.push(seg.slice(1));
              return '([^/]+)';
            }
            return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          })
          .join('/') +
        '/?$'
    );
    this.routes.push({ method, pattern, keys, handler });
    return this;
  }

  get(path: string, h: Handler) { return this.on('GET', path, h); }
  post(path: string, h: Handler) { return this.on('POST', path, h); }
  put(path: string, h: Handler) { return this.on('PUT', path, h); }
  delete(path: string, h: Handler) { return this.on('DELETE', path, h); }

  /** Returns true when a route matched (response has been written). */
  async dispatch(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://local');
    const route = this.routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
    if (!route) return false;
    const match = url.pathname.match(route.pattern)!;
    const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(match[i + 1]!)]));

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: { code: 'request.invalid', message: 'invalid JSON body', retryable: false } });
      return true;
    }

    const ctx: HttpContext = {
      req,
      res,
      params,
      query: url.searchParams,
      body,
      origin: headerStr(req.headers.origin),
      authorization: headerStr(req.headers.authorization)
    };

    try {
      const result = await route.handler(ctx);
      if (!res.writableEnded && result !== undefined) sendJson(res, 200, result);
      else if (!res.writableEnded) res.end();
    } catch (err) {
      const e = FluxGateError.from(err);
      const status = ERROR_STATUS[e.code] ?? 500;
      if (!res.writableEnded) {
        sendJson(res, status, { error: { ...e.toJSON(), message: redactText(e.message) } });
      }
    }
    return true;
  }
}

export async function readJsonBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE') return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;
  return JSON.parse(text);
}

export function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(body);
}

function headerStr(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/** CORS for app origins: reflective only for configured origins, checked per credential in handlers. */
export function applyCors(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = headerStr(req.headers.origin);
  if (origin) {
    // Reflect; actual origin authorization happens in AuthService.checkOrigin.
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
    res.setHeader('access-control-allow-headers', 'authorization, content-type, idempotency-key, x-admin-token');
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('access-control-max-age', '600');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return true;
  }
  return false;
}

/**
 * Same-origin requests (pages served by the gateway itself, e.g. the admin
 * UI's App Playground) are not cross-site: treat them as non-browser callers
 * for origin checks. Attacker pages are always cross-origin and still hit
 * the allowlist.
 */
export function effectiveOrigin(req: IncomingMessage, origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  const host = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
  if (host && (origin === `http://${host}` || origin === `https://${host}`)) return undefined;
  return origin;
}

export function isLoopback(req: IncomingMessage): boolean {
  const addr = req.socket.remoteAddress ?? '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}
