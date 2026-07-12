import { FluxGateError } from '@fluxgate/protocol';
import type { Gateway } from '@fluxgate/core';
import { newId } from '@fluxgate/core';
import { Router, sendJson, type HttpContext } from './http.js';
import type { ServerConfig } from './config.js';

/**
 * OpenAI-compatible facade (spec 十) — a convenience entrance for simple
 * chat apps. PARTIAL compatibility, clearly marked:
 *  - supported: messages (folded to one prompt), model→profileId mapping,
 *    stream (SSE), temperature (ignored per-task), usage in final chunk
 *  - not supported: tools/functions, response_format, logprobs, n>1, vision
 * Full capability lives in the native /v1 protocol. Every response carries
 * `x-fluxgate-compat: partial`.
 */
export function registerOpenAiFacade(router: Router, gw: Gateway, cfg: ServerConfig): void {
  if (!cfg.facade.enabled) return;

  router.get('/compat/openai/v1/models', async (ctx) => {
    const a = gw.auth.authenticate(ctx.authorization, ctx.origin);
    void a;
    ctx.res.setHeader('x-fluxgate-compat', 'partial');
    const statuses = await gw.providerStatus();
    return {
      object: 'list',
      data: statuses
        .filter((s) => s.profile.enabled)
        .map((s) => ({ id: s.profile.profileId, object: 'model', created: 0, owned_by: `fluxgate/${s.profile.providerId}` }))
    };
  });

  router.post('/compat/openai/v1/chat/completions', async (ctx) => {
    const a = gw.auth.authenticate(ctx.authorization, ctx.origin);
    gw.auth.checkRateLimit(a);
    const body = (ctx.body ?? {}) as {
      model?: string;
      messages?: Array<{ role: string; content: unknown }>;
      stream?: boolean;
      tools?: unknown;
      response_format?: unknown;
    };
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      throw new FluxGateError('request.invalid', 'messages[] required');
    }
    if (body.tools || body.response_format) {
      throw new FluxGateError(
        'capability.unsupported',
        'the OpenAI-compatible facade does not support tools/response_format — use the native FluxGate /v1 protocol (Task Contracts + Tool Protocol)'
      );
    }

    // Fold the transcript into one prompt (facade is stateless).
    const parts: string[] = [];
    for (const m of body.messages) {
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      parts.push(`${m.role}: ${content}`);
    }
    const message = parts.join('\n');

    const profileId = body.model && gw.stores.profiles.get(body.model) ? body.model : undefined;
    const { run } = await gw.engine.createRun(a, {
      taskId: cfg.facade.taskId,
      input: { message },
      profileId,
      metadata: { source: 'openai-facade' }
    });

    const completionId = `chatcmpl-${newId('f')}`;
    ctx.res.setHeader('x-fluxgate-compat', 'partial');
    ctx.res.setHeader('x-fluxgate-run-id', run.runId);

    if (body.stream) {
      ctx.res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive'
      });
      const write = (data: unknown) => ctx.res.write(`data: ${JSON.stringify(data)}\n\n`);
      await new Promise<void>((resolve) => {
        const unsub = gw.bus.subscribe(run.runId, (event) => {
          if (event.type === 'message.delta' && (event.payload as { channel?: string }).channel !== 'thinking') {
            write(chunk(completionId, run.profileId ?? 'fluxgate', { content: String((event.payload as { text: string }).text) }, null));
          } else if (event.type === 'run.completed') {
            write(chunk(completionId, String((event.payload as Record<string, unknown>).profileId ?? 'fluxgate'), {}, 'stop'));
            ctx.res.write('data: [DONE]\n\n');
            finish();
          } else if (event.type === 'run.failed' || event.type === 'run.cancelled') {
            const err = (event.payload as { error?: { message?: string; code?: string } }).error;
            write({ error: { message: err?.message ?? 'run failed', type: 'fluxgate_error', code: err?.code ?? 'run.failed' } });
            ctx.res.write('data: [DONE]\n\n');
            finish();
          }
        });
        const finish = () => {
          unsub();
          ctx.res.end();
          resolve();
        };
        ctx.req.on('close', () => {
          if (!ctx.res.writableEnded) {
            unsub();
            gw.engine.cancelRun(run.runId, 'client disconnected from facade stream');
            resolve();
          }
        });
      });
      return;
    }

    // Non-streaming: wait for the terminal event.
    const result = await new Promise<{ ok: boolean; output?: unknown; error?: { code?: string; message?: string }; usage?: { inputTokens?: number; outputTokens?: number }; profileId?: string }>(
      (resolve) => {
        const unsub = gw.bus.subscribe(run.runId, (event) => {
          if (event.type === 'run.completed') {
            const p = event.payload as Record<string, unknown>;
            unsub();
            resolve({ ok: true, output: p.output, usage: p.usage as never, profileId: p.profileId as string });
          } else if (event.type === 'run.failed' || event.type === 'run.cancelled') {
            unsub();
            resolve({ ok: false, error: (event.payload as { error?: { code?: string; message?: string } }).error ?? { message: 'cancelled' } });
          }
        });
      }
    );

    if (!result.ok) {
      sendJson(ctx.res, 502, { error: { message: result.error?.message ?? 'run failed', type: 'fluxgate_error', code: result.error?.code } });
      return;
    }
    return {
      id: completionId,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: result.profileId ?? 'fluxgate',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: typeof result.output === 'string' ? result.output : JSON.stringify(result.output) },
          finish_reason: 'stop'
        }
      ],
      usage: {
        prompt_tokens: result.usage?.inputTokens ?? 0,
        completion_tokens: result.usage?.outputTokens ?? 0,
        total_tokens: (result.usage?.inputTokens ?? 0) + (result.usage?.outputTokens ?? 0)
      }
    };
  });
}

function chunk(id: string, model: string, delta: Record<string, unknown>, finish: string | null) {
  return {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }]
  };
}
