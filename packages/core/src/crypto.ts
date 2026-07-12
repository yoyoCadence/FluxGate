import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AccessTokenClaimsSchema, type AccessTokenClaims } from '@fluxgate/protocol';
import { newId, randomToken } from './ids.js';

/**
 * Credential format: fgk_<credentialId>.<secret>
 * Only sha256(secret) is stored. The full token is shown exactly once.
 * Access token format: fgt_<b64url(claims)>.<b64url(hmac)>
 */
export function generateCredentialToken(): { credentialId: string; token: string; secretHash: string } {
  const credentialId = newId('cred');
  const secret = randomToken(32);
  return { credentialId, token: `fgk_${credentialId}.${secret}`, secretHash: hashSecret(secret) };
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function parseCredentialToken(token: string): { credentialId: string; secret: string } | null {
  if (!token.startsWith('fgk_')) return null;
  const body = token.slice(4);
  const dot = body.indexOf('.');
  if (dot <= 0) return null;
  return { credentialId: body.slice(0, dot), secret: body.slice(dot + 1) };
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return timingSafeEqual(ba, bb);
}

export class TokenSigner {
  private key: Buffer;

  constructor(hmacKeyBase64: string) {
    this.key = Buffer.from(hmacKeyBase64, 'base64');
  }

  static generateKey(): string {
    return randomBytes(32).toString('base64');
  }

  sign(claims: AccessTokenClaims): string {
    const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.key).update(payload).digest('base64url');
    return `fgt_${payload}.${sig}`;
  }

  verify(token: string): AccessTokenClaims | null {
    if (!token.startsWith('fgt_')) return null;
    const body = token.slice(4);
    const dot = body.lastIndexOf('.');
    if (dot <= 0) return null;
    const payload = body.slice(0, dot);
    const sig = body.slice(dot + 1);
    const expected = createHmac('sha256', this.key).update(payload).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const parsed = AccessTokenClaimsSchema.safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
      if (!parsed.success) return null;
      if (parsed.data.exp * 1000 < Date.now()) return null;
      return parsed.data;
    } catch {
      return null;
    }
  }
}

/** 8-char pairing code, unambiguous alphabet. */
export function generatePairingCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const buf = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) out += alphabet[buf[i]! % alphabet.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}
