import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RelayServer } from '../src/server.js';
import { RelayConnector } from '../src/connector.js';
import { startTestServer } from '../../server/src/testkit.js';
import { FluxGateClient } from '../../sdk/src/index.js';

let gateway: Awaited<ReturnType<typeof startTestServer>>;
let relay: RelayServer;
let connector: RelayConnector;
let relayPort: number;
let credential: string;

beforeAll(async () => {
  gateway = await startTestServer();

  const res = await fetch(`${gateway.baseUrl}/admin/api/apps`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': gateway.adminToken },
    body: JSON.stringify({ appId: 'relay-app', name: 'Relay App', allowedTasks: ['chat.basic'], environments: ['test'] })
  });
  expect(res.ok).toBe(true);
  const cred = await fetch(`${gateway.baseUrl}/admin/api/credentials`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': gateway.adminToken },
    body: JSON.stringify({ appId: 'relay-app', name: 'relay cred' })
  });
  credential = ((await cred.json()) as any).token;

  relay = new RelayServer({ port: 0, host: '127.0.0.1', connectorTokens: { home: 'relay-secret' } });
  await relay.listen();
  const addr = relay.http.address();
  relayPort = typeof addr === 'object' && addr ? addr.port : 0;

  connector = new RelayConnector({
    relayUrl: `ws://127.0.0.1:${relayPort}/connector`,
    gatewayId: 'home',
    token: 'relay-secret',
    localHost: '127.0.0.1',
    localPort: gateway.port()
  });
  connector.start();
  // wait for registration
  const deadline = Date.now() + 5000;
  while (connector.status().state !== 'connected') {
    if (Date.now() > deadline) throw new Error('connector did not connect');
    await new Promise((r) => setTimeout(r, 50));
  }
}, 30_000);

afterAll(async () => {
  connector.stop();
  relay.close();
  await gateway.close();
});

describe('Remote Connector Mode (relay tunnel)', () => {
  it('tunnels plain HTTP requests to the local gateway', async () => {
    const res = await fetch(`http://127.0.0.1:${relayPort}/g/home/v1/meta`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as any;
    expect(data.name).toBe('FluxGate');
  });

  it('runs a full task through the relay with the SAME SDK code as local mode', async () => {
    const client = new FluxGateClient({
      baseUrl: `http://127.0.0.1:${relayPort}/g/home`,
      credential
    });
    const deltas: string[] = [];
    const result = await client.run(
      { taskId: 'chat.basic', input: { message: 'via relay' } },
      { onEvent: (e) => { if (e.type === 'message.delta') deltas.push(String((e.payload as { text: string }).text)); } }
    );
    expect(result.output).toBe('echo: via relay');
    expect(deltas.join('')).toBe('echo: via relay'); // streamed through the WS tunnel
  }, 20_000);

  it('returns 503 gateway.offline for unknown gateways', async () => {
    const res = await fetch(`http://127.0.0.1:${relayPort}/g/nope/v1/meta`);
    expect(res.status).toBe(503);
    const data = (await res.json()) as any;
    expect(data.error.code).toBe('gateway.offline');
  });

  it('rejects connectors with bad tokens', async () => {
    const bad = new RelayConnector({
      relayUrl: `ws://127.0.0.1:${relayPort}/connector`,
      gatewayId: 'home',
      token: 'wrong',
      localHost: '127.0.0.1',
      localPort: gateway.port()
    });
    bad.start();
    const deadline = Date.now() + 4000;
    while (!bad.status().lastError && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(bad.status().lastError).toMatch(/rejected/);
    bad.stop();
  }, 10_000);

  it('reconnects after the relay drops the tunnel', async () => {
    // NOTE: a fresh relay on the same port to simulate a relay restart
    const addr = relay.http.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    relay.close();
    await new Promise((r) => setTimeout(r, 200));
    relay = new RelayServer({ port, host: '127.0.0.1', connectorTokens: { home: 'relay-secret' } });
    await relay.listen();
    const deadline = Date.now() + 15_000;
    while (connector.status().state !== 'connected') {
      if (Date.now() > deadline) throw new Error(`connector did not reconnect: ${JSON.stringify(connector.status())}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    const res = await fetch(`http://127.0.0.1:${port}/g/home/v1/meta`);
    expect(res.status).toBe(200);
  }, 20_000);
});
