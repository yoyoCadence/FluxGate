import { createHash } from 'node:crypto';
import {
  ERROR_CODES,
  FluxGateError,
  PROTOCOL_VERSION,
  RunRequestSchema,
  TERMINAL_RUN_STATUSES,
  resolveTaskVersion,
  validateJson,
  type AvailabilityStatus,
  type ConnectionProfile,
  type ProviderAdapter,
  type ProviderEvent,
  type ProviderRunSpec,
  type RunRecord,
  type RunRequest,
  type SessionRecord,
  type TaskContract,
  type ToolCall,
  type ToolDefinition,
  type ToolResult,
  type ToolRound,
  type Usage
} from '@fluxgate/protocol';
import { Stores } from './stores.js';
import { RunEventBus } from './eventBus.js';
import { ApprovalManager } from './approvals.js';
import { ToolPipeline, ToolRegistry } from './toolPipeline.js';
import { AuthService, type AuthContext } from './auth.js';
import { resolveRoute, type RouteCandidate } from './routing.js';
import { buildPrompt } from './contextBuilder.js';
import { newId, nowIso } from './ids.js';
import { allowsTool, hasRequiredScopes } from './effectivePermissions.js';

export interface EngineConfig {
  env: 'dev' | 'test' | 'prod';
  maxGlobalConcurrent: number;
  queueLimit: number;
  availabilityTtlMs: number;
}

interface NonIdempotentExecutionBoundary {
  callId: string;
  toolName: string;
  attempt: number;
  profileId: string;
}

interface RunRetryGuard {
  boundary?: NonIdempotentExecutionBoundary;
}

export class RunEngine {
  private controllers = new Map<string, AbortController>();
  private queue: Array<{ runId: string; ctx: AuthContext }> = [];
  private runningCount = 0;
  private toolWaiters = new Map<string, Map<string, (r: ToolResult) => void>>();
  private availabilityCache = new Map<string, { at: number; status: AvailabilityStatus }>();

  constructor(
    private stores: Stores,
    private bus: RunEventBus,
    private approvals: ApprovalManager,
    private pipeline: ToolPipeline,
    private registry: ToolRegistry,
    private auth: AuthService,
    private adapters: Map<string, ProviderAdapter>,
    private config: EngineConfig,
    private log: (level: string, msg: string, fields?: Record<string, unknown>) => void = () => {}
  ) {}

  /* ── run creation ─────────────────────────────────────────────────── */

