import { describe, expect, it } from 'vitest';
import { setupWorld } from './helpers.js';
import { redactText, redactValue, TokenSigner } from '../src/index.js';

describe('credentials & tokens', () => {
  it('issues, verifies, revokes credentials; revoked credentials are rejected', () => {
    const { gw } = setupWorld();
    const issued = gw.auth.issueCredential('test-app', { name: 'c1' });
    expect(issued.token.startsWith('fgk_')).toBe(true);
    const ctx = gw.auth.verifyCredentialToken(issued.token);
    expect(ctx.app.appId).toBe('test-app');

    gw.auth.revokeCredential(issued.spec.credentialId);
    expect(() => gw.auth.verifyCredentialToken(issued.token)).toThrowError(/revoked/);
  });

  it('rejects tampered and malformed credentials', () => {
    const { gw, credentialToken } = setupWorld();
    expect(() => gw.auth.verifyCredentialToken(credentialToken.slice(0, -2) + 'xx')).toThrow();
    expect(() => gw.auth.verifyCredentialToken('fgk_bogus')).toThrow();
    expect(() => gw.auth.verifyCredentialToken('sk-not-ours')).toThrow();
  });

  it('rotates credentials: old revoked, new works', () => {
    const { gw } = setupWorld();
    const a = gw.auth.issueCredential('test-app', { name: 'rot' });
    const b = gw.auth.rotateCredential(a.spec.credentialId);
    expect(() => gw.auth.verifyCredentialToken(a.token)).toThrow();
    expect(gw.auth.verifyCredentialToken(b.token).credential.rotatedFrom).toBe(a.spec.credentialId);
  });

  it('enforces expiry', () => {
    const { gw } = setupWorld();
    const issued = gw.auth.issueCredential('test-app', { name: 'exp', expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(() => gw.auth.verifyCredentialToken(issued.token)).toThrowError(/expired/);
  });

  it('enforces environment separation', () => {
    const { gw } = setupWorld();
    expect(() => gw.auth.issueCredential('test-app', { name: 'prod-cred', environment: 'prod' })).toThrowError(/environment/);
  });

  it('exchanges short-lived tokens; expired tokens fail', () => {
    const { gw, credentialToken } = setupWorld();
    const { token } = gw.auth.exchangeToken(credentialToken, 60);
    expect(token.startsWith('fgt_')).toBe(true);
    const ctx = gw.auth.verifyAccessToken(token);
    expect(ctx.via).toBe('token');

    const signer = new TokenSigner(TokenSigner.generateKey());
    const stale = signer.sign({ sub: 'x', app: 'a', env: 'test', iat: 0, exp: Math.floor(Date.now() / 1000) - 10, jti: 'j' });
    expect(() => gw.auth.verifyAccessToken(stale)).toThrow(); // wrong key AND expired
  });

  it('checks origins: unlisted browser origins are rejected', () => {
    const { gw, credentialToken } = setupWorld();
    const ctx = gw.auth.verifyCredentialToken(credentialToken);
    expect(() => gw.auth.checkOrigin(ctx, 'http://evil.example')).toThrowError(/origin/);
    gw.auth.checkOrigin(ctx, 'http://localhost:5173'); // allowed
    gw.auth.checkOrigin(ctx, undefined); // non-browser ok
  });

  it('treats explicit empty origins and scopes as no grant', () => {
    const { gw } = setupWorld();
    const issued = gw.auth.issueCredential('test-app', { name: 'blank grants', origins: [], scopes: [] });
    const ctx = gw.auth.verifyCredentialToken(issued.token);
    expect(() => gw.auth.checkOrigin(ctx, 'http://localhost:5173')).toThrowError(/origin/);
    expect(gw.auth.hasScope(ctx, 'danger:use')).toBe(false);
  });

  it('rejects credentials that widen manifest permissions', () => {
    const { gw } = setupWorld({
      appPatch: {
        allowedTasks: ['test.echo'],
        allowedProfiles: ['mock-main'],
        allowedTools: ['safe_tool'],
        scopes: ['danger:use'],
        origins: ['http://localhost:5173'],
        quotas: { maxConcurrentRuns: 2, maxRequestsPerMinute: 1000 }
      }
    });

    expect(() => gw.auth.issueCredential('test-app', { name: 'task widen', allowedTasks: ['other.task'] })).toThrowError(/allowedTasks/);
    expect(() => gw.auth.issueCredential('test-app', { name: 'profile widen', allowedProfiles: ['flaky-main'] })).toThrowError(/allowedProfiles/);
    expect(() => gw.auth.issueCredential('test-app', { name: 'tool widen', allowedTools: ['danger_tool'] })).toThrowError(/allowedTools/);
    expect(() => gw.auth.issueCredential('test-app', { name: 'scope widen', scopes: ['admin'] })).toThrowError(/scopes/);
    expect(() => gw.auth.issueCredential('test-app', { name: 'origin widen', origins: ['https://evil.example'] })).toThrowError(/origins/);
    expect(() => gw.auth.issueCredential('test-app', { name: 'concurrency widen', maxConcurrentRuns: 3 })).toThrowError(/maxConcurrentRuns/);
  });

  it('rate limits per credential', () => {
    const { gw } = setupWorld();
    const issued = gw.auth.issueCredential('test-app', { name: 'rl', rateLimit: { requests: 3, perSeconds: 60 } });
    const ctx = gw.auth.verifyCredentialToken(issued.token);
    gw.auth.checkRateLimit(ctx);
    gw.auth.checkRateLimit(ctx);
    gw.auth.checkRateLimit(ctx);
    expect(() => gw.auth.checkRateLimit(ctx)).toThrowError(/rate limit/);
  });

  it('always enforces the App rate limit in addition to a wider credential window', () => {
    const { gw } = setupWorld({ appPatch: { quotas: { maxConcurrentRuns: 4, maxRequestsPerMinute: 2 } } });
    const issued = gw.auth.issueCredential('test-app', {
      name: 'wide custom limiter',
      rateLimit: { requests: 100, perSeconds: 60 }
    });
    const ctx = gw.auth.verifyCredentialToken(issued.token);
    gw.auth.checkRateLimit(ctx);
    gw.auth.checkRateLimit(ctx);
    expect(() => gw.auth.checkRateLimit(ctx)).toThrowError(/rate limit/);
  });

  it('shares the App rate-limit window across Credentials', () => {
    const { gw } = setupWorld({ appPatch: { quotas: { maxConcurrentRuns: 4, maxRequestsPerMinute: 2 } } });
    const first = gw.auth.verifyCredentialToken(
      gw.auth.issueCredential('test-app', { name: 'first app limiter participant' }).token
    );
    const second = gw.auth.verifyCredentialToken(
      gw.auth.issueCredential('test-app', { name: 'second app limiter participant' }).token
    );

    gw.auth.checkRateLimit(first);
    gw.auth.checkRateLimit(second);
    expect(() => gw.auth.checkRateLimit(first)).toThrowError(/app rate limit/);
  });

  it('pairing: code redeems exactly once and yields a device credential', () => {
    const { gw } = setupWorld();
    const code = gw.auth.createPairingCode('test-app', {}, 60_000);
    const issued = gw.auth.completePairing(code, 'my-phone');
    expect(issued.spec.kind).toBe('device');
    expect(issued.spec.deviceId).toBeTruthy();
    expect(issued.spec.expiresAt).toBeTruthy();
    expect(() => gw.auth.completePairing(code, 'again')).toThrowError(/invalid or expired/);
  });

  it('validates pairing restrictions both when creating and redeeming a code', () => {
    const { gw } = setupWorld({ appPatch: { allowedTasks: ['test.echo', 'other.task'] } });
    expect(() => gw.auth.createPairingCode('test-app', { allowedTasks: ['outside.task'] })).toThrowError(/allowedTasks/);

    const code = gw.auth.createPairingCode('test-app', { allowedTasks: ['other.task'] });
    const app = gw.stores.apps.get('test-app')!;
    gw.stores.apps.upsert({ ...app, allowedTasks: ['test.echo'] });
    expect(() => gw.auth.completePairing(code, 'stale-policy-device')).toThrowError(/allowedTasks/);
    expect(gw.stores.devices.list()).toEqual([]);
  });

  it('leaves the old Credential active when rotation fails after the App is narrowed', () => {
    const { gw } = setupWorld({ appPatch: { allowedTasks: ['test.echo', 'other.task'] } });
    const issued = gw.auth.issueCredential('test-app', {
      name: 'rotation policy',
      allowedTasks: ['other.task']
    });
    const app = gw.stores.apps.get('test-app')!;
    gw.stores.apps.upsert({ ...app, allowedTasks: ['test.echo'] });

    expect(() => gw.auth.rotateCredential(issued.spec.credentialId)).toThrowError(/allowedTasks/);
    expect(gw.auth.verifyCredentialToken(issued.token).credential.status).toBe('active');
  });
});

describe('secret redaction', () => {
  it('redacts known secret shapes in text', () => {
    const dirty =
      'key sk-abcdefghijklmnop1234 and sk-ant-api03-XXXXXXXXXXXX and fgk_cred_abc123.supersecretvalue and Bearer abcdefghijklmnopqrstuvwx and ghp_0123456789abcdefghij';
    const clean = redactText(dirty);
    expect(clean).not.toContain('sk-abcdefghijklmnop1234');
    expect(clean).not.toContain('supersecretvalue');
    expect(clean).not.toContain('ghp_0123456789abcdefghij');
    expect(clean).toContain('[REDACTED');
  });

  it('redacts secret-named keys in nested objects', () => {
    const out = redactValue({ apiKey: 'topsecret', nested: { authorization: 'Bearer abc', ok: 'fine' }, n: 5 });
    expect(out.apiKey).toBe('[REDACTED:key-name]');
    expect(out.nested.authorization).toBe('[REDACTED:key-name]');
    expect(out.nested.ok).toBe('fine');
    expect(out.n).toBe(5);
  });

  it('audit log persists redacted details only', () => {
    const { gw } = setupWorld();
    gw.stores.audit.append('test', 'demo', 'subject', { token: 'fgk_cred_x.verysecret', note: 'hello' });
    const rows = gw.stores.audit.list(5);
    const detail = JSON.stringify(rows[0]!.detail);
    expect(detail).not.toContain('verysecret');
    expect(detail).toContain('hello');
  });
});
