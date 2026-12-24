import {
  emptyCapabilities,
  type CapabilitySet,
  type ConnectionProfile,
  type ProviderAdapter,
  type ProviderEvent,
  type ProviderRunContext,
  type ProviderRunSpec
} from '@fluxgate/protocol';
import { CliTimeoutError, checkCliVersion, spawnJsonl } from './cliUtil.js';

/**
 * Claude Code subscription runtime — uses the user's own logged-in Claude
 * Code CLI in its OFFICIAL non-interactive mode:
 *   claude -p --output-format stream-json --include-partial-messages
 *
 * Boundaries (spec 一):
 * - FluxGate never reads, copies or refreshes Claude OAuth tokens; login is
 *   owned entirely by the official CLI (`claude /login`).
 * - Built-in tools are disabled (`--tools ""`) so a gateway text task cannot
 *   touch the local filesystem; this adapter is NOT a coding-agent bridge.
 * - This integration is feature-flagged (disabled by default) and shows a
 *   licensing warning in the UI. Terms may change — re-check the official
 *   docs before enabling, and prefer the Anthropic API profile for anything
 *   the subscription terms don't clearly allow.
 */
export class ClaudeCodeProvider implements ProviderAdapter {
  readonly info = {
    providerId: 'claude-code',
    name: 'Claude Code (subscription)',
    vendor: 'Anthropic',
    integration: 'official_cli' as const,
    notes:
      'Official claude CLI print mode (stream-json). Uses your Claude subscription. Login is managed by the CLI itself; FluxGate never touches OAuth tokens. Feature-flagged.'
  };

  constructor(
    private opts: {
      enabled: boolean;
      cliPath?: string;
      workspaceDir?: string;
    }
  ) {}

  private get cmd(): string {
    return this.opts.cliPath ?? 'claude';
  }

  capabilities(_profile: ConnectionProfile): CapabilitySet {
    return emptyCapabilities({
      text: true,
      streaming: true,
      structuredOutput: 'emulated',
      tools: false, // FluxGate tool protocol is not bridged into the CLI (future: MCP)
      codingAgent: false, // built-in tools deliberately disabled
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
        detail: 'Feature flag providers.claudeCode.enabled is off. Enable it in Settings after reviewing the subscription-usage warning.',
        checkedAt
      };
    }
    const v = checkCliVersion(this.cmd);
    return {
      available: profile.enabled && v.installed,
      installed: v.installed,
      version: v.version,
      loggedIn: 'unknown' as const, // no official status probe without spending quota; use Connection Test
      enabled: profile.enabled,
      detail: v.installed
        ? 'Login state unknown until a Connection Test run. If runs fail with a login error, run `claude` and use /login.'
        : `claude CLI not found (${v.detail ?? 'not installed'})`,
      checkedAt
    };
  }

  async *execute(spec: ProviderRunSpec, ctx: ProviderRunContext): AsyncIterable<ProviderEvent> {
    if (!this.opts.enabled) {
      yield { type: 'error', code: 'feature.disabled', message: 'Claude Code provider is disabled by feature flag', retryable: false };
      return;
    }
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', ''];
    if (spec.model) args.push('--model', spec.model);
    if (spec.providerSessionId) args.push('--resume', spec.providerSessionId);

    // The CLI takes one prompt; when not resuming we inline the transcript.
    const prompt = spec.providerSessionId
      ? lastUser(spec)
      : [
          spec.system ? `<instructions>\n${spec.system}\n</instructions>` : '',
          ...spec.messages.map((m) => (m.role === 'user' ? `User: ${m.content}` : m.role === 'assistant' ? `Assistant: ${m.content}` : '')),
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

    let streamedText = '';
    let finalText: string | undefined;
    let sawResult = false;
    try {
      for await (const raw of proc.lines) {
        const ev = raw as Record<string, unknown>;
        const type = ev.type as string;
        if (type === 'system' && ev.subtype === 'init') {
          if (typeof ev.session_id === 'string') yield { type: 'session', providerSessionId: ev.session_id };
          if (typeof ev.model === 'string') yield { type: 'model', model: ev.model };
        } else if (type === 'stream_event') {
          const inner = ev.event as Record<string, unknown> | undefined;
          if (inner?.type === 'content_block_delta') {
            const delta = inner.delta as Record<string, unknown> | undefined;
            if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
              streamedText += delta.text;
              yield { type: 'text_delta', text: delta.text };
            }
          }
        } else if (type === 'result') {
          sawResult = true;
          if (typeof ev.session_id === 'string') yield { type: 'session', providerSessionId: ev.session_id };
          const usage = ev.usage as Record<string, number> | undefined;
          if (usage) {
            yield {
              type: 'usage',
              usage: {
                inputTokens: usage.input_tokens ?? 0,
                outputTokens: usage.output_tokens ?? 0,
                cachedInputTokens: usage.cache_read_input_tokens,
                costUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
                providerReported: true
              }
            };
          }
          if (ev.is_error === true || (typeof ev.subtype === 'string' && ev.subtype.startsWith('error'))) {
            const msg = typeof ev.result === 'string' ? ev.result : String(ev.subtype);
            yield { type: 'error', code: mapCliError(msg), message: `claude CLI: ${msg}`.slice(0, 500), retryable: false };
            return;
          }
          if (typeof ev.result === 'string') finalText = ev.result;
        }
      }
    } catch (err) {
      if (ctx.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof CliTimeoutError) {
        yield { type: 'error', code: 'provider.timeout', message: msg, retryable: true };
        return;
      }
      yield { type: 'error', code: mapCliError(msg), message: msg.slice(0, 500), retryable: false };
      return;
    }
    // the result event is the terminal one: streamed text without it is a cut-off answer
    if (!sawResult) {
      yield {
        type: 'error',
        code: 'provider.error',
        message: streamedText ? 'claude CLI ended before its result event (partial answer dropped)' : 'claude CLI produced no result event',
        retryable: true
      };
      return;
    }
    yield { type: 'done', finalText: finalText ?? streamedText, stopReason: 'end' };
  }
}

function lastUser(spec: ProviderRunSpec): string {
  return [...spec.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
}

function mapCliError(msg: string): string {
  const m = msg.toLowerCase();
  if (m.includes('log in') || m.includes('login') || m.includes('authent') || m.includes('api key')) return 'provider.not_logged_in';
  if (m.includes('rate limit') || m.includes('limit reached')) return 'provider.rate_limited';
  if (m.includes('usage limit') || m.includes('quota')) return 'provider.quota_exhausted';
  return 'provider.error';
}