  async createRun(ctx: AuthContext, rawRequest: unknown): Promise<{ run: RunRecord; deduped: boolean }> {
    const parsed = RunRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new FluxGateError('request.invalid', `invalid run request: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
    }
    const request = parsed.data;

    const versions = this.stores.tasks.versions(request.taskId);
    if (versions.length === 0) throw new FluxGateError('task.not_found', `unknown task: ${request.taskId}`);
    const version = resolveTaskVersion(versions, request.taskVersion);
    if (!version) {
      throw new FluxGateError('task.version_incompatible', `requested ${request.taskId}@${request.taskVersion}, gateway has ${versions.join(', ')}`);
    }
    const task = this.stores.tasks.get(request.taskId, version);
    if (!task) throw new FluxGateError('task.not_found', `unknown task: ${request.taskId}`);
    this.auth.authorizeTask(ctx, task);

    const inputCheck = validateJson(task.inputSchema, request.input);
    if (!inputCheck.ok) {
      throw new FluxGateError('input.validation_failed', `input does not match task schema: ${inputCheck.errors?.join('; ')}`);
    }

    // client tools must be pre-registered in the manifest
    for (const t of request.clientTools) {
      if (!ctx.app.registeredTools.some((r) => r.name === t.name)) {
        throw new FluxGateError('auth.scope_denied', `client tool '${t.name}' is not registered in the app manifest`);
      }
    }

    // daily quota
    if (ctx.app.quotas.maxRunsPerDay !== undefined && this.stores.usage.runsToday(ctx.app.appId) >= ctx.app.quotas.maxRunsPerDay) {
      throw new FluxGateError('auth.rate_limited', `daily run quota exhausted (${ctx.app.quotas.maxRunsPerDay})`);
    }

    // idempotency
    const runId = newId('run');
    if (request.idempotencyKey && task.idempotency.mode === 'dedupe') {
      const inputHash = hashStable({ input: request.input, taskId: task.taskId });
      const claim = this.stores.idempotency.claim(ctx.app.appId, request.idempotencyKey, task.taskId, inputHash, runId, task.idempotency.ttlMs);
      if (claim) {
        if (claim.conflict) {
          throw new FluxGateError('idempotency.conflict', 'idempotency key reused with different task/input');
        }
        const existing = this.stores.runs.get(claim.existingRunId);
        if (existing) return { run: existing, deduped: true };
      }
    }

    // session
    let session: SessionRecord | null = null;
    if (request.sessionId) {
      session = this.stores.sessions.get(request.sessionId);
      if (session && session.appId !== ctx.app.appId) {
        throw new FluxGateError('auth.scope_denied', 'session belongs to another app');
      }
      if (!session) {
        session = {
          sessionId: request.sessionId,
          appId: ctx.app.appId,
          taskId: task.taskId,
          history: [],
          createdAt: nowIso(),
          updatedAt: nowIso(),
          metadata: {}
        };
        this.stores.sessions.upsert(session);
      }
    }

    const run: RunRecord = {
      runId,
      appId: ctx.app.appId,
      credentialId: ctx.credential.credentialId,
      taskId: task.taskId,
      taskVersion: task.version,
      sessionId: request.sessionId,
      status: 'accepted',
      input: task.dataRetention.storeInput ? request.input : undefined,
      attempt: 0,
      steps: 0,
      toolCalls: 0,
      createdAt: nowIso(),
      deadlineAt: new Date(Date.now() + task.timeoutMs).toISOString(),
      lastSeq: 0,
      environment: ctx.credential.environment,
      metadata: request.metadata
    };
    this.stores.runs.insert(run);
    this.bus.emit(runId, 'run.accepted', { taskId: task.taskId, taskVersion: task.version }, { appId: ctx.app.appId, sessionId: request.sessionId });
    this.stores.audit.append(`app:${ctx.app.appId}`, 'run.create', runId, { taskId: task.taskId });

    this.schedule(run, ctx, task, request);
    return { run, deduped: false };
  }

  /* ── scheduling / queue ───────────────────────────────────────────── */

  private schedule(run: RunRecord, ctx: AuthContext, task: TaskContract, request: RunRequest): void {
    const appLimit = ctx.permissions.maxConcurrentRuns;
    const appActive = this.stores.runs.countActiveByApp(ctx.app.appId) - 1; // exclude this run
    const mustQueue = this.runningCount >= this.config.maxGlobalConcurrent || appActive >= appLimit;

    if (mustQueue) {
      if (this.queue.length >= this.config.queueLimit) {
        this.finishWithError(run, new FluxGateError('queue.rejected', 'run queue is full'));
        return;
      }
      run.status = 'queued';
      this.stores.runs.update(run);
      this.bus.emit(run.runId, 'run.queued', { position: this.queue.length + 1 });
      this.queue.push({ runId: run.runId, ctx });
      // Stash task/request for when it dequeues.
      this.pending.set(run.runId, { task, request });
      return;
    }

    this.launch(run, ctx, task, request);
  }

  private pending = new Map<string, { task: TaskContract; request: RunRequest }>();
  /** Runs this engine has launched and not yet finished, per App (queued runs are not counted). */
  private launchedByApp = new Map<string, number>();

  private launch(run: RunRecord, ctx: AuthContext, task: TaskContract, request: RunRequest): void {
    const appId = ctx.app.appId;
    this.runningCount++;
    this.launchedByApp.set(appId, (this.launchedByApp.get(appId) ?? 0) + 1);
    void this.executeRun(run, ctx, task, request)
      .catch((err) => {
        this.log('error', 'run execution crashed', { runId: run.runId, err: String(err) });
        const fresh = this.stores.runs.get(run.runId);
        if (fresh && !TERMINAL_RUN_STATUSES.has(fresh.status)) {
          this.finishWithError(fresh, FluxGateError.from(err));
        }
      })
      .finally(() => {
        this.runningCount--;
        const left = (this.launchedByApp.get(appId) ?? 1) - 1;
        if (left > 0) this.launchedByApp.set(appId, left);
        else this.launchedByApp.delete(appId);
        this.pumpQueue();
      });
  }

  /**
   * Start queued runs while there is global capacity. Walks the queue in order and re-checks each
   * run's App limit: a run whose App is already at maxConcurrentRuns stays queued in place, and
   * runs of other Apps behind it may start, so one busy App cannot hold up the others.
   */
  private pumpQueue(): void {
    let i = 0;
    while (i < this.queue.length && this.runningCount < this.config.maxGlobalConcurrent) {
      const next = this.queue[i]!;
      const stash = this.pending.get(next.runId);
      const run = this.stores.runs.get(next.runId);
      if (!run || !stash || TERMINAL_RUN_STATUSES.has(run.status)) {
        this.queue.splice(i, 1);
        this.pending.delete(next.runId);
        continue;
      }
      if ((this.launchedByApp.get(next.ctx.app.appId) ?? 0) >= next.ctx.permissions.maxConcurrentRuns) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      this.pending.delete(next.runId);
      this.launch(run, next.ctx, stash.task, stash.request);
    }
  }

  /* ── execution ────────────────────────────────────────────────────── */

  private async executeRun(run: RunRecord, ctx: AuthContext, task: TaskContract, request: RunRequest): Promise<void> {
    const controller = new AbortController();
    const retryGuard: RunRetryGuard = {};
    this.controllers.set(run.runId, controller);
    const deadlineMs = new Date(run.deadlineAt ?? Date.now() + task.timeoutMs).getTime() - Date.now();
    const deadlineTimer = setTimeout(() => controller.abort(new FluxGateError('run.timeout', `run exceeded ${task.timeoutMs}ms deadline`)), Math.max(deadlineMs, 1));

    try {
      const exposedToolDefs = this.exposedToolDefinitions(ctx, task);
      const needsTools = exposedToolDefs.size > 0;
      const candidates = await resolveRoute({
        task,
        requestedProfileId: request.profileId,
        env: this.config.env,
        needsTools,
        needsStreaming: task.outputMode === 'stream_text',
        allowedProfileIds: this.auth.allowedProfileIds(ctx),
        profiles: this.stores.profiles.list(),
        adapters: this.adapters,
        isAvailable: async (p) => (await this.checkAvailability(p)).available
      });

      let lastError: FluxGateError | null = null;
      for (let c = 0; c < candidates.length; c++) {
        const candidate = candidates[c]!;
        if (c > 0) {
          this.bus.emit(run.runId, 'provider.switched', {
            fromProfileId: candidates[c - 1]!.profile.profileId,
            toProfileId: candidate.profile.profileId,
            reason: lastError?.message ?? 'previous provider failed'
          });
        }
        for (let attempt = 1; attempt <= task.retry.maxAttempts; attempt++) {
          if (controller.signal.aborted) throw abortReason(controller);
          run.attempt++;
          try {
            await this.runAttempt(run, ctx, task, request, candidate, exposedToolDefs, controller.signal, retryGuard);
            return; // success
          } catch (err) {
            const e = FluxGateError.from(err, 'provider.error');
            if (e.code === 'run.cancelled' || e.code === 'run.timeout') throw e;
            // Validation/permission failures are contract errors — never retried.
            const retriable = e.retryable || task.retry.retryOn.includes(e.code);
            const wouldReenterProvider = retriable || e.code.startsWith('provider.');
            if (retryGuard.boundary && wouldReenterProvider) {
              throw suppressAutomaticRetry(e, retryGuard.boundary, run.runId);
            }
            lastError = e;
            if (retriable && attempt < task.retry.maxAttempts) {
              await sleepAbortable(task.retry.backoffMs * attempt, controller.signal);
              continue;
            }
            if (retriable || e.code.startsWith('provider.')) break; // try next candidate (if any)
            throw e; // hard contract error
          }
        }
      }
      throw lastError ?? new FluxGateError('run.retry_exhausted', 'all provider candidates failed');
    } catch (err) {
      const fresh = this.stores.runs.get(run.runId) ?? run;
      if (TERMINAL_RUN_STATUSES.has(fresh.status)) return;
      const e = controller.signal.aborted ? FluxGateError.from(abortReason(controller)) : FluxGateError.from(err, 'internal.error');
      if (e.code === 'run.cancelled') {
        fresh.status = 'cancelled';
        fresh.endedAt = nowIso();
        this.stores.runs.update(fresh);
        this.bus.emit(run.runId, 'run.cancelled', { reason: e.message });
      } else {
        this.finishWithError(fresh, e);
      }
    } finally {
      clearTimeout(deadlineTimer);
      this.controllers.delete(run.runId);
      this.toolWaiters.delete(run.runId);
    }
  }

  private async runAttempt(
    run: RunRecord,
    ctx: AuthContext,
    task: TaskContract,
    request: RunRequest,
    candidate: RouteCandidate,
    toolDefs: ReadonlyMap<string, { def: ToolDefinition; source: 'gateway' | 'client' }>,
    signal: AbortSignal,
    retryGuard: RunRetryGuard
  ): Promise<void> {
    const { profile, adapter } = candidate;
    const caps = adapter.capabilities(profile);
    run.status = 'running';
    run.profileId = profile.profileId;
    run.providerId = profile.providerId;
    run.startedAt = run.startedAt ?? nowIso();
    this.stores.runs.update(run);
    this.bus.emit(run.runId, 'run.started', {
      providerId: profile.providerId,
      profileId: profile.profileId,
      model: profile.model,
      attempt: run.attempt
    });

    const session = request.sessionId ? this.stores.sessions.get(request.sessionId) : null;
    const wantJson = task.outputMode === 'json' || task.outputMode === 'composite';
    const structuredNative = caps.structuredOutput === true;
    const structuredInstruction =
      wantJson && !structuredNative
        ? `You MUST reply with a single JSON value matching this JSON Schema (no markdown fences, no prose):\n${JSON.stringify(task.outputSchema ?? {})}`
        : undefined;

    const prompt = buildPrompt({
      task,
      input: request.input,
      context: request.context,
      session,
      providerId: profile.providerId,
      structuredInstruction
    });

    // Tools KNOWN to the pipeline: the full catalogue, so a model calling a
    // known-but-not-allowed tool is reported as permission_denied (not
    // "unknown"), and truly unknown names still fail the lookup step.
    const pipelineDefs = new Map(toolDefs);
    for (const { name } of this.stores.tools.list()) {
      if (pipelineDefs.has(name)) continue;
      const latest = this.stores.tools.get(name);
      if (latest) pipelineDefs.set(name, { def: latest, source: 'gateway' });
    }
    for (const def of ctx.app.registeredTools) {
      // App-registered definitions shadow same-named gateway tools even when
      // the effective policy kept them out of provider exposure. Otherwise a
      // forced call could be reinterpreted as a less-restricted gateway tool.
      pipelineDefs.set(def.name, { def, source: 'client' });
    }

    const usageTotal: Usage = { inputTokens: 0, outputTokens: 0, providerReported: true };
    const toolRounds: ToolRound[] = [];
    // Resume a provider-native session only on the profile that created it: another profile of the same
    // provider can mean another model, account or workspace (CLI providers), so it starts a fresh one.
    let providerSessionId =
      session?.providerSessionId && session.providerId === profile.providerId && session.profileId === profile.profileId
        ? session.providerSessionId
        : undefined;
    let finalText = '';
    let model = profile.model;

    for (let step = 1; step <= task.maxSteps; step++) {
      run.steps++;
      const spec: ProviderRunSpec = {
        runId: run.runId,
        profile,
        model: profile.model,
        system: prompt.system,
        messages: prompt.messages,
        tools: [...toolDefs.values()].map((t) => t.def),
        outputSchema: wantJson && structuredNative ? task.outputSchema : undefined,
        stream: caps.streaming === true,
        maxOutputTokens: profile.params.maxOutputTokens,
        temperature: profile.params.temperature,
        timeoutMs: task.timeoutMs,
        providerSessionId,
        toolRounds
      };

      const { text, calls, stopReason, usage, sessionId: provSession, modelUsed } = await this.consumeProvider(run, adapter, spec, signal);
      addUsage(usageTotal, usage);
      if (usage) this.bus.emit(run.runId, 'usage.updated', { usage: usageTotal });
      if (provSession) providerSessionId = provSession;
      if (modelUsed) model = modelUsed;

      if (stopReason === 'tool_calls' && calls.length > 0) {
        if (run.toolCalls + calls.length > task.maxToolCalls) {
          throw new FluxGateError('run.max_tool_calls_exceeded', `run would exceed maxToolCalls=${task.maxToolCalls}`);
        }
        const exchanges: ToolRound['exchanges'] = [];
        for (const call of calls) {
          run.toolCalls++;
          const result = await this.pipeline.executeCall(
            {
              runId: run.runId,
              app: ctx.app,
              credential: ctx.credential,
              permissions: ctx.permissions,
              task,
              toolDefs: pipelineDefs,
              approvalMode: task.approval.mode,
              approvalTimeoutMs: task.approval.timeoutMs,
              signal,
              onExecutionStarted: (startedCall, def) => {
                if (!def.idempotent && !retryGuard.boundary) {
                  retryGuard.boundary = {
                    callId: startedCall.callId,
                    toolName: startedCall.name,
                    attempt: run.attempt,
                    profileId: profile.profileId
                  };
                }
              },
              onApprovalWait: (waiting) => this.setApprovalWait(run, waiting),
              dispatchClientTool: (c, def) => this.dispatchClientTool(run, c, def)
            },
            call
          );
          exchanges.push({ call, result });
        }
        toolRounds.push({ assistantText: text || undefined, exchanges });
        run.status = 'running';
        this.stores.runs.update(run);
        continue; // next provider round
      }

      finalText = text;
      break;
    }

    if (!finalText && task.outputMode !== 'composite' && toolRounds.length >= task.maxSteps) {
      throw new FluxGateError('run.max_steps_exceeded', `no final answer within maxSteps=${task.maxSteps}`);
    }

    // structured output validation (+ bounded repair loop)
    let output: unknown = finalText;
    if (wantJson) {
      const schema = task.outputSchema ?? {};
      let parsedJson = tryParseJson(finalText);
      let check = parsedJson.ok ? validateJson(schema, parsedJson.value) : { ok: false, errors: [parsedJson.error!] };
      let repaired = false;
      let repairsLeft = task.repairAttempts;
      while (!check.ok && repairsLeft > 0) {
        repairsLeft--;
        repaired = true;
        const repairSpec: ProviderRunSpec = {
          runId: run.runId,
          profile,
          model: profile.model,
          system: prompt.system,
          messages: [
            ...prompt.messages,
            { role: 'assistant', content: finalText || '(empty)' },
            {
              role: 'user',
              content: `Your previous reply failed JSON Schema validation: ${check.errors?.join('; ')}. Reply again with ONLY a corrected JSON value matching the schema.`
            }
          ],
          tools: [],
          outputSchema: structuredNative ? schema : undefined,
          stream: false,
          timeoutMs: task.timeoutMs,
          toolRounds: []
        };
        const rep = await this.consumeProvider(run, adapter, repairSpec, signal);
        addUsage(usageTotal, rep.usage);
        finalText = rep.text;
        parsedJson = tryParseJson(finalText);
        check = parsedJson.ok ? validateJson(schema, parsedJson.value) : { ok: false, errors: [parsedJson.error!] };
      }
      this.bus.emit(run.runId, 'output.validated', { ok: check.ok, errors: check.ok ? undefined : check.errors, repaired });
      if (!check.ok) {
        throw new FluxGateError('output.validation_failed', `structured output failed validation: ${check.errors?.join('; ')}`);
      }
      output = task.outputMode === 'composite' ? { json: parsedJson.value, text: finalText } : parsedJson.value;
    }

    // success
    run.status = 'completed';
    run.endedAt = nowIso();
    run.model = model;
    run.usage = usageTotal;
    run.outputMode = task.outputMode;
    run.output = task.dataRetention.storeOutput ? output : undefined;
    this.stores.runs.update(run);
    this.stores.usage.record(run.appId, profile.profileId, profile.providerId, usageTotal.inputTokens, usageTotal.outputTokens, usageTotal.costUsd ?? 0);

    if (session) {
      session.history.push(
        { role: 'user', content: prompt.messages[prompt.messages.length - 1]!.content, at: nowIso() },
        { role: 'assistant', content: typeof output === 'string' ? output : JSON.stringify(output), at: nowIso() }
      );
      session.providerId = profile.providerId;
      session.profileId = profile.profileId;
      session.providerSessionId = providerSessionId;
      session.updatedAt = nowIso();
      this.stores.sessions.upsert(session);
    }

    this.bus.emit(run.runId, 'run.completed', {
      output,
      outputMode: task.outputMode,
      usage: usageTotal,
      providerId: profile.providerId,
      profileId: profile.profileId,
      model
    });
  }

  /** Drains one provider turn into normalized pieces, forwarding stream events. */
  private async consumeProvider(
    run: RunRecord,
    adapter: ProviderAdapter,
    spec: ProviderRunSpec,
    signal: AbortSignal
  ): Promise<{ text: string; calls: ToolCall[]; stopReason: string; usage?: Usage; sessionId?: string; modelUsed?: string }> {
    let text = '';
    const calls: ToolCall[] = [];
    let usage: Usage | undefined;
    let sessionId: string | undefined;
    let modelUsed: string | undefined;
    let stopReason = 'end';
    let terminated = false;
    const fail = (message: string, retryable: boolean) =>
      new FluxGateError('provider.error', message, { retryable, providerId: adapter.info.providerId, runId: run.runId });

    const iterator = adapter.execute(spec, {
      signal,
      env: this.config.env,
      log: (level, msg, fields) => this.log(level, `[${adapter.info.providerId}] ${msg}`, fields)
    });

    for await (const ev of iterator) {
      if (signal.aborted) throw abortReason(this.controllers.get(run.runId));
      // exactly one terminal event: anything after `done` means the adapter broke the stream contract
      if (terminated) throw fail(`provider sent '${ev.type}' after its terminal event`, false);
      switch (ev.type) {
        case 'text_delta':
          text += ev.text;
          this.bus.emit(run.runId, 'message.delta', { text: ev.text, channel: 'output' });
          break;
        case 'thinking_delta':
          this.bus.emit(run.runId, 'message.delta', { text: ev.text, channel: 'thinking' });
          break;
        case 'tool_call':
          calls.push(ev.call);
          break;
        case 'usage':
          usage = ev.usage;
          break;
        case 'rate_limit':
          this.bus.emit(run.runId, 'ratelimit.updated', { rateLimit: ev.rateLimit });
          break;
        case 'session':
          sessionId = ev.providerSessionId;
          break;
        case 'model':
          modelUsed = ev.model;
          break;
        case 'done':
          terminated = true;
          stopReason = ev.stopReason;
          if (ev.finalText !== undefined && ev.finalText.length > text.length) text = ev.finalText;
          break;
        case 'error': {
          // Normalize unknown provider codes so the Error Contract stays closed.
          const code = (ERROR_CODES as readonly string[]).includes(ev.code) ? (ev.code as never) : 'provider.error';
          throw new FluxGateError(code, ev.message, {
            retryable: ev.retryable,
            providerId: adapter.info.providerId,
            runId: run.runId
          });
        }
      }
    }
    // An adapter that returns quietly after an abort must not turn partial output into a completed run.
    if (signal.aborted) throw abortReason(this.controllers.get(run.runId));
    if (!terminated) throw fail('provider stream ended without a terminal event (output may be partial)', true);
    if (stopReason === 'max_tokens') {
      throw fail('provider output was truncated at the output token limit; raise maxOutputTokens or shorten the task', false);
    }
    if (stopReason === 'error') throw fail('provider reported an error stop without details', false);
    return { text, calls, stopReason, usage, sessionId, modelUsed };
  }

  private exposedToolDefinitions(
    ctx: AuthContext,
    task: TaskContract
  ): Map<string, { def: ToolDefinition; source: 'gateway' | 'client' }> {
    const definitions = new Map<string, { def: ToolDefinition; source: 'gateway' | 'client' }>();
    for (const name of task.allowedTools) {
      const clientDef = ctx.app.registeredTools.find((tool) => tool.name === name);
      if (clientDef) {
        if (
          allowsTool(ctx.permissions, name, 'client') &&
          hasRequiredScopes(ctx.permissions, clientDef.requiredScopes)
        ) {
          definitions.set(name, { def: clientDef, source: 'client' });
        }
        continue;
      }
      const gatewayDef = this.stores.tools.get(name);
      if (
        gatewayDef &&
        allowsTool(ctx.permissions, name, 'gateway') &&
        hasRequiredScopes(ctx.permissions, gatewayDef.requiredScopes)
      ) {
        definitions.set(name, { def: gatewayDef, source: 'gateway' });
      }
    }
    return definitions;
  }

  /** Shows `awaiting_approval` while a tool call waits for a human, without overwriting a run that has ended. */
  private setApprovalWait(run: RunRecord, waiting: boolean): void {
    const stored = this.stores.runs.get(run.runId);
    if (stored && TERMINAL_RUN_STATUSES.has(stored.status)) return;
    if (waiting) run.status = 'awaiting_approval';
    else if (run.status === 'awaiting_approval') run.status = 'running';
    else return;
    this.stores.runs.update(run);
  }

  /* ── client tool dispatch ─────────────────────────────────────────── */

  private earlyToolResults = new Map<string, ToolResult>(); // `${runId}:${callId}` → result

  private dispatchClientTool(run: RunRecord, call: ToolCall, _def: ToolDefinition): Promise<ToolResult> {
    // The app may answer synchronously as soon as the authorized
    // tool.requested event is fanned out, before this waiter is installed.
    const early = this.earlyToolResults.get(`${run.runId}:${call.callId}`);
    if (early) {
      this.earlyToolResults.delete(`${run.runId}:${call.callId}`);
      return Promise.resolve(early);
    }
    run.status = 'awaiting_tool';
    this.stores.runs.update(run);
    return new Promise<ToolResult>((resolve) => {
      let waiters = this.toolWaiters.get(run.runId);
      if (!waiters) {
        waiters = new Map();
        this.toolWaiters.set(run.runId, waiters);
      }
      waiters.set(call.callId, (result) => {
        run.status = 'running';
        this.stores.runs.update(run);
        resolve(result);
      });
      // The tool.requested / tool.started events already reached the app's
      // event stream; the app answers via submitToolResult.
    });
  }

  submitToolResult(ctx: AuthContext, runId: string, result: ToolResult): void {
    const run = this.stores.runs.get(runId);
    if (!run) throw new FluxGateError('run.not_found', `unknown run: ${runId}`);
    if (run.appId !== ctx.app.appId) throw new FluxGateError('auth.scope_denied', 'run belongs to another app');
    if (TERMINAL_RUN_STATUSES.has(run.status)) throw new FluxGateError('request.invalid', `run is ${run.status}`);
    const waiter = this.toolWaiters.get(runId)?.get(result.callId);
    if (!waiter) {
      // Buffer early results so the dispatch/waiter race cannot drop them.
      this.earlyToolResults.set(`${runId}:${result.callId}`, result);
      setTimeout(() => this.earlyToolResults.delete(`${runId}:${result.callId}`), 10 * 60_000).unref?.();
      return;
    }
    this.toolWaiters.get(runId)!.delete(result.callId);
    waiter(result);
  }

  /* ── cancellation ─────────────────────────────────────────────────── */

  cancelRun(runId: string, reason = 'cancelled by caller'): RunRecord {
    const run = this.stores.runs.get(runId);
    if (!run) throw new FluxGateError('run.not_found', `unknown run: ${runId}`);
    if (TERMINAL_RUN_STATUSES.has(run.status)) return run;
    const controller = this.controllers.get(runId);
    if (controller) {
      controller.abort(new FluxGateError('run.cancelled', reason));
    } else {
      // queued or accepted — cancel directly
      this.queue = this.queue.filter((q) => q.runId !== runId);
      this.pending.delete(runId);
      run.status = 'cancelled';
      run.endedAt = nowIso();
      this.stores.runs.update(run);
      this.bus.emit(runId, 'run.cancelled', { reason });
    }
    return this.stores.runs.get(runId)!;
  }

  /* ── crash recovery ───────────────────────────────────────────────── */

  recoverInterrupted(): number {
    this.approvals.closeOrphans();
    const stuck = this.stores.runs.listNonTerminal();
    for (const run of stuck) {
      this.finishWithError(run, new FluxGateError('gateway.offline', 'gateway restarted while run was in flight', { retryable: true }));
    }
    return stuck.length;
  }

  /* ── availability (cached) ────────────────────────────────────────── */

  async checkAvailability(profile: ConnectionProfile, force = false): Promise<AvailabilityStatus> {
    const cached = this.availabilityCache.get(profile.profileId);
    if (!force && cached && Date.now() - cached.at < this.config.availabilityTtlMs) return cached.status;
    const adapter = this.adapters.get(profile.providerId);
    if (!adapter) {
      return { available: false, enabled: false, detail: `no adapter '${profile.providerId}'`, checkedAt: nowIso() };
    }
    const status = await adapter.checkAvailability(profile).catch((err) => ({
      available: false,
      enabled: profile.enabled,
      detail: `availability check failed: ${err instanceof Error ? err.message : String(err)}`,
      checkedAt: nowIso()
    }));
    this.availabilityCache.set(profile.profileId, { at: Date.now(), status });
    return status;
  }

  /* ── helpers ──────────────────────────────────────────────────────── */

  private finishWithError(run: RunRecord, error: FluxGateError): void {
    run.status = 'failed';
    run.endedAt = nowIso();
    run.error = error.toJSON();
    this.stores.runs.update(run);
    try {
      this.bus.emit(run.runId, 'run.failed', { error: error.toJSON() });
    } catch {
      /* run row missing — nothing to emit against */
    }
  }

  get activeRunCount(): number {
    return this.runningCount;
  }
}

function suppressAutomaticRetry(
  error: FluxGateError,
  boundary: NonIdempotentExecutionBoundary,
  runId: string
): FluxGateError {
  return new FluxGateError(
    error.code,
    `${error.message}. Automatic retry and provider fallback were suppressed because non-idempotent tool '${boundary.toolName}' started; verify its side effects before manually creating a new run.`,
    {
      retryable: false,
      providerId: error.providerId,
      runId: error.runId ?? runId,
      cause: error,
      details: {
        ...error.details,
        automaticRetryBlocked: 'non_idempotent_tool_started',
        automaticRetrySuppressed: true,
        manualRecoveryRequired: true,
        recovery: 'manual',
        toolName: boundary.toolName,
        callId: boundary.callId,
        attempt: boundary.attempt,
        profileId: boundary.profileId
      }
    }
  );
}

function hashStable(v: unknown): string {
  return createHash('sha256').update(stableStringify(v)).digest('hex');
}

/**
 * Adds one provider round to the run total. Cached tokens and cost are summed too, and the total only stays
 * `providerReported` while every round came with a provider-reported usage: a round without usage, or with an
 * estimate, makes the whole total an estimate.
 */
export function addUsage(total: Usage, round: Usage | undefined): void {
  if (!round) {
    total.providerReported = false;
    return;
  }
  total.inputTokens += round.inputTokens;
  total.outputTokens += round.outputTokens;
  if (round.cachedInputTokens !== undefined) total.cachedInputTokens = (total.cachedInputTokens ?? 0) + round.cachedInputTokens;
  if (round.costUsd !== undefined) total.costUsd = (total.costUsd ?? 0) + round.costUsd;
  if (round.providerReported === false) total.providerReported = false;
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const keys = Object.keys(v as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`).join(',')}}`;
}

function tryParseJson(text: string): { ok: boolean; value?: unknown; error?: string } {
  let t = text.trim();
  const fence = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  if (fence) t = fence[1]!;
  try {
    return { ok: true, value: JSON.parse(t) };
  } catch {
    // last resort: first {...} or [...] span
    const start = t.search(/[[{]/);
    if (start >= 0) {
      for (let end = t.length; end > start; end--) {
        try {
          return { ok: true, value: JSON.parse(t.slice(start, end)) };
        } catch {
          /* keep shrinking */
        }
      }
    }
    return { ok: false, error: 'response is not valid JSON' };
  }
}

function abortReason(controller?: AbortController): FluxGateError {
  const reason = controller?.signal.reason;
  if (reason instanceof FluxGateError) return reason;
  return new FluxGateError('run.cancelled', 'run aborted');
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortErr(signal));
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); reject(abortErr(signal)); }, { once: true });
  });
}

function abortErr(signal: AbortSignal): FluxGateError {
  return signal.reason instanceof FluxGateError ? signal.reason : new FluxGateError('run.cancelled', 'aborted');
}
