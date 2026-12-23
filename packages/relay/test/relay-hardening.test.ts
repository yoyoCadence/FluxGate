import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { RelayServer } from '../src/server.js';
import { RelayConnector } from '../src/connector.js';
import { MAX_QUEUED_WS_MESSAGES, RELAY_PROTOCOL_VERSION, parseRelayFrame } from '../src/protocol.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Opens a raw connector socket, sends `payload`, and resolves with how the relay closed it. */
function sendRaw(port: number, payload: string | Buffer): Promise<{ code: number; frames: string[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/connector`);
    const frames: string[] = [];
    const timer = setTimeout(() => reject(new Error('relay kept the socket open')), 5000);
    ws.on('open', () => ws.send(payload));
    ws.on('message', (d) => frames.push(String(d)));
    ws.on('error', () => undefined);
    ws.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, frames });
    });
  });
}

describe('parseRelayFrame', () => {
  it('accepts well-formed frames', () => {
    expect(parseRelayFrame(JSON.stringify({ t: 'register', gatewayId: 'g', token: 't', version: RELAY_PROTOCOL_VERSION }))?.t).toBe('register');
    expect(parseRelayFrame(JSON.stringify({ t: 'res-start', id: '1', status: 200, headers: { a: 'b' } }))?.t).toBe('res-start');
    expect(parseRelayFrame(JSON.stringify({ t: 'ws-close', id: '1' }))?.t).toBe('ws-close');
  });

  it.each([
    'not json',
    'null',
    '42',
    '"register"',
    '[]',
    '{}',
    '{"t":7}',
    '{"t":"nope"}',
    '{"t":"register","gatewayId":"g","token":123,"version":"x"}',
    '{"t":"register","gatewayId":null,"token":"t","version":"x"}',
    '{"t":"res-start","id":"1","status":"200","headers":{}}',
    '{"t":"res-start","id":"1","status":42,"headers":{}}',
    '{"t":"res-start","id":"1","status":200,"headers":{"a":1}}',
    '{"t":"res-chunk","id":"1"}',
    '{"t":"req","id":"1","method":"GET","path":"/","headers":null}',
    '{"t":"ws-close","id":"1","code":"x"}'
  ])('rejects %s', (text) => {
    expect(parseRelayFrame(text)).toBeNull();
  });
});

describe('relay server fails closed on unauthenticated and malformed input', () => {
  let relay: RelayServer;
  let port: number;

  beforeAll(async () => {
    relay = new RelayServer({ port: 0, host: '127.0.0.1', connectorTokens: { home: 'relay-secret' }, maxFrameBytes: 64 * 1024 });
    await relay.listen();
    const addr = relay.http.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
  });

  afterAll(() => relay.close());

  const alive = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(res.status).toBe(200);
  };

  it.each([
    ['null', 'null'],
    ['a number', '7'],
    ['an array', '[]'],
    ['invalid json', '{oops'],
    ['an unknown frame', '{"t":"res-end","id":"x"}'],
    ['a non-string token', JSON.stringify({ t: 'register', gatewayId: 'home', token: 123, version: RELAY_PROTOCOL_VERSION })],
    ['an object token', JSON.stringify({ t: 'register', gatewayId: 'home', token: { length: 12 }, version: RELAY_PROTOCOL_VERSION })],
    ['no version', JSON.stringify({ t: 'register', gatewayId: 'home', token: 'relay-secret' })]
  ])('closes a connector that sends %s before registering, and stays up', async (_name, payload) => {
    const { code } = await sendRaw(port, payload);
    expect(code).not.toBe(1000);
    expect(relay.status().gateways).toEqual([]);
    await alive();
  });

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])('rejects inherited gatewayId %s', async (gatewayId) => {
    const { code, frames } = await sendRaw(port, JSON.stringify({ t: 'register', gatewayId, token: 'x', version: RELAY_PROTOCOL_VERSION }));
    expect(code).toBe(4001);
    expect(frames.some((f) => f.includes('"reject"'))).toBe(true);
    await alive();
  });

  it('rejects an unsupported protocol version even with the right token', async () => {
    const { code, frames } = await sendRaw(port, JSON.stringify({ t: 'register', gatewayId: 'home', token: 'relay-secret', version: 'fluxgate-relay/0' }));
    expect(code).toBe(4002);
    expect(frames.join('')).toContain('protocol version');
    expect(relay.status().gateways).toEqual([]);
    await alive();
  });

  it('closes a connection that sends an oversized frame', async () => {
    const { code } = await sendRaw(port, Buffer.alloc(100 * 1024, 0x20));
    expect(code).toBe(1009);
    await alive();
  });

  it('survives a registered connector sending junk frames', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/connector`);
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));
    ws.send(JSON.stringify({ t: 'register', gatewayId: 'home', token: 'relay-secret', version: RELAY_PROTOCOL_VERSION }));
    await sleep(100);
    expect(relay.status().gateways).toHaveLength(1);
    for (const junk of ['null', '[]', '{"t":"res-start","id":5}', '{"t":"ws-msg","id":"x","dataB64":null}']) ws.send(junk);
    await sleep(100);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(relay.status().gateways).toHaveLength(1);
    ws.close();
    await sleep(100);
    await alive();
  });

  it('survives an upload that is aborted halfway', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/connector`);
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));
    ws.send(JSON.stringify({ t: 'register', gatewayId: 'home', token: 'relay-secret', version: RELAY_PROTOCOL_VERSION }));
    await sleep(100);
    await new Promise<void>((resolve) => {
      const req = httpRequest({ host: '127.0.0.1', port, method: 'POST', path: '/g/home/v1/runs', headers: { 'content-length': '100000' } });
      req.on('error', () => resolve());
      req.write(Buffer.alloc(1000));
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 100);
    });
    await sleep(200);
    await alive();
    ws.close();
  });
});

describe('relay connector ignores malformed frames from the relay', () => {
  it('keeps its tunnel and bounds the queue for a local socket that never opens', async () => {
    const fake = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => fake.on('listening', () => resolve()));
    const addr = fake.address();
    const fakePort = typeof addr === 'object' && addr ? addr.port : 0;
    const received: any[] = [];
    let peer: WebSocket | undefined;
    fake.on('connection', (ws) => {
      peer = ws;
      ws.on('message', (d) => {
        const f = JSON.parse(String(d));
        received.push(f);
        if (f.t === 'register') ws.send(JSON.stringify({ t: 'registered' }));
      });
    });

    // a local port nothing listens on, so local sockets never open
    const connector = new RelayConnector({ relayUrl: `ws://127.0.0.1:${fakePort}`, gatewayId: 'home', token: 't', localHost: '127.0.0.1', localPort: 9 });
    connector.start();
    const deadline = Date.now() + 5000;
    while (connector.status().state !== 'connected' && Date.now() < deadline) await sleep(25);
    expect(connector.status().state).toBe('connected');

    for (const junk of ['null', '7', '[]', '{"t":"req","id":"1"}', '{"t":"ws-msg","id":"z","dataB64":5}']) peer!.send(junk);
    // a request whose method Node refuses must be answered with res-error, not crash the connector
    peer!.send(JSON.stringify({ t: 'req', id: 'bad-method', method: 'G E T', path: '/', headers: {} }));
    await sleep(100);
    expect(connector.status().state).toBe('connected');
    expect(received.some((f) => f.t === 'res-error' && f.id === 'bad-method')).toBe(true);

    // hold the local socket in CONNECTING by never letting it open: flood the queue past its cap
    peer!.send(JSON.stringify({ t: 'ws-open', id: 'q', path: '/v1/ws', headers: {} }));
    for (let i = 0; i <= MAX_QUEUED_WS_MESSAGES; i++) peer!.send(JSON.stringify({ t: 'ws-msg', id: 'q', dataB64: 'eA==' }));
    await sleep(200);
    expect(connector.status().state).toBe('connected');
    const closed = received.find((f) => f.id === 'q' && (f.t === 'ws-close' || f.t === 'ws-open-fail'));
    expect(closed).toBeTruthy();

    connector.stop();
    fake.close();
  }, 15_000);
});
