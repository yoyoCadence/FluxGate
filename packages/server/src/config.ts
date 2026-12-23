import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type Env = 'dev' | 'test' | 'prod';

export interface ServerConfig {
  env: Env;
  host: string; // secure default: loopback only
  port: number;
  dataDir: string;
  maxGlobalConcurrent: number;
  queueLimit: number;
  providers: {
    claudeCode: { enabled: boolean; cliPath?: string };
    codex: { enabled: boolean; cliPath?: string };
  };
  facade: {
    enabled: boolean;
    taskId: string;
  };
  relay: {
    url?: string; // wss://relay.example/connector — outbound only
    gatewayId?: string;
    tokenEnv?: string; // env var holding the relay connector token
  };
  adminAllowRemote: boolean; // admin API reachable off-loopback (needs relay/HTTPS front)
}

/**
 * Config precedence: defaults < fluxgate.config.json (per-env section) < env vars.
 * Secrets never live in the config file — only env-var names.
 */
export function loadConfig(cwd = process.cwd()): ServerConfig {
  const env = (process.env.FLUXGATE_ENV as Env) || 'dev';
  if (!['dev', 'test', 'prod'].includes(env)) throw new Error(`invalid FLUXGATE_ENV: ${env}`);

  const defaults: ServerConfig = {
    env,
    host: '127.0.0.1',
    port: 8787,
    dataDir: resolve(cwd, 'data', env),
    maxGlobalConcurrent: 4,
    queueLimit: 32,
    providers: {
      claudeCode: { enabled: false },
      codex: { enabled: false }
    },
    facade: { enabled: true, taskId: 'chat.basic' },
    relay: {},
    adminAllowRemote: false
  };

  let merged: ServerConfig = defaults;
  const cfgPath = resolve(cwd, 'fluxgate.config.json');
  if (existsSync(cfgPath)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
    } catch (err) {
      throw new Error(`fluxgate.config.json is not valid JSON: ${(err as Error).message}`);
    }
    if (!isPlainObject(raw)) throw new Error('fluxgate.config.json must be a JSON object');
    for (const section of ['common', env]) {
      if (raw[section] !== undefined && !isPlainObject(raw[section])) {
        throw new Error(`fluxgate.config.json: "${section}" must be an object`);
      }
    }
    // common first, then the env section on top of it — nested objects merge key by key,
    // so prod.facade.enabled does not drop common.facade.taskId
    merged = deepMerge(deepMerge(defaults, (raw.common ?? {}) as Partial<ServerConfig>), (raw[env] ?? {}) as Partial<ServerConfig>);
  }
  if (process.env.FLUXGATE_HOST) merged.host = process.env.FLUXGATE_HOST;
  if (process.env.FLUXGATE_PORT) merged.port = Number(process.env.FLUXGATE_PORT);
  if (process.env.FLUXGATE_DATA_DIR) merged.dataDir = resolve(cwd, process.env.FLUXGATE_DATA_DIR);
  if (process.env.FLUXGATE_RELAY_URL) merged.relay.url = process.env.FLUXGATE_RELAY_URL;
  if (process.env.FLUXGATE_RELAY_GATEWAY_ID) merged.relay.gatewayId = process.env.FLUXGATE_RELAY_GATEWAY_ID;
  if (process.env.FLUXGATE_ENABLE_CLAUDE_CODE === '1') merged.providers.claudeCode.enabled = true;
  if (process.env.FLUXGATE_ENABLE_CODEX === '1') merged.providers.codex.enabled = true;
  merged.env = env;
  const problems = configProblems(merged);
  if (problems.length) throw new Error(`invalid FluxGate config: ${problems.join('; ')}`);
  return merged;
}

/** Type and range checks on the merged config, so a typo fails at startup with a clear message. */
export function configProblems(cfg: ServerConfig): string[] {
  const problems: string[] = [];
  const int = (value: unknown, name: string, min: number, max: number) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      problems.push(`${name} must be an integer from ${min} to ${max} (got ${JSON.stringify(value)})`);
    }
  };
  const bool = (value: unknown, name: string) => {
    if (typeof value !== 'boolean') problems.push(`${name} must be true or false (got ${JSON.stringify(value)})`);
  };
  const text = (value: unknown, name: string, optional = false) => {
    if (optional && value === undefined) return;
    if (typeof value !== 'string' || value.trim() === '') problems.push(`${name} must be a non-empty string`);
  };
  text(cfg.host, 'host');
  int(cfg.port, 'port', 0, 65535);
  text(cfg.dataDir, 'dataDir');
  int(cfg.maxGlobalConcurrent, 'maxGlobalConcurrent', 1, 1000);
  int(cfg.queueLimit, 'queueLimit', 0, 100_000);
  for (const id of ['claudeCode', 'codex'] as const) {
    const provider = cfg.providers?.[id];
    if (!isPlainObject(provider)) {
      problems.push(`providers.${id} must be an object`);
      continue;
    }
    bool(provider.enabled, `providers.${id}.enabled`);
    text(provider.cliPath, `providers.${id}.cliPath`, true);
  }
  if (!isPlainObject(cfg.facade)) problems.push('facade must be an object');
  else {
    bool(cfg.facade.enabled, 'facade.enabled');
    text(cfg.facade.taskId, 'facade.taskId');
  }
  if (!isPlainObject(cfg.relay)) problems.push('relay must be an object');
  else {
    text(cfg.relay.url, 'relay.url', true);
    text(cfg.relay.gatewayId, 'relay.gatewayId', true);
    text(cfg.relay.tokenEnv, 'relay.tokenEnv', true);
  }
  bool(cfg.adminAllowRemote, 'adminAllowRemote');
  return problems;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMerge<T>(base: T, patch: Partial<T>): T {
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof out[k] === 'object' && out[k] !== null) {
      out[k] = deepMerge(out[k], v as never);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out as T;
}
