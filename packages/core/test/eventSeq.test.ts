import { describe, expect, it } from 'vitest';
import { setupWorld, waitTerminal } from './helpers.js';

async function finishedRun() {
  const { gw, ctx } = setupWorld();
  const { run } = await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'seq' } });
  await waitTerminal(gw, run.runId);
  return { gw, runId: run.runId };
}

const lastSeq = (gw: ReturnType<typeof setupWorld>['gw'], runId: string) => gw.stores.runs.get(runId)!.lastSeq;
const seqs = (gw: ReturnType<typeof setupWorld>['gw'], runId: string) => gw.bus.replay(runId).map((e) => e.seq);

describe('event seq allocation is atomic with persistence', () => {
  it('rejects a payload that breaks its documented shape without taking a seq', async () => {
    const { gw, runId } = await finishedRun();
    const before = lastSeq(gw, runId);
    expect(() => gw.bus.emit(runId, 'message.delta', { text: 42 })).toThrow(/invalid message.delta payload/);
    expect(() => gw.bus.emit(runId, 'tool.failed', { callId: 'c' })).toThrow(/invalid tool.failed payload/);
    expect(lastSeq(gw, runId)).toBe(before);
    const next = gw.bus.emit(runId, 'message.delta', { text: 'ok' });
    expect(next.seq).toBe(before + 1);
    expect(seqs(gw, runId)).toEqual(seqs(gw, runId).map((_, i) => i + 1));
  });

  it('rolls the seq back when the insert fails, so the log stays gapless', async () => {
    const { gw, runId } = await finishedRun();
    const before = lastSeq(gw, runId);
    // fault injection: occupy the next seq so the INSERT hits the primary key
    gw.db.sql
      .prepare('INSERT INTO run_events (run_id, seq, type, event, ts) VALUES (?, ?, ?, ?, ?)')
      .run(runId, before + 1, 'heartbeat', '{}', new Date().toISOString());
    expect(() => gw.bus.emit(runId, 'heartbeat', { at: new Date().toISOString() })).toThrow();
    expect(lastSeq(gw, runId)).toBe(before);
    gw.db.sql.prepare('DELETE FROM run_events WHERE run_id = ? AND seq = ?').run(runId, before + 1);

    const next = gw.bus.emit(runId, 'heartbeat', { at: new Date().toISOString() });
    expect(next.seq).toBe(before + 1);
    expect(seqs(gw, runId)).toEqual(seqs(gw, runId).map((_, i) => i + 1));
  });

  it('keeps payload fields that the typed schema does not list', async () => {
    const { gw, runId } = await finishedRun();
    const e = gw.bus.emit(runId, 'run.queued', { position: 2, note: 'extra' });
    expect(gw.bus.replay(runId).at(-1)!.payload).toEqual({ position: 2, note: 'extra' });
    expect(e.payload).toEqual({ position: 2, note: 'extra' });
  });
});
