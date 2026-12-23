import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  emptyCapabilities,
  type CapabilitySet,
  type ConnectionProfile,
  type ProviderAdapter,
  type ProviderEvent,
  type ProviderRunContext,
  type ProviderRunSpec
} from '@fluxgate/protocol';
import { CliTimeoutError, checkCliVersion, runCliOnce, spawnJsonl } from './cliUtil.js';

/**
 * Codex subscription runtime — uses the user's logged-in Codex CLI via its
 * OFFICIAL programmatic interface: `codex exec --json` (JSONL events) with
 * `--output-schema` for structured final responses and `codex exec resume`
 * for session continuity.
 *
 * Boundaries (spec 一):
 * - Login/OAuth is owned by `codex login`; FluxGate never reads or forwards
 *   ChatGPT credentials, it only checks `codex login status` exit code.
 * - Runs are sandboxed read-only (`--sandbox read-only`) in a scratch
 *   workspace; FluxGate tasks cannot write to your filesystem through Codex.
 * - Feature-flagged (disabled by default) with a licensing warning in the UI.
 */
export class CodexProvider implements ProviderAdapter {
  readonly info = {
    providerId: 'codex',
    name: 'Codex CLI (ChatGPT subscription)',
    vendor: 'OpenAI',
    integration: 'official_cli' as const,
    notes:
      'Official codex exec --json interface. Uses your ChatGPT subscription Codex quota. Login is managed by `codex login`; FluxGate never touches OAuth tokens. Feature-flagged.'
  };

  constructor(
    private opts: {
      enabled: boolean;
      cliPath?: string;
      workspaceDir?: string;
    }
  ) {}

  private get cmd(): string {
    return this.opts.cliPath ?? 'codex';
  }

  capabilities(_profile: ConnectionProfile): CapabilitySet {
    return emptyCapabilities({
      text: true,
      streaming: true,
      structuredOutput: true, // --output-schema; gateway still validates
      tools: false, // FluxGate tool protocol is not bridged into codex (future: MCP)
      codingAgent: false, // sandboxed read-only scratch dir; not a repo agent here
      sessionResume: true,
      cancellation: true,
      usage: true
    });
  }

  async checkAvailability(profile: ConnectionProfile) {
    const checkedAt = new Date().toISOString();
    if (!this.opts.enabled) {
      return {
        available: false,
        enabled: false,
        detail: 'Feature flag providers.codex.enabled is off. Enable it in Settings after reviewing the subscription-usage warning.',
        checkedAt
      };
    }
    const v = checkCliVersion(this.cmd);
    if (!v.installed) {
      return { available: false, installed: false, enabled: profile.enabled, detail: `codex CLI not found (${v.detail ?? ''})`, checkedAt };
    }
    const login = runCliOnce(this.cmd, ['login', 'status']);
    const loggedIn = login.status === 0;
    return {
      available: profile.enabled && loggedIn,
      installed: true,
      version: v.version,
      loggedIn,
      enabled: profile.enabled,
      detail: loggedIn ? (login.stdout.trim() || undefined) : 'Not logged in — run `codex login`.',
      checkedAt
    };
  }

