import { FluxGateError, type ApprovalRecord } from '@fluxgate/protocol';
import { Stores } from './stores.js';
import { RunEventBus } from './eventBus.js';
import { newId, nowIso } from './ids.js';

export type ApprovalDecision = 'approved' | 'denied' | 'timeout';

/**
 * Human-approval flow. `request()` blocks the run (as a promise) until the
 * approval is resolved via UI/API or times out. Pending approvals survive in
 * the DB for audit; in-flight waiters do not survive a restart — crash
 * recovery fails the owning run instead.
 */
export class ApprovalManager {
  private waiters = new Map<string, { resolve: (d: ApprovalDecision) => void; reject: (e: unknown) => void; timer: NodeJS.Timeout }>();

  constructor(private stores: Stores, private bus: RunEventBus) {}

  async request(opts: {
    runId: string;
    appId: string;
    kind: 'tool_call' | 'run_start';
    reason: string;
    subject: Record<string, unknown>;
    timeoutMs: number;
    /** The owning run's signal: cancellation or the run deadline ends the wait at once. */
    signal?: AbortSignal;
  }): Promise<ApprovalDecision> {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new FluxGateError('run.cancelled', 'run aborted');
    const approvalId = newId('apr');
    const record: ApprovalRecord = {
      approvalId,
      runId: opts.runId,
      appId: opts.appId,
      kind: opts.kind,
      reason: opts.reason,
      subject: opts.subject,
      status: 'pending',
      createdAt: nowIso(),
      expiresAt: new Date(Date.now() + opts.timeoutMs).toISOString()
    };
    this.stores.approvals.insert(record);
    // Register the waiter BEFORE emitting: a subscriber may resolve the
    // approval synchronously from the approval.required event.
    const promise = new Promise<ApprovalDecision>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finish(approvalId, 'timeout', 'system:timeout');
      }, opts.timeoutMs);
      timer.unref?.();
      this.waiters.set(approvalId, { resolve, reject, timer });
    });
    if (opts.signal) {
      const signal = opts.signal;
      const onAbort = () => {
        // close the record so it no longer shows as pending, and end the run's wait with the run's own reason
        this.finish(approvalId, 'timeout', 'system:run-ended', 'run ended before a decision', signal.reason ?? new FluxGateError('run.cancelled', 'run aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void promise.then(
        () => signal.removeEventListener('abort', onAbort),
        () => signal.removeEventListener('abort', onAbort)
      );
    }
    this.bus.emit(opts.runId, 'approval.required', {
      approvalId,
      reason: opts.reason,
      subject: opts.subject,
      expiresAt: record.expiresAt
    });
    return promise;
  }

  resolve(approvalId: string, decision: 'approved' | 'denied', resolvedBy: string, note?: string): ApprovalRecord {
    const record = this.stores.approvals.get(approvalId);
    if (!record) throw new FluxGateError('request.invalid', `approval not found: ${approvalId}`);
    if (record.status !== 'pending') {
      throw new FluxGateError('request.invalid', `approval already ${record.status}`);
    }
    return this.finish(approvalId, decision, resolvedBy, note)!;
  }

  private finish(
    approvalId: string,
    decision: ApprovalDecision,
    resolvedBy: string,
    note?: string,
    abortError?: unknown
  ): ApprovalRecord | null {
    const record = this.stores.approvals.get(approvalId);
    if (!record || record.status !== 'pending') return record;
    const updated: ApprovalRecord = {
      ...record,
      status: decision,
      resolvedAt: nowIso(),
      resolvedBy,
      note
    };
    this.stores.approvals.update(updated);
    this.stores.audit.append(resolvedBy, `approval.${decision}`, approvalId, { runId: record.runId });
    try {
      this.bus.emit(record.runId, 'approval.resolved', { approvalId, decision, resolvedBy });
    } catch {
      /* run may already be gone */
    }
    const waiter = this.waiters.get(approvalId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(approvalId);
      if (abortError !== undefined) waiter.reject(abortError);
      else waiter.resolve(decision);
    }
    return updated;
  }

  /**
   * After a restart no run is waiting on a pending approval any more (waiters live in memory). Close them so the
   * queue doesn't show requests that nobody can act on. Returns how many were closed.
   */
  closeOrphans(): number {
    const pending = this.stores.approvals.list('pending');
    for (const record of pending) {
      this.stores.approvals.update({ ...record, status: 'timeout', resolvedAt: nowIso(), resolvedBy: 'system:recovery', note: 'gateway restarted' });
      this.stores.audit.append('system:recovery', 'approval.timeout', record.approvalId, { runId: record.runId });
    }
    return pending.length;
  }

  listPending(): ApprovalRecord[] {
    return this.stores.approvals.list('pending');
  }
}
