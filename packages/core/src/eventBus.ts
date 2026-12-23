import {
  EventPayloads,
  PROTOCOL_VERSION,
  RunEventSchema,
  type RunEvent,
  type RunEventType
} from '@fluxgate/protocol';
import { Stores } from './stores.js';
import { newId, nowIso } from './ids.js';

export type RunEventListener = (event: RunEvent) => void;

/**
 * Persists every event (append-only) before fan-out, so a subscriber that
 * reconnects can replay from `afterSeq` without gaps: replay-from-store then
 * live events are guaranteed to be contiguous because seq allocation and the
 * insert happen before listeners fire.
 */
export class RunEventBus {
  private runListeners = new Map<string, Set<RunEventListener>>();
  private globalListeners = new Set<RunEventListener>();

  constructor(private stores: Stores) {}

  emit(
    runId: string,
    type: RunEventType,
    payload: Record<string, unknown>,
    trace: { correlationId?: string; sessionId?: string; appId?: string } = {}
  ): RunEvent {
    // Validate the typed payload before a seq is taken. The stored payload stays exactly as emitted (zod would
    // strip unknown keys), so this only rejects payloads that break the documented shape.
    const check = EventPayloads[type].safeParse(payload);
    if (!check.success) {
      throw new Error(`invalid ${type} payload: ${check.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
    }
    const event = this.stores.events.appendNext(runId, (seq) =>
      RunEventSchema.parse({
        protocolVersion: PROTOCOL_VERSION,
        eventId: newId('evt'),
        runId,
        seq,
        ts: nowIso(),
        type,
        payload,
        trace
      })
    );
    for (const l of this.runListeners.get(runId) ?? []) safeCall(l, event);
    for (const l of this.globalListeners) safeCall(l, event);
    return event;
  }

  subscribe(runId: string, listener: RunEventListener, afterSeq = 0): () => void {
    // Replay the backlog first; live events with seq <= replayed max are
    // filtered so the listener sees each seq exactly once, in order.
    let maxReplayed = afterSeq;
    const gated: RunEventListener = (e) => {
      if (e.seq <= maxReplayed) return;
      maxReplayed = e.seq;
      listener(e);
    };
    let set = this.runListeners.get(runId);
    if (!set) {
      set = new Set();
      this.runListeners.set(runId, set);
    }
    set.add(gated);
    for (const e of this.stores.events.list(runId, afterSeq)) {
      maxReplayed = Math.max(maxReplayed, e.seq);
      safeCall(listener, e);
    }
    return () => {
      set!.delete(gated);
      if (set!.size === 0) this.runListeners.delete(runId);
    };
  }

  subscribeAll(listener: RunEventListener): () => void {
    this.globalListeners.add(listener);
    return () => this.globalListeners.delete(listener);
  }

  replay(runId: string, afterSeq = 0, limit = 1000): RunEvent[] {
    return this.stores.events.list(runId, afterSeq, limit);
  }
}

function safeCall(l: RunEventListener, e: RunEvent): void {
  try {
    l(e);
  } catch {
    /* subscriber errors must not break the run */
  }
}
