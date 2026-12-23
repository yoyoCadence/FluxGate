import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderRunSpec } from '@fluxgate/protocol';
import { CliTimeoutError, spawnJsonl } from '../src/cliUtil.js';
import { CodexProvider } from '../src/codex.js';

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const FAKE = resolve(fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url)));
const saved = { ...process.env };
afterEach(() => {
  for (const k of ['FAKE_CLI_LINES', 'FAKE_CLI_SLEEP_MS', 'FAKE_CLI_EXIT']) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function fake(lines: unknown[], sleepMs = 0, exit = 0) {
  process.env.FAKE_CLI_LINES = JSON.stringify(lines);
  process.env.FAKE_CLI_SLEEP_MS = String(sleepMs);
  process.env.FAKE_CLI_EXIT = String(exit);
}

describe('spawnJsonl', () => {
  it('yields each JSON line of a CLI that finishes', async () => {
    fake([{ a: 1 }, { b: 2 }]);
    const proc = spawnJsonl({ cmd: process.execPath, args: [FAKE], signal: new AbortController().signal, timeoutMs: 10_000 });
    expect(await collect(proc.lines)).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('throws CliTimeoutError when the CLI is killed for running too long, even after some output', async () => {
    fake([{ partial: true }], 30_000);
    const proc = spawnJsonl({ cmd: process.execPath, args: [FAKE], signal: new AbortController().signal, timeoutMs: 300 });
    const seen: unknown[] = [];
    const err = await (async () => {
      try {
        for await (const line of proc.lines) seen.push(line);
      } catch (e) {
        return e;
      }
    })();
    expect(seen).toEqual([{ partial: true }]);
    expect(err).toBeInstanceOf(CliTimeoutError);
  }, 15_000);

  it('ends quietly when the caller aborts', async () => {
    fake([{ partial: true }], 30_000);
    const controller = new AbortController();
    const proc = spawnJsonl({ cmd: process.execPath, args: [FAKE], signal: controller.signal, timeoutMs: 10_000 });
    setTimeout(() => controller.abort(), 200);
    await expect(collect(proc.lines)).resolves.toEqual([{ partial: true }]);
  }, 15_000);
});

// The adapter spawns its cliPath directly with Codex's own argv, which needs an executable script (POSIX only).
describe.skipIf(process.platform === 'win32')('Codex adapter on a CLI timeout', () => {
  it('fails with provider.timeout instead of completing with the partial message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fluxgate-fake-codex-'));
    const cli = join(dir, 'codex');
    writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}"\n`);
    chmodSync(cli, 0o755);
    fake(
      [
        { type: 'thread.started', thread_id: 'th_1' },
        { type: 'item.updated', item: { type: 'agent_message', text: 'half of the ans' } }
      ],
      30_000
    );
    const adapter = new CodexProvider({ enabled: true, cliPath: cli, workspaceDir: dir });
    const spec = {
      runId: 'run_test',
      profile: { profileId: 'codex-test', providerId: 'codex' } as ProviderRunSpec['profile'],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      stream: true,
      timeoutMs: 400
    } satisfies ProviderRunSpec;
    const events = await collect(adapter.execute(spec, { signal: new AbortController().signal, env: 'test', log: () => {} }));
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'provider.timeout', retryable: true });
  }, 15_000);
});
