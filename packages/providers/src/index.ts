import type { ProviderAdapter } from '@fluxgate/protocol';
import { MockProvider } from './mock.js';
import { OpenAIProvider } from './openai.js';
import { AnthropicProvider } from './anthropic.js';
import { ClaudeCodeProvider } from './claudeCode.js';
import { CodexProvider } from './codex.js';

export { MockProvider } from './mock.js';
export { OpenAIProvider } from './openai.js';
export { AnthropicProvider } from './anthropic.js';
export { ClaudeCodeProvider } from './claudeCode.js';
export { CodexProvider } from './codex.js';
export * from './cliUtil.js';

export interface BuiltinAdapterConfig {
  claudeCode: { enabled: boolean; cliPath?: string; workspaceDir?: string };
  codex: { enabled: boolean; cliPath?: string; workspaceDir?: string };
  getEnv?: (name: string) => string | undefined;
}

/** Registers every built-in adapter; enable/disable is handled per adapter flag + profile. */
export function createBuiltinAdapters(cfg: BuiltinAdapterConfig): ProviderAdapter[] {
  return [
    new MockProvider(),
    new OpenAIProvider(cfg.getEnv),
    new AnthropicProvider(cfg.getEnv),
    new ClaudeCodeProvider(cfg.claudeCode),
    new CodexProvider(cfg.codex)
  ];
}
