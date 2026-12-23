import Anthropic from '@anthropic-ai/sdk';
import {
  emptyCapabilities,
  type CapabilitySet,
  type ConnectionProfile,
  type ProviderAdapter,
  type ProviderEvent,
  type ProviderRunContext,
  type ProviderRunSpec,
  type ToolCall
} from '@fluxgate/protocol';

/**
 * Anthropic official paid API via the official SDK (Messages API, streaming).
 * Structured output is 'emulated': the gateway instructs + validates +
 * repairs; we never pretend the provider natively guarantees the schema.
 */
export class AnthropicProvider implements ProviderAdapter {
  readonly info = {
    providerId: 'anthropic',
    name: 'Anthropic API',
    vendor: 'Anthropic',
    integration: 'official_api' as const,
    notes: 'Official Messages API. Requires an API key in the env var named by the profile apiKeyRef.'
  };

  constructor(private getEnv: (name: string) => string | undefined = (n) => process.env[n]) {}

  capabilities(_profile: ConnectionProfile): CapabilitySet {
    return emptyCapabilities({
      text: true,
      streaming: true,
      structuredOutput: 'emulated',
      tools: true,
      cancellation: true,
      usage: true
    });
  }

  private apiKey(profile: ConnectionProfile): string | undefined {
    return profile.apiKeyRef ? this.getEnv(profile.apiKeyRef) : undefined;
  }

  async checkAvailability(profile: ConnectionProfile) {
    const key = this.apiKey(profile);
    return {
      available: profile.enabled && !!key,
      installed: true,
      loggedIn: !!key,
      enabled: profile.enabled,
      detail: key ? undefined : `API key env var ${profile.apiKeyRef ?? '(unset apiKeyRef)'} is empty`,
      checkedAt: new Date().toISOString()
    };
  }

  async listModels(profile: ConnectionProfile) {
    const key = this.apiKey(profile);
    if (!key) return [];
    const client = new Anthropic({ apiKey: key, baseURL: profile.baseUrl });
    const models = await client.models.list();
    return models.data.map((m) => ({ id: m.id, label: m.display_name }));
  }

