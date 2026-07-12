import { randomBytes } from 'node:crypto';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

export function shortId(len = 16): string {
  const buf = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[buf[i]! % ALPHABET.length];
  return out;
}

export function newId(prefix: string): string {
  return `${prefix}_${shortId(16)}`;
}

export const nowIso = (): string => new Date().toISOString();
