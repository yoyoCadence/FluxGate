import { describe, expect, it } from 'vitest';
import { resolveTaskVersion, taskContractProblems, TaskContractSchema } from '@fluxgate/protocol';
import { baseTask, setupWorld, waitTerminal } from './helpers.js';

describe('task version resolution', () => {
  const available = ['1.0.0', '1.2.0', '1.10.0', '2.0.0'];

  it('picks the newest version when none is requested', () => {
    expect(resolveTaskVersion(available)).toBe('2.0.0');
  });

  it('picks an exact match when it exists', () => {
    expect(resolveTaskVersion(available, '1.2.0')).toBe('1.2.0');
  });

  it('serves a missing version with the newest compatible one, never another major', () => {
    expect(resolveTaskVersion(available, '1.1.0')).toBe('1.10.0'); // numeric order, not string order
    expect(resolveTaskVersion(available, '1.11.0')).toBeNull(); // nothing in 1.x is that new
    expect(resolveTaskVersion(available, '3.0.0')).toBeNull();
    expect(resolveTaskVersion([], undefined)).toBeNull();
  });

  it('runs the compatible version instead of failing on the newest major', async () => {
    const { gw, ctx } = setupWorld();
    gw.stores.tasks.upsert(baseTask({ version: '1.4.0', promptTemplate: 'v1.4 {{input.message}}' }));
    gw.stores.tasks.upsert(baseTask({ version: '2.0.0', promptTemplate: 'v2 {{input.message}}' }));
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.echo', taskVersion: '1.1.0', input: { message: 'x' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(done.taskVersion).toBe('1.4.0');
    await expect(gw.engine.createRun(ctx, { taskId: 'test.echo', taskVersion: '3.0.0', input: { message: 'x' } })).rejects.toMatchObject({
      code: 'task.version_incompatible'
    });
  });
});

describe('task contract checks on write', () => {
  const valid = TaskContractSchema.parse({ taskId: 'ok.task', title: 'x', inputSchema: { type: 'object' } });

  it('accepts a valid contract', () => {
    expect(taskContractProblems(valid)).toEqual([]);
  });

  it('rejects an unknown protocol, a json task without schema and a schema that does not compile', () => {
    expect(taskContractProblems({ ...valid, protocolVersion: 'something/9' })[0]).toMatch(/protocolVersion/);
    expect(taskContractProblems({ ...valid, outputMode: 'json' })[0]).toMatch(/outputSchema/);
    expect(taskContractProblems({ ...valid, inputSchema: { type: 'not-a-type' } })[0]).toMatch(/inputSchema does not compile/);
  });

  it('refuses to store an invalid contract', () => {
    const { gw } = setupWorld();
    expect(() => gw.stores.tasks.upsert(baseTask({ taskId: 'test.bad', outputMode: 'json' }))).toThrow(/needs an outputSchema/);
    expect(gw.stores.tasks.versions('test.bad')).toEqual([]);
  });
});
