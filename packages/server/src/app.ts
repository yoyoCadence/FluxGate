import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Gateway, randomToken } from '@fluxgate/core';
import { createBuiltinAdapters } from '@fluxgate/providers';
import { RelayConnector } from '@fluxgate/relay';
import type { ServerConfig } from './config.js';
import { Router, applyCors, sendJson } from './http.js';
import { registerPublicApi } from './api.js';
import { registerAdminApi } from './admin.js';
import { registerOpenAiFacade } from './facade.js';
import { attachWebSockets } from './ws.js';
import { seed } from './seed.js';

const VERSION = '0.1.0';
const __dirname = dirname(fileURLToPath(import.meta.url));

export interface FluxGateServer {
  gw: Gateway;
  cfg: ServerConfig;
  http: Server;
  adminToken: string;
  connector: RelayConnector | null;
  demoCredentialToken?: string;
  port: () => number;
  close: () => Promise<void>;
}

/** Builds the full server (gateway + transports + UI) without listening. */
export function createFluxGateServer(cfg: ServerConfig, opts: { dbPath?: string; quiet?: boolean } = {}): FluxGateServer {
  const log = opts.quiet
    ? () => {}
    : (level: string, msg: string, fields?: Record<string, unknown>) =>
        console.log(`[fluxgate:${level}] ${msg}${fields ? ' ' + JSON.stringify(fields) : ''}`);

  const workspaceDir = join(cfg.dataDir, 'workspace');
  const adapters = createBuiltinAdapters({
    claudeCode: { get enabled() { return cfg.providers.claudeCode.enabled; }, cliPath: cfg.providers.claudeCode.cliPath, workspaceDir },
    codex: { get enabled() { return cfg.providers.codex.enabled; }, cliPath: cfg.providers.codex.cliPath, workspaceDir }
  });

  const gw = new Gateway({
    dbPath: opts.dbPath ?? join(cfg.dataDir, 'fluxgate.db'),
    env: cfg.env,
    adapters,
    maxGlobalConcurrent: cfg.maxGlobalConcurrent,
    queueLimit: cfg.queueLimit,
    log
  });

  // Feature flags persisted from the admin UI override file defaults.
  const ccFlag = gw.stores.settings.get<boolean>('providers.claudeCode.enabled');
  if (ccFlag !== null) cfg.providers.claudeCode.enabled = ccFlag;
  const cxFlag = gw.stores.settings.get<boolean>('providers.codex.enabled');
  if (cxFlag !== null) cfg.providers.codex.enabled = cxFlag;

  let adminToken = gw.stores.settings.get<string>('admin.token');
  if (!adminToken) {
    adminToken = `fga_${randomToken(24)}`;
    gw.stores.settings.set('admin.token', adminToken);
  }

  const seeded = seed(gw, cfg);

  // relay connector (outbound only)
  let connector: RelayConnector | null = null;
  const relayToken = cfg.relay.tokenEnv ? process.env[cfg.relay.tokenEnv] : process.env.FLUXGATE_RELAY_TOKEN;
  const relayStatus = (): Record<string, unknown> =>
    connector
      ? { ...connector.status() }
      : { configured: !!cfg.relay.url, state: 'disconnected', reconnectAttempts: 0, lastError: cfg.relay.url && !relayToken ? 'relay token env var not set' : undefined };

  const router = new Router();
  registerPublicApi(router, gw);
  registerAdminApi(router, { gw, cfg, adminToken, relayStatus, version: VERSION });
  registerOpenAiFacade(router, gw, cfg);

  // admin UI (single self-contained page)
  const uiPath = join(__dirname, 'ui.html');
  router.get('/', (ctx) => {
    ctx.res.writeHead(302, { location: '/admin' });
    ctx.res.end();
  });
  router.get('/admin', (ctx) => {
    const html = readFileSync(uiPath, 'utf8');
    ctx.res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer'
    });
    ctx.res.end(html);
  });
  router.get('/healthz', () => ({ ok: true, env: cfg.env, version: VERSION }));

  const http = createServer(async (req, res) => {
    if (applyCors(req, res)) return;
    const matched = await router.dispatch(req, res).catch(() => false);
    if (!matched && !res.writableEnded) {
      sendJson(res, 404, { error: { code: 'request.invalid', message: `no route: ${req.method} ${req.url}`, retryable: false } });
    }
  });
  attachWebSockets(http, gw, adminToken);

  if (cfg.relay.url && cfg.relay.gatewayId && relayToken) {
    connector = new RelayConnector({
      relayUrl: cfg.relay.url,
      gatewayId: cfg.relay.gatewayId,
      token: relayToken,
      localHost: '127.0.0.1',
      localPort: cfg.port,
      log
    });
  }

  return {
    gw,
    cfg,
    http,
    adminToken,
    connector,
    demoCredentialToken: seeded.demoCredentialToken,
    port: () => {
      const addr = http.address();
      return typeof addr === 'object' && addr ? addr.port : cfg.port;
    },
    close: async () => {
      connector?.stop();
      await new Promise<void>((resolve) => http.close(() => resolve()));
      gw.close();
    }
  };
}
