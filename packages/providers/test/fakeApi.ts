import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: any;
}

export type Reply =
  | { sse: Array<{ event?: string; data: unknown }>; hangUpAfter?: number }
  | { status: number; json: unknown; headers?: Record<string, string> };

/**
 * A local stand-in for a vendor API: the official SDK talks to it over HTTP through `baseUrl`, so the adapter's
 * real request building and SSE parsing run end to end without network access or quota.
 */
export async function fakeApi(reply: (req: Recorded) => Reply) {
  const requests: Recorded[] = [];
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const rec: Recorded = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
    requests.push(rec);
    const r = reply(rec);
    if ('status' in r) {
      res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) });
      res.end(JSON.stringify(r.json));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    r.sse.forEach((e, i) => {
      if (r.hangUpAfter !== undefined && i >= r.hangUpAfter) return;
      res.write((e.event ? `event: ${e.event}\n` : '') + `data: ${JSON.stringify(e.data)}\n\n`);
    });
    if (r.hangUpAfter !== undefined) res.destroy();
    else res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}

export async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const e of it) out.push(e);
  return out;
}
