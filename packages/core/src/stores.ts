import {
  AppManifestSchema,
  ConnectionProfileSchema,
  CredentialSpecSchema,
  RunEventSchema,
  RunRecordSchema,
  SessionRecordSchema,
  ApprovalRecordSchema,
  TaskContractSchema,
  FluxGateError,
  taskContractProblems,
  ToolDefinitionSchema,
  type AppManifest,
  type ApprovalRecord,
  type ConnectionProfile,
  type CredentialSpec,
  type RunEvent,
  type RunRecord,
  type SessionRecord,
  type TaskContract,
  type ToolDefinition
} from '@fluxgate/protocol';
import type { Db } from './db.js';
import { nowIso } from './ids.js';
import { redactValue } from './redact.js';

const J = (v: unknown) => JSON.stringify(v);

export class Stores {
  constructor(private db: Db) {}

  /* ── apps ─────────────────────────────────────────────────────────── */
  readonly apps = {
    upsert: (manifest: AppManifest): AppManifest => {
      const parsed = AppManifestSchema.parse(manifest);
      const now = nowIso();
      this.db.sql
        .prepare(
          `INSERT INTO apps (app_id, manifest, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)
           ON CONFLICT(app_id) DO UPDATE SET manifest = excluded.manifest, updated_at = excluded.updated_at`
        )
        .run(parsed.appId, J(parsed), now, now);
      return parsed;
    },
    /** Whether the app has a row at all, active or disabled (get() returns active apps only). */
    exists: (appId: string): boolean =>
      this.db.sql.prepare('SELECT 1 FROM apps WHERE app_id = ?').get(appId) !== undefined,
    get: (appId: string): AppManifest | null => {
      const row = this.db.sql.prepare('SELECT manifest, status FROM apps WHERE app_id = ?').get(appId) as
        | { manifest: string; status: string }
        | undefined;
      if (!row || row.status !== 'active') return null;
      return AppManifestSchema.parse(JSON.parse(row.manifest));
    },
    list: (): Array<AppManifest & { status: string }> => {
      const rows = this.db.sql.prepare('SELECT manifest, status FROM apps ORDER BY app_id').all() as Array<{
        manifest: string;
        status: string;
      }>;
      return rows.map((r) => ({ ...AppManifestSchema.parse(JSON.parse(r.manifest)), status: r.status }));
    },
    setStatus: (appId: string, status: 'active' | 'disabled'): void => {
      this.db.sql.prepare('UPDATE apps SET status = ?, updated_at = ? WHERE app_id = ?').run(status, nowIso(), appId);
    }
  };

