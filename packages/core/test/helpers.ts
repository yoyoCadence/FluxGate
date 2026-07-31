import { Gateway, type AuthContext } from '../src/index.js';
import { MockProvider } from '../../providers/src/mock.js';
import {
  emptyCapabilities,
  type AppManifest,
  type ConnectionProfile,
  type ProviderAdapter,
  type TaskContract,
  type ToolDefinition
} from '@fluxgate/protocol';

/** Adapter that always fails with a retryable provider error — for fallback tests. */
export class FlakyProvider implements ProviderAdapter {
  readonly info = { providerId: 'flaky', name: 'Flaky', vendor: 'test', integration: 'mock' as const };
  capabilities() {
    return emptyCapabilities({ text: true, streaming: true, structuredOutput: 'emulated', tools: true, usage: true, cancellation: true });
  }
  async checkAvailability(profile: ConnectionProfile) {
    return { available: true, enabled: profile.enabled, checkedAt: new Date().toISOString() };
  }
  async *execute(): AsyncIterable<import('@fluxgate/protocol').ProviderEvent> {
    yield { type: 'error', code: 'provider.unavailable', message: 'flaky by design', retryable: true };
  }
}

/** Requests one tool, then fails on the following provider round. */
export class ToolThenProviderError implements ProviderAdapter {
  readonly info = {
    providerId: 'tool-then-error',
    name: 'Tool Then Provider Error',
    vendor: 'test',
    integration: 'mock' as const
  };

  constructor(
    private readonly toolName: string,
    private readonly retryable = true
  ) {}

  capabilities() {
    return emptyCapabilities({ text: true, streaming: true, tools: true, cancellation: true });
  }

  async checkAvailability(profile: ConnectionProfile) {
    return { available: true, enabled: profile.enabled, checkedAt: new Date().toISOString() };
  }

  async *execute(spec: import('@fluxgate/protocol').ProviderRunSpec): AsyncIterable<import('@fluxgate/protocol').ProviderEvent> {
    if ((spec.toolRounds?.length ?? 0) === 0) {
      yield {
        type: 'tool_call',
        call: { callId: `call-${spec.runId}-${this.toolName}`, name: this.toolName, arguments: {} }
      };
      yield { type: 'done', stopReason: 'tool_calls' };
      return;
    }
    yield {
      type: 'error',
      code: 'provider.unavailable',
      message: 'provider failed after the tool result',
      retryable: this.retryable
    };
  }
}

/** Adapter whose availability check always fails — for provider-offline tests. */
export class OfflineProvider implements ProviderAdapter {
  readonly info = { providerId: 'offline', name: 'Offline', vendor: 'test', integration: 'mock' as const };
  capabilities() {
    return emptyCapabilities({ text: true, streaming: true, tools: true });
  }
  async checkAvailability() {
    return { available: false, enabled: true, detail: 'always offline', checkedAt: new Date().toISOString() };
  }
  async *execute(): AsyncIterable<import('@fluxgate/protocol').ProviderEvent> {
    yield { type: 'error', code: 'provider.unavailable', message: 'offline', retryable: false };
  }
}

export interface TestWorld {
  gw: Gateway;
  ctx: AuthContext;
  credentialToken: string;
}

export function makeGateway(opts: { adapters?: ProviderAdapter[]; maxGlobalConcurrent?: number } = {}): Gateway {
  return new Gateway({
    dbPath: ':memory:',
    env: 'test',
    adapters: opts.adapters ?? [new MockProvider(), new FlakyProvider(), new OfflineProvider()],
    maxGlobalConcurrent: opts.maxGlobalConcurrent ?? 4,
    queueLimit: 8,
    availabilityTtlMs: 50
  });
}

export const mockProfile: ConnectionProfile = {
  profileId: 'mock-main',
  name: 'Mock',
  providerId: 'mock',
  kind: 'mock',
  model: 'mock-small',
  params: {},
  enabled: true,
  warnings: [],
  environments: ['dev', 'test', 'prod']
};

export const flakyProfile: ConnectionProfile = { ...mockProfile, profileId: 'flaky-main', providerId: 'flaky', name: 'Flaky' };
export const offlineProfile: ConnectionProfile = { ...mockProfile, profileId: 'offline-main', providerId: 'offline', name: 'Offline' };

