import { readFileSync } from 'node:fs';
import { FluxGateClient, FluxGateApiError } from '@fluxgate/sdk';

/**
 * Structured output + tool-loop example.
 *
 * 1. demo.summarize — JSON output validated against the Task Contract schema.
 * 2. demo.tools     — tool loop with a gateway tool (get_time) and a
 *                     CLIENT-executed tool (get_local_time) served by this
 *                     process via the SDK's toolHandlers.
 *
 * On the default mock routing you can force behaviours:
 *   npx tsx examples/structured-tools/src/main.ts            # summarize demo
 *   npx tsx examples/structured-tools/src/main.ts tools      # tool-loop demo
 */
const baseUrl = process.env.FLUXGATE_URL ?? 'http://127.0.0.1:8787';
const credential =
  process.env.FLUXGATE_CREDENTIAL ??
  readFileSync(new URL('../../../data/dev/demo-credential.txt', import.meta.url), 'utf8')
    .split('\n')
    .find((l) => l.startsWith('fgk_'))!
    .trim();

const client = new FluxGateClient({ baseUrl, credential });
const mode = process.argv[2] ?? 'summarize';

try {
  if (mode === 'tools') {
    console.log('▶ demo.tools — tool loop (client tool get_local_time + gateway tool get_time)');
    const result = await client.run(
      {
        taskId: 'demo.tools',
        // On the mock provider this directive requests the client tool:
        input: { message: 'MOCK:TOOL:get_local_time:{}' }
      },
      {
        toolHandlers: {
          get_local_time: () => ({ iso: new Date().toISOString() })
        },
        onEvent: (e) => {
          if (['tool.requested', 'tool.started', 'tool.completed', 'tool.failed', 'approval.required'].includes(e.type)) {
            console.log(`  [${e.type}]`, JSON.stringify(e.payload).slice(0, 160));
          }
        }
      }
    );
    console.log('✔ output:', result.output);
  } else {
    console.log('▶ demo.summarize — structured JSON output (schema-validated by the gateway)');
    const result = await client.run({
      taskId: 'demo.summarize',
      input: {
        // With real providers pass any text; on mock this directive returns fixed JSON:
        text: 'MOCK:JSON:{"title":"FluxGate demo","bullets":["structured output","schema validated"],"sentiment":"positive"}'
      }
    });
    console.log('✔ validated JSON output:');
    console.log(JSON.stringify(result.output, null, 2));
    console.log(`  (via ${result.profileId}, events: ${result.events.length})`);
  }
} catch (err) {
  if (err instanceof FluxGateApiError) {
    console.error(`✘ [${err.code}] ${err.message}${err.retryable ? ' (retryable)' : ''}`);
    process.exit(1);
  }
  throw err;
}