  /* ── credentials ──────────────────────────────────────────────────── */
  readonly credentials = {
    insert: (spec: CredentialSpec, secretHash: string): void => {
      const parsed = CredentialSpecSchema.parse(spec);
      this.db.sql
        .prepare(
          'INSERT INTO credentials (credential_id, app_id, secret_hash, spec, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(parsed.credentialId, parsed.appId, secretHash, J(parsed), parsed.status, nowIso(), parsed.expiresAt ?? null);
    },
    get: (credentialId: string): { spec: CredentialSpec; secretHash: string; status: string; lastUsedAt: string | null } | null => {
      const row = this.db.sql
        .prepare('SELECT spec, secret_hash, status, last_used_at FROM credentials WHERE credential_id = ?')
        .get(credentialId) as { spec: string; secret_hash: string; status: string; last_used_at: string | null } | undefined;
      if (!row) return null;
      return {
        spec: CredentialSpecSchema.parse(JSON.parse(row.spec)),
        secretHash: row.secret_hash,
        status: row.status,
        lastUsedAt: row.last_used_at
      };
    },
    listByApp: (appId?: string): Array<CredentialSpec & { lastUsedAt?: string }> => {
      const rows = (
        appId
          ? this.db.sql.prepare('SELECT spec, status, last_used_at FROM credentials WHERE app_id = ? ORDER BY created_at DESC').all(appId)
          : this.db.sql.prepare('SELECT spec, status, last_used_at FROM credentials ORDER BY created_at DESC').all()
      ) as Array<{ spec: string; status: string; last_used_at: string | null }>;
      return rows.map((r) => ({
        ...CredentialSpecSchema.parse(JSON.parse(r.spec)),
        status: r.status as CredentialSpec['status'],
        lastUsedAt: r.last_used_at ?? undefined
      }));
    },
    setStatus: (credentialId: string, status: 'active' | 'disabled' | 'revoked'): boolean => {
      const cur = this.credentials.get(credentialId);
      if (!cur) return false;
      const spec = { ...cur.spec, status };
      this.db.sql
        .prepare('UPDATE credentials SET status = ?, spec = ? WHERE credential_id = ?')
        .run(status, J(spec), credentialId);
      return true;
    },
    touch: (credentialId: string): void => {
      this.db.sql.prepare('UPDATE credentials SET last_used_at = ? WHERE credential_id = ?').run(nowIso(), credentialId);
    }
  };

  /* ── pairings ─────────────────────────────────────────────────────── */
  readonly pairings = {
    create: (code: string, appId: string, spec: Partial<CredentialSpec>, ttlMs: number): void => {
      this.db.sql
        .prepare('INSERT INTO pairings (code, app_id, spec, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(code, appId, J(spec), nowIso(), new Date(Date.now() + ttlMs).toISOString());
    },
    consume: (code: string): { appId: string; spec: Partial<CredentialSpec> } | null => {
      const row = this.db.sql
        .prepare('SELECT app_id, spec, expires_at, used_at FROM pairings WHERE code = ?')
        .get(code) as { app_id: string; spec: string; expires_at: string; used_at: string | null } | undefined;
      if (!row || row.used_at || row.expires_at < nowIso()) return null;
      this.db.sql.prepare('UPDATE pairings SET used_at = ? WHERE code = ?').run(nowIso(), code);
      return { appId: row.app_id, spec: JSON.parse(row.spec) };
    },
    list: (): Array<{ code: string; appId: string; expiresAt: string; usedAt: string | null }> => {
      const rows = this.db.sql.prepare('SELECT code, app_id, expires_at, used_at FROM pairings ORDER BY created_at DESC LIMIT 50').all() as Array<{
        code: string; app_id: string; expires_at: string; used_at: string | null;
      }>;
      return rows.map((r) => ({ code: r.code, appId: r.app_id, expiresAt: r.expires_at, usedAt: r.used_at }));
    }
  };

  /* ── profiles ─────────────────────────────────────────────────────── */
  readonly profiles = {
    upsert: (profile: ConnectionProfile): ConnectionProfile => {
      const parsed = ConnectionProfileSchema.parse(profile);
      this.db.sql
        .prepare(
          `INSERT INTO profiles (profile_id, data, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(profile_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
        )
        .run(parsed.profileId, J(parsed), nowIso());
      return parsed;
    },
    get: (profileId: string): ConnectionProfile | null => {
      const row = this.db.sql.prepare('SELECT data FROM profiles WHERE profile_id = ?').get(profileId) as
        | { data: string }
        | undefined;
      return row ? ConnectionProfileSchema.parse(JSON.parse(row.data)) : null;
    },
    list: (): ConnectionProfile[] => {
      const rows = this.db.sql.prepare('SELECT data FROM profiles ORDER BY profile_id').all() as Array<{ data: string }>;
      return rows.map((r) => ConnectionProfileSchema.parse(JSON.parse(r.data)));
    },
    delete: (profileId: string): void => {
      this.db.sql.prepare('DELETE FROM profiles WHERE profile_id = ?').run(profileId);
    }
  };

  /* ── tasks ────────────────────────────────────────────────────────── */
  readonly tasks = {
    upsert: (task: TaskContract): TaskContract => {
      const parsed = TaskContractSchema.parse(task);
      const problems = taskContractProblems(parsed);
      if (problems.length) throw new FluxGateError('request.invalid', `invalid task contract ${parsed.taskId}@${parsed.version}: ${problems.join('; ')}`);
      this.db.sql
        .prepare(
          `INSERT INTO tasks (task_id, version, data, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(task_id, version) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
        )
        .run(parsed.taskId, parsed.version, J(parsed), nowIso());
      return parsed;
    },
    get: (taskId: string, version?: string): TaskContract | null => {
      if (version) {
        const row = this.db.sql.prepare('SELECT data FROM tasks WHERE task_id = ? AND version = ?').get(taskId, version) as
          | { data: string }
          | undefined;
        return row ? TaskContractSchema.parse(JSON.parse(row.data)) : null;
      }
      const rows = this.db.sql.prepare('SELECT data, version FROM tasks WHERE task_id = ?').all(taskId) as Array<{
        data: string;
        version: string;
      }>;
      if (rows.length === 0) return null;
      rows.sort((a, b) => compareSemver(b.version, a.version));
      return TaskContractSchema.parse(JSON.parse(rows[0]!.data));
    },
    versions: (taskId: string): string[] => {
      const rows = this.db.sql.prepare('SELECT version FROM tasks WHERE task_id = ?').all(taskId) as Array<{ version: string }>;
      return rows.map((r) => r.version).sort(compareSemver).reverse();
    },
    list: (): TaskContract[] => {
      const rows = this.db.sql.prepare('SELECT data FROM tasks ORDER BY task_id, version').all() as Array<{ data: string }>;
      return rows.map((r) => TaskContractSchema.parse(JSON.parse(r.data)));
    },
    delete: (taskId: string, version: string): void => {
      this.db.sql.prepare('DELETE FROM tasks WHERE task_id = ? AND version = ?').run(taskId, version);
    }
  };

  /* ── tools (gateway-managed catalogue) ────────────────────────────── */
  readonly tools = {
    upsert: (def: ToolDefinition): ToolDefinition => {
      const parsed = ToolDefinitionSchema.parse(def);
      this.db.sql
        .prepare(
          `INSERT INTO tools (name, version, data, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(name, version) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
        )
        .run(parsed.name, parsed.version, J(parsed), nowIso());
      return parsed;
    },
    get: (name: string): ToolDefinition | null => {
      const rows = this.db.sql.prepare('SELECT data, version FROM tools WHERE name = ?').all(name) as Array<{
        data: string;
        version: string;
      }>;
      if (rows.length === 0) return null;
      rows.sort((a, b) => compareSemver(b.version, a.version));
      return ToolDefinitionSchema.parse(JSON.parse(rows[0]!.data));
    },
    list: (): ToolDefinition[] => {
      const rows = this.db.sql.prepare('SELECT data FROM tools ORDER BY name, version').all() as Array<{ data: string }>;
      return rows.map((r) => ToolDefinitionSchema.parse(JSON.parse(r.data)));
    },
    delete: (name: string, version: string): void => {
      this.db.sql.prepare('DELETE FROM tools WHERE name = ? AND version = ?').run(name, version);
    }
  };

  /* ── runs ─────────────────────────────────────────────────────────── */
  readonly runs = {
    insert: (run: RunRecord): void => {
      this.db.sql
        .prepare('INSERT INTO runs (run_id, app_id, status, data, last_seq, created_at) VALUES (?, ?, ?, ?, 0, ?)')
        .run(run.runId, run.appId, run.status, J(run), run.createdAt);
    },
    update: (run: RunRecord): void => {
      this.db.sql.prepare('UPDATE runs SET status = ?, data = ? WHERE run_id = ?').run(run.status, J(run), run.runId);
    },
    get: (runId: string): RunRecord | null => {
      const row = this.db.sql.prepare('SELECT data, last_seq FROM runs WHERE run_id = ?').get(runId) as
        | { data: string; last_seq: number }
        | undefined;
      if (!row) return null;
      const rec = RunRecordSchema.parse(JSON.parse(row.data));
      rec.lastSeq = row.last_seq;
      return rec;
    },
    list: (opts: { appId?: string; status?: string; limit?: number } = {}): RunRecord[] => {
      const limit = Math.min(opts.limit ?? 50, 500);
      let sql = 'SELECT data, last_seq FROM runs';
      const where: string[] = [];
      const params: unknown[] = [];
      if (opts.appId) { where.push('app_id = ?'); params.push(opts.appId); }
      if (opts.status) { where.push('status = ?'); params.push(opts.status); }
      if (where.length) sql += ' WHERE ' + where.join(' AND ');
      sql += ' ORDER BY created_at DESC LIMIT ?';
      params.push(limit);
      const rows = this.db.sql.prepare(sql).all(...(params as [])) as Array<{ data: string; last_seq: number }>;
      return rows.map((r) => {
        const rec = RunRecordSchema.parse(JSON.parse(r.data));
        rec.lastSeq = r.last_seq;
        return rec;
      });
    },
    listNonTerminal: (): RunRecord[] => {
      const rows = this.db.sql
        .prepare("SELECT data FROM runs WHERE status NOT IN ('completed','failed','cancelled')")
        .all() as Array<{ data: string }>;
      return rows.map((r) => RunRecordSchema.parse(JSON.parse(r.data)));
    },
    countActiveByApp: (appId: string): number => {
      const row = this.db.sql
        .prepare("SELECT COUNT(*) AS n FROM runs WHERE app_id = ? AND status IN ('accepted','queued','running','awaiting_tool','awaiting_approval')")
        .get(appId) as { n: number };
      return row.n;
    },
    /** Atomic per-run sequence allocation. */
    nextSeq: (runId: string): number => {
      const row = this.db.sql
        .prepare('UPDATE runs SET last_seq = last_seq + 1 WHERE run_id = ? RETURNING last_seq')
        .get(runId) as { last_seq: number } | undefined;
      if (!row) throw new Error(`run not found: ${runId}`);
      return row.last_seq;
    }
  };

  /* ── run events (append-only) ─────────────────────────────────────── */
  readonly events = {
    append: (event: RunEvent): void => {
      const parsed = RunEventSchema.parse(event);
      this.db.sql
        .prepare('INSERT INTO run_events (run_id, seq, type, event, ts) VALUES (?, ?, ?, ?, ?)')
        .run(parsed.runId, parsed.seq, parsed.type, J(parsed), parsed.ts);
    },
    /**
     * Allocates the next seq for a run and inserts the event built for it in ONE transaction: if building or
     * inserting fails, `runs.last_seq` rolls back too, so a failed emit never leaves a permanent gap.
     */
    appendNext: (runId: string, build: (seq: number) => RunEvent): RunEvent => {
      this.db.sql.exec('BEGIN');
      try {
        const event = build(this.runs.nextSeq(runId));
        this.events.append(event);
        this.db.sql.exec('COMMIT');
        return event;
      } catch (err) {
        this.db.sql.exec('ROLLBACK');
        throw err;
      }
    },
    list: (runId: string, afterSeq = 0, limit = 1000): RunEvent[] => {
      const rows = this.db.sql
        .prepare('SELECT event FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
        .all(runId, afterSeq, limit) as Array<{ event: string }>;
      return rows.map((r) => RunEventSchema.parse(JSON.parse(r.event)));
    }
  };

  /* ── idempotency ──────────────────────────────────────────────────── */
  readonly idempotency = {
    /** Returns existing runId when the key is already bound; null otherwise. */
    claim: (appId: string, key: string, taskId: string, inputHash: string, runId: string, ttlMs: number):
      | { existingRunId: string; conflict: boolean }
      | null => {
      const row = this.db.sql
        .prepare('SELECT run_id, input_hash, task_id, expires_at FROM idempotency WHERE app_id = ? AND key = ?')
        .get(appId, key) as { run_id: string; input_hash: string; task_id: string; expires_at: string } | undefined;
      if (row && row.expires_at > nowIso()) {
        return { existingRunId: row.run_id, conflict: row.input_hash !== inputHash || row.task_id !== taskId };
      }
      this.db.sql
        .prepare(
          `INSERT INTO idempotency (app_id, key, task_id, input_hash, run_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(app_id, key) DO UPDATE SET task_id=excluded.task_id, input_hash=excluded.input_hash, run_id=excluded.run_id, expires_at=excluded.expires_at`
        )
        .run(appId, key, taskId, inputHash, runId, new Date(Date.now() + ttlMs).toISOString());
      return null;
    }
  };

  /* ── sessions ─────────────────────────────────────────────────────── */
  readonly sessions = {
    upsert: (session: SessionRecord): void => {
      const parsed = SessionRecordSchema.parse(session);
      this.db.sql
        .prepare(
          `INSERT INTO sessions (session_id, app_id, data, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
        )
        .run(parsed.sessionId, parsed.appId, J(parsed), nowIso());
    },
    get: (sessionId: string): SessionRecord | null => {
      const row = this.db.sql.prepare('SELECT data FROM sessions WHERE session_id = ?').get(sessionId) as
        | { data: string }
        | undefined;
      return row ? SessionRecordSchema.parse(JSON.parse(row.data)) : null;
    },
    list: (appId?: string): SessionRecord[] => {
      const rows = (
        appId
          ? this.db.sql.prepare('SELECT data FROM sessions WHERE app_id = ? ORDER BY updated_at DESC LIMIT 100').all(appId)
          : this.db.sql.prepare('SELECT data FROM sessions ORDER BY updated_at DESC LIMIT 100').all()
      ) as Array<{ data: string }>;
      return rows.map((r) => SessionRecordSchema.parse(JSON.parse(r.data)));
    }
  };

  /* ── approvals ────────────────────────────────────────────────────── */
  readonly approvals = {
    insert: (a: ApprovalRecord): void => {
      this.db.sql
        .prepare('INSERT INTO approvals (approval_id, run_id, app_id, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(a.approvalId, a.runId, a.appId, a.status, J(a), a.createdAt);
    },
    update: (a: ApprovalRecord): void => {
      this.db.sql.prepare('UPDATE approvals SET status = ?, data = ? WHERE approval_id = ?').run(a.status, J(a), a.approvalId);
    },
    get: (approvalId: string): ApprovalRecord | null => {
      const row = this.db.sql.prepare('SELECT data FROM approvals WHERE approval_id = ?').get(approvalId) as
        | { data: string }
        | undefined;
      return row ? ApprovalRecordSchema.parse(JSON.parse(row.data)) : null;
    },
    list: (status?: string): ApprovalRecord[] => {
      const rows = (
        status
          ? this.db.sql.prepare('SELECT data FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT 200').all(status)
          : this.db.sql.prepare('SELECT data FROM approvals ORDER BY created_at DESC LIMIT 200').all()
      ) as Array<{ data: string }>;
      return rows.map((r) => ApprovalRecordSchema.parse(JSON.parse(r.data)));
    }
  };

  /* ── usage snapshots ──────────────────────────────────────────────── */
  readonly usage = {
    record: (appId: string, profileId: string, providerId: string, inputTokens: number, outputTokens: number, costUsd = 0): void => {
      const day = nowIso().slice(0, 10);
      this.db.sql
        .prepare(
          `INSERT INTO usage_snapshots (day, app_id, profile_id, provider_id, runs, input_tokens, output_tokens, cost_usd)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT(day, app_id, profile_id) DO UPDATE SET
             runs = runs + 1,
             input_tokens = input_tokens + excluded.input_tokens,
             output_tokens = output_tokens + excluded.output_tokens,
             cost_usd = cost_usd + excluded.cost_usd`
        )
        .run(day, appId, profileId, providerId, inputTokens, outputTokens, costUsd);
    },
    list: (days = 30): Array<Record<string, unknown>> => {
      return this.db.sql
        .prepare('SELECT * FROM usage_snapshots ORDER BY day DESC LIMIT ?')
        .all(days * 20) as Array<Record<string, unknown>>;
    },
    runsToday: (appId: string): number => {
      const day = nowIso().slice(0, 10);
      const row = this.db.sql
        .prepare('SELECT COALESCE(SUM(runs), 0) AS n FROM usage_snapshots WHERE day = ? AND app_id = ?')
        .get(day, appId) as { n: number };
      return row.n;
    }
  };

  /* ── audit (always redacted before persist) ───────────────────────── */
  readonly audit = {
    append: (actor: string, action: string, subject: string, detail?: Record<string, unknown>): void => {
      this.db.sql
        .prepare('INSERT INTO audit_log (ts, actor, action, subject, detail) VALUES (?, ?, ?, ?, ?)')
        .run(nowIso(), actor, action, subject, detail ? J(redactValue(detail)) : null);
    },
    list: (limit = 200): Array<{ id: number; ts: string; actor: string; action: string; subject: string; detail: unknown }> => {
      const rows = this.db.sql
        .prepare('SELECT id, ts, actor, action, subject, detail FROM audit_log ORDER BY id DESC LIMIT ?')
        .all(Math.min(limit, 1000)) as Array<{ id: number; ts: string; actor: string; action: string; subject: string; detail: string | null }>;
      return rows.map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
    }
  };

  /* ── settings ─────────────────────────────────────────────────────── */
  readonly settings = {
    get: <T = unknown>(key: string): T | null => {
      const row = this.db.sql.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
      return row ? (JSON.parse(row.value) as T) : null;
    },
    set: (key: string, value: unknown): void => {
      this.db.sql
        .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, J(value));
    },
    all: (): Record<string, unknown> => {
      const rows = this.db.sql.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
      return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
    }
  };

  /* ── devices ──────────────────────────────────────────────────────── */
  readonly devices = {
    upsert: (deviceId: string, appId: string, name: string): void => {
      this.db.sql
        .prepare(
          `INSERT INTO devices (device_id, app_id, name, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(device_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`
        )
        .run(deviceId, appId, name, nowIso(), nowIso());
    },
    list: (): Array<Record<string, unknown>> =>
      this.db.sql.prepare('SELECT * FROM devices ORDER BY created_at DESC LIMIT 100').all() as Array<Record<string, unknown>>
  };
}

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
