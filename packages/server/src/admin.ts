import { timingSafeEqual } from 'node:crypto';
import {
  AppManifestSchema,
  ConnectionProfileSchema,
  FluxGateError,
  TaskContractSchema,
  ToolDefinitionSchema,
  checkSchemaCompiles,
  validateJson
} from '@fluxgate/protocol';
import type { AuthContext, Gateway } from '@fluxgate/core';
import { newId, nowIso, redactValue, resolveEffectivePermissions } from '@fluxgate/core';
import { Router, isLoopback, type HttpContext } from './http.js';
import type { ServerConfig } from './config.js';
import { publicRun } from './api.js';

export interface AdminDeps {
  gw: Gateway;
  cfg: ServerConfig;
  adminToken: string;
  relayStatus: () => Record<string, unknown>;
  version: string;
}

/**
 * Admin API (/admin/api). Guarded by the admin token (generated at first
 * boot, stored in the DB, printed to console). Loopback-only by default;
 * off-loopback access requires adminAllowRemote (i.e. a TLS front / relay).
 */
export function registerAdminApi(router: Router, deps: AdminDeps): void {
  const { gw, cfg } = deps;

  const guard = (ctx: HttpContext): void => {
    if (!cfg.adminAllowRemote && !isLoopback(ctx.req)) {
      throw new FluxGateError('auth.origin_denied', 'admin API is loopback-only (set adminAllowRemote to change)');
    }
    const token = (ctx.req.headers['x-admin-token'] as string | undefined) ?? bearer(ctx.authorization);
    if (!token || !safeEqual(token, deps.adminToken)) {
      throw new FluxGateError('auth.invalid_credential', 'invalid admin token');
    }
  };

  const A = (path: string) => `/admin/api${path}`;

  /* ── overview / providers ─────────────────────────────────────────── */

  router.get(A('/overview'), async (ctx) => {
    guard(ctx);
    const runs = gw.stores.runs.list({ limit: 500 });
    return {
      version: deps.version,
      env: gw.env,
      protocolVersion: '1.0',
      providers: await gw.providerStatus(),
      counts: {
        apps: gw.stores.apps.list().length,
        credentials: gw.stores.credentials.listByApp().filter((c) => c.status === 'active').length,
        tasks: gw.stores.tasks.list().length,
        pendingApprovals: gw.approvals.listPending().length,
        activeRuns: runs.filter((r) => !['completed', 'failed', 'cancelled'].includes(r.status)).length,
        recentRuns: runs.length
      },
      relay: deps.relayStatus()
    };
  });

  router.get(A('/providers'), async (ctx) => {
    guard(ctx);
    return { providers: await gw.providerStatus(ctx.query.get('force') === '1') };
  });

  router.post(A('/providers/test'), async (ctx) => {
    guard(ctx);
    const body = (ctx.body ?? {}) as { profileId?: string };
    const profile = body.profileId ? gw.stores.profiles.get(body.profileId) : null;
    if (!profile) throw new FluxGateError('profile.not_found', `profile '${body.profileId}' not found`);
    // Connection test = a REAL run through the engine (user-triggered; may
    // spend a tiny amount of quota). Events, usage and audit all record it.
    const consoleCtx = consoleAuthContext(gw);
    const { run } = await gw.engine.createRun(consoleCtx, {
      taskId: 'gateway.connection-test',
      input: { message: 'Reply with the single word: ok' },
      profileId: profile.profileId,
      metadata: { source: 'connection-test' }
    });
    gw.stores.audit.append('admin', 'provider.test', profile.profileId, { runId: run.runId });
    return { runId: run.runId, profileId: profile.profileId };
  });

  /* ── profiles ─────────────────────────────────────────────────────── */

  router.get(A('/profiles'), (ctx) => { guard(ctx); return { profiles: gw.stores.profiles.list() }; });
  router.post(A('/profiles'), (ctx) => {
    guard(ctx);
    const parsed = ConnectionProfileSchema.safeParse(ctx.body);
    if (!parsed.success) throw new FluxGateError('request.invalid', parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; '));
    gw.stores.audit.append('admin', 'profile.upsert', parsed.data.profileId);
    return { profile: gw.stores.profiles.upsert(parsed.data) };
  });
  router.delete(A('/profiles/:id'), (ctx) => {
    guard(ctx);
    gw.stores.profiles.delete(ctx.params.id!);
    gw.stores.audit.append('admin', 'profile.delete', ctx.params.id!);
    return { ok: true };
  });

  /* ── apps & credentials & pairing ─────────────────────────────────── */

  router.get(A('/apps'), (ctx) => { guard(ctx); return { apps: gw.stores.apps.list() }; });
  router.post(A('/apps'), (ctx) => {
    guard(ctx);
    const parsed = AppManifestSchema.safeParse(ctx.body);
    if (!parsed.success) throw new FluxGateError('request.invalid', parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; '));
    gw.stores.audit.append('admin', 'app.upsert', parsed.data.appId);
    return { app: gw.stores.apps.upsert(parsed.data) };
  });
  router.post(A('/apps/:id/status'), (ctx) => {
    guard(ctx);
    const body = (ctx.body ?? {}) as { status?: 'active' | 'disabled' };
    if (body.status !== 'active' && body.status !== 'disabled') throw new FluxGateError('request.invalid', 'status must be active|disabled');
    gw.stores.apps.setStatus(ctx.params.id!, body.status);
    gw.stores.audit.append('admin', `app.${body.status}`, ctx.params.id!);
    return { ok: true };
  });

  router.get(A('/credentials'), (ctx) => {
    guard(ctx);
    const appId = ctx.query.get('appId') ?? undefined;
    return { credentials: gw.stores.credentials.listByApp(appId) };
  });
  router.post(A('/credentials'), (ctx) => {
    guard(ctx);
    const body = (ctx.body ?? {}) as { appId?: string; name?: string } & Record<string, unknown>;
    if (!body.appId || !body.name) throw new FluxGateError('request.invalid', 'appId and name required');
    const issued = gw.auth.issueCredential(body.appId, body as never);
    // token shown exactly once
    return { credential: issued.spec, token: issued.token };
  });
  router.post(A('/credentials/:id/revoke'), (ctx) => {
    guard(ctx);
    if (!gw.auth.revokeCredential(ctx.params.id!)) throw new FluxGateError('request.invalid', 'credential not found');
    return { ok: true };
  });
  router.post(A('/credentials/:id/rotate'), (ctx) => {
    guard(ctx);
    const issued = gw.auth.rotateCredential(ctx.params.id!);
    return { credential: issued.spec, token: issued.token };
  });
  router.post(A('/credentials/:id/status'), (ctx) => {
    guard(ctx);
    const body = (ctx.body ?? {}) as { status?: 'active' | 'disabled' };
    if (body.status !== 'active' && body.status !== 'disabled') throw new FluxGateError('request.invalid', 'status must be active|disabled');
    gw.stores.credentials.setStatus(ctx.params.id!, body.status);
    gw.stores.audit.append('admin', `credential.${body.status}`, ctx.params.id!);
    return { ok: true };
  });

  router.get(A('/pairings'), (ctx) => { guard(ctx); return { pairings: gw.stores.pairings.list() }; });
  router.post(A('/pairings'), (ctx) => {
    guard(ctx);
    const body = (ctx.body ?? {}) as { appId?: string; ttlMinutes?: number } & Record<string, unknown>;
    if (!body.appId) throw new FluxGateError('request.invalid', 'appId required');
    const code = gw.auth.createPairingCode(body.appId, body as never, (body.ttlMinutes ?? 10) * 60_000);
    return { code, expiresInMinutes: body.ttlMinutes ?? 10 };
  });

  router.get(A('/devices'), (ctx) => { guard(ctx); return { devices: gw.stores.devices.list() }; });

  /* ── tasks & tools ────────────────────────────────────────────────── */

  router.get(A('/tasks'), (ctx) => { guard(ctx); return { tasks: gw.stores.tasks.list() }; });
  router.post(A('/tasks'), (ctx) => {
    guard(ctx);
    const parsed = TaskContractSchema.safeParse(ctx.body);
    if (!parsed.success) throw new FluxGateError('request.invalid', parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; '));
    for (const [label, schema] of [['inputSchema', parsed.data.inputSchema], ['outputSchema', parsed.data.outputSchema], ['contextSchema', parsed.data.contextSchema]] as const) {
      if (schema) {
        const err = checkSchemaCompiles(schema);
        if (err) throw new FluxGateError('request.invalid', `${label} does not compile: ${err}`);
      }
    }
    gw.stores.audit.append('admin', 'task.upsert', `${parsed.data.taskId}@${parsed.data.version}`);
    return { task: gw.stores.tasks.upsert(parsed.data) };
  });
  router.delete(A('/tasks/:id/:version'), (ctx) => {
    guard(ctx);
    gw.stores.tasks.delete(ctx.params.id!, ctx.params.version!);
    gw.stores.audit.append('admin', 'task.delete', `${ctx.params.id}@${ctx.params.version}`);
    return { ok: true };
  });

  router.get(A('/tools'), (ctx) => { guard(ctx); return { tools: gw.stores.tools.list() }; });
  router.post(A('/tools'), (ctx) => {
    guard(ctx);
    const parsed = ToolDefinitionSchema.safeParse(ctx.body);
    if (!parsed.success) throw new FluxGateError('request.invalid', parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; '));
    gw.stores.audit.append('admin', 'tool.upsert', parsed.data.name);
    return { tool: gw.stores.tools.upsert(parsed.data) };
  });
  router.delete(A('/tools/:name/:version'), (ctx) => {
    guard(ctx);
    gw.stores.tools.delete(ctx.params.name!, ctx.params.version!);
    return { ok: true };
  });

  /* ── schema test / tool simulation / task test console ───────────── */

  router.post(A('/schema-test'), (ctx) => {
    guard(ctx);
    const body = (ctx.body ?? {}) as { schema?: Record<string, unknown>; data?: unknown };
    if (!body.schema) throw new FluxGateError('request.invalid', 'schema required');
    const compileErr = checkSchemaCompiles(body.schema);
    if (compileErr) return { compiles: false, error: compileErr };
    return { compiles: true, validation: validateJson(body.schema, body.data) };
  });

  router.post(A('/tools/:name/simulate'), async (ctx) => {
    guard(ctx);
    const def = gw.stores.tools.get(ctx.params.name!);
    if (!def) throw new FluxGateError('tool.not_found', `tool '${ctx.params.name}' not found`);
    if (def.execution.location !== 'gateway') {
      return { simulated: false, reason: `tool executes at ${def.execution.location}; simulation only covers gateway tools` };
    }
    const body = (ctx.body ?? {}) as { arguments?: unknown };
    const check = validateJson(def.inputSchema, body.arguments ?? {});
    if (!check.ok) return { simulated: false, validation: check };
    if (def.sideEffects && (ctx.body as Record<string, unknown> | undefined)?.confirmSideEffects !== true) {
      return { simulated: false, reason: 'tool has side effects — pass confirmSideEffects:true to execute anyway' };
    }
    const handler = gw.registry.get(def.execution.handler ?? def.name);
    if (!handler) return { simulated: false, reason: 'no handler registered' };
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), def.timeoutMs);
    try {
      const output = await handler(body.arguments ?? {}, { runId: 'simulation', appId: 'fluxgate-console', signal: controller.signal });
      const outCheck = def.outputSchema ? validateJson(def.outputSchema, output) : { ok: true };
      return { simulated: true, output: redactValue(output as Record<string, unknown>), outputValidation: outCheck };
    } finally {
      clearTimeout(t);
    }
  });

  router.post(A('/test-run'), async (ctx) => {
    guard(ctx);
    const body = (ctx.body ?? {}) as { taskId?: string; input?: unknown; profileId?: string; sessionId?: string; context?: unknown[] };
    if (!body.taskId) throw new FluxGateError('request.invalid', 'taskId required');
    const consoleCtx = consoleAuthContext(gw);
    const { run } = await gw.engine.createRun(consoleCtx, {
      taskId: body.taskId,
      input: body.input,
      profileId: body.profileId,
      sessionId: body.sessionId,
      context: body.context ?? [],
      metadata: { source: 'admin-console' }
    });
    return { run: publicRun(run) };
  });

  /* ── runs / sessions / approvals / usage / audit ──────────────────── */

  router.get(A('/runs'), (ctx) => {
    guard(ctx);
    return {
      runs: gw.stores.runs.list({
        appId: ctx.query.get('appId') ?? undefined,
        status: ctx.query.get('status') ?? undefined,
        limit: Number(ctx.query.get('limit') ?? '100')
      })
    };
  });
  router.get(A('/runs/:id'), (ctx) => {
    guard(ctx);
    const run = gw.stores.runs.get(ctx.params.id!);
    if (!run) throw new FluxGateError('run.not_found', 'run not found');
    return { run };
  });
  router.get(A('/runs/:id/events'), (ctx) => {
    guard(ctx);
    return { events: gw.bus.replay(ctx.params.id!, Number(ctx.query.get('afterSeq') ?? '0')) };
  });
  router.post(A('/runs/:id/cancel'), (ctx) => {
    guard(ctx);
    return { run: gw.engine.cancelRun(ctx.params.id!, 'cancelled by admin') };
  });

  router.get(A('/sessions'), (ctx) => { guard(ctx); return { sessions: gw.stores.sessions.list(ctx.query.get('appId') ?? undefined) }; });

  router.get(A('/approvals'), (ctx) => {
    guard(ctx);
    return { approvals: gw.stores.approvals.list(ctx.query.get('status') ?? undefined) };
  });
  router.post(A('/approvals/:id/resolve'), (ctx) => {
    guard(ctx);
    const body = (ctx.body ?? {}) as { decision?: 'approved' | 'denied'; note?: string };
    if (body.decision !== 'approved' && body.decision !== 'denied') {
      throw new FluxGateError('request.invalid', "decision must be 'approved' | 'denied'");
    }
    return { approval: gw.approvals.resolve(ctx.params.id!, body.decision, 'admin', body.note) };
  });

  router.get(A('/usage'), (ctx) => { guard(ctx); return { usage: gw.stores.usage.list(Number(ctx.query.get('days') ?? '30')) }; });
  router.get(A('/audit'), (ctx) => { guard(ctx); return { audit: gw.stores.audit.list(Number(ctx.query.get('limit') ?? '200')) }; });

  /* ── settings / relay / diagnostics ───────────────────────────────── */

  router.get(A('/settings'), (ctx) => {
    guard(ctx);
    return {
      settings: {
        env: gw.env,
        providers: {
          claudeCode: { enabled: cfg.providers.claudeCode.enabled },
          codex: { enabled: cfg.providers.codex.enabled }
        },
        facade: cfg.facade,
        host: cfg.host,
        port: cfg.port
      }
    };
  });
  router.post(A('/settings/providers'), (ctx) => {
    guard(ctx);
    const body = (ctx.body ?? {}) as { claudeCode?: boolean; codex?: boolean };
    if (typeof body.claudeCode === 'boolean') {
      cfg.providers.claudeCode.enabled = body.claudeCode;
      gw.stores.settings.set('providers.claudeCode.enabled', body.claudeCode);
      gw.stores.audit.append('admin', 'settings.providers.claudeCode', String(body.claudeCode));
    }
    if (typeof body.codex === 'boolean') {
      cfg.providers.codex.enabled = body.codex;
      gw.stores.settings.set('providers.codex.enabled', body.codex);
      gw.stores.audit.append('admin', 'settings.providers.codex', String(body.codex));
    }
    return { ok: true, providers: cfg.providers };
  });

  router.get(A('/relay'), (ctx) => { guard(ctx); return { relay: deps.relayStatus() }; });

  router.get(A('/diagnostics'), async (ctx) => {
    guard(ctx);
    const bundle = {
      generatedAt: nowIso(),
      version: deps.version,
      env: gw.env,
      node: process.version,
      platform: process.platform,
      config: { host: cfg.host, port: cfg.port, providers: cfg.providers, facade: cfg.facade, relay: { url: cfg.relay.url ?? null, gatewayId: cfg.relay.gatewayId ?? null } },
      providers: await gw.providerStatus(),
      recentFailedRuns: gw.stores.runs.list({ status: 'failed', limit: 20 }).map((r) => ({ runId: r.runId, taskId: r.taskId, error: r.error, endedAt: r.endedAt })),
      pendingApprovals: gw.approvals.listPending().length,
      relay: deps.relayStatus()
    };
    // Secret-safe: entire bundle passes redaction before leaving the process.
    return redactValue(bundle as unknown as Record<string, unknown>);
  });
}

/** Internal AuthContext for the admin test console (no credential secret involved). */
export function consoleAuthContext(gw: Gateway): AuthContext {
  const app = gw.stores.apps.get('fluxgate-console');
  if (!app) {
    throw new FluxGateError('app.not_found', gw.stores.apps.exists('fluxgate-console')
      ? 'console app is disabled; enable fluxgate-console to use the test console'
      : 'console app missing (seed did not run)');
  }
  const credential: AuthContext['credential'] = {
    credentialId: 'console',
    appId: app.appId,
    name: 'admin console',
    kind: 'app_backend',
    allowedTasks: [],
    allowedTools: [],
    allowedProfiles: [],
    origins: [],
    scopes: app.scopes,
    environment: gw.env,
    status: 'active'
  };
  return {
    app,
    credential,
    permissions: resolveEffectivePermissions(app, credential),
    via: 'credential'
  };
}

function bearer(auth?: string): string | undefined {
  return auth?.startsWith('Bearer ') ? auth.slice(7) : undefined;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
