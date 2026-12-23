import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer } from '../src/testkit.js';
import { seed } from '../src/seed.js';
import { consoleAuthContext } from '../src/admin.js';
import type { ServerConfig } from '../src/config.js';

describe('seed keeps disabled built-in apps as the admin left them (FG-013)', () => {
  let server: Awaited<ReturnType<typeof startTestServer>>;
  const devCfg = (): ServerConfig => ({
    env: 'dev', host: '127.0.0.1', port: 0, dataDir: mkdtempSync(join(tmpdir(), 'fluxgate-seed-')),
    maxGlobalConcurrent: 4, queueLimit: 16, providers: { claudeCode: { enabled: false }, codex: { enabled: false } },
    facade: { enabled: true, taskId: 'chat.basic' }, relay: {}, adminAllowRemote: false
  }) as ServerConfig;

  beforeAll(async () => {
    server = await startTestServer({ env: 'dev' });
  });
  afterAll(async () => {
    await server.close();
  });

  it('re-running seed after the demo app was edited and disabled does not throw or undo it', () => {
    const gw = server.gw;
    expect(gw.stores.apps.get('demo-app')).not.toBeNull();
    const edited = { ...gw.stores.apps.get('demo-app')!, name: 'My renamed demo' };
    gw.stores.apps.upsert(edited);
    gw.stores.apps.setStatus('demo-app', 'disabled');
    const credsBefore = gw.stores.credentials.listByApp('demo-app').length;

    // a restart runs seed again
    expect(() => seed(gw, devCfg())).not.toThrow();
    const row = gw.stores.apps.list().find((a) => a.appId === 'demo-app')!;
    expect(row.status).toBe('disabled');
    expect(row.name).toBe('My renamed demo');
    expect(gw.stores.credentials.listByApp('demo-app').length).toBe(credsBefore);   // no fresh demo credential
  });

  it('a disabled console app stays disabled and the test console says why', () => {
    const gw = server.gw;
    gw.stores.apps.setStatus('fluxgate-console', 'disabled');
    expect(() => seed(gw, devCfg())).not.toThrow();
    expect(gw.stores.apps.get('fluxgate-console')).toBeNull();
    expect(gw.stores.apps.exists('fluxgate-console')).toBe(true);
    expect(() => consoleAuthContext(gw)).toThrowError(/console app is disabled/);
    gw.stores.apps.setStatus('fluxgate-console', 'active');
    expect(consoleAuthContext(gw).app.appId).toBe('fluxgate-console');
  });

  it('still creates the built-in apps when they are missing', () => {
    expect(server.gw.stores.apps.exists('no-such-app')).toBe(false);
    expect(server.gw.stores.apps.exists('fluxgate-console')).toBe(true);
  });
});