export function baseTask(patch: Partial<TaskContract> = {}): TaskContract {
  return {
    protocolVersion: 'fluxgate/1.0',
    taskId: 'test.echo',
    version: '1.0.0',
    title: 'Echo test',
    inputSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string' } }, additionalProperties: false },
    outputMode: 'text',
    allowedTools: [],
    routing: { mode: 'preferred', profiles: ['mock-main'], requiredCapabilities: [], allowFallback: false, availabilityAware: true },
    promptTemplate: '{{input.message}}',
    timeoutMs: 10_000,
    maxSteps: 5,
    maxToolCalls: 8,
    retry: { maxAttempts: 1, backoffMs: 10, retryOn: ['provider.unavailable', 'provider.timeout'] },
    idempotency: { mode: 'dedupe', ttlMs: 60_000 },
    approval: { mode: 'tools_with_side_effects', timeoutMs: 2_000 },
    dataRetention: { storeInput: true, storeOutput: true, retentionDays: 1 },
    repairAttempts: 1,
    environments: ['dev', 'test', 'prod'],
    tests: [],
    ...patch
  } as TaskContract;
}

export const sideEffectTool: ToolDefinition = {
  name: 'danger_tool',
  version: '1.0.0',
  description: 'side effect tool',
  inputSchema: { type: 'object', properties: { x: { type: 'number' } }, additionalProperties: false },
  outputSchema: { type: 'object', required: ['done'], properties: { done: { type: 'boolean' } } },
  execution: { location: 'gateway', handler: 'danger_tool' },
  sideEffects: true,
  requiredScopes: ['danger:use'],
  requiresApproval: 'if_side_effects',
  idempotent: false,
  timeoutMs: 3_000,
  retry: { maxAttempts: 1, backoffMs: 10 },
  parallelizable: false,
  audit: { logInput: true, logOutput: true }
};

export const safeTool: ToolDefinition = {
  ...sideEffectTool,
  name: 'safe_tool',
  description: 'safe tool',
  execution: { location: 'gateway', handler: 'safe_tool' },
  sideEffects: false,
  requiredScopes: [],
  requiresApproval: false,
  idempotent: true
};

export function setupWorld(opts: {
  gw?: Gateway;
  task?: TaskContract;
  appPatch?: Partial<AppManifest>;
} = {}): TestWorld {
  const gw = opts.gw ?? makeGateway();
  gw.stores.profiles.upsert(mockProfile);
  gw.stores.profiles.upsert(flakyProfile);
  gw.stores.profiles.upsert(offlineProfile);
  gw.stores.tasks.upsert(opts.task ?? baseTask());
  gw.stores.tools.upsert(safeTool);
  gw.stores.tools.upsert(sideEffectTool);
  gw.registry.register('safe_tool', async (args) => ({ done: true, echo: args }) as never);
  gw.registry.register('danger_tool', async () => ({ done: true }));

  const app: AppManifest = {
    protocolVersion: 'fluxgate/1.0',
    appId: 'test-app',
    name: 'Test App',
    version: '1.0.0',
    origins: ['http://localhost:5173'],
    allowedProfiles: [],
    allowedTasks: [],
    registeredTools: [
      {
        ...safeTool,
        name: 'client_tool',
        description: 'client-executed tool',
        execution: { location: 'app_client' },
        outputSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }
      }
    ],
    allowedTools: [],
    scopes: ['danger:use'],
    quotas: { maxConcurrentRuns: 4, maxRequestsPerMinute: 1000 },
    features: {},
    pairing: { allowDevicePairing: true, deviceCredentialTtlDays: 30 },
    environments: ['test'],
    ...(opts.appPatch ?? {})
  } as AppManifest;
  gw.stores.apps.upsert(app);
  const issued = gw.auth.issueCredential('test-app', { name: 'test cred' });
  const ctx = gw.auth.verifyCredentialToken(issued.token);
  return { gw, ctx, credentialToken: issued.token };
}

/** Waits until the run reaches a terminal state, returning it. */
export async function waitTerminal(gw: Gateway, runId: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = gw.stores.runs.get(runId);
    if (run && ['completed', 'failed', 'cancelled'].includes(run.status)) return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} did not finish; status=${run?.status}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
