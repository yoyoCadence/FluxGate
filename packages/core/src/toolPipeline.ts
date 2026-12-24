import {
  FluxGateError,
  toolNeedsApproval,
  validateJson,
  type AppManifest,
  type CredentialSpec,
  type TaskContract,
  type ToolCall,
  type ToolDefinition,
  type ToolResult
} from '@fluxgate/protocol';
import { Stores } from './stores.js';
import { RunEventBus } from './eventBus.js';
import { ApprovalManager } from './approvals.js';
import { redactValue } from './redact.js';
import {
  allowsTool,
  type EffectivePermissions
} from './effectivePermissions.js';

export type GatewayToolHandler = (args: unknown, ctx: { runId: string; appId: string; signal: AbortSignal }) => Promise<unknown>;

/** Registry for tools executed inside the gateway process. */
export class ToolRegistry {
  private handlers = new Map<string, GatewayToolHandler>();

  register(handlerId: string, fn: GatewayToolHandler): void {
    this.handlers.set(handlerId, fn);
  }

  get(handlerId: string): GatewayToolHandler | undefined {
    return this.handlers.get(handlerId);
  }
}

export interface ToolCallEnvironment {
  runId: string;
  app: AppManifest;
  credential: CredentialSpec;
  permissions: EffectivePermissions;
  task: TaskContract;
  /** name → definition; merged from gateway catalogue + run clientTools. */
  toolDefs: Map<string, { def: ToolDefinition; source: 'gateway' | 'client' }>;
  approvalMode: TaskContract['approval']['mode'];
  approvalTimeoutMs: number;
  signal: AbortSignal;
  /** Called with true while the call waits for a human decision, then false. */
  onApprovalWait?: (waiting: boolean) => void;
  /** Called after every safety gate passes, before any runtime can observe or execute the call. */
  onExecutionStarted?: (call: ToolCall, def: ToolDefinition) => void;
  /** Dispatches a call to the connected app client/backend and awaits its result. */
  dispatchClientTool: (call: ToolCall, def: ToolDefinition) => Promise<ToolResult>;
}

/**
 * The seven-step tool pipeline (spec 四 Tool Protocol):
 * 1 schema validation → 2 permission → 3 scope → 4 approval →
 * 5 execution → 6 result validation → 7 audit.
 * A model-emitted tool call is never executed without passing all of them.
 */
export class ToolPipeline {
  constructor(
    private stores: Stores,
    private bus: RunEventBus,
    private approvals: ApprovalManager,
    private registry: ToolRegistry
  ) {}

  async executeCall(env: ToolCallEnvironment, call: ToolCall): Promise<ToolResult> {
    const emitFail = (error: string): ToolResult => {
      this.bus.emit(env.runId, 'tool.failed', { callId: call.callId, name: call.name, error });
      return { callId: call.callId, status: 'error', error };
    };

    // 0. definition lookup
    const entry = env.toolDefs.get(call.name);
    if (!entry) return this.audit(env, call, emitFail(`unknown tool '${call.name}'`), 'tool.not_found');
    const { def, source } = entry;

    // 1. schema validation of arguments
    const argCheck = validateJson(def.inputSchema, call.arguments);
    if (!argCheck.ok) {
      return this.audit(env, call, emitFail(`argument validation failed: ${argCheck.errors?.join('; ')}`), 'tool.validation_failed');
    }

    // 2. permission: task must allow this tool
    const taskAllows = env.task.allowedTools.includes(call.name);
    if (!taskAllows) {
      return this.audit(env, call, { callId: call.callId, status: 'denied', error: `task '${env.task.taskId}' does not allow tool '${call.name}'` }, 'tool.permission_denied', true);
    }
    // client tools must be pre-registered in the app manifest
    if (source === 'client') {
      const registered = env.app.registeredTools.some((t) => t.name === call.name);
      if (!registered) {
        return this.audit(env, call, { callId: call.callId, status: 'denied', error: `client tool '${call.name}' is not registered in the app manifest` }, 'tool.permission_denied', true);
      }
    }
    // App ∩ Credential narrowing (source-aware: registeredTools is the App
    // ceiling for client tools; allowedTools is the ceiling for gateway tools).
    if (!allowsTool(env.permissions, call.name, source)) {
      return this.audit(env, call, { callId: call.callId, status: 'denied', error: `effective permissions do not allow tool '${call.name}'` }, 'tool.permission_denied', true);
    }

    // 3. scope check
    const missing = def.requiredScopes.filter((scope) => !env.permissions.scopes.has(scope));
    if (missing.length > 0) {
      return this.audit(env, call, { callId: call.callId, status: 'denied', error: `missing scopes: ${missing.join(', ')}` }, 'tool.permission_denied', true);
    }

    // 4. approval check
    const needsApproval =
      env.approvalMode === 'always' || (env.approvalMode === 'tools_with_side_effects' && toolNeedsApproval(def));
    if (needsApproval) {
      env.onApprovalWait?.(true);
      let decision: Awaited<ReturnType<ApprovalManager['request']>>;
      try {
        decision = await this.approvals.request({
          runId: env.runId,
          appId: env.app.appId,
          kind: 'tool_call',
          reason: `Tool '${call.name}' (${def.sideEffects ? 'has side effects' : 'approval required by policy'})`,
          subject: { call: redactValue({ name: call.name, arguments: call.arguments }) },
          timeoutMs: env.approvalTimeoutMs,
          signal: env.signal
        });
      } finally {
        env.onApprovalWait?.(false);
      }
      if (decision !== 'approved') {
        const status = decision === 'timeout' ? 'timeout' : 'denied';
        return this.audit(env, call, { callId: call.callId, status, error: `approval ${decision}` }, `approval.${decision}`, true);
      }
    }

    env.onExecutionStarted?.(call, def);

    // The request is actionable by app-side SDKs. Do not publish it until
    // validation, permission, scope and approval gates have all passed;
    // otherwise a client could execute a side effect before authorization.
    this.bus.emit(env.runId, 'tool.requested', { call });

    // 5. runtime execution (with timeout + retry budget)
    this.bus.emit(env.runId, 'tool.started', { callId: call.callId, name: call.name, location: def.execution.location });
    let result: ToolResult;
    try {
      result = await this.runWithRetry(env, def, call);
    } catch (err) {
      const e = FluxGateError.from(err, 'provider.error');
      return this.audit(env, call, emitFail(e.message), 'tool.execution_failed');
    }

    // 6. result validation
    if (result.status === 'ok' && def.outputSchema) {
      const outCheck = validateJson(def.outputSchema, result.output);
      if (!outCheck.ok) {
        return this.audit(env, call, emitFail(`tool result validation failed: ${outCheck.errors?.join('; ')}`), 'tool.result_validation_failed');
      }
    }

    // 7. audit + completion event
    this.bus.emit(env.runId, 'tool.completed', { result: { ...result, output: undefined, error: result.error } });
    return this.audit(env, call, result, 'tool.executed');
  }

