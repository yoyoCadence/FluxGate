import { describe, expect, it } from 'vitest';
import type { ProviderEvent, ProviderRunContext, ProviderRunSpec, RunEvent, ToolDefinition } from '@fluxgate/protocol';
import { MockProvider } from '../../providers/src/mock.js';
import { resolveEffectivePermissions } from '../src/index.js';
import {
  baseTask,
  setupWorld,
  waitTerminal,
  makeGateway,
  mockProfile,
  sideEffectTool,
  safeTool,
  ToolThenProviderError
} from './helpers.js';

class CapturingMockProvider extends MockProvider {
  readonly exposedToolNames: string[][] = [];

  override async *execute(spec: ProviderRunSpec, ctx: ProviderRunContext): AsyncIterable<ProviderEvent> {
    this.exposedToolNames.push(spec.tools.map((tool) => tool.name));
    yield* super.execute(spec, ctx);
  }
}

describe('run engine — text & streaming', () => {
  it('completes a text run with ordered, gapless events', async () => {
    const { gw, ctx } = setupWorld();
    const events: RunEvent[] = [];
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'hello world' } });
    gw.bus.subscribe(run.runId, (e) => events.push(e));
    const done = await waitTerminal(gw, run.runId);

    expect(done.status).toBe('completed');
    expect(done.output).toBe('echo: hello world');
    expect(done.usage!.inputTokens).toBeGreaterThan(0);

    const all = gw.bus.replay(run.runId);
    expect(all.map((e) => e.seq)).toEqual(all.map((_, i) => i + 1)); // gapless
    expect(all[0]!.type).toBe('run.accepted');
    expect(all.some((e) => e.type === 'run.started')).toBe(true);
    expect(all.filter((e) => e.type === 'message.delta').length).toBeGreaterThan(1); // streamed
    expect(all.at(-1)!.type).toBe('run.completed');
  });

  it('rejects input failing the task schema', async () => {
    const { gw, ctx } = setupWorld();
    await expect(gw.engine.createRun(ctx, { taskId: 'test.echo', input: { wrong: 1 } })).rejects.toMatchObject({
      code: 'input.validation_failed'
    });
  });

  it('rejects unknown tasks and disallowed tasks', async () => {
    const { gw, ctx } = setupWorld({ appPatch: { allowedTasks: ['other.task'] } });
    await expect(gw.engine.createRun(ctx, { taskId: 'nope', input: {} })).rejects.toMatchObject({ code: 'task.not_found' });
    await expect(gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'x' } })).rejects.toMatchObject({
      code: 'auth.scope_denied'
    });
  });
});

describe('run engine — structured output', () => {
  const jsonTask = baseTask({
    taskId: 'test.json',
    outputMode: 'json',
    outputSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, bullets: { type: 'array' } } }
  });

  it('validates JSON output against the contract schema', async () => {
    const { gw, ctx } = setupWorld({ task: jsonTask });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.json', input: { message: 'MOCK:JSON:{"title":"hi","bullets":[]}' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(done.output).toEqual({ title: 'hi', bullets: [] });
    const validated = gw.bus.replay(run.runId).find((e) => e.type === 'output.validated');
    expect(validated?.payload.ok).toBe(true);
  });

  it('repairs invalid JSON once, then succeeds (permissive schema)', async () => {
    const permissive = baseTask({ taskId: 'test.repair', outputMode: 'json', outputSchema: { type: 'object' }, repairAttempts: 1 });
    const { gw, ctx } = setupWorld({ task: permissive });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.repair', input: { message: 'MOCK:BADJSON' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    const validated = gw.bus.replay(run.runId).find((e) => e.type === 'output.validated');
    expect(validated?.payload.repaired).toBe(true);
  });

  it('fails with output.validation_failed when repair budget is 0', async () => {
    const strict = baseTask({ taskId: 'test.strict', outputMode: 'json', outputSchema: { type: 'object', required: ['zzz'] }, repairAttempts: 0 });
    const { gw, ctx } = setupWorld({ task: strict });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.strict', input: { message: 'MOCK:JSON:{"title":"nope"}' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('failed');
    expect(done.error!.code).toBe('output.validation_failed');
  });
});

