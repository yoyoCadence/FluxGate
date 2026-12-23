import { describe, expect, it } from 'vitest';
import { MockProvider } from '@fluxgate/providers';
import type { ProviderRunContext, ProviderRunSpec } from '@fluxgate/protocol';
import { baseTask, makeGateway, mockProfile, setupWorld, waitTerminal } from './helpers.js';

/** Mock provider that records the native session id each call was asked to resume. */
class SpyMock extends MockProvider {
  resumed: Array<string | undefined> = [];
  override execute(spec: ProviderRunSpec, ctx: ProviderRunContext) {
    this.resumed.push(spec.providerSessionId);
    return super.execute(spec, ctx);
  }
}

describe('native session resume (FG-019)', () => {
  it('resumes only on the profile that created the native session', async () => {
    const spy = new SpyMock();
    const gw = makeGateway({ adapters: [spy] });
    const { ctx } = setupWorld({ gw });
    gw.stores.profiles.upsert({ ...mockProfile, profileId: 'mock-alt', name: 'Mock alt', model: 'mock-large' });
    gw.stores.tasks.upsert(baseTask({ taskId: 'test.alt', routing: { mode: 'preferred', profiles: ['mock-alt'], requiredCapabilities: [], allowFallback: false, availabilityAware: true } }));

    const run = async (taskId: string, message: string) =>
      waitTerminal(gw, (await gw.engine.createRun(ctx, { taskId, input: { message }, sessionId: 'sess-r' })).run.runId);

    const r1 = await run('test.echo', 'one');      // mock-main: new native session
    const r2 = await run('test.echo', 'two');      // mock-main again: resume it
    const r3 = await run('test.alt', 'three');     // mock-alt: same provider, other profile → fresh
    const r4 = await run('test.alt', 'four');      // mock-alt again: resume the alt session
    for (const r of [r1, r2, r3, r4]) expect(r.status).toBe('completed');

    expect(spy.resumed).toEqual([undefined, `mock-sess-${r1.runId}`, undefined, `mock-sess-${r3.runId}`]);
    const session = gw.stores.sessions.get('sess-r')!;
    expect(session.profileId).toBe('mock-alt');
    expect(session.providerSessionId).toBe(`mock-sess-${r3.runId}`);
  });
});
