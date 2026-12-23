import { describe, expect, it } from 'vitest';
import type { Usage } from '@fluxgate/protocol';
import { addUsage } from '../src/runEngine.js';

const fresh = (): Usage => ({ inputTokens: 0, outputTokens: 0, providerReported: true });

describe('run usage totals', () => {
  it('sums tokens, cached tokens and cost across rounds', () => {
    const total = fresh();
    addUsage(total, { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60, costUsd: 0.01, providerReported: true });
    addUsage(total, { inputTokens: 50, outputTokens: 5, cachedInputTokens: 40, costUsd: 0.002, providerReported: true });
    expect(total.inputTokens).toBe(150);
    expect(total.outputTokens).toBe(25);
    expect(total.cachedInputTokens).toBe(100);
    expect(total.costUsd).toBeCloseTo(0.012);
    expect(total.providerReported).toBe(true);
  });

  it('marks the total as an estimate when any round was estimated', () => {
    const total = fresh();
    addUsage(total, { inputTokens: 10, outputTokens: 1, providerReported: true });
    addUsage(total, { inputTokens: 10, outputTokens: 1, providerReported: false });
    expect(total.providerReported).toBe(false);
    expect(total.inputTokens).toBe(20);
  });

  it('marks the total as an estimate when a round reported no usage at all', () => {
    const total = fresh();
    addUsage(total, { inputTokens: 10, outputTokens: 1, providerReported: true });
    addUsage(total, undefined);
    expect(total.providerReported).toBe(false);
    expect(total.inputTokens).toBe(10);
  });

  it('leaves cached tokens and cost unset when no round reported them', () => {
    const total = fresh();
    addUsage(total, { inputTokens: 10, outputTokens: 1, providerReported: true });
    expect(total.cachedInputTokens).toBeUndefined();
    expect(total.costUsd).toBeUndefined();
  });
});