describe('run engine — tools, permissions, approvals', () => {
  const toolTask = baseTask({ taskId: 'test.tools', allowedTools: ['safe_tool', 'danger_tool', 'client_tool'] });
  const clientDanger: ToolDefinition = {
    ...sideEffectTool,
    name: 'client_danger',
    execution: { location: 'app_client' }
  };
  const clientDangerTask = baseTask({ taskId: 'test.client-approval', allowedTools: ['client_danger'] });

  it('executes a gateway tool through the pipeline and audits it', async () => {
    const { gw, ctx } = setupWorld({ task: toolTask });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:safe_tool:{"x":1}' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('safe_tool=ok');
    const types = gw.bus.replay(run.runId).map((e) => e.type);
    expect(types).toContain('tool.requested');
    expect(types).toContain('tool.started');
    expect(types).toContain('tool.completed');
    expect(gw.stores.audit.list().some((a) => a.action === 'tool.executed' && a.subject === 'safe_tool')).toBe(true);
  });

  it('does not expose or execute a gateway tool outside the App allowlist', async () => {
    const adapter = new CapturingMockProvider();
    const gw = makeGateway({ adapters: [adapter] });
    const task = baseTask({
      taskId: 'test.app-tool-limit',
      allowedTools: ['safe_tool', 'danger_tool'],
      approval: { mode: 'never', timeoutMs: 2_000 }
    });
    const { ctx } = setupWorld({
      gw,
      task,
      appPatch: { allowedTools: ['safe_tool'] }
    });
    const { run } = await gw.engine.createRun(ctx, {
      taskId: task.taskId,
      input: { message: 'MOCK:TOOL:danger_tool:{}' }
    });
    const done = await waitTerminal(gw, run.runId);

    expect(adapter.exposedToolNames[0]).toEqual(['safe_tool']);
    expect(String(done.output)).toContain('danger_tool=denied');
    const types = gw.bus.replay(run.runId).map((event) => event.type);
    expect(types).not.toContain('tool.requested');
    expect(types).not.toContain('tool.started');
  });

  it('does not expose or execute a tool whose scope was removed by the Credential', async () => {
    const adapter = new CapturingMockProvider();
    const gw = makeGateway({ adapters: [adapter] });
    const task = baseTask({
      taskId: 'test.credential-scope-limit',
      allowedTools: ['danger_tool'],
      approval: { mode: 'never', timeoutMs: 2_000 }
    });
    setupWorld({
      gw,
      task,
      appPatch: { scopes: ['danger:use', 'other:use'] }
    });
    const issued = gw.auth.issueCredential('test-app', {
      name: 'scope narrowed',
      scopes: ['other:use']
    });
    const restrictedCtx = gw.auth.verifyCredentialToken(issued.token);
    const { run } = await gw.engine.createRun(restrictedCtx, {
      taskId: task.taskId,
      input: { message: 'MOCK:TOOL:danger_tool:{}' }
    });
    const done = await waitTerminal(gw, run.runId);

    expect(adapter.exposedToolNames[0]).toEqual([]);
    expect(String(done.output)).toContain('danger_tool=denied');
    const types = gw.bus.replay(run.runId).map((event) => event.type);
    expect(types).not.toContain('tool.requested');
    expect(types).not.toContain('tool.started');
  });

  it('does not reinterpret a scope-denied client tool as a same-named gateway tool', async () => {
    const adapter = new CapturingMockProvider();
    const gw = makeGateway({ adapters: [adapter] });
    const clientShadow: ToolDefinition = {
      ...safeTool,
      execution: { location: 'app_client' },
      requiredScopes: ['client:use']
    };
    const task = baseTask({
      taskId: 'test.client-tool-shadow',
      allowedTools: ['safe_tool'],
      approval: { mode: 'never', timeoutMs: 2_000 }
    });
    setupWorld({
      gw,
      task,
      appPatch: {
        registeredTools: [clientShadow],
        scopes: ['client:use', 'other:use']
      }
    });
    const issued = gw.auth.issueCredential('test-app', {
      name: 'client scope removed',
      scopes: ['other:use']
    });
    const restrictedCtx = gw.auth.verifyCredentialToken(issued.token);
    const { run } = await gw.engine.createRun(restrictedCtx, {
      taskId: task.taskId,
      input: { message: 'MOCK:TOOL:safe_tool:{}' }
    });
    const done = await waitTerminal(gw, run.runId);

    expect(adapter.exposedToolNames[0]).toEqual([]);
    expect(String(done.output)).toContain('safe_tool=denied');
    const types = gw.bus.replay(run.runId).map((event) => event.type);
    expect(types).not.toContain('tool.requested');
    expect(types).not.toContain('tool.started');
  });

  it('does not fall back to an older, less-restricted version of a gateway tool', async () => {
    const adapter = new CapturingMockProvider();
    const gw = makeGateway({ adapters: [adapter] });
    const task = baseTask({
      taskId: 'test.gateway-tool-version-policy',
      allowedTools: ['safe_tool'],
      approval: { mode: 'never', timeoutMs: 2_000 }
    });
    setupWorld({
      gw,
      task,
      appPatch: { scopes: ['latest:use', 'other:use'] }
    });
    gw.stores.tools.upsert({
      ...safeTool,
      version: '2.0.0',
      requiredScopes: ['latest:use']
    });
    const issued = gw.auth.issueCredential('test-app', {
      name: 'latest tool scope removed',
      scopes: ['other:use']
    });
    const restrictedCtx = gw.auth.verifyCredentialToken(issued.token);
    const { run } = await gw.engine.createRun(restrictedCtx, {
      taskId: task.taskId,
      input: { message: 'MOCK:TOOL:safe_tool:{}' }
    });
    const done = await waitTerminal(gw, run.runId);

    expect(adapter.exposedToolNames[0]).toEqual([]);
    expect(String(done.output)).toContain('safe_tool=denied');
    const types = gw.bus.replay(run.runId).map((event) => event.type);
    expect(types).not.toContain('tool.requested');
    expect(types).not.toContain('tool.started');
  });

  it('denies tools not allowed by the task', async () => {
    const { gw, ctx } = setupWorld({ task: baseTask({ taskId: 'test.tools', allowedTools: ['safe_tool'] }) });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:danger_tool:{}' } });
    const done = await waitTerminal(gw, run.runId);
    // pipeline returns a denied result; the mock summarizes it → run completes
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('danger_tool=denied');
  });

  it('rejects tool arguments failing schema validation', async () => {
    const { gw, ctx } = setupWorld({ task: toolTask });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:safe_tool:{"x":"not-a-number"}' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('safe_tool=error');
    const failed = gw.bus.replay(run.runId).find((e) => e.type === 'tool.failed');
    expect(String(failed?.payload.error)).toContain('argument validation failed');
  });

  it('enforces scopes (scope violation → denied)', async () => {
    const { gw, ctx } = setupWorld({ task: toolTask, appPatch: { scopes: [] } }); // app lacks danger:use
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:danger_tool:{}' } });
    const done = await waitTerminal(gw, run.runId);
    expect(String(done.output)).toContain('danger_tool=denied');
  });

  it('runs the approval flow — approved', async () => {
    const { gw, ctx } = setupWorld({ task: toolTask });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:danger_tool:{}' } });
    // auto-approve when the event shows up
    gw.bus.subscribe(run.runId, (e) => {
      if (e.type === 'approval.required') {
        gw.approvals.resolve(String((e.payload as { approvalId: string }).approvalId), 'approved', 'test');
      }
    });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('danger_tool=ok');
    const resolved = gw.bus.replay(run.runId).find((e) => e.type === 'approval.resolved');
    expect(resolved?.payload.decision).toBe('approved');
  });

  it('runs the approval flow — denied', async () => {
    const { gw, ctx } = setupWorld({ task: toolTask });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:danger_tool:{}' } });
    gw.bus.subscribe(run.runId, (e) => {
      if (e.type === 'approval.required') {
        gw.approvals.resolve(String((e.payload as { approvalId: string }).approvalId), 'denied', 'test');
      }
    });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('danger_tool=denied');
  });

  it('does not dispatch a client tool with invalid arguments', async () => {
    const { gw, ctx } = setupWorld({
      task: clientDangerTask,
      appPatch: { registeredTools: [clientDanger] }
    });
    const { run } = await gw.engine.createRun(ctx, {
      taskId: clientDangerTask.taskId,
      input: { message: 'MOCK:TOOL:client_danger:{"x":"not-a-number"}' }
    });

    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('client_danger=error');
    const types = gw.bus.replay(run.runId).map((e) => e.type);
    expect(types).not.toContain('tool.requested');
    expect(types).not.toContain('tool.started');
  });

  it('does not dispatch a client tool denied by the task', async () => {
    const task = baseTask({ taskId: 'test.client-task-denied', allowedTools: ['safe_tool'] });
    const { gw, ctx } = setupWorld({
      task,
      appPatch: { registeredTools: [clientDanger] }
    });
    const { run } = await gw.engine.createRun(ctx, {
      taskId: task.taskId,
      input: { message: 'MOCK:TOOL:client_danger:{}' }
    });

    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('client_danger=denied');
    const types = gw.bus.replay(run.runId).map((e) => e.type);
    expect(types).not.toContain('tool.requested');
    expect(types).not.toContain('tool.started');
  });

  it('does not dispatch a client tool denied by the credential', async () => {
    const { gw } = setupWorld({
      task: clientDangerTask,
      appPatch: { registeredTools: [clientDanger] }
    });
    const restricted = gw.auth.issueCredential('test-app', {
      name: 'restricted tool credential',
      allowedTools: ['safe_tool']
    });
    const restrictedCtx = gw.auth.verifyCredentialToken(restricted.token);
    const { run } = await gw.engine.createRun(restrictedCtx, {
      taskId: clientDangerTask.taskId,
      input: { message: 'MOCK:TOOL:client_danger:{}' }
    });

    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('client_danger=denied');
    const types = gw.bus.replay(run.runId).map((e) => e.type);
    expect(types).not.toContain('tool.requested');
    expect(types).not.toContain('tool.started');
  });

  it('does not dispatch a client tool without its required scope', async () => {
    const { gw, ctx } = setupWorld({
      task: clientDangerTask,
      appPatch: { registeredTools: [clientDanger], scopes: [] }
    });
    const { run } = await gw.engine.createRun(ctx, {
      taskId: clientDangerTask.taskId,
      input: { message: 'MOCK:TOOL:client_danger:{}' }
    });

    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('client_danger=denied');
    const types = gw.bus.replay(run.runId).map((e) => e.type);
    expect(types).not.toContain('tool.requested');
    expect(types).not.toContain('tool.started');
  });

  it('does not dispatch a client tool when approval times out', async () => {
    const task = baseTask({
      taskId: 'test.client-approval-timeout',
      allowedTools: ['client_danger'],
      approval: { mode: 'tools_with_side_effects', timeoutMs: 100 }
    });
    const { gw, ctx } = setupWorld({
      task,
      appPatch: { registeredTools: [clientDanger] }
    });
    const { run } = await gw.engine.createRun(ctx, {
      taskId: task.taskId,
      input: { message: 'MOCK:TOOL:client_danger:{}' }
    });

    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('client_danger=timeout');
    const types = gw.bus.replay(run.runId).map((e) => e.type);
    expect(types).toContain('approval.required');
    expect(types).toContain('approval.resolved');
    expect(types).not.toContain('tool.requested');
    expect(types).not.toContain('tool.started');
  });

  it('does not dispatch a client tool before side-effect approval', async () => {
    const { gw, ctx } = setupWorld({
      task: clientDangerTask,
      appPatch: { registeredTools: [clientDanger] }
    });
    const { run } = await gw.engine.createRun(ctx, {
      taskId: clientDangerTask.taskId,
      input: { message: 'MOCK:TOOL:client_danger:{}' }
    });
    let dispatches = 0;
    gw.bus.subscribe(run.runId, (e) => {
      if (e.type === 'tool.requested') {
        dispatches++;
        gw.engine.submitToolResult(ctx, run.runId, {
          callId: String((e.payload as { call: { callId: string } }).call.callId),
          status: 'ok',
          output: { done: true }
        });
      }
      if (e.type === 'approval.required') {
        expect(dispatches).toBe(0);
        gw.approvals.resolve(String((e.payload as { approvalId: string }).approvalId), 'denied', 'test');
      }
    });

    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('client_danger=denied');
    expect(dispatches).toBe(0);
    expect(gw.bus.replay(run.runId).some((e) => e.type === 'tool.started')).toBe(false);
  });

  it('dispatches an approved client tool only after approval resolves', async () => {
    const { gw, ctx } = setupWorld({
      task: clientDangerTask,
      appPatch: { registeredTools: [clientDanger] }
    });
    const { run } = await gw.engine.createRun(ctx, {
      taskId: clientDangerTask.taskId,
      input: { message: 'MOCK:TOOL:client_danger:{}' }
    });
    gw.bus.subscribe(run.runId, (e) => {
      if (e.type === 'approval.required') {
        gw.approvals.resolve(String((e.payload as { approvalId: string }).approvalId), 'approved', 'test');
      }
      if (e.type === 'tool.requested') {
        gw.engine.submitToolResult(ctx, run.runId, {
          callId: String((e.payload as { call: { callId: string } }).call.callId),
          status: 'ok',
          output: { done: true }
        });
      }
    });

    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('client_danger=ok');
    const types = gw.bus.replay(run.runId).map((e) => e.type);
    expect(types.indexOf('approval.resolved')).toBeLessThan(types.indexOf('tool.requested'));
    expect(types.indexOf('tool.requested')).toBeLessThan(types.indexOf('tool.started'));
  });

  it('times out approvals', async () => {
    const fast = baseTask({ taskId: 'test.tools', allowedTools: ['danger_tool'], approval: { mode: 'tools_with_side_effects', timeoutMs: 150 } });
    const { gw, ctx } = setupWorld({ task: fast });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:danger_tool:{}' } });
    const done = await waitTerminal(gw, run.runId);
    expect(String(done.output)).toContain('danger_tool=timeout');
  });

  it('executes client tools via submitToolResult', async () => {
    const { gw, ctx } = setupWorld({ task: toolTask });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:client_tool:{}' } });
    gw.bus.subscribe(run.runId, (e) => {
      if (e.type === 'tool.started' && (e.payload as { location: string }).location === 'app_client') {
        setTimeout(() => {
          gw.engine.submitToolResult(ctx, run.runId, { callId: String((e.payload as { callId: string }).callId), status: 'ok', output: { ok: true } });
        }, 30);
      }
    });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(String(done.output)).toContain('client_tool=ok');
  });

  it('validates client tool results against outputSchema', async () => {
    const { gw, ctx } = setupWorld({ task: toolTask });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.tools', input: { message: 'MOCK:TOOL:client_tool:{}' } });
    gw.bus.subscribe(run.runId, (e) => {
      if (e.type === 'tool.started' && (e.payload as { location: string }).location === 'app_client') {
        gw.engine.submitToolResult(ctx, run.runId, { callId: String((e.payload as { callId: string }).callId), status: 'ok', output: { wrong: 'shape' } });
      }
    });
    const done = await waitTerminal(gw, run.runId);
    expect(String(done.output)).toContain('client_tool=error');
  });
});

