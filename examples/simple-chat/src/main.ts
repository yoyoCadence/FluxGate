import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { FluxGateClient, FluxGateApiError } from '@fluxgate/sdk';

/**
 * Simple chat example (A app, Direct Local Mode).
 *
 *   npm run example:chat            # interactive multi-turn chat (session)
 *   npm run example:chat -- "hi"    # one-shot
 *
 * Credential resolution: FLUXGATE_CREDENTIAL env var, else the dev-seeded
 * data/dev/demo-credential.txt. Point FLUXGATE_URL at a relay
 * (https://relay/g/<gatewayId>) for Remote Connector Mode — nothing else changes.
 */
const baseUrl = process.env.FLUXGATE_URL ?? 'http://127.0.0.1:8787';
const credential =
  process.env.FLUXGATE_CREDENTIAL ??
  (() => {
    try {
      return readFileSync(new URL('../../../data/dev/demo-credential.txt', import.meta.url), 'utf8')
        .split('\n')
        .find((l) => l.startsWith('fgk_'))!
        .trim();
    } catch {
      console.error('找不到憑證。請設定 FLUXGATE_CREDENTIAL,或先啟動 dev gateway 產生 demo credential。');
      process.exit(1);
    }
  })();

const client = new FluxGateClient({ baseUrl, credential });

async function ask(message: string, sessionId?: string): Promise<void> {
  process.stdout.write('assistant: ');
  try {
    const result = await client.run(
      { taskId: 'chat.basic', input: { message }, sessionId },
      {
        onEvent: (e) => {
          if (e.type === 'message.delta' && (e.payload as { channel?: string }).channel !== 'thinking') {
            process.stdout.write(String((e.payload as { text: string }).text));
          } else if (e.type === 'provider.switched') {
            const p = e.payload as { toProfileId: string; reason: string };
            process.stdout.write(`\n[provider.switched → ${p.toProfileId}: ${p.reason}]\nassistant: `);
          }
        }
      }
    );
    process.stdout.write(`\n  (run ${result.runId} via ${result.profileId}${result.model ? '/' + result.model : ''}, tokens ${result.usage?.inputTokens}→${result.usage?.outputTokens})\n`);
  } catch (err) {
    if (err instanceof FluxGateApiError) console.error(`\n[${err.code}] ${err.message}`);
    else throw err;
  }
}

const oneShot = process.argv.slice(2).join(' ').trim();
if (oneShot) {
  await ask(oneShot);
} else {
  const { sessionId } = await client.createSession();
  console.log(`FluxGate simple-chat — session ${sessionId}(輸入 exit 離開)`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  for (;;) {
    const line = (await rl.question('you: ')).trim();
    if (!line || line === 'exit') break;
    await ask(line, sessionId);
  }
  rl.close();
}
