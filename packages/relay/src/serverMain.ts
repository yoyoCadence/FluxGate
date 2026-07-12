import { RelayServer } from './server.js';

/**
 * Standalone relay entrypoint:  npm run start:relay
 * Config via env:
 *   RELAY_PORT              default 8790
 *   RELAY_HOST              default 0.0.0.0 (deploy behind HTTPS!)
 *   RELAY_CONNECTOR_TOKENS  "gatewayId1:token1,gatewayId2:token2"
 */
const tokens: Record<string, string> = {};
for (const pair of (process.env.RELAY_CONNECTOR_TOKENS ?? '').split(',')) {
  const idx = pair.indexOf(':');
  if (idx > 0) tokens[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
}
if (Object.keys(tokens).length === 0) {
  console.error('RELAY_CONNECTOR_TOKENS is required, e.g. RELAY_CONNECTOR_TOKENS="home:supersecret"');
  process.exit(1);
}

const port = Number(process.env.RELAY_PORT ?? 8790);
const relay = new RelayServer({ port, host: process.env.RELAY_HOST ?? '0.0.0.0', connectorTokens: tokens });
await relay.listen();
console.log(`[fluxgate-relay] listening on :${port} — connectors: wss://<host>/connector, apps: https://<host>/g/<gatewayId>/v1/...`);
console.log('[fluxgate-relay] NOTE: run behind an HTTPS reverse proxy in production.');
