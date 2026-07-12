import {
  emptyCapabilities,
  type CapabilitySet,
  type ConnectionProfile,
  type ProviderAdapter,
  type ProviderEvent,
  type ProviderRunContext,
  type ProviderRunSpec
} from '@fluxgate/protocol';

/**
 * Deterministic mock provider (spec 十二). Drives tests, fixtures and
 * out-of-the-box demos without spending real quota. Behaviour is scripted by
 * the final user message:
 *
 *   MOCK:ERROR:<code>[:<retryable>]  → provider error event
 *   MOCK:SLEEP:<ms>[:<text>]         → delay then reply
 *   MOCK:TOOL:<name>:<jsonArgs>      → request a tool call (round 1),
 *                                      then summarize its result (round 2)
 *   MOCK:JSON:<json>                 → reply with the JSON verbatim
 *   MOCK:BADJSON                     → reply with invalid JSON once, then a
 *                                      valid {} on the repair round
 *   anything else                    → "echo: <message>" streamed in chunks
 */
export class MockProvider implements ProviderAdapter {
  readonly info = {
    providerId: 'mock',
    name: 'Mock Provider',
    vendor: 'FluxGate',
    integration: 'mock' as const,
    notes: 'Deterministic provider for tests, demos and fixtures. Never spends real quota.'
  };

  capabilities(_profile: ConnectionProfile): CapabilitySet {
    return emptyCapabilities({
      text: true,
      streaming: true,
      structuredOutput: 'emulated',
      tools: true,
      sessionResume: true,
      cancellation: true,
      usage: true
    });
  }

  async checkAvailability(profile: ConnectionProfile) {
    return {
      available: profile.enabled,
      installed: true,
      version: 'mock-1',
      loggedIn: true as const,
      enabled: profile.enabled,
      checkedAt: new Date().toISOString()
    };
  }

  async listModels() {
    return [{ id: 'mock-small' }, { id: 'mock-large' }];
  }

  async *execute(spec: ProviderRunSpec, ctx: ProviderRunContext): AsyncIterable<ProviderEvent> {
    // The directive may sit earlier in the transcript (e.g. during a repair
    // round the last user message is the gateway's validation feedback).
    const users = spec.messages.filter((m) => m.role === 'user');
    const lastUser = users.at(-1)?.content ?? '';
    const directive = [...users].reverse().find((m) => m.content.startsWith('MOCK:'))?.content ?? lastUser;
    yield { type: 'session', providerSessionId: spec.providerSessionId ?? `mock-sess-${spec.runId}` };
    yield { type: 'model', model: spec.model ?? 'mock-small' };

    const usage = () => ({
      inputTokens: Math.ceil(lastUser.length / 4),
      outputTokens: 16,
      providerReported: true
    });

    // tool round 2: results present → summarize
    const lastRound = spec.toolRounds?.[spec.toolRounds.length - 1];
    if (lastRound && lastRound.exchanges.length > 0) {
      const summary = lastRound.exchanges
        .map((e) => `${e.call.name}=${e.result.status}:${JSON.stringify(e.result.output ?? e.result.error ?? null)}`)
        .join('; ');
      const text = spec.outputSchema ? JSON.stringify({ toolSummary: summary }) : `tool results: ${summary}`;
      yield { type: 'text_delta', text };
      yield { type: 'usage', usage: usage() };
      yield { type: 'done', finalText: text, stopReason: 'end' };
      return;
    }

    if (directive.startsWith('MOCK:ERROR:')) {
      const [, , code, retryable] = directive.split(':');
      yield { type: 'error', code: code || 'provider.error', message: `mock error ${code}`, retryable: retryable === 'true' };
      return;
    }

    if (directive.startsWith('MOCK:SLEEP:')) {
      const parts = directive.split(':');
      const ms = Number(parts[2] ?? '100');
      await sleep(ms, ctx.signal);
      const text = parts.slice(3).join(':') || 'slept';
      yield { type: 'text_delta', text };
      yield { type: 'usage', usage: usage() };
      yield { type: 'done', finalText: text, stopReason: 'end' };
      return;
    }

    if (directive.startsWith('MOCK:TOOL:')) {
      const rest = directive.slice('MOCK:TOOL:'.length);
      const sep = rest.indexOf(':');
      const name = sep >= 0 ? rest.slice(0, sep) : rest;
      const argsRaw = sep >= 0 ? rest.slice(sep + 1) : '{}';
      let args: unknown = {};
      try { args = JSON.parse(argsRaw); } catch { args = { raw: argsRaw }; }
      yield {
        type: 'tool_call',
        call: { callId: `call-${spec.runId}-${(spec.toolRounds?.length ?? 0) + 1}`, name, arguments: args }
      };
      yield { type: 'usage', usage: usage() };
      yield { type: 'done', stopReason: 'tool_calls' };
      return;
    }

    if (directive.startsWith('MOCK:JSON:')) {
      const text = directive.slice('MOCK:JSON:'.length);
      yield { type: 'text_delta', text };
      yield { type: 'usage', usage: usage() };
      yield { type: 'done', finalText: text, stopReason: 'end' };
      return;
    }

    if (directive.startsWith('MOCK:BADJSON')) {
      const isRepair = spec.messages.some((m) => m.content.includes('failed JSON Schema validation'));
      const text = isRepair ? '{}' : 'this is not json {';
      yield { type: 'text_delta', text };
      yield { type: 'usage', usage: usage() };
      yield { type: 'done', finalText: text, stopReason: 'end' };
      return;
    }

    // default: echo, streamed in 8-char chunks
    const reply = spec.outputSchema ? JSON.stringify({ echo: lastUser }) : `echo: ${lastUser}`;
    for (let i = 0; i < reply.length; i += 8) {
      if (ctx.signal.aborted) return;
      yield { type: 'text_delta', text: reply.slice(i, i + 8) };
    }
    yield { type: 'usage', usage: usage() };
    yield { type: 'done', finalText: reply, stopReason: 'end' };
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
  });
}
