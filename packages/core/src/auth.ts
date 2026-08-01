import {
  FluxGateError,
  CredentialSpecSchema,
  type AppManifest,
  type CredentialSpec,
  type TaskContract
} from '@fluxgate/protocol';
import { Stores } from './stores.js';
import {
  TokenSigner,
  generateCredentialToken,
  hashSecret,
  parseCredentialToken,
  constantTimeEqualHex,
  generatePairingCode
} from './crypto.js';
import { newId, nowIso } from './ids.js';
import {
  allows,
  assertCredentialNarrowing,
  resolveEffectivePermissions,
  type EffectivePermissions
} from './effectivePermissions.js';

export interface AuthContext {
  app: AppManifest;
  credential: CredentialSpec;
  permissions: EffectivePermissions;
  via: 'credential' | 'token';
}

export class AuthService {
  private lastTouch = new Map<string, number>();
  private windows = new Map<string, number[]>();

  constructor(
    private stores: Stores,
    private signer: TokenSigner,
    private env: 'dev' | 'test' | 'prod'
  ) {}

  /* ── issuance ─────────────────────────────────────────────────────── */

  issueCredential(appId: string, opts: Partial<CredentialSpec> & { name: string }): { spec: CredentialSpec; token: string } {
    const app = this.stores.apps.get(appId);
    if (!app) throw new FluxGateError('app.not_found', `unknown app: ${appId}`);
    const { credentialId, token, secretHash } = generateCredentialToken();
    const spec = this.prepareCredential(app, credentialId, opts);
    this.stores.credentials.insert(spec, secretHash);
    this.stores.audit.append('admin', 'credential.issue', credentialId, { appId, name: opts.name });
    return { spec, token };
  }

  rotateCredential(credentialId: string): { spec: CredentialSpec; token: string } {
    const cur = this.stores.credentials.get(credentialId);
    if (!cur) throw new FluxGateError('auth.invalid_credential', 'credential not found');
    const next = this.issueCredential(cur.spec.appId, { ...cur.spec, name: cur.spec.name, rotatedFrom: credentialId });
    this.stores.credentials.setStatus(credentialId, 'revoked');
    this.stores.audit.append('admin', 'credential.rotate', credentialId, { successor: next.spec.credentialId });
    return next;
  }

  revokeCredential(credentialId: string): boolean {
    const ok = this.stores.credentials.setStatus(credentialId, 'revoked');
    if (ok) this.stores.audit.append('admin', 'credential.revoke', credentialId);
    return ok;
  }

  /* ── pairing (device flow) ────────────────────────────────────────── */

  createPairingCode(appId: string, spec: Partial<CredentialSpec>, ttlMs = 10 * 60_000): string {
    const app = this.stores.apps.get(appId);
    if (!app) throw new FluxGateError('app.not_found', `unknown app: ${appId}`);
    if (!app.pairing.allowDevicePairing) {
      throw new FluxGateError('auth.scope_denied', `app ${appId} does not allow device pairing`);
    }
    // Materialize omitted grants when the code is created, then validate
    // again on redemption in case the Manifest is narrowed in between.
    const preview = this.prepareCredential(app, 'pairing_preview', {
      ...spec,
      name: spec.name ?? 'pairing preview'
    });
    const code = generatePairingCode();
    this.stores.pairings.create(code, appId, {
      ...spec,
      allowedTasks: preview.allowedTasks,
      allowedTools: preview.allowedTools,
      allowedProfiles: preview.allowedProfiles,
      origins: preview.origins,
      scopes: preview.scopes,
      environment: preview.environment,
      maxConcurrentRuns: preview.maxConcurrentRuns,
      rateLimit: preview.rateLimit
    }, ttlMs);
    this.stores.audit.append('admin', 'pairing.create', appId);
    return code;
  }

