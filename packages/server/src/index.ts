import { loadConfig } from './config.js';
import { createFluxGateServer } from './app.js';

const cfg = loadConfig();
const server = createFluxGateServer(cfg);

server.http.listen(cfg.port, cfg.host, () => {
  const base = `http://${cfg.host}:${cfg.port}`;
  console.log('');
  console.log('  ███ FluxGate — Personal AI Gateway');
  console.log(`  env         ${cfg.env}`);
  console.log(`  api         ${base}/v1`);
  console.log(`  admin ui    ${base}/admin`);
  console.log(`  admin token ${server.adminToken}`);
  if (server.demoCredentialToken) {
    console.log(`  demo cred   ${server.demoCredentialToken}  (dev only — also in data/dev/demo-credential.txt)`);
  }
  if (cfg.relay.url) {
    console.log(`  relay       ${cfg.relay.url} (gatewayId=${cfg.relay.gatewayId ?? '?'})`);
  }
  console.log('');
  if (!cfg.providers.claudeCode.enabled || !cfg.providers.codex.enabled) {
    console.log('  訂閱型 Provider (Claude Code / Codex) 預設為停用。請先閱讀 docs/providers.md 的授權注意事項,');
    console.log('  再到 Admin UI → Settings 或以環境變數 FLUXGATE_ENABLE_CLAUDE_CODE=1 / FLUXGATE_ENABLE_CODEX=1 啟用。');
    console.log('');
  }
});

server.connector?.start();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    console.log(`\n[fluxgate] ${sig} — shutting down`);
    void server.close().then(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  });
}