  async *execute(spec: ProviderRunSpec, ctx: ProviderRunContext): AsyncIterable<ProviderEvent> {
    if (!this.opts.enabled) {
      yield { type: 'error', code: 'feature.disabled', message: 'Codex provider is disabled by feature flag', retryable: false };
      return;
    }

    const args = ['exec'];
    if (spec.providerSessionId) args.push('resume', spec.providerSessionId);
    // --ignore-user-config isolates gateway runs from the user's personal
    // ~/.codex/config.toml (model pins, hooks, MCP servers); auth is unaffected.
    args.push('--json', '--skip-git-repo-check', '--ignore-user-config', '--sandbox', 'read-only', '--color', 'never');
    if (spec.model) args.push('-m', spec.model);

    let schemaDir: string | null = null;
    if (spec.outputSchema) {
      schemaDir = mkdtempSync(join(tmpdir(), 'fluxgate-codex-'));
      const schemaFile = join(schemaDir, 'schema.json');
      writeFileSync(schemaFile, JSON.stringify(spec.outputSchema), 'utf8');
      args.push('--output-schema', schemaFile);
    }

    const prompt = spec.providerSessionId
      ? lastUser(spec)
      : [
          spec.system ? `<instructions>\n${spec.system}\n</instructions>` : '',
          ...spec.messages.map((m) => (m.role === 'user' ? `User: ${m.content}` : m.role === 'assistant' ? `Assistant: ${m.content}` : ''))
        ]
          .filter(Boolean)
          .join('\n\n');

    const proc = spawnJsonl({
      cmd: this.cmd,
      args,
      stdinData: prompt,
      cwd: this.opts.workspaceDir,
      signal: ctx.signal,
      timeoutMs: spec.timeoutMs
    });

    let emitted = ''; // text already surfaced as deltas
    let finalText = '';
    let turnCompleted = false; // codex's terminal event; without it the text so far is partial
    try {
      for await (const raw of proc.lines) {
        const ev = raw as Record<string, unknown>;
        const type = ev.type as string;
        if (type === 'thread.started' && typeof ev.thread_id === 'string') {
          yield { type: 'session', providerSessionId: ev.thread_id };
        } else if (type === 'item.updated' || type === 'item.completed') {
          const item = ev.item as Record<string, unknown> | undefined;
          if (item && (item.type === 'agent_message' || item.item_type === 'agent_message')) {
            const text = typeof item.text === 'string' ? item.text : '';
            if (text.startsWith(emitted) && text.length > emitted.length) {
              const delta = text.slice(emitted.length);
              emitted = text;
              yield { type: 'text_delta', text: delta };
            } else if (!emitted && text) {
              emitted = text;
              yield { type: 'text_delta', text };
            }
            if (type === 'item.completed' && text) finalText = text;
          }
        } else if (type === 'turn.completed') {
          turnCompleted = true;
          const usage = ev.usage as Record<string, number> | undefined;
          if (usage) {
            yield {
              type: 'usage',
              usage: {
                inputTokens: usage.input_tokens ?? 0,
                outputTokens: usage.output_tokens ?? 0,
                cachedInputTokens: usage.cached_input_tokens,
                providerReported: true
              }
            };
          }
        } else if (type === 'turn.failed' || type === 'error') {
          const message = String((ev.error as Record<string, unknown> | undefined)?.message ?? ev.message ?? 'codex turn failed');
          yield { type: 'error', code: mapCodexError(message), message: message.slice(0, 500), retryable: false };
          return;
        }
      }
    } catch (err) {
      if (ctx.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof CliTimeoutError) {
        yield { type: 'error', code: 'provider.timeout', message: msg, retryable: true };
        return;
      }
      yield { type: 'error', code: mapCodexError(msg), message: msg.slice(0, 500), retryable: false };
      return;
    } finally {
      if (schemaDir) rmSync(schemaDir, { recursive: true, force: true });
    }

    if (!turnCompleted) {
      yield { type: 'error', code: 'provider.error', message: 'codex ended before the turn completed', retryable: true };
      return;
    }
    if (!finalText && !emitted) {
      yield { type: 'error', code: 'provider.error', message: 'codex produced no agent message', retryable: true };
      return;
    }
    yield { type: 'done', finalText: finalText || emitted, stopReason: 'end' };
  }
}

function lastUser(spec: ProviderRunSpec): string {
  return [...spec.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
}

function mapCodexError(msg: string): string {
  const m = msg.toLowerCase();
  if (m.includes('login') || m.includes('not authenticated') || m.includes('unauthorized')) return 'provider.not_logged_in';
  if (m.includes('rate limit')) return 'provider.rate_limited';
  if (m.includes('usage limit') || m.includes('quota')) return 'provider.quota_exhausted';
  return 'provider.error';
}
