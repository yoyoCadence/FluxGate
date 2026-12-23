import OpenAI from 'openai';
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
 * OpenAI official paid API via the official SDK (Responses API).
 * Auth is an API key referenced by env-var name on the connection profile
 * (`apiKeyRef`) — the key itself is never stored in FluxGate's database.
 */
export class OpenAIProvider implements ProviderAdapter {
  readonly info = {
    providerId: 'openai',
    name: 'OpenAI API',
    vendor: 'OpenAI',
    integration: 'official_api' as const,
    notes: 'Official Responses API. Requires an API key in the env var named by the profile apiKeyRef.'
  };

  constructor(private getEnv: (name: string) => string | undefined = (n) => process.env[n]) {}

  capabilities(_profile: ConnectionProfile): CapabilitySet {
    return emptyCapabilities({
      text: true,
      streaming: true,
      structuredOutput: true,
      tools: true,
      cancellation: true,
      usage: true,
      multimodalInput: false // adapter currently maps text input only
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
    const client = this.client(profile);
    const models = await client.models.list();
    return models.data.map((m) => ({ id: m.id }));
  }

  private client(profile: ConnectionProfile): OpenAI {
    const key = this.apiKey(profile);
    if (!key) throw Object.assign(new Error('OpenAI API key missing'), { fluxCode: 'provider.not_logged_in' });
    return new OpenAI({ apiKey: key, baseURL: profile.baseUrl });
  }

  async *execute(spec: ProviderRunSpec, ctx: ProviderRunContext): AsyncIterable<ProviderEvent> {
    let client: OpenAI;
    try {
      client = this.client(spec.profile);
    } catch {
      yield { type: 'error', code: 'provider.not_logged_in', message: `API key env var ${spec.profile.apiKeyRef} not set`, retryable: false };
      return;
    }

    const input: Array<Record<string, unknown>> = spec.messages.map((m) => ({ role: m.role, content: m.content }));
    for (const round of spec.toolRounds ?? []) {
      if (round.assistantText) input.push({ role: 'assistant', content: round.assistantText });
      for (const ex of round.exchanges) {
        input.push({
          type: 'function_call',
          call_id: ex.call.providerCallId ?? ex.call.callId,
          name: ex.call.name,
          arguments: JSON.stringify(ex.call.arguments ?? {})
        });
        input.push({
          type: 'function_call_output',
          call_id: ex.call.providerCallId ?? ex.call.callId,
          output: JSON.stringify(ex.result.status === 'ok' ? ex.result.output ?? null : { error: ex.result.error, status: ex.result.status })
        });
      }
    }

    const body: Record<string, unknown> = {
      model: spec.model ?? 'gpt-4.1-mini',
      input,
      stream: true
    };
    if (spec.system) body.instructions = spec.system;
    if (spec.temperature !== undefined) body.temperature = spec.temperature;
    if (spec.maxOutputTokens) body.max_output_tokens = spec.maxOutputTokens;
    if (spec.tools.length > 0) {
      body.tools = spec.tools.map((t) => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
        strict: false
      }));
    }
    if (spec.outputSchema) {
      body.text = { format: { type: 'json_schema', name: 'output', schema: spec.outputSchema, strict: false } };
    }

    let stream: AsyncIterable<Record<string, unknown>>;
    try {
      stream = (await client.responses.create(body as never, { signal: ctx.signal })) as never;
    } catch (err) {
      yield this.mapError(err);
      return;
    }

    const calls: ToolCall[] = [];
    let finalText = '';
    let refusal = '';
    let truncated = false;
    try {
      for await (const ev of stream) {
        const type = ev.type as string;
        if (type === 'response.output_text.delta') {
          const delta = (ev as { delta?: string }).delta ?? '';
          finalText += delta;
          yield { type: 'text_delta', text: delta };
        } else if (type === 'response.output_item.done') {
          const item = (ev as { item?: Record<string, unknown> }).item;
          if (item && item.type === 'function_call') {
            let args: unknown = {};
            try { args = JSON.parse(String(item.arguments ?? '{}')); } catch { args = { _raw: item.arguments }; }
            calls.push({
              callId: String(item.call_id ?? item.id),
              providerCallId: String(item.call_id ?? item.id),
              name: String(item.name),
              arguments: args
            });
          }
        } else if (type === 'response.refusal.delta') {
          refusal += (ev as { delta?: string }).delta ?? '';
        } else if (type === 'response.completed' || type === 'response.incomplete') {
          const resp = (ev as {
            response?: { usage?: { input_tokens?: number; output_tokens?: number }; model?: string; incomplete_details?: { reason?: string } };
          }).response;
          if (type === 'response.incomplete') {
            const reason = resp?.incomplete_details?.reason ?? 'unknown';
            if (reason !== 'max_output_tokens') {
              yield { type: 'error', code: 'provider.error', message: `response incomplete: ${reason}`, retryable: false };
              return;
            }
            truncated = true;
          }
          if (resp?.model) yield { type: 'model', model: resp.model };
          if (resp?.usage) {
            yield {
              type: 'usage',
              usage: {
                inputTokens: resp.usage.input_tokens ?? 0,
                outputTokens: resp.usage.output_tokens ?? 0,
                providerReported: true
              }
            };
          }
        } else if (type === 'response.failed' || type === 'error') {
          const message = JSON.stringify((ev as Record<string, unknown>).response ?? ev).slice(0, 400);
          yield { type: 'error', code: 'provider.error', message, retryable: false };
          return;
        }
      }
    } catch (err) {
      if (ctx.signal.aborted) return;
      yield this.mapError(err);
      return;
    }

    if (refusal) {
      yield { type: 'error', code: 'provider.error', message: `model refused: ${refusal.slice(0, 400)}`, retryable: false };
      return;
    }
    if (truncated) {
      // a cut-off reply may hold half a tool call: report the truncation, never the partial calls
      yield { type: 'done', finalText, stopReason: 'max_tokens' };
      return;
    }
    for (const call of calls) yield { type: 'tool_call', call };
    yield { type: 'done', finalText, stopReason: calls.length > 0 ? 'tool_calls' : 'end' };
  }

  private mapError(err: unknown): ProviderEvent {
    const anyErr = err as { status?: number; code?: string; message?: string };
    const msg = anyErr?.message ?? String(err);
    if (anyErr?.code === 'insufficient_quota') return { type: 'error', code: 'provider.quota_exhausted', message: msg, retryable: false };
    if (anyErr?.status === 401 || anyErr?.status === 403) return { type: 'error', code: 'provider.not_logged_in', message: msg, retryable: false };
    if (anyErr?.status === 429) return { type: 'error', code: 'provider.rate_limited', message: msg, retryable: true };
    if (anyErr?.status !== undefined && anyErr.status >= 500) return { type: 'error', code: 'provider.unavailable', message: msg, retryable: true };
    return { type: 'error', code: 'provider.error', message: msg, retryable: false };
  }
}
