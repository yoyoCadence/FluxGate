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

  let fileCfg: Partial<ServerConfig> = {};
  const cfgPath = resolve(cwd, 'fluxgate.config.json');
  if (existsSync(cfgPath)) {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    fileCfg = { ...(raw.common as object), ...(raw[env] as object) } as Partial<ServerConfig>;
  }

  const merged: ServerConfig = deepMerge(defaults, fileCfg);
  if (process.env.FLUXGATE_HOST) merged.host = process.env.FLUXGATE_HOST;
  if (process.env.FLUXGATE_PORT) merged.port = Number(process.env.FLUXGATE_PORT);
  if (process.env.FLUXGATE_DATA_DIR) merged.dataDir = resolve(cwd, process.env.FLUXGATE_DATA_DIR);
  if (process.env.FLUXGATE_RELAY_URL) merged.relay.url = process.env.FLUXGATE_RELAY_URL;
  if (process.env.FLUXGATE_RELAY_GATEWAY_ID) merged.relay.gatewayId = process.env.FLUXGATE_RELAY_GATEWAY_ID;
  if (process.env.FLUXGATE_ENABLE_CLAUDE_CODE === '1') merged.providers.claudeCode.enabled = true;
  if (process.env.FLUXGATE_ENABLE_CODEX === '1') merged.providers.codex.enabled = true;
  merged.env = env;
  return merged;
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
