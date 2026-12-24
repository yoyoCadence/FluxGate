import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Gateway } from '@fluxgate/core';
import type { AppManifest, ConnectionProfile, TaskContract, ToolDefinition } from '@fluxgate/protocol';
import type { ServerConfig } from './config.js';

const SUBSCRIPTION_WARNING =
  'Subscription-backed local runtime. Usage counts against your personal subscription quota. ' +
  'FluxGate never touches provider OAuth tokens (login stays in the official CLI). ' +
  'Review the provider’s current terms before enabling programmatic use, and prefer the official API profile when unsure.';

/**
 * Idempotent bootstrap of built-in catalogue objects. Only missing objects
 * are created, so user edits in the admin UI survive restarts. The demo app
 * and its printed credential exist in dev only.
 */
export function seed(gw: Gateway, cfg: ServerConfig): { demoCredentialToken?: string } {
  const profiles: ConnectionProfile[] = [
    {
      profileId: 'mock-default',
      name: 'Mock (deterministic, free)',
      providerId: 'mock',
      kind: 'mock',
      model: 'mock-small',
      params: {},
      enabled: true,
      warnings: [],
      environments: ['dev', 'test', 'prod']
    },
    {
      profileId: 'openai-default',
      name: 'OpenAI API (paid)',
      providerId: 'openai',
      kind: 'official_api',
      model: 'gpt-4.1-mini',
      apiKeyRef: 'OPENAI_API_KEY',
      params: {},
      enabled: true,
      warnings: [],
      environments: ['dev', 'test', 'prod']
    },
    {
      profileId: 'anthropic-default',
      name: 'Anthropic API (paid)',
      providerId: 'anthropic',
      kind: 'official_api',
      model: 'claude-sonnet-4-5',
      apiKeyRef: 'ANTHROPIC_API_KEY',
      params: { maxOutputTokens: 4096 },
      enabled: true,
      warnings: [],
      environments: ['dev', 'test', 'prod']
    },
    {
      profileId: 'claude-code-sub',
      name: 'Claude Code (subscription)',
      providerId: 'claude-code',
      kind: 'subscription_local',
      params: {},
      enabled: true,
      warnings: [SUBSCRIPTION_WARNING],
      environments: ['dev', 'prod']
    },
    {
      profileId: 'codex-sub',
      name: 'Codex CLI (ChatGPT subscription)',
      providerId: 'codex',
      kind: 'subscription_local',
      params: {},
      enabled: true,
      warnings: [SUBSCRIPTION_WARNING],
      environments: ['dev', 'prod']
    }
  ];
  for (const p of profiles) {
    if (!gw.stores.profiles.get(p.profileId)) gw.stores.profiles.upsert(p);
  }

  const tools: ToolDefinition[] = [
    {
      name: 'get_time',
      version: '1.0.0',
      description: 'Returns the gateway’s current local time and timezone.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: { type: 'object', required: ['iso'], properties: { iso: { type: 'string' }, tz: { type: 'string' } } },
      execution: { location: 'gateway', handler: 'get_time' },
      sideEffects: false,
      requiredScopes: [],
      requiresApproval: false,
      idempotent: true,
      timeoutMs: 5_000,
      retry: { maxAttempts: 1, backoffMs: 500 },
      parallelizable: true,
      audit: { logInput: true, logOutput: true }
    },
    {
      name: 'write_note',
      version: '1.0.0',
      description: 'Appends a note line to the gateway notes file (side effect — requires approval).',
      inputSchema: {
        type: 'object',
        required: ['note'],
        properties: { note: { type: 'string', maxLength: 2000 } },
        additionalProperties: false
      },
      outputSchema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
      execution: { location: 'gateway', handler: 'write_note' },
      sideEffects: true,
      requiredScopes: ['notes:write'],
      requiresApproval: 'if_side_effects',
      idempotent: false,
      timeoutMs: 5_000,
      retry: { maxAttempts: 1, backoffMs: 500 },
      parallelizable: false,
      audit: { logInput: true, logOutput: true }
    }
  ];
  for (const t of tools) {
    if (!gw.stores.tools.get(t.name)) gw.stores.tools.upsert(t);
  }

  gw.registry.register('get_time', async () => ({
    iso: new Date().toISOString(),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone
  }));
  gw.registry.register('write_note', async (args) => {
    const note = String((args as { note: string }).note).replace(/\r?\n/g, ' ');
    mkdirSync(cfg.dataDir, { recursive: true });
    appendFileSync(join(cfg.dataDir, 'notes.txt'), `${new Date().toISOString()} ${note}\n`, 'utf8');
    return { ok: true };
  });

  const routingDefault = {
    mode: 'preferred' as const,
    profiles: ['claude-code-sub', 'codex-sub', 'anthropic-default', 'openai-default', 'mock-default'],
    requiredCapabilities: [],
    allowFallback: true,
    availabilityAware: true
  };

  const tasks: TaskContract[] = [
    {
      // Used by the admin Connection Test button: runs one tiny prompt through
      // the CHOSEN profile as a real run, so events / usage / audit all record.
      protocolVersion: 'fluxgate/1.0',
      taskId: 'gateway.connection-test',
      version: '1.0.0',
      title: 'Connection test',
      description: 'One tiny prompt through a user-selected profile. Used by the admin UI Connection Test.',
      inputSchema: {
        type: 'object',
        required: ['message'],
        properties: { message: { type: 'string', maxLength: 200 } },
        additionalProperties: false
      },
      outputMode: 'text',
      outputSchema: undefined,
      allowedTools: [],
      routing: { mode: 'user_selected', profiles: [], requiredCapabilities: [], allowFallback: false, availabilityAware: false },
      promptTemplate: '{{input.message}}',
      timeoutMs: 90_000,
      maxSteps: 2,
      maxToolCalls: 0,
      retry: { maxAttempts: 1, backoffMs: 1000, retryOn: [] },
      idempotency: { mode: 'none', ttlMs: 60_000 },
      approval: { mode: 'never', timeoutMs: 60_000 },
      dataRetention: { storeInput: true, storeOutput: true, retentionDays: 7 },
      repairAttempts: 0,
      environments: ['dev', 'test', 'prod'],
      tests: [{ name: 'mock replies', input: { message: 'ping' }, expect: 'completes' }]
    },
    {
      protocolVersion: 'fluxgate/1.0',
      taskId: 'chat.basic',
      version: '1.0.0',
      title: 'Basic chat',
      description: 'General streaming chat. Routing prefers subscription runtimes, falls back to API providers, then mock.',
      inputSchema: {
        type: 'object',
        required: ['message'],
        properties: { message: { type: 'string', minLength: 1, maxLength: 32000 } },
        additionalProperties: false
      },
      outputMode: 'stream_text',
      outputSchema: undefined,
      allowedTools: [],
      routing: routingDefault,
      systemPrompt: 'You are a helpful assistant behind the FluxGate personal gateway. Be concise.',
      promptTemplate: '{{input.message}}',
      timeoutMs: 180_000,
      maxSteps: 4,
      maxToolCalls: 0,
      retry: { maxAttempts: 1, backoffMs: 1000, retryOn: ['provider.unavailable', 'provider.timeout'] },
      idempotency: { mode: 'dedupe', ttlMs: 600_000 },
      approval: { mode: 'never', timeoutMs: 300_000 },
      dataRetention: { storeInput: true, storeOutput: true, retentionDays: 30 },
      repairAttempts: 0,
      environments: ['dev', 'test', 'prod'],
      tests: [{ name: 'echoes on mock', input: { message: 'hello' }, expect: 'completes' }]
    },
    {
      protocolVersion: 'fluxgate/1.0',
      taskId: 'demo.summarize',
      version: '1.0.0',
      title: 'Structured summary',
      description: 'Summarizes text into a validated JSON object (title, bullets, sentiment).',
      inputSchema: {
        type: 'object',
        required: ['text'],
        properties: { text: { type: 'string', minLength: 1 } },
        additionalProperties: false
      },
      outputMode: 'json',
      outputSchema: {
        type: 'object',
        required: ['title', 'bullets'],
        properties: {
          title: { type: 'string' },
          bullets: { type: 'array', items: { type: 'string' }, maxItems: 8 },
          sentiment: { type: 'string', enum: ['positive', 'neutral', 'negative'] }
        },
        additionalProperties: false
      },
      allowedTools: [],
      routing: routingDefault,
      systemPrompt: 'Summarize the user’s text faithfully.',
      promptTemplate: 'Summarize this text:\n\n{{input.text}}',
      timeoutMs: 180_000,
      maxSteps: 3,
      maxToolCalls: 0,
      retry: { maxAttempts: 1, backoffMs: 1000, retryOn: ['provider.unavailable', 'provider.timeout'] },
      idempotency: { mode: 'dedupe', ttlMs: 600_000 },
      approval: { mode: 'never', timeoutMs: 300_000 },
      dataRetention: { storeInput: true, storeOutput: true, retentionDays: 30 },
      repairAttempts: 1,
      environments: ['dev', 'test', 'prod'],
      tests: [{ name: 'valid json on mock', input: { text: 'MOCK:JSON:{"title":"t","bullets":["a"]}' }, expect: 'matches_schema' }]
    },
    {
      protocolVersion: 'fluxgate/1.0',
      taskId: 'demo.tools',
      version: '1.0.0',
      title: 'Tool loop demo',
      description: 'Demonstrates the tool pipeline: get_time (safe) and write_note (side effect, needs approval).',
      inputSchema: {
        type: 'object',
        required: ['message'],
        properties: { message: { type: 'string' } },
        additionalProperties: false
      },
      outputMode: 'text',
      allowedTools: ['get_time', 'write_note', 'get_local_time'],
      routing: { ...routingDefault, requiredCapabilities: ['tools'], profiles: ['anthropic-default', 'openai-default', 'mock-default'] },
      systemPrompt: 'Use the available tools when the user asks about time or notes.',
      promptTemplate: '{{input.message}}',
      timeoutMs: 180_000,
      maxSteps: 6,
      maxToolCalls: 6,
      retry: { maxAttempts: 1, backoffMs: 1000, retryOn: [] },
      idempotency: { mode: 'dedupe', ttlMs: 600_000 },
      approval: { mode: 'tools_with_side_effects', timeoutMs: 300_000 },
      dataRetention: { storeInput: true, storeOutput: true, retentionDays: 30 },
      repairAttempts: 0,
      environments: ['dev', 'test'],
      tests: [{ name: 'tool call on mock', input: { message: 'MOCK:TOOL:get_time:{}' }, expect: 'completes' }]
    }
  ];
  for (const t of tasks) {
    if (!gw.stores.tasks.get(t.taskId, t.version)) gw.stores.tasks.upsert(t);
  }

  // console app: used by the admin Task Test Console (all envs).
  // exists(), not get(): an app the admin disabled must stay disabled and keep its edits.
  if (!gw.stores.apps.exists('fluxgate-console')) {
    gw.stores.apps.upsert({
      protocolVersion: 'fluxgate/1.0',
      appId: 'fluxgate-console',
      name: 'FluxGate Admin Console',
      version: '1.0.0',
      origins: [],
      allowedProfiles: [],
      allowedTasks: [],
      registeredTools: [],
      allowedTools: [],
      scopes: ['notes:write', 'approvals:resolve'],
      quotas: { maxConcurrentRuns: 2, maxRequestsPerMinute: 120 },
      features: {},
      pairing: { allowDevicePairing: false, deviceCredentialTtlDays: 90 },
      environments: ['dev', 'test', 'prod'],
      audience: undefined,
      description: 'Internal app identity for admin test runs',
      contact: undefined
    } as AppManifest);
  }

  let demoCredentialToken: string | undefined;
  if (cfg.env === 'dev') {
    if (!gw.stores.apps.exists('demo-app')) {
      gw.stores.apps.upsert({
        protocolVersion: 'fluxgate/1.0',
        appId: 'demo-app',
        name: 'Demo App',
        version: '1.0.0',
        description: 'Sample A app used by examples/',
        origins: ['http://localhost:5173', 'http://127.0.0.1:5173'],
        allowedProfiles: [],
        allowedTasks: ['chat.basic', 'demo.summarize', 'demo.tools'],
        registeredTools: [
          {
            name: 'get_local_time',
            version: '1.0.0',
            description: 'Returns the local time on the calling device (executed by the app client).',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            outputSchema: { type: 'object', required: ['iso'], properties: { iso: { type: 'string' } } },
            execution: { location: 'app_client' },
            sideEffects: false,
            requiredScopes: [],
            requiresApproval: false,
            idempotent: true,
            timeoutMs: 15_000,
            retry: { maxAttempts: 1, backoffMs: 500 },
            parallelizable: true,
            audit: { logInput: true, logOutput: false }
          }
        ],
        allowedTools: [],
        scopes: ['notes:write'],
        quotas: { maxConcurrentRuns: 2, maxRunsPerDay: 500, maxRequestsPerMinute: 60 },
        features: {},
        pairing: { allowDevicePairing: true, deviceCredentialTtlDays: 90 },
        environments: ['dev'],
        audience: undefined,
        contact: undefined
      } as AppManifest);
      const issued = gw.auth.issueCredential('demo-app', { name: 'dev credential' });
      demoCredentialToken = issued.token;
      mkdirSync(cfg.dataDir, { recursive: true });
      writeFileSync(
        join(cfg.dataDir, 'demo-credential.txt'),
        `# Dev-only demo credential for examples/. Do not use outside dev.\n${issued.token}\n`,
        'utf8'
      );
    }
  }

  return { demoCredentialToken };
}
