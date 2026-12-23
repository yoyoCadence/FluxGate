import { describe, expect, it } from 'vitest';
import type { AppManifest } from '@fluxgate/protocol';
import { makeGateway, setupWorld, waitTerminal } from './helpers.js';

/** Highest number of this App's runs that were in 'running' at the same time, sampled every 5 ms. */
function watchPeak(gw: ReturnType<typeof makeGateway>, runIds: string[]) {
  let peak = 0;
  const timer = setInterval(() => {
    const running = runIds.filter((id) => gw.stores.runs.get(id)?.status === 'running').length;
    peak = Math.max(peak, running);
  }, 5);
  return { stop: () => { clearInterval(timer); return peak; } };
}

describe('queue pump — per-App concurrency (FG-007)', () => {
  it('starts queued runs one at a time when the App limit is 1', async () => {
    const { gw, ctx } = setupWorld({ appPatch: { quotas: { maxConcurrentRuns: 1, maxRequestsPerMinute: 1000 } } });
    const ids: string[] = [];
    for (const msg of ['MOCK:SLEEP:150:a', 'MOCK:SLEEP:150:b', 'MOCK:SLEEP:150:c', 'MOCK:SLEEP:150:d']) {
      ids.push((await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: msg } })).run.runId);
    }
    const watch = watchPeak(gw, ids);
    for (const id of ids) expect((await waitTerminal(gw, id)).status).toBe('completed');
    expect(watch.stop()).toBe(1);
  });

  it('lets another App start while the first App waits on its own limit', async () => {
    const world = setupWorld({ appPatch: { quotas: { maxConcurrentRuns: 1, maxRequestsPerMinute: 1000 } } });
    const { gw, ctx } = world;
    const other = { ...gw.stores.apps.get('test-app')!, appId: 'other-app', name: 'Other App', quotas: { maxConcurrentRuns: 2, maxRequestsPerMinute: 1000 } } as AppManifest;
    gw.stores.apps.upsert(other);
    const ctxB = gw.auth.verifyCredentialToken(gw.auth.issueCredential('other-app', { name: 'other cred' }).token);

    // A1 runs, A2 and A3 queue behind it (App A limit 1)
    const a = [];
    for (const m of ['MOCK:SLEEP:400:a1', 'MOCK:SLEEP:50:a2', 'MOCK:SLEEP:50:a3']) {
      a.push((await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: m } })).run.runId);
    }
    expect(gw.stores.runs.get(a[1]!)!.status).toBe('queued');
    // App B is not blocked by App A's queue
    const b = (await gw.engine.createRun(ctxB, { taskId: 'test.echo', input: { message: 'quick' } })).run.runId;
    expect((await waitTerminal(gw, b)).status).toBe('completed');
    expect(gw.stores.runs.get(a[0]!)!.status).toBe('running');
    for (const id of a) expect((await waitTerminal(gw, id)).status).toBe('completed');
  });

  it('skips a busy App in the queue so a later run of another App uses the free slot', async () => {
    // global limit 2: A1 (limit 1) and B1 run; A2 and B2 queue. When B1 ends, A2 must keep waiting
    // for A1 and B2 should start in the freed slot.
    const gw = makeGateway({ maxGlobalConcurrent: 2 });
    const { ctx } = setupWorld({ gw, appPatch: { quotas: { maxConcurrentRuns: 1, maxRequestsPerMinute: 1000 } } });
    gw.stores.apps.upsert({ ...gw.stores.apps.get('test-app')!, appId: 'other-app', name: 'Other App', quotas: { maxConcurrentRuns: 4, maxRequestsPerMinute: 1000 } } as AppManifest);
    const ctxB = gw.auth.verifyCredentialToken(gw.auth.issueCredential('other-app', { name: 'other cred' }).token);

    const a1 = (await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'MOCK:SLEEP:600:a1' } })).run.runId;
    const b1 = (await gw.engine.createRun(ctxB, { taskId: 'test.echo', input: { message: 'MOCK:SLEEP:100:b1' } })).run.runId;
    const a2 = (await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'MOCK:SLEEP:50:a2' } })).run.runId;
    const b2 = (await gw.engine.createRun(ctxB, { taskId: 'test.echo', input: { message: 'MOCK:SLEEP:50:b2' } })).run.runId;
    expect(gw.stores.runs.get(a2)!.status).toBe('queued');
    expect(gw.stores.runs.get(b2)!.status).toBe('queued');

    const watch = watchPeak(gw, [a1, a2]);
    await waitTerminal(gw, b1);
    expect((await waitTerminal(gw, b2)).status).toBe('completed');
    expect(gw.stores.runs.get(a1)!.status).toBe('running');   // b2 finished while a1 still runs
    expect(gw.stores.runs.get(a2)!.status).toBe('queued');
    expect((await waitTerminal(gw, a2)).status).toBe('completed');
    expect(watch.stop()).toBe(1);
  });

  it('drops cancelled runs from the queue without starting them', async () => {
    const { gw, ctx } = setupWorld({ appPatch: { quotas: { maxConcurrentRuns: 1, maxRequestsPerMinute: 1000 } } });
    const a = (await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'MOCK:SLEEP:150:a' } })).run.runId;
    const b = (await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'b' } })).run.runId;
    const c = (await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'c' } })).run.runId;
    gw.engine.cancelRun(b);
    expect((await waitTerminal(gw, c)).status).toBe('completed');
    expect(gw.stores.runs.get(b)!.status).toBe('cancelled');
    expect(gw.bus.replay(b).some((e) => e.type === 'run.started')).toBe(false);
    await waitTerminal(gw, a);
  });
});