  async *execute(spec: ProviderRunSpec, ctx: ProviderRunContext): AsyncIterable<ProviderEvent> {
    const key = this.apiKey(spec.profile);
    if (!key) {
      yield { type: 'error', code: 'provider.not_logged_in', message: `API key env var ${spec.profile.apiKeyRef} not set`, retryable: false };
      return;
    }
    const client = new Anthropic({ apiKey: key, baseURL: spec.profile.baseUrl });

    type Block = Record<string, unknown>;
    const messages: Array<{ role: 'user' | 'assistant'; content: string | Block[] }> = [];
    for (const m of spec.messages) {
      if (m.role === 'system') continue; // carried via top-level system
      messages.push({ role: m.role, content: m.content });
    }
    for (const round of spec.toolRounds ?? []) {
      const assistantBlocks: Block[] = [];
      if (round.assistantText) assistantBlocks.push({ type: 'text', text: round.assistantText });
      for (const ex of round.exchanges) {
        assistantBlocks.push({
          type: 'tool_use',
          id: ex.call.providerCallId ?? ex.call.callId,
          name: ex.call.name,
          input: ex.call.arguments ?? {}
        });
      }
      messages.push({ role: 'assistant', content: assistantBlocks });
      messages.push({
        role: 'user',
        content: round.exchanges.map((ex) => ({
          type: 'tool_result',
          tool_use_id: ex.call.providerCallId ?? ex.call.callId,
          content: JSON.stringify(ex.result.status === 'ok' ? ex.result.output ?? null : { error: ex.result.error, status: ex.result.status }),
          is_error: ex.result.status !== 'ok'
        }))
      });
    }

    let stream: AsyncIterable<Record<string, unknown>>;
    try {
      stream = (await client.messages.create(
        {
          model: spec.model ?? 'claude-sonnet-5',
          max_tokens: spec.maxOutputTokens ?? 4096,
          system: spec.system,
          temperature: spec.temperature,
          messages: messages as never,
          tools: spec.tools.length
            ? spec.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as never }))
            : undefined,
          stream: true
        },
        { signal: ctx.signal }
      )) as never;
    } catch (err) {
      yield this.mapError(err);
      return;
    }

    let finalText = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let stopReason: string | undefined;
    const toolAcc = new Map<number, { id: string; name: string; json: string }>();

    try {
      for await (const ev of stream) {
        const type = ev.type as string;
        if (type === 'message_start') {
          const msg = (ev as { message?: { usage?: { input_tokens?: number }; model?: string } }).message;
          inputTokens = msg?.usage?.input_tokens ?? 0;
          if (msg?.model) yield { type: 'model', model: msg.model };
        } else if (type === 'content_block_start') {
          const e = ev as { index: number; content_block?: { type?: string; id?: string; name?: string } };
          if (e.content_block?.type === 'tool_use') {
            toolAcc.set(e.index, { id: e.content_block.id ?? '', name: e.content_block.name ?? '', json: '' });
          }
        } else if (type === 'content_block_delta') {
          const e = ev as { index: number; delta?: { type?: string; text?: string; partial_json?: string } };
          if (e.delta?.type === 'text_delta' && e.delta.text) {
            finalText += e.delta.text;
            yield { type: 'text_delta', text: e.delta.text };
          } else if (e.delta?.type === 'input_json_delta' && toolAcc.has(e.index)) {
            toolAcc.get(e.index)!.json += e.delta.partial_json ?? '';
          } else if (e.delta?.type === 'thinking_delta' && (e.delta as { thinking?: string }).thinking) {
            yield { type: 'thinking_delta', text: (e.delta as { thinking: string }).thinking };
          }
        } else if (type === 'message_delta') {
          const e = ev as { delta?: { stop_reason?: string }; usage?: { output_tokens?: number } };
          stopReason = e.delta?.stop_reason ?? stopReason;
          outputTokens = e.usage?.output_tokens ?? outputTokens;
        }
      }
    } catch (err) {
      if (ctx.signal.aborted) return;
      yield this.mapError(err);
      return;
    }

    yield { type: 'usage', usage: { inputTokens, outputTokens, providerReported: true } };
    if (stopReason === 'refusal') {
      yield { type: 'error', code: 'provider.error', message: 'model refused to continue (stop_reason=refusal)', retryable: false };
      return;
    }
    if (stopReason === 'max_tokens') {
      // a cut-off reply may hold half a tool call: report the truncation, never the partial calls
      yield { type: 'done', finalText, stopReason: 'max_tokens' };
      return;
    }
    const calls: ToolCall[] = [...toolAcc.values()].map((t) => {
      let args: unknown = {};
      try { args = t.json ? JSON.parse(t.json) : {}; } catch { args = { _raw: t.json }; }
      return { callId: t.id, providerCallId: t.id, name: t.name, arguments: args };
    });
    for (const call of calls) yield { type: 'tool_call', call };
    yield {
      type: 'done',
      finalText,
      stopReason: stopReason === 'tool_use' || calls.length > 0 ? 'tool_calls' : 'end'
    };
  }

  private mapError(err: unknown): ProviderEvent {
    const anyErr = err as { status?: number; message?: string; error?: { error?: { type?: string } } };
    const msg = anyErr?.message ?? String(err);
    const errType = anyErr?.error?.error?.type;
    if (anyErr?.status === 401 || anyErr?.status === 403) return { type: 'error', code: 'provider.not_logged_in', message: msg, retryable: false };
    if (anyErr?.status === 429) return { type: 'error', code: 'provider.rate_limited', message: msg, retryable: true };
    if (errType === 'overloaded_error' || (anyErr?.status !== undefined && anyErr.status >= 500)) {
      return { type: 'error', code: 'provider.unavailable', message: msg, retryable: true };
    }
    return { type: 'error', code: 'provider.error', message: msg, retryable: false };
  }
}
