import { describe, expect, it } from 'vitest';
import { baseTask, setupWorld, waitTerminal } from './helpers.js';

const slowApproval = (patch: Parameters<typeof baseTask>[0] = {}) =>
  baseTask({
    taskId: 'test.tools',
    allowedTools: ['danger_tool'],
    approval: { mode: 'tools_with_side_effects', timeoutMs: 10_000 },
    ...patch
  });

async function waitFor(check: () => boolean, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('approvals follow the run lifecycle', () => {
  it('shows awaiting_approval while a tool call waits for a human', async () => {
    const { gw, ctx } = setupWorld({ task: slowApproval() });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:danger_tool:{}' } });
    await waitFor(() => gw.approvals.listPending().length === 1);
    expect(gw.stores.runs.get(run.runId)!.status).toBe('awaiting_approval');

    gw.approvals.resolve(gw.approvals.listPending()[0]!.approvalId, 'approved', 'test');
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
  });

  it('ends the wait at once when the run is cancelled, and closes the approval', async () => {
    const { gw, ctx } = setupWorld({ task: slowApproval() });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:danger_tool:{}' } });
    await waitFor(() => gw.approvals.listPending().length === 1);
    const approvalId = gw.approvals.listPending()[0]!.approvalId;

    const started = Date.now();
    gw.engine.cancelRun(run.runId, 'user stopped it');
    const done = await waitTerminal(gw, run.runId, 2000);
    expect(Date.now() - started).toBeLessThan(1000); // not the 10 s approval timeout
    expect(done.status).toBe('cancelled');
    const approval = gw.stores.approvals.get(approvalId)!;
    expect(approval.status).toBe('timeout');
    expect(approval.resolvedBy).toBe('system:run-ended');
    expect(gw.approvals.listPending()).toHaveLength(0);
  });

  it('lets the run deadline win over a longer approval timeout', async () => {
    const { gw, ctx } = setupWorld({ task: slowApproval({ timeoutMs: 300 }) });
    const started = Date.now();
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:danger_tool:{}' } });
    const done = await waitTerminal(gw, run.runId, 3000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(done.status).toBe('failed');
    expect(done.error?.code).toBe('run.timeout');
    expect(gw.approvals.listPending()).toHaveLength(0);
  });

  it('closes approvals orphaned by a restart', async () => {
    const { gw, ctx } = setupWorld({ task: slowApproval() });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:danger_tool:{}' } });
    await waitFor(() => gw.approvals.listPending().length === 1);
    const approvalId = gw.approvals.listPending()[0]!.approvalId;

    // what startup does after a crash: the in-memory waiter is gone, the DB row is still pending
    gw.engine.recoverInterrupted();
    const approval = gw.stores.approvals.get(approvalId)!;
    expect(approval.status).toBe('timeout');
    expect(approval.resolvedBy).toBe('system:recovery');
    expect(gw.stores.runs.get(run.runId)!.status).toBe('failed');
    gw.engine.cancelRun(run.runId); // let the in-memory run end
  });
});