describe('run engine — lifecycle controls', () => {
  const toolThenErrorProfile = {
    ...mockProfile,
    profileId: 'tool-then-error-main',
    providerId: 'tool-then-error',
    name: 'Tool Then Provider Error'
  };

  it('cancels a running run', async () => {
    const { gw, ctx } = setupWorld();
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'MOCK:SLEEP:5000:late' } });
    await new Promise((r) => setTimeout(r, 100));
    gw.engine.cancelRun(run.runId, 'user clicked stop');
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('cancelled');
    expect(gw.bus.replay(run.runId).at(-1)!.type).toBe('run.cancelled');
  });

  it('enforces the run deadline (timeout)', async () => {
    const { gw, ctx } = setupWorld({ task: baseTask({ timeoutMs: 200 }) });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'MOCK:SLEEP:3000:late' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('failed');
    expect(done.error!.code).toBe('run.timeout');
  });

  it('retries retryable provider errors up to the budget', async () => {
    const task = baseTask({
      taskId: 'test.retry',
      routing: { mode: 'explicit', profiles: ['flaky-main'], requiredCapabilities: [], allowFallback: false, availabilityAware: false },
      retry: { maxAttempts: 3, backoffMs: 5, retryOn: ['provider.unavailable'] }
    });
    const { gw, ctx } = setupWorld({ task });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.retry', input: { message: 'x' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('failed');
    expect(done.attempt).toBe(3);
  });

  it('does not retry or fall back after a non-idempotent tool starts', async () => {
    const task = baseTask({
      taskId: 'test.non-idempotent-retry-boundary',
      allowedTools: ['danger_tool'],
      routing: {
        mode: 'preferred',
        profiles: ['tool-then-error-main', 'mock-main'],
        requiredCapabilities: [],
        allowFallback: true,
        availabilityAware: true
      },
      retry: { maxAttempts: 2, backoffMs: 5, retryOn: ['provider.unavailable'] }
    });
    const gw = makeGateway({ adapters: [new ToolThenProviderError('danger_tool'), new MockProvider()] });
    const { ctx } = setupWorld({ gw, task });
    gw.stores.profiles.upsert(toolThenErrorProfile);
    let executions = 0;
    gw.registry.register('danger_tool', async () => {
      executions++;
      return { done: true };
    });

    const { run } = await gw.engine.createRun(ctx, { taskId: task.taskId, input: { message: 'run once' } });
    gw.bus.subscribe(run.runId, (event) => {
      if (event.type === 'approval.required') {
        gw.approvals.resolve(String((event.payload as { approvalId: string }).approvalId), 'approved', 'test');
      }
    });
    const done = await waitTerminal(gw, run.runId);

    expect(done.status).toBe('failed');
    expect(done.error).toMatchObject({
      code: 'provider.unavailable',
      retryable: false,
      details: { automaticRetryBlocked: 'non_idempotent_tool_started', recovery: 'manual' }
    });
    expect(done.error?.message).toContain('verify its side effects before manually creating a new run');
    expect(done.attempt).toBe(1);
    expect(done.toolCalls).toBe(1);
    expect(executions).toBe(1);
    const types = gw.bus.replay(run.runId).map((event) => event.type);
    expect(types.filter((type) => type === 'run.started')).toHaveLength(1);
    expect(types.filter((type) => type === 'tool.requested')).toHaveLength(1);
    expect(types.filter((type) => type === 'tool.started')).toHaveLength(1);
    expect(types.filter((type) => type === 'tool.completed')).toHaveLength(1);
    expect(types).not.toContain('provider.switched');
  });

  it('does not retry when a non-idempotent tool starts but its outcome is unknown', async () => {
    const task = baseTask({
      taskId: 'test.non-idempotent-unknown-outcome',
      allowedTools: ['danger_tool'],
      routing: {
        mode: 'preferred',
        profiles: ['tool-then-error-main', 'mock-main'],
        requiredCapabilities: [],
        allowFallback: true,
        availabilityAware: true
      },
      retry: { maxAttempts: 2, backoffMs: 5, retryOn: ['provider.unavailable'] }
    });
    const gw = makeGateway({ adapters: [new ToolThenProviderError('danger_tool'), new MockProvider()] });
    const { ctx } = setupWorld({ gw, task });
    gw.stores.profiles.upsert(toolThenErrorProfile);
    let executions = 0;
    gw.registry.register('danger_tool', async () => {
      executions++;
      throw new Error('connection lost after starting the side effect');
    });

    const { run } = await gw.engine.createRun(ctx, { taskId: task.taskId, input: { message: 'unknown outcome' } });
    gw.bus.subscribe(run.runId, (event) => {
      if (event.type === 'approval.required') {
        gw.approvals.resolve(String((event.payload as { approvalId: string }).approvalId), 'approved', 'test');
      }
    });
    const done = await waitTerminal(gw, run.runId);

    expect(done.status).toBe('failed');
    expect(done.attempt).toBe(1);
    expect(done.toolCalls).toBe(1);
    expect(executions).toBe(1);
    const types = gw.bus.replay(run.runId).map((event) => event.type);
    expect(types.filter((type) => type === 'run.started')).toHaveLength(1);
    expect(types.filter((type) => type === 'tool.requested')).toHaveLength(1);
    expect(types.filter((type) => type === 'tool.started')).toHaveLength(1);
    expect(types.filter((type) => type === 'tool.failed')).toHaveLength(1);
    expect(types).not.toContain('provider.switched');
  });

  it('does not fall back after a non-retryable provider error beyond the boundary', async () => {
    const task = baseTask({
      taskId: 'test.non-idempotent-non-retryable-fallback',
      allowedTools: ['danger_tool'],
      routing: {
        mode: 'preferred',
        profiles: ['tool-then-error-main', 'mock-main'],
        requiredCapabilities: [],
        allowFallback: true,
        availabilityAware: true
      },
      retry: { maxAttempts: 1, backoffMs: 5, retryOn: [] }
    });
    const gw = makeGateway({ adapters: [new ToolThenProviderError('danger_tool', false), new MockProvider()] });
    const { ctx } = setupWorld({ gw, task });
    gw.stores.profiles.upsert(toolThenErrorProfile);
    let executions = 0;
    gw.registry.register('danger_tool', async () => {
      executions++;
      return { done: true };
    });

    const { run } = await gw.engine.createRun(ctx, { taskId: task.taskId, input: { message: 'no fallback' } });
    gw.bus.subscribe(run.runId, (event) => {
      if (event.type === 'approval.required') {
        gw.approvals.resolve(String((event.payload as { approvalId: string }).approvalId), 'approved', 'test');
      }
    });
    const done = await waitTerminal(gw, run.runId);

    expect(done.status).toBe('failed');
    expect(done.error).toMatchObject({ code: 'provider.unavailable', retryable: false });
    expect(done.attempt).toBe(1);
    expect(executions).toBe(1);
    expect(gw.bus.replay(run.runId).some((event) => event.type === 'provider.switched')).toBe(false);
  });

  it('keeps fallback available when a non-idempotent call is denied before execution', async () => {
    const task = baseTask({
      taskId: 'test.non-idempotent-denied-before-boundary',
      allowedTools: ['danger_tool'],
      routing: {
        mode: 'preferred',
        profiles: ['tool-then-error-main', 'mock-main'],
        requiredCapabilities: [],
        allowFallback: true,
        availabilityAware: true
      },
      retry: { maxAttempts: 1, backoffMs: 5, retryOn: ['provider.unavailable'] }
    });
    const gw = makeGateway({ adapters: [new ToolThenProviderError('danger_tool'), new MockProvider()] });
    const { ctx } = setupWorld({ gw, task });
    gw.stores.profiles.upsert(toolThenErrorProfile);
    let executions = 0;
    gw.registry.register('danger_tool', async () => {
      executions++;
      return { done: true };
    });

    const { run } = await gw.engine.createRun(ctx, { taskId: task.taskId, input: { message: 'denied safely' } });
    gw.bus.subscribe(run.runId, (event) => {
      if (event.type === 'approval.required') {
        gw.approvals.resolve(String((event.payload as { approvalId: string }).approvalId), 'denied', 'test');
      }
    });
    const done = await waitTerminal(gw, run.runId);

    expect(done.status).toBe('completed');
    expect(done.profileId).toBe('mock-main');
    expect(done.attempt).toBe(2);
    expect(executions).toBe(0);
    const types = gw.bus.replay(run.runId).map((event) => event.type);
    expect(types).not.toContain('tool.started');
    expect(types.filter((type) => type === 'provider.switched')).toHaveLength(1);
  });

  it('keeps retry and fallback enabled after an idempotent tool', async () => {
    const task = baseTask({
      taskId: 'test.idempotent-retry-boundary',
      allowedTools: ['safe_tool'],
      routing: {
        mode: 'preferred',
        profiles: ['tool-then-error-main', 'mock-main'],
        requiredCapabilities: [],
        allowFallback: true,
        availabilityAware: true
      },
      retry: { maxAttempts: 2, backoffMs: 5, retryOn: ['provider.unavailable'] }
    });
    const gw = makeGateway({ adapters: [new ToolThenProviderError('safe_tool'), new MockProvider()] });
    const { ctx } = setupWorld({ gw, task });
    gw.stores.profiles.upsert(toolThenErrorProfile);
    let executions = 0;
    gw.registry.register('safe_tool', async () => {
      executions++;
      return { done: true };
    });

    const { run } = await gw.engine.createRun(ctx, { taskId: task.taskId, input: { message: 'safe retry' } });
    const done = await waitTerminal(gw, run.runId);

    expect(done.status).toBe('completed');
    expect(done.profileId).toBe('mock-main');
    expect(done.attempt).toBe(3);
    expect(done.toolCalls).toBe(2);
    expect(executions).toBe(2);
    const events = gw.bus.replay(run.runId);
    const types = events.map((event) => event.type);
    expect(types.filter((type) => type === 'run.started')).toHaveLength(3);
    expect(types.filter((type) => type === 'tool.requested')).toHaveLength(2);
    expect(types.filter((type) => type === 'tool.started')).toHaveLength(2);
    expect(types.filter((type) => type === 'tool.completed')).toHaveLength(2);
    expect(types.filter((type) => type === 'provider.switched')).toHaveLength(1);
    expect(events.find((event) => event.type === 'provider.switched')?.payload).toMatchObject({
      fromProfileId: 'tool-then-error-main',
      toProfileId: 'mock-main'
    });
  });

  it('falls back to the next candidate and records provider.switched', async () => {
    const task = baseTask({
      taskId: 'test.fallback',
      routing: { mode: 'preferred', profiles: ['flaky-main', 'mock-main'], requiredCapabilities: [], allowFallback: true, availabilityAware: true }
    });
    const { gw, ctx } = setupWorld({ task });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.fallback', input: { message: 'hi' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('completed');
    expect(done.profileId).toBe('mock-main');
    const switched = gw.bus.replay(run.runId).find((e) => e.type === 'provider.switched');
    expect(switched?.payload.toProfileId).toBe('mock-main');
  });

  it('never silently falls back when allowFallback=false', async () => {
    const task = baseTask({
      taskId: 'test.nofallback',
      routing: { mode: 'preferred', profiles: ['flaky-main', 'mock-main'], requiredCapabilities: [], allowFallback: false, availabilityAware: true }
    });
    const { gw, ctx } = setupWorld({ task });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.nofallback', input: { message: 'hi' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('failed');
    expect(gw.bus.replay(run.runId).some((e) => e.type === 'provider.switched')).toBe(false);
  });

  it('fails cleanly when the only provider is offline', async () => {
    const task = baseTask({
      taskId: 'test.offline',
      routing: { mode: 'preferred', profiles: ['offline-main'], requiredCapabilities: [], allowFallback: false, availabilityAware: true }
    });
    const { gw, ctx } = setupWorld({ task });
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.offline', input: { message: 'hi' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('failed');
    expect(done.error!.code).toBe('routing.no_candidate');
  });

  it('preserves a disjoint App/Credential profile intersection as deny-all', async () => {
    const task = baseTask({
      taskId: 'test.profile-intersection',
      routing: {
        mode: 'preferred',
        profiles: ['mock-main', 'flaky-main'],
        requiredCapabilities: [],
        allowFallback: true,
        availabilityAware: true
      }
    });
    const { gw, ctx } = setupWorld({ task, appPatch: { allowedProfiles: ['mock-main'] } });
    const legacyCredential = { ...ctx.credential, allowedProfiles: ['flaky-main'] };
    const legacyCtx = {
      ...ctx,
      credential: legacyCredential,
      permissions: resolveEffectivePermissions(ctx.app, legacyCredential)
    };
    const { run } = await gw.engine.createRun(legacyCtx, {
      taskId: task.taskId,
      input: { message: 'must not route' }
    });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('failed');
    expect(done.error!.code).toBe('routing.no_candidate');
  });

  it('dedupes identical requests via idempotency key and 409s conflicting reuse', async () => {
    const { gw, ctx } = setupWorld();
    const a = await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'same' }, idempotencyKey: 'k1' });
    await waitTerminal(gw, a.run.runId);
    const b = await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'same' }, idempotencyKey: 'k1' });
    expect(b.deduped).toBe(true);
    expect(b.run.runId).toBe(a.run.runId);
    await expect(
      gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'DIFFERENT' }, idempotencyKey: 'k1' })
    ).rejects.toMatchObject({ code: 'idempotency.conflict' });
  });

  it('queues runs above the app concurrency limit', async () => {
    const { gw, ctx } = setupWorld({ appPatch: { quotas: { maxConcurrentRuns: 1, maxRequestsPerMinute: 1000 } } });
    const a = await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'MOCK:SLEEP:300:first' } });
    const b = await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'second' } });
    const bEvents = gw.bus.replay(b.run.runId);
    expect(bEvents.some((e) => e.type === 'run.queued')).toBe(true);
    const doneB = await waitTerminal(gw, b.run.runId);
    expect(doneB.status).toBe('completed');
    await waitTerminal(gw, a.run.runId);
  });

  it('marks in-flight runs failed after a restart (crash recovery)', async () => {
    const { gw, ctx } = setupWorld();
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'MOCK:SLEEP:5000:x' } });
    await new Promise((r) => setTimeout(r, 80));
    const recovered = gw.engine.recoverInterrupted();
    expect(recovered).toBeGreaterThanOrEqual(1);
    const done = gw.stores.runs.get(run.runId)!;
    expect(done.status).toBe('failed');
    expect(done.error!.code).toBe('gateway.offline');
  });
});