  private async runWithRetry(env: ToolCallEnvironment, def: ToolDefinition, call: ToolCall): Promise<ToolResult> {
    const attempts = def.idempotent ? def.retry.maxAttempts : 1; // never auto-retry non-idempotent tools
    let lastErr: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await this.runOnce(env, def, call);
      } catch (err) {
        lastErr = err;
        if (attempt < attempts) await sleep(def.retry.backoffMs * attempt, env.signal);
      }
    }
    throw lastErr;
  }

  private async runOnce(env: ToolCallEnvironment, def: ToolDefinition, call: ToolCall): Promise<ToolResult> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    env.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), def.timeoutMs);
    try {
      if (def.execution.location === 'gateway') {
        const handler = this.registry.get(def.execution.handler ?? def.name);
        if (!handler) throw new FluxGateError('tool.not_found', `no gateway handler '${def.execution.handler ?? def.name}'`);
        const output = await withAbort(
          handler(call.arguments, { runId: env.runId, appId: env.app.appId, signal: controller.signal }),
          controller.signal,
          `tool '${call.name}' timed out after ${def.timeoutMs}ms`
        );
        return { callId: call.callId, status: 'ok', output };
      }
      // app_client / app_backend — dispatch over the run's event channel
      return await withAbort(
        env.dispatchClientTool(call, def),
        controller.signal,
        `tool '${call.name}' timed out waiting for the app to submit a result (${def.timeoutMs}ms)`
      );
    } finally {
      clearTimeout(timer);
      env.signal.removeEventListener('abort', onAbort);
    }
  }

  private audit(env: ToolCallEnvironment, call: ToolCall, result: ToolResult, action: string, emitCompleted = false): ToolResult {
    const def = env.toolDefs.get(call.name)?.def;
    this.stores.audit.append(`app:${env.app.appId}`, `tool.${action.replace(/^tool\./, '')}`, call.name, {
      runId: env.runId,
      callId: call.callId,
      status: result.status,
      input: def?.audit.logInput ? redactValue(call.arguments as Record<string, unknown>) : '[not logged]',
      output: def?.audit.logOutput && result.status === 'ok' ? redactValue(result.output as Record<string, unknown>) : undefined,
      error: result.error
    });
    if (emitCompleted) {
      this.bus.emit(env.runId, 'tool.completed', { result: { callId: result.callId, status: result.status, error: result.error } });
    }
    return result;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new FluxGateError('run.cancelled', 'cancelled'));
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); reject(new FluxGateError('run.cancelled', 'cancelled')); }, { once: true });
  });
}

async function withAbort<T>(p: Promise<T>, signal: AbortSignal, timeoutMsg: string): Promise<T> {
  if (signal.aborted) throw new FluxGateError('provider.timeout', timeoutMsg);
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new FluxGateError('provider.timeout', timeoutMsg));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); }
    );
  });
}
