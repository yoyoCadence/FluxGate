import {
  FluxGateError,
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

export interface AuthContext {
  app: AppManifest;
  credential: CredentialSpec;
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
    const spec: CredentialSpec = {
      credentialId,
      appId,
      name: opts.name,
      kind: opts.kind ?? 'app_backend',
      allowedTasks: opts.allowedTasks ?? [],
      allowedTools: opts.allowedTools ?? [],
      allowedProfiles: opts.allowedProfiles ?? [],
      origins: opts.origins ?? [],
      scopes: opts.scopes ?? [],
      workspace: opts.workspace,
      environment: opts.environment ?? this.env,
      maxConcurrentRuns: opts.maxConcurrentRuns,
      rateLimit: opts.rateLimit,
      expiresAt: opts.expiresAt,
      deviceId: opts.deviceId,
      status: 'active',
      createdAt: nowIso(),
      rotatedFrom: opts.rotatedFrom
    };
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
    const code = generatePairingCode();
    this.stores.pairings.create(code, appId, spec, ttlMs);
    this.stores.audit.append('admin', 'pairing.create', appId);
    return code;
  }

  completePairing(code: string, deviceName: string): { spec: CredentialSpec; token: string } {
    const pairing = this.stores.pairings.consume(code.trim().toUpperCase());
    if (!pairing) throw new FluxGateError('auth.invalid_credential', 'invalid or expired pairing code');
    const app = this.stores.apps.get(pairing.appId);
    if (!app) throw new FluxGateError('app.not_found', 'app removed');
    const deviceId = newId('dev');
    this.stores.devices.upsert(deviceId, pairing.appId, deviceName);
    const ttlDays = app.pairing.deviceCredentialTtlDays;
    const issued = this.issueCredential(pairing.appId, {
      ...pairing.spec,
      name: `device:${deviceName}`,
      kind: 'device',
      deviceId,
      expiresAt: new Date(Date.now() + ttlDays * 86_400_000).toISOString()
    });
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
    // Throttled last-used bookkeeping (once/min per credential).
    const last = this.lastTouch.get(spec.credentialId) ?? 0;
    if (Date.now() - last > 60_000) {
      this.lastTouch.set(spec.credentialId, Date.now());
      this.stores.credentials.touch(spec.credentialId);
    }
    return { app, credential: spec, via };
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
    const allowed = ctx.credential.origins.length > 0 ? ctx.credential.origins : ctx.app.origins;
    if (!origin) return; // non-browser client
    if (allowed.length === 0) {
      throw new FluxGateError('auth.origin_denied', 'browser origin present but app has no allowed origins configured');
    }
    if (!allowed.includes(origin)) {
      throw new FluxGateError('auth.origin_denied', `origin not allowed: ${origin}`);
    }
  }

  authorizeTask(ctx: AuthContext, task: TaskContract): void {
    const manifestAllows = ctx.app.allowedTasks.length === 0 || ctx.app.allowedTasks.includes(task.taskId);
    const credAllows = ctx.credential.allowedTasks.length === 0 || ctx.credential.allowedTasks.includes(task.taskId);
    if (!manifestAllows || !credAllows) {
      throw new FluxGateError('auth.scope_denied', `task '${task.taskId}' not allowed for this app/credential`);
    }
    if (!task.environments.includes(ctx.credential.environment)) {
      throw new FluxGateError('task.environment_locked', `task '${task.taskId}'@${task.version} is not enabled in env '${ctx.credential.environment}'`);
    }
  }

  allowedProfileIds(ctx: AuthContext): string[] | null {
    const cred = ctx.credential.allowedProfiles;
    const app = ctx.app.allowedProfiles;
    if (cred.length > 0) return cred;
    if (app.length > 0) return app;
    return null; // no restriction
  }

  checkRateLimit(ctx: AuthContext): void {
    const rl = ctx.credential.rateLimit ?? {
      requests: ctx.app.quotas.maxRequestsPerMinute,
      perSeconds: 60
    };
    const key = ctx.credential.credentialId;
    const now = Date.now();
    const windowStart = now - rl.perSeconds * 1000;
    const hits = (this.windows.get(key) ?? []).filter((t) => t > windowStart);
    if (hits.length >= rl.requests) {
      throw new FluxGateError('auth.rate_limited', `rate limit exceeded (${rl.requests}/${rl.perSeconds}s)`, {
        details: { retryAfterMs: hits[0]! + rl.perSeconds * 1000 - now }
      });
    }
    hits.push(now);
    this.windows.set(key, hits);
  }
}