describe('run engine — sessions & replay', () => {
  it('keeps session history across runs', async () => {
    const { gw, ctx } = setupWorld();
    await waitTerminal(gw, (await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'one' }, sessionId: 'sess-1' })).run.runId);
    await waitTerminal(gw, (await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'two' }, sessionId: 'sess-1' })).run.runId);
    const session = gw.stores.sessions.get('sess-1')!;
    expect(session.history.length).toBe(4);
    expect(session.providerSessionId).toBeTruthy();
  });

  it('replays events from an arbitrary sequence point', async () => {
    const { gw, ctx } = setupWorld();
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'replay me' } });
    await waitTerminal(gw, run.runId);
    const all = gw.bus.replay(run.runId);
    const tail = gw.bus.replay(run.runId, all[2]!.seq);
    expect(tail[0]!.seq).toBe(all[2]!.seq + 1);
    expect(tail.at(-1)!.seq).toBe(all.at(-1)!.seq);

    // live subscription with afterSeq deduplicates already-seen events
    const seen: number[] = [];
    const unsub = gw.bus.subscribe(run.runId, (e) => seen.push(e.seq), 2);
    unsub();
    expect(seen[0]).toBe(3);
    expect(new Set(seen).size).toBe(seen.length);
  });
});

describe('quota exhausted handling', () => {
  it('surfaces provider.quota_exhausted as a clear terminal error', async () => {
    const { gw, ctx } = setupWorld();
    const { run } = await gw.engine.createRun(ctx, { taskId: 'test.echo', input: { message: 'MOCK:ERROR:provider.quota_exhausted' } });
    const done = await waitTerminal(gw, run.runId);
    expect(done.status).toBe('failed');
    expect(done.error!.code).toBe('provider.quota_exhausted');
  });
});
