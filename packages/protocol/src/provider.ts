import type { CapabilitySet } from './capability.js';
import type { ToolDefinition, ToolCall, ToolResult } from './tool.js';
import type { Usage, RateLimitInfo } from './usage.js';
import type { ConnectionProfile } from './connection.js';

/**
 * Provider Adapter Interface (protocol §5 / spec 五).
 * The gateway core depends only on this interface. Adapters normalize
 * provider-native streams into ProviderEvents; raw provider payloads never
 * reach apps.
 */
export interface ProviderInfo {
  providerId: string;
  name: string;
  vendor: string;
  integration: 'official_api' | 'official_cli' | 'official_sdk' | 'mock';
  /** Honest description of how the integration works + any caveats. */
  notes?: string;
}

export interface AvailabilityStatus {
  available: boolean;
  installed?: boolean;
  version?: string;
  loggedIn?: boolean | 'unknown';
  enabled: boolean;
  detail?: string;
  checkedAt: string;
}

export interface ModelInfo {
  id: string;
  label?: string;
}

/** Normalized message for providers that take transcripts. */
export interface ProviderMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ProviderRunSpec {
  runId: string;
  profile: ConnectionProfile;
  model?: string;
  system?: string;
  messages: ProviderMessage[];
  tools: ToolDefinition[];
  /** JSON Schema when structured output requested. */
  outputSchema?: Record<string, unknown>;
  stream: boolean;
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs: number;
  /** Provider-native session id to resume, if any. */
  providerSessionId?: string;
  /**
   * Accumulated tool-loop rounds, oldest first. Each round is the assistant
   * text (if any) plus the tool calls it issued and their results. Adapters
   * map these to their native transcript format.
   */
  toolRounds?: ToolRound[];
}

export interface ToolRound {
  assistantText?: string;
  exchanges: Array<{ call: ToolCall; result: ToolResult }>;
}

export type ProviderEvent =
  | { type: 'session'; providerSessionId: string }
  | { type: 'model'; model: string }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; usage: Usage }
  | { type: 'rate_limit'; rateLimit: RateLimitInfo }
  | { type: 'done'; finalText?: string; stopReason: 'end' | 'tool_calls' | 'max_tokens' | 'error' }
  | { type: 'error'; code: string; message: string; retryable: boolean };

export interface ProviderRunContext {
  signal: AbortSignal;
  env: 'dev' | 'test' | 'prod';
  log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
}

export interface ProviderAdapter {
  readonly info: ProviderInfo;
  capabilities(profile: ConnectionProfile): CapabilitySet;
  checkAvailability(profile: ConnectionProfile): Promise<AvailabilityStatus>;
  listModels?(profile: ConnectionProfile): Promise<ModelInfo[]>;
  /**
   * Execute one provider turn. For tool loops the run engine calls execute
   * again with toolResults until the provider stops requesting tools or the
   * run budget is exhausted. Cancellation flows through ctx.signal.
   */
  execute(spec: ProviderRunSpec, ctx: ProviderRunContext): AsyncIterable<ProviderEvent>;
}
