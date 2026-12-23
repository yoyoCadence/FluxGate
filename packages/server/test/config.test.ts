import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const ENV_KEYS = ['FLUXGATE_ENV', 'FLUXGATE_HOST', 'FLUXGATE_PORT', 'FLUXGATE_DATA_DIR', 'FLUXGATE_RELAY_URL',
  'FLUXGATE_RELAY_GATEWAY_ID', 'FLUXGATE_ENABLE_CLAUDE_CODE', 'FLUXGATE_ENABLE_CODEX'];

describe('loadConfig (FG-013)', () => {
  let dir: string;
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'fg-config-'));
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const write = (cfg: unknown) => writeFileSync(join(dir, 'fluxgate.config.json'), typeof cfg === 'string' ? cfg : JSON.stringify(cfg));

  it('uses safe defaults without a config file', () => {
    const cfg = loadConfig(dir);
    expect(cfg).toMatchObject({ env: 'dev', host: '127.0.0.1', port: 8787, adminAllowRemote: false });
  });

  it('merges the env section over common key by key', () => {
    write({
      common: { maxGlobalConcurrent: 2, facade: { enabled: true, taskId: 'chat.custom' } },
      prod: { port: 8790, facade: { enabled: false } }
    });
    process.env.FLUXGATE_ENV = 'prod';
    const cfg = loadConfig(dir);
    expect(cfg.port).toBe(8790);
    expect(cfg.maxGlobalConcurrent).toBe(2);
    expect(cfg.facade).toEqual({ enabled: false, taskId: 'chat.custom' });   // common's taskId is kept
  });

  it('accepts the example config in every environment', () => {
    const example = join(dirname(fileURLToPath(import.meta.url)), '../../../fluxgate.config.example.json');
    copyFileSync(example, join(dir, 'fluxgate.config.json'));
    for (const env of ['dev', 'test', 'prod']) {
      process.env.FLUXGATE_ENV = env;
      expect(() => loadConfig(dir)).not.toThrow();
    }
  });

  it.each([
    [{ dev: { port: '8787' } }, 'port must be an integer'],
    [{ dev: { port: 70000 } }, 'port must be an integer'],
    [{ common: { maxGlobalConcurrent: 0 } }, 'maxGlobalConcurrent'],
    [{ common: { queueLimit: -1 } }, 'queueLimit'],
    [{ dev: { adminAllowRemote: 'false' } }, 'adminAllowRemote must be true or false'],
    [{ dev: { facade: { taskId: '' } } }, 'facade.taskId'],
    [{ dev: { providers: { codex: { enabled: 'yes' } } } }, 'providers.codex.enabled'],
    [{ dev: { relay: { url: 42 } } }, 'relay.url'],
    [{ dev: [] }, '"dev" must be an object'],
    ['[1, 2]', 'must be a JSON object'],
    ['{ not json', 'not valid JSON']
  ])('refuses %j with a clear message', (cfg, message) => {
    write(cfg);
    expect(() => loadConfig(dir)).toThrow(message);
  });

  it('refuses a port from the environment that is not a number', () => {
    process.env.FLUXGATE_PORT = 'eighty';
    expect(() => loadConfig(dir)).toThrow('port must be an integer');
  });
});
