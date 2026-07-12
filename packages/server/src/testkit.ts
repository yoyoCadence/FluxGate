import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFluxGateServer, type FluxGateServer } from './app.js';
import type { ServerConfig } from './config.js';

/**
 * Test helper: boots a full FluxGate server on an ephemeral loopback port
 * with an in-memory database and the deterministic mock provider. Used by
 * package tests and the end-to-end sample-app test — no real quota spent.
 */
export async function startTestServer(patch: Partial<ServerConfig> = {}): Promise<FluxGateServer & { baseUrl: string }> {
  const cfg: ServerConfig = {
    env: 'test',
    host: '127.0.0.1',
    port: 0,
    dataDir: mkdtempSync(join(tmpdir(), 'fluxgate-test-')),
    maxGlobalConcurrent: 4,
    queueLimit: 16,
    providers: { claudeCode: { enabled: false }, codex: { enabled: false } },
    facade: { enabled: true, taskId: 'chat.basic' },
    relay: {},
    adminAllowRemote: false,
    ...patch
  };
  const server = createFluxGateServer(cfg, { dbPath: ':memory:', quiet: true });
  await new Promise<void>((resolve) => server.http.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.port()}`;
  return Object.assign(server, { baseUrl });
}
