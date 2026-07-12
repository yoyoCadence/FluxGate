import { z } from 'zod';

/**
 * Provider Capability Negotiation (protocol §8).
 * `true`  — natively supported by the provider adapter.
 * `'emulated'` — the gateway provides the behaviour on top of the provider
 *                (e.g. structured output via instruct + validate + repair).
 * `false` — not available on this connection; tasks requiring it are rejected
 *           at routing time instead of silently degrading.
 */
export const CapabilityValueSchema = z.union([z.boolean(), z.literal('emulated')]);
export type CapabilityValue = z.infer<typeof CapabilityValueSchema>;

export const CAPABILITY_KEYS = [
  'text',
  'streaming',
  'structuredOutput',
  'tools',
  'files',
  'codingAgent',
  'sessionResume',
  'approval',
  'cancellation',
  'usage',
  'multimodalInput'
] as const;
export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

export const CapabilitySetSchema = z.object(
  Object.fromEntries(CAPABILITY_KEYS.map((k) => [k, CapabilityValueSchema])) as Record<
    CapabilityKey,
    typeof CapabilityValueSchema
  >
);
export type CapabilitySet = Record<CapabilityKey, CapabilityValue>;

export function capabilitySatisfied(caps: CapabilitySet, required: CapabilityKey[]): boolean {
  return required.every((k) => caps[k] === true || caps[k] === 'emulated');
}

export function emptyCapabilities(overrides: Partial<CapabilitySet> = {}): CapabilitySet {
  const base = Object.fromEntries(CAPABILITY_KEYS.map((k) => [k, false])) as CapabilitySet;
  return { ...base, ...overrides };
}
