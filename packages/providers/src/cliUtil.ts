import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';

/**
 * Helpers for official-CLI providers (Claude Code, Codex). We only speak the
 * CLIs' official machine interfaces (JSONL / --json); no terminal screen
 * scraping. Prompts travel over stdin to avoid shell quoting entirely.
 */
const SAFE_ARG = /^[A-Za-z0-9@._:\/\\+=,-]*$/;

export function assertSafeArgs(args: string[]): void {
  for (const a of args) {
    if (!SAFE_ARG.test(a)) throw new Error(`unsafe CLI argument rejected: ${JSON.stringify(a)}`);
  }
}

export interface CliVersionResult {
  installed: boolean;
  version?: string;
  detail?: string;
}

export function checkCliVersion(cmd: string, args: string[] = ['--version']): CliVersionResult {
  try {
    const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000 });
    if (res.error) return { installed: false, detail: res.error.message };
    if (res.status !== 0) return { installed: false, detail: (res.stderr || res.stdout || '').trim().slice(0, 300) };
    return { installed: true, version: (res.stdout || '').trim().split('\n')[0] };
  } catch (err) {
    return { installed: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export function runCliOnce(cmd: string, args: string[], timeoutMs = 15_000): { status: number | null; stdout: string; stderr: string } {
  assertSafeArgs(args);
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** Thrown by a JSONL stream whose CLI was killed for running past its timeout: its output is incomplete. */
export class CliTimeoutError extends Error {
  constructor(cmd: string, timeoutMs: number) {
    super(`CLI '${cmd}' did not finish within ${timeoutMs}ms; its output was cut off`);
    this.name = 'CliTimeoutError';
  }
}

export interface JsonlProcess {
  lines: AsyncGenerator<unknown>;
  child: ChildProcess;
}

/**
 * Spawns a CLI, writes `stdinData`, and yields each parsed JSON line from
 * stdout. Kills the process when `signal` aborts or on timeout. Non-JSON
 * stdout lines are ignored (some CLIs print banners); stderr is collected
 * and surfaced when the process exits non-zero without emitting output.
 */
export function spawnJsonl(opts: {
  cmd: string;
  args: string[];
  stdinData?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  signal: AbortSignal;
  timeoutMs: number;
}): JsonlProcess {
  assertSafeArgs(opts.args);
  if (opts.cwd) mkdirSync(opts.cwd, { recursive: true }); // a missing cwd surfaces as a misleading spawn ENOENT
  const child = spawn(opts.cmd, opts.args, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  // A spawn failure (binary missing) emits 'error' on the child; without a
  // handler that would crash the whole gateway process.
  let spawnError: Error | null = null;
  child.on('error', (err) => { spawnError = err; });
  child.stdin?.on('error', () => { /* EPIPE when the CLI exits early */ });

  const stderrChunks: string[] = [];
  child.stderr?.on('data', (d: Buffer) => {
    if (stderrChunks.join('').length < 16_384) stderrChunks.push(d.toString('utf8'));
  });

  if (opts.stdinData !== undefined) {
    child.stdin?.write(opts.stdinData);
  }
  child.stdin?.end();

  const kill = () => {
    try {
      child.kill();
      // escalate on Windows where SIGTERM may be ignored by wrappers
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 2000).unref();
    } catch { /* already dead */ }
  };
  const onAbort = () => kill();
  opts.signal.addEventListener('abort', onAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, opts.timeoutMs);
  timer.unref();

  async function* generate(): AsyncGenerator<unknown> {
    let buffer = '';
    let sawAny = false;
    try {
      if (spawnError) throw new Error(`failed to launch CLI '${opts.cmd}': ${(spawnError as Error).message}`);
      for await (const chunk of child.stdout!) {
        buffer += (chunk as Buffer).toString('utf8');
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          try {
            yield JSON.parse(line);
            sawAny = true;
          } catch {
            /* non-JSON banner line — ignore */
          }
        }
      }
      if (buffer.trim()) {
        try { yield JSON.parse(buffer.trim()); sawAny = true; } catch { /* trailing junk */ }
      }
      if (spawnError) throw new Error(`failed to launch CLI '${opts.cmd}': ${(spawnError as Error).message}`);
      const code: number | null = child.exitCode ?? (await new Promise((r) => child.once('close', r)));
      if (opts.signal.aborted) return;
      // output before a timeout kill is partial: never let it end like a normal run
      if (timedOut) throw new CliTimeoutError(opts.cmd, opts.timeoutMs);
      // a crash after some output is still a crash: the lines so far are not a whole answer
      if (code !== 0) {
        throw new Error(`CLI exited with code ${code}${sawAny ? ' after partial output' : ''}: ${stderrChunks.join('').trim().slice(0, 500) || 'no output'}`);
      }
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
      kill();
    }
  }

  return { lines: generate(), child };
}
