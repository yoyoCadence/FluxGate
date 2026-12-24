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

/** Largest page read from the store at once; replay keeps paging until it reaches the high-water mark. */
export const REPLAY_PAGE = 1000;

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
    // Page through the whole backlog, not just the first page: a long run can hold far more than one page,
    // and stopping early would skip straight to the next live seq. The store is synchronous, so no live event
    // can interleave with this loop.
    for (;;) {
      const page = this.stores.events.list(runId, maxReplayed, REPLAY_PAGE);
      for (const e of page) {
        maxReplayed = Math.max(maxReplayed, e.seq);
        safeCall(listener, e);
      }
      if (page.length < REPLAY_PAGE) break;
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

  replay(runId: string, afterSeq = 0, limit = REPLAY_PAGE): RunEvent[] {
    return this.stores.events.list(runId, afterSeq, Math.min(limit, REPLAY_PAGE));
  }
}

function safeCall(l: RunEventListener, e: RunEvent): void {
  try {
    l(e);
  } catch {
    /* subscriber errors must not break the run */
  }
}
