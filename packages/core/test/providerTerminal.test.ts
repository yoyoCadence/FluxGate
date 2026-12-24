import { describe, expect, it } from 'vitest';
import {
  emptyCapabilities,
  type ConnectionProfile,
  type ProviderAdapter,
  type ProviderEvent,
  type ProviderRunContext
} from '@fluxgate/protocol';
import { MockProvider } from '../../providers/src/mock.js';
import { baseTask, makeGateway, mockProfile, setupWorld, waitTerminal } from './helpers.js';

type Script = (ctx: ProviderRunContext) => AsyncIterable<ProviderEvent>;

/** Adapter whose stream is whatever the test scripts, to exercise the terminal-event contract. */
class ScriptedProvider implements ProviderAdapter {
  readonly info = { providerId: 'scripted', name: 'Scripted', vendor: 'test', integration: 'mock' as const };
  constructor(private readonly script: Script) {}
  capabilities() {
    return emptyCapabilities({ text: true, streaming: true, tools: true, cancellation: true });
  }
  async checkAvailability(profile: ConnectionProfile) {
    return { available: true, enabled: profile.enabled, checkedAt: new Date().toISOString() };
  }
  execute(_spec: unknown, ctx: ProviderRunContext) {
    return this.script(ctx);
  }
}

const scriptedProfile: ConnectionProfile = { ...mockProfile, profileId: 'scripted-main', providerId: 'scripted', name: 'Scripted' };

async function runWith(script: Script, taskPatch: Parameters<typeof baseTask>[0] = {}) {
  const task = baseTask({
    taskId: 'test.scripted',
    routing: { mode: 'explicit', profiles: ['scripted-main'], requiredCapabilities: [], allowFallback: false, availabilityAware: false },
    ...taskPatch
  });
  const gw = makeGateway({ adapters: [new ScriptedProvider(script), new MockProvider()] });
  const { ctx } = setupWorld({ gw, task });
  gw.stores.profiles.upsert(scriptedProfile);
  const { run } = await gw.engine.createRun(ctx, { taskId: 'test.scripted', input: { message: 'x' } });
  return { gw, run, done: await waitTerminal(gw, run.runId) };
}

describe('provider terminal-event contract', () => {
  it('fails a stream that ends without done instead of completing with partial output', async () => {
    const { done } = await runWith(async function* () {
      yield { type: 'text_delta', text: 'half an ans' };
    });
    expect(done.status).toBe('failed');
    expect(done.error?.code).toBe('provider.error');
    expect(done.error?.retryable).toBe(true);
    expect(done.output).toBeUndefined();
  });

  it('fails a reply truncated at max_tokens, without retrying it', async () => {
    let calls = 0;
    const { done } = await runWith(
      async function* () {
        calls++;
        yield { type: 'text_delta', text: 'cut o' };
        yield { type: 'done', finalText: 'cut o', stopReason: 'max_tokens' };
      },
      { retry: { maxAttempts: 3, backoffMs: 5, retryOn: ['provider.unavailable', 'provider.timeout'] } }
    );
    expect(done.status).toBe('failed');
    expect(done.error?.code).toBe('provider.error');
    expect(done.error?.retryable).toBe(false);
    expect(done.error?.message).toMatch(/truncated/);
    expect(calls).toBe(1);
  });

  it('fails a done with stopReason error', async () => {
    const { done } = await runWith(async function* () {
      yield { type: 'done', stopReason: 'error' };
    });
    expect(done.status).toBe('failed');
    expect(done.error?.code).toBe('provider.error');
  });

  it('rejects events after the terminal event', async () => {
    const { done } = await runWith(async function* () {
      yield { type: 'text_delta', text: 'ok' };
      yield { type: 'done', finalText: 'ok', stopReason: 'end' };
      yield { type: 'text_delta', text: ' and more' };
    });
    expect(done.status).toBe('failed');
    expect(done.error?.message).toMatch(/after its terminal event/);
  });

  it('does not complete a run whose adapter returns quietly after an abort', async () => {
    const { done } = await runWith(
      async function* (ctx) {
        yield { type: 'text_delta', text: 'partial' };
        await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
        // like the real adapters: on abort, stop without a terminal event
      },
      { timeoutMs: 150 }
    );
    expect(done.status).not.toBe('completed');
    expect(done.output).toBeUndefined();
  });

  it('still completes a well-formed stream', async () => {
    const { done } = await runWith(async function* () {
      yield { type: 'text_delta', text: 'fine' };
      yield { type: 'done', finalText: 'fine', stopReason: 'end' };
    });
    expect(done.status).toBe('completed');
    expect(done.output).toBe('fine');
  });
});
