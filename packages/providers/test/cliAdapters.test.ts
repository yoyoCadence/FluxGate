import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderEvent, ProviderRunSpec } from '@fluxgate/protocol';
import { CodexProvider } from '../src/codex.js';
import { ClaudeCodeProvider } from '../src/claudeCode.js';

// Contract tests for the two subscription CLI adapters (FG-010 / FG-011): a fake CLI prints recorded
// JSONL, records argv and stdin, and exits with a chosen code. The adapters spawn cliPath directly, so the
// fake is a POSIX shell script.

const FAKE = resolve(fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url)));
const KEYS = ['FAKE_CLI_LINES', 'FAKE_CLI_SLEEP_MS', 'FAKE_CLI_EXIT', 'FAKE_CLI_RECORD'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

async function collect(it: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

function fakeCli(name: string, lines: unknown[], exit = 0) {
  const dir = mkdtempSync(join(tmpdir(), `fluxgate-fake-${name}-`));
  const cli = join(dir, name);
  writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(cli, 0o755);
  const record = join(dir, 'record.json');
  process.env.FAKE_CLI_LINES = JSON.stringify(lines);
  process.env.FAKE_CLI_SLEEP_MS = '0';
  process.env.FAKE_CLI_EXIT = String(exit);
  process.env.FAKE_CLI_RECORD = record;
  return { dir, cli, recorded: () => JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; stdin: string; outputSchema: unknown } };
}

function spec(patch: Partial<ProviderRunSpec> = {}): ProviderRunSpec {
  return {
    runId: 'run_test',
    profile: { profileId: 'cli-test', providerId: 'codex' } as ProviderRunSpec['profile'],
    system: 'Be brief.',
    messages: [
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second question' }
    ],
    tools: [],
    stream: true,
    timeoutMs: 10_000,
    ...patch
  } as ProviderRunSpec;
}
const ctx = () => ({ signal: new AbortController().signal, env: 'test', log: () => {} }) as never;
const terminal = (events: ProviderEvent[]) => events.filter((e) => e.type === 'done' || e.type === 'error');

describe.skipIf(process.platform === 'win32')('Codex CLI adapter', () => {
  const codex = (cli: string, dir: string) => new CodexProvider({ enabled: true, cliPath: cli, workspaceDir: dir });

  it('streams the agent message as deltas and finishes on turn.completed', async () => {
    const f = fakeCli('codex', [
      { type: 'thread.started', thread_id: 'th_1' },
      { type: 'turn.started' },
      { type: 'item.updated', item: { type: 'agent_message', text: 'Hel' } },
      { type: 'item.updated', item: { type: 'agent_message', text: 'Hello' } },
      { type: 'item.completed', item: { type: 'agent_message', text: 'Hello world' } },
      { type: 'turn.completed', usage: { input_tokens: 12, cached_input_tokens: 4, output_tokens: 3 } }
    ]);
    const events = await collect(codex(f.cli, f.dir).execute(spec({ model: 'gpt-5-codex' }), ctx()));
    expect(events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text)).toEqual(['Hel', 'lo', ' world']);
    expect(events).toContainEqual({ type: 'session', providerSessionId: 'th_1' });
    expect(events).toContainEqual({ type: 'usage', usage: { inputTokens: 12, outputTokens: 3, cachedInputTokens: 4, providerReported: true } });
    expect(terminal(events)).toEqual([{ type: 'done', finalText: 'Hello world', stopReason: 'end' }]);

    const { argv, stdin } = f.recorded();
    expect(argv[0]).toBe('exec');
    for (const flag of ['--json', '--skip-git-repo-check', '--ignore-user-config', '--color']) expect(argv).toContain(flag);
    expect(argv[argv.indexOf('--sandbox') + 1]).toBe('read-only');
    expect(argv[argv.indexOf('-m') + 1]).toBe('gpt-5-codex');
    expect(argv).not.toContain('resume');
    // a new thread gets the instructions and the whole transcript on stdin
    expect(stdin).toContain('<instructions>\nBe brief.\n</instructions>');
    expect(stdin).toContain('User: first question\n\nAssistant: first answer\n\nUser: second question');
  });

  it('resumes a thread with only the latest user message', async () => {
    const f = fakeCli('codex', [
      { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
      { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }
    ]);
    const events = await collect(codex(f.cli, f.dir).execute(spec({ providerSessionId: 'th_9' }), ctx()));
    expect(terminal(events)).toEqual([{ type: 'done', finalText: 'ok', stopReason: 'end' }]);
    const { argv, stdin } = f.recorded();
    expect(argv[argv.indexOf('resume') + 1]).toBe('th_9');
    expect(stdin).toBe('second question');
  });

  it('passes the output schema as a file and removes it afterwards', async () => {
    const schema = { type: 'object', required: ['n'], properties: { n: { type: 'number' } } };
    const f = fakeCli('codex', [
      { type: 'item.completed', item: { type: 'agent_message', text: '{"n":1}' } },
      { type: 'turn.completed' }
    ]);
    await collect(codex(f.cli, f.dir).execute(spec({ outputSchema: schema }), ctx()));
    const { argv, outputSchema } = f.recorded();
    expect(outputSchema).toEqual(schema);
    expect(existsSync(argv[argv.indexOf('--output-schema') + 1]!)).toBe(false);
  });

  it('maps turn.failed to a closed error code and never completes', async () => {
    const f = fakeCli('codex', [
      { type: 'item.updated', item: { type: 'agent_message', text: 'partial' } },
      { type: 'turn.failed', error: { message: "You've hit your usage limit." } }
    ]);
    const events = await collect(codex(f.cli, f.dir).execute(spec(), ctx()));
    expect(terminal(events)).toEqual([{ type: 'error', code: 'provider.quota_exhausted', message: "You've hit your usage limit.", retryable: false }]);
  });

  it('fails a stream that ends without turn.completed instead of returning the partial message', async () => {
    const f = fakeCli('codex', [{ type: 'item.updated', item: { type: 'agent_message', text: 'half an ans' } }]);
    const events = await collect(codex(f.cli, f.dir).execute(spec(), ctx()));
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(terminal(events)).toEqual([{ type: 'error', code: 'provider.error', message: 'codex ended before the turn completed', retryable: true }]);
  });

  it('fails when the CLI exits non-zero after partial output', async () => {
    const f = fakeCli('codex', [{ type: 'item.updated', item: { type: 'agent_message', text: 'half an ans' } }], 1);
    const events = await collect(codex(f.cli, f.dir).execute(spec(), ctx()));
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(terminal(events)).toHaveLength(1);
    expect(terminal(events)[0]).toMatchObject({ type: 'error', code: 'provider.error' });
    expect((terminal(events)[0] as { message: string }).message).toMatch(/exited with code 1 after partial output/);
  });
});

describe.skipIf(process.platform === 'win32')('Claude Code CLI adapter', () => {
  const claude = (cli: string, dir: string) => new ClaudeCodeProvider({ enabled: true, cliPath: cli, workspaceDir: dir });

  it('streams text deltas and finishes on the result event with usage and cost', async () => {
    const f = fakeCli('claude', [
      { type: 'system', subtype: 'init', session_id: 'sess_1', model: 'claude-test' },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi ' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'there' } } },
      { type: 'result', subtype: 'success', session_id: 'sess_1', result: 'Hi there', total_cost_usd: 0.0123,
        usage: { input_tokens: 20, output_tokens: 2, cache_read_input_tokens: 5 } }
    ]);
    const events = await collect(claude(f.cli, f.dir).execute(spec({ model: 'sonnet' }), ctx()));
    expect(events).toContainEqual({ type: 'session', providerSessionId: 'sess_1' });
    expect(events).toContainEqual({ type: 'model', model: 'claude-test' });
    expect(events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text)).toEqual(['Hi ', 'there']);
    expect(events).toContainEqual({ type: 'usage', usage: { inputTokens: 20, outputTokens: 2, cachedInputTokens: 5, costUsd: 0.0123, providerReported: true } });
    expect(terminal(events)).toEqual([{ type: 'done', finalText: 'Hi there', stopReason: 'end' }]);

    const { argv, stdin } = f.recorded();
    expect(argv.slice(0, 3)).toEqual(['-p', '--output-format', 'stream-json']);
    expect(argv[argv.indexOf('--tools') + 1]).toBe('');   // no built-in tools
    expect(argv[argv.indexOf('--model') + 1]).toBe('sonnet');
    expect(argv).not.toContain('--resume');
    expect(stdin).toContain('User: second question');
  });

  it('resumes with --resume and only the latest user message', async () => {
    const f = fakeCli('claude', [{ type: 'result', subtype: 'success', result: 'ok' }]);
    await collect(claude(f.cli, f.dir).execute(spec({ providerSessionId: 'sess_7' }), ctx()));
    const { argv, stdin } = f.recorded();
    expect(argv[argv.indexOf('--resume') + 1]).toBe('sess_7');
    expect(stdin).toBe('second question');
  });

  it('maps an error result to a closed code', async () => {
    const f = fakeCli('claude', [{ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' }]);
    const events = await collect(claude(f.cli, f.dir).execute(spec(), ctx()));
    expect(terminal(events)).toEqual([{ type: 'error', code: 'provider.not_logged_in', message: 'claude CLI: Invalid API key · Please run /login', retryable: false }]);
  });

  it('fails a stream that ends without its result event instead of returning the partial text', async () => {
    const f = fakeCli('claude', [
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'half an ans' } } }
    ]);
    const events = await collect(claude(f.cli, f.dir).execute(spec(), ctx()));
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(terminal(events)).toEqual([{ type: 'error', code: 'provider.error', message: 'claude CLI ended before its result event (partial answer dropped)', retryable: true }]);
  });
});