  completePairing(code: string, deviceName: string): { spec: CredentialSpec; token: string } {
    const pairing = this.stores.pairings.consume(code.trim().toUpperCase());
    if (!pairing) throw new FluxGateError('auth.invalid_credential', 'invalid or expired pairing code');
    const app = this.stores.apps.get(pairing.appId);
    if (!app) throw new FluxGateError('app.not_found', 'app removed');
    if (!app.pairing.allowDevicePairing) {
      throw new FluxGateError('auth.scope_denied', `app ${pairing.appId} no longer allows device pairing`);
    }
    const deviceId = newId('dev');
    const ttlDays = app.pairing.deviceCredentialTtlDays;
    const options = {
      ...pairing.spec,
      name: `device:${deviceName}`,
      kind: 'device',
      deviceId,
      expiresAt: new Date(Date.now() + ttlDays * 86_400_000).toISOString()
    } satisfies Partial<CredentialSpec> & { name: string };
    this.prepareCredential(app, 'pairing_redeem_preview', options);
    this.stores.devices.upsert(deviceId, pairing.appId, deviceName);
    const issued = this.issueCredential(pairing.appId, options);
    this.stores.audit.append('device', 'pairing.complete', pairing.appId, { deviceId, deviceName });
    return issued;
  }

  /* ── verification ─────────────────────────────────────────────────── */

  authenticate(authorization: string | undefined, origin?: string): AuthContext {
    if (!authorization?.startsWith('Bearer ')) {
      throw new FluxGateError('auth.invalid_credential', 'missing bearer credential');
    }
    const raw = authorization.slice(7).trim();
    let ctx: AuthContext;
    if (raw.startsWith('fgk_')) ctx = this.verifyCredentialToken(raw);
    else if (raw.startsWith('fgt_')) ctx = this.verifyAccessToken(raw);
    else throw new FluxGateError('auth.invalid_credential', 'unrecognized credential format');
    this.checkOrigin(ctx, origin);
    return ctx;
  }

  verifyCredentialToken(token: string): AuthContext {
    const parsed = parseCredentialToken(token);
    if (!parsed) throw new FluxGateError('auth.invalid_credential', 'malformed credential');
    const rec = this.stores.credentials.get(parsed.credentialId);
    if (!rec) throw new FluxGateError('auth.invalid_credential', 'unknown credential');
    if (!constantTimeEqualHex(rec.secretHash, hashSecret(parsed.secret))) {
      throw new FluxGateError('auth.invalid_credential', 'bad credential secret');
    }
    return this.loadContext(rec.spec, 'credential');
  }

  verifyAccessToken(token: string): AuthContext {
    const claims = this.signer.verify(token);
    if (!claims) throw new FluxGateError('auth.expired', 'invalid or expired access token');
    const rec = this.stores.credentials.get(claims.sub);
    if (!rec) throw new FluxGateError('auth.invalid_credential', 'credential behind token no longer exists');
    return this.loadContext(rec.spec, 'token');
  }

  private loadContext(spec: CredentialSpec, via: 'credential' | 'token'): AuthContext {
    if (spec.status === 'revoked') throw new FluxGateError('auth.revoked', 'credential revoked');
    if (spec.status === 'disabled') throw new FluxGateError('auth.revoked', 'credential disabled');
    if (spec.expiresAt && spec.expiresAt < nowIso()) throw new FluxGateError('auth.expired', 'credential expired');
    if (spec.environment !== this.env) {
      throw new FluxGateError('auth.environment_denied', `credential is for env '${spec.environment}', gateway runs '${this.env}'`);
    }
    const app = this.stores.apps.get(spec.appId);
    if (!app) throw new FluxGateError('app.not_found', 'app for credential not found or disabled');
    if (!app.environments.includes(spec.environment)) {
      throw new FluxGateError(
        'auth.environment_denied',
        `credential environment '${spec.environment}' is not enabled by app '${app.appId}'`
      );
    }
    // Throttled last-used bookkeeping (once/min per credential).
    const last = this.lastTouch.get(spec.credentialId) ?? 0;
    if (Date.now() - last > 60_000) {
      this.lastTouch.set(spec.credentialId, Date.now());
      this.stores.credentials.touch(spec.credentialId);
    }
    return { app, credential: spec, permissions: resolveEffectivePermissions(app, spec), via };
  }

  exchangeToken(credentialToken: string, ttlSeconds = 900): { token: string; expiresAt: string } {
    const ctx = this.verifyCredentialToken(credentialToken);
    const ttl = Math.min(Math.max(ttlSeconds, 60), 3600);
    const now = Math.floor(Date.now() / 1000);
    const token = this.signer.sign({
      sub: ctx.credential.credentialId,
      app: ctx.app.appId,
      env: ctx.credential.environment,
      iat: now,
      exp: now + ttl,
      jti: newId('jti')
    });
    return { token, expiresAt: new Date((now + ttl) * 1000).toISOString() };
  }

