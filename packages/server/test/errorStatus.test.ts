import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { ERROR_CODES, FluxGateError } from '@fluxgate/protocol';
import { ERROR_STATUS, Router } from '../src/http.js';

describe('HTTP error mapping contract', () => {
  it('gives every closed error code an HTTP status, and only internal.error is a 500', () => {
    for (const code of ERROR_CODES) {
      const status = ERROR_STATUS[code];
      expect(status, code).toBeGreaterThanOrEqual(400);
      expect(status, code).toBeLessThan(600);
      if (code !== 'internal.error') expect(status, code).not.toBe(500);
    }
    expect(Object.keys(ERROR_STATUS).sort()).toEqual([...ERROR_CODES].sort());
  });

  it('answers each code with its mapped status and the error body', async () => {
    const router = new Router();
    router.get('/boom/:code', (ctx) => {
      throw new FluxGateError(ctx.params.code as never, 'boom');
    });
    const server = createServer((req, res) => void router.dispatch(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      for (const code of ERROR_CODES) {
        const res = await fetch(`http://127.0.0.1:${port}/boom/${code}`);
        expect(res.status, code).toBe(ERROR_STATUS[code]);
        expect(((await res.json()) as any).error.code).toBe(code);
      }
    } finally {
      server.close();
    }
  });
});
