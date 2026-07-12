/**
 * Secret redaction (spec 七/十一). Applied to audit logs, diagnostics,
 * exported debug bundles and any error detail persisted to disk.
 */
const PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /fgk_[A-Za-z0-9._-]{8,}/g, label: '[REDACTED:fluxgate-credential]' },
  { re: /fgt_[A-Za-z0-9._-]{8,}/g, label: '[REDACTED:fluxgate-token]' },
  { re: /sk-ant-[A-Za-z0-9_-]{8,}/g, label: '[REDACTED:anthropic-key]' },
  { re: /sk-[A-Za-z0-9_-]{16,}/g, label: '[REDACTED:api-key]' },
  { re: /ghp_[A-Za-z0-9]{20,}/g, label: '[REDACTED:github-token]' },
  { re: /gho_[A-Za-z0-9]{20,}/g, label: '[REDACTED:github-token]' },
  { re: /AKIA[0-9A-Z]{16}/g, label: '[REDACTED:aws-key]' },
  { re: /xox[baprs]-[A-Za-z0-9-]{10,}/g, label: '[REDACTED:slack-token]' },
  { re: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/g, label: '[REDACTED:jwt]' },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, label: 'Bearer [REDACTED]' }
];

const SECRETY_KEY = /(api[_-]?key|secret|token|password|credential|authorization|private[_-]?key)/i;

export function redactText(text: string, extraPatterns: string[] = []): string {
  let out = text;
  for (const { re, label } of PATTERNS) out = out.replace(re, label);
  for (const p of extraPatterns) {
    try {
      out = out.replace(new RegExp(p, 'g'), '[REDACTED:custom]');
    } catch {
      /* invalid user pattern — ignore */
    }
  }
  return out;
}

/** Deep-clones a value, redacting string leaves and secret-named keys. */
export function redactValue<T>(value: T, extraPatterns: string[] = []): T {
  return walk(value, extraPatterns, 0) as T;
}

function walk(v: unknown, extra: string[], depth: number): unknown {
  if (depth > 16) return '[REDACTED:depth]';
  if (typeof v === 'string') return redactText(v, extra);
  if (Array.isArray(v)) return v.map((x) => walk(x, extra, depth + 1));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (SECRETY_KEY.test(k) && typeof val === 'string' && val.length > 0) out[k] = '[REDACTED:key-name]';
      else out[k] = walk(val, extra, depth + 1);
    }
    return out;
  }
  return v;
}

export function containsSecret(text: string): boolean {
  return PATTERNS.some(({ re }) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}
