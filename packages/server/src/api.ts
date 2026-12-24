import { FluxGateError, PROTOCOL_VERSION, ToolResultSchema } from '@fluxgate/protocol';
import type { Gateway, AuthContext } from '@fluxgate/core';
import { newId, nowIso, REPLAY_PAGE } from '@fluxgate/core';
import { Router, effectiveOrigin, type HttpContext } from './http.js';

/**
 * Public app-facing API (/v1). Authentication: Bearer fgk_ credential
 * (backends) or fgt_ short-lived token (browsers/devices). Origin checks are
 * enforced whenever an Origin header is present.
 */
export function registerPublicApi(router: Router, gw: Gateway): void {
  const auth = (ctx: HttpContext): AuthContext => {
    const a = gw.auth.authenticate(ctx.authorization, effectiveOrigin(ctx.req, ctx.origin));
    gw.auth.checkRateLimit(a);
    return a;
  };

  router.get('/v1/meta', () => ({
    name: 'FluxGate',
    protocolVersion: PROTOCOL_VERSION,
    env: gw.env,
    time: nowIso()
  }));

  /* ── auth ─────────────────────────────────────────────────────────── */

  router.post('/v1/auth/token', (ctx) => {
    const body = (ctx.body ?? {}) as { credential?: string; ttlSeconds?: number };
    if (!body.credential) throw new FluxGateError('request.invalid', 'body.credential (fgk_…) required');
    return gw.auth.exchangeToken(body.credential, body.ttlSeconds ?? 900);
  });

  router.post('/v1/pair', (ctx) => {
    const body = (ctx.body ?? {}) as { code?: string; deviceName?: string };
    if (!body.code) throw new FluxGateError('request.invalid', 'body.code required');
    const issued = gw.auth.completePairing(body.code, body.deviceName ?? 'unnamed-device');
    // The full credential is returned exactly once, over this response.
    return { credential: issued.token, credentialId: issued.spec.credentialId, expiresAt: issued.spec.expiresAt };
  });

  /* ── discovery ────────────────────────────────────────────────────── */

  router.get('/v1/tasks', (ctx) => {
    const a = auth(ctx);
    const tasks = gw.stores.tasks
      .list()
      .filter((task) => gw.auth.allowsTask(a, task.taskId) && task.environments.includes(a.credential.environment));
    return { tasks: tasks.map(({ taskId, version, title, description, inputSchema, outputMode, outputSchema, allowedTools, routing }) => ({ taskId, version, title, description, inputSchema, outputMode, outputSchema, allowedTools, routing })) };
  });

  router.get('/v1/profiles', async (ctx) => {
    const a = auth(ctx);
    const allowed = gw.auth.allowedProfileIds(a);
    const statuses = await gw.providerStatus();
    return {
      profiles: statuses
        .filter((s) => (!allowed || allowed.includes(s.profile.profileId)) && s.profile.environments.includes(a.credential.environment))
        .map((s) => ({
          profileId: s.profile.profileId,
          name: s.profile.name,
          providerId: s.profile.providerId,
          kind: s.profile.kind,
          model: s.profile.model,
          enabled: s.profile.enabled,
          warnings: s.profile.warnings,
          capabilities: s.capabilities,
          available: s.availability.available,
          detail: s.availability.detail
        }))
    };
  });

  /* ── runs ─────────────────────────────────────────────────────────── */

  router.post('/v1/runs', async (ctx) => {
    const a = auth(ctx);
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const headerKey = ctx.req.headers['idempotency-key'];
    if (typeof headerKey === 'string' && !body.idempotencyKey) body.idempotencyKey = headerKey;
    const { run, deduped } = await gw.engine.createRun(a, body);
    return { run: publicRun(run), deduped };
  });

  router.get('/v1/runs', (ctx) => {
    const a = auth(ctx);
    const status = ctx.query.get('status') ?? undefined;
    const limit = Number(ctx.query.get('limit') ?? '50');
    return { runs: gw.stores.runs.list({ appId: a.app.appId, status, limit }).map(publicRun) };
  });

  router.get('/v1/runs/:id', (ctx) => {
    const a = auth(ctx);
    const run = gw.stores.runs.get(ctx.params.id!);
    if (!run || run.appId !== a.app.appId) throw new FluxGateError('run.not_found', 'run not found');
    return { run: publicRun(run) };
  });

  router.get('/v1/runs/:id/events', (ctx) => {
    const a = auth(ctx);
    const run = gw.stores.runs.get(ctx.params.id!);
    if (!run || run.appId !== a.app.appId) throw new FluxGateError('run.not_found', 'run not found');
    const afterSeq = intParam(ctx.query.get('afterSeq'), 0, 0, Number.MAX_SAFE_INTEGER, 'afterSeq');
    const limit = intParam(ctx.query.get('limit'), REPLAY_PAGE, 1, REPLAY_PAGE, 'limit');
    const events = gw.bus.replay(run.runId, afterSeq, limit);
    const nextAfterSeq = events.length ? events[events.length - 1]!.seq : afterSeq;
    // hasMore tells the client to keep paging: the page was full and the run has persisted events beyond it.
    const hasMore = events.length === limit && nextAfterSeq < run.lastSeq;
    return { events, lastSeq: run.lastSeq, status: run.status, nextAfterSeq, hasMore };
  });

  router.post('/v1/runs/:id/cancel', (ctx) => {
    const a = auth(ctx);
    const run = gw.stores.runs.get(ctx.params.id!);
    if (!run || run.appId !== a.app.appId) throw new FluxGateError('run.not_found', 'run not found');
    const body = (ctx.body ?? {}) as { reason?: string };
    return { run: publicRun(gw.engine.cancelRun(run.runId, body.reason ?? 'cancelled by app')) };
  });

  router.post('/v1/runs/:id/tool-results', (ctx) => {
    const a = auth(ctx);
    const parsed = ToolResultSchema.safeParse(ctx.body);
    if (!parsed.success) throw new FluxGateError('request.invalid', `invalid tool result: ${parsed.error.message}`);
    gw.engine.submitToolResult(a, ctx.params.id!, parsed.data);
    return { accepted: true };
  });

  /* ── sessions ─────────────────────────────────────────────────────── */

  router.post('/v1/sessions', (ctx) => {
    const a = auth(ctx);
    const body = (ctx.body ?? {}) as { sessionId?: string; metadata?: Record<string, string> };
    const sessionId = body.sessionId ?? newId('sess');
    const existing = gw.stores.sessions.get(sessionId);
    if (existing && existing.appId !== a.app.appId) throw new FluxGateError('auth.scope_denied', 'session id in use by another app');
    if (!existing) {
      gw.stores.sessions.upsert({
        sessionId,
        appId: a.app.appId,
        history: [],
        createdAt: nowIso(),
        updatedAt: nowIso(),
        metadata: body.metadata ?? {}
      });
    }
    return { sessionId };
  });

  router.get('/v1/sessions/:id', (ctx) => {
    const a = auth(ctx);
    const s = gw.stores.sessions.get(ctx.params.id!);
    if (!s || s.appId !== a.app.appId) throw new FluxGateError('run.not_found', 'session not found');
    return { session: s };
  });

  /* ── approvals (app-side, needs scope approvals:resolve) ──────────── */

  router.get('/v1/approvals', (ctx) => {
    const a = auth(ctx);
    const status = ctx.query.get('status') ?? 'pending';
    return { approvals: gw.stores.approvals.list(status).filter((ap) => ap.appId === a.app.appId) };
  });

  router.post('/v1/approvals/:id/resolve', (ctx) => {
    const a = auth(ctx);
    if (!gw.auth.hasScope(a, 'approvals:resolve')) {
      throw new FluxGateError('auth.scope_denied', "scope 'approvals:resolve' required");
    }
    const approval = gw.stores.approvals.get(ctx.params.id!);
    if (!approval || approval.appId !== a.app.appId) throw new FluxGateError('run.not_found', 'approval not found');
    const body = (ctx.body ?? {}) as { decision?: 'approved' | 'denied'; note?: string };
    if (body.decision !== 'approved' && body.decision !== 'denied') {
      throw new FluxGateError('request.invalid', "body.decision must be 'approved' | 'denied'");
    }
    return { approval: gw.approvals.resolve(approval.approvalId, body.decision, `app:${a.app.appId}`, body.note) };
  });
}

/** Parses an optional integer query parameter; anything that is not a whole number in [min, max] is a 400. */
function intParam(raw: string | null, fallback: number, min: number, max: number, name: string): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new FluxGateError('request.invalid', `${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

export function publicRun(run: import('@fluxgate/protocol').RunRecord) {
  const { credentialId: _c, ...rest } = run;
  return rest;
}