  /* ── authorization checks ─────────────────────────────────────────── */

  checkOrigin(ctx: AuthContext, origin?: string): void {
    if (!origin) return; // non-browser client
    if (ctx.permissions.origins.size === 0) {
      throw new FluxGateError('auth.origin_denied', 'browser origin present but the effective permission set has no allowed origins');
    }
    if (!ctx.permissions.origins.has(origin)) {
      throw new FluxGateError('auth.origin_denied', `origin not allowed: ${origin}`);
    }
  }

  authorizeTask(ctx: AuthContext, task: TaskContract): void {
    if (!allows(ctx.permissions.allowedTasks, task.taskId)) {
      throw new FluxGateError('auth.scope_denied', `task '${task.taskId}' not allowed for this app/credential`);
    }
    if (!task.environments.includes(ctx.credential.environment)) {
      throw new FluxGateError('task.environment_locked', `task '${task.taskId}'@${task.version} is not enabled in env '${ctx.credential.environment}'`);
    }
  }

  allowedProfileIds(ctx: AuthContext): string[] | null {
    return ctx.permissions.allowedProfiles === null
      ? null
      : [...ctx.permissions.allowedProfiles];
  }

  allowsTask(ctx: AuthContext, taskId: string): boolean {
    return allows(ctx.permissions.allowedTasks, taskId);
  }

  hasScope(ctx: AuthContext, scope: string): boolean {
    return ctx.permissions.scopes.has(scope);
  }

  checkRateLimit(ctx: AuthContext): void {
    const now = Date.now();
    const windows = ctx.permissions.rateLimits.map((rule) => {
      const windowStart = now - rule.perSeconds * 1000;
      return {
        rule,
        hits: (this.windows.get(rule.key) ?? []).filter((time) => time > windowStart)
      };
    });
    for (const { rule, hits } of windows) {
      if (hits.length >= rule.requests) {
        throw new FluxGateError('auth.rate_limited', `${rule.source} rate limit exceeded (${rule.requests}/${rule.perSeconds}s)`, {
          details: { retryAfterMs: hits[0]! + rule.perSeconds * 1000 - now, source: rule.source }
        });
      }
    }
    for (const { rule, hits } of windows) {
      hits.push(now);
      this.windows.set(rule.key, hits);
    }
  }

  private prepareCredential(
    app: AppManifest,
    credentialId: string,
    opts: Partial<CredentialSpec> & { name: string }
  ): CredentialSpec {
    if (opts.appId !== undefined && opts.appId !== app.appId) {
      throw new FluxGateError('request.invalid', `credential.appId must match '${app.appId}'`);
    }
    const candidate = {
      credentialId,
      appId: app.appId,
      name: opts.name,
      kind: opts.kind === undefined ? 'app_backend' : opts.kind,
      allowedTasks: opts.allowedTasks === undefined ? [] : opts.allowedTasks,
      allowedTools: opts.allowedTools === undefined ? [] : opts.allowedTools,
      allowedProfiles: opts.allowedProfiles === undefined ? [] : opts.allowedProfiles,
      origins: opts.origins === undefined ? [...app.origins] : opts.origins,
      scopes: opts.scopes === undefined ? [...app.scopes] : opts.scopes,
      workspace: opts.workspace,
      environment: opts.environment === undefined ? this.env : opts.environment,
      maxConcurrentRuns: opts.maxConcurrentRuns,
      rateLimit: opts.rateLimit,
      expiresAt: opts.expiresAt,
      deviceId: opts.deviceId,
      status: 'active' as const,
      createdAt: nowIso(),
      rotatedFrom: opts.rotatedFrom
    };
    const parsed = CredentialSpecSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new FluxGateError(
        'request.invalid',
        `invalid credential: ${parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ')}`
      );
    }
    if (parsed.data.environment !== this.env) {
      throw new FluxGateError(
        'auth.environment_denied',
        `credential environment '${parsed.data.environment}' does not match gateway environment '${this.env}'`
      );
    }
    assertCredentialNarrowing(app, parsed.data);
    return parsed.data;
  }
}
