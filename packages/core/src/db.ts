import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Storage: SQLite via the Node 24 built-in driver (zero native deps).
 * Run events are append-only; `runs.last_seq` provides the per-run gapless
 * sequence via an atomic UPDATE … RETURNING.
 */
const MIGRATIONS: Array<{ id: string; sql: string }> = [
  {
    id: '0001_init',
    sql: `
CREATE TABLE apps (
  app_id TEXT PRIMARY KEY,
  manifest TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE credentials (
  credential_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  spec TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT
);
CREATE INDEX idx_credentials_app ON credentials(app_id);
CREATE TABLE pairings (
  code TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  spec TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE profiles (
  profile_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tasks (
  task_id TEXT NOT NULL,
  version TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, version)
);
CREATE TABLE tools (
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (name, version)
);
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_runs_app ON runs(app_id, created_at DESC);
CREATE INDEX idx_runs_status ON runs(status);
CREATE TABLE run_events (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  event TEXT NOT NULL,
  ts TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);
CREATE TABLE idempotency (
  app_id TEXT NOT NULL,
  key TEXT NOT NULL,
  task_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  run_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (app_id, key)
);
CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE approvals (
  approval_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  status TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_approvals_status ON approvals(status);
CREATE TABLE usage_snapshots (
  day TEXT NOT NULL,
  app_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, app_id, profile_id)
);
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  subject TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE devices (
  device_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);
`
  }
];

export class Db {
  readonly sql: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    this.sql.exec('PRAGMA journal_mode = WAL;');
    this.sql.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate(): void {
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);'
    );
    const applied = new Set(
      (this.sql.prepare('SELECT id FROM migrations').all() as Array<{ id: string }>).map((r) => r.id)
    );
    for (const m of MIGRATIONS) {
      if (applied.has(m.id)) continue;
      this.sql.exec('BEGIN');
      try {
        this.sql.exec(m.sql);
        this.sql
          .prepare('INSERT INTO migrations (id, applied_at) VALUES (?, ?)')
          .run(m.id, new Date().toISOString());
        this.sql.exec('COMMIT');
      } catch (err) {
        this.sql.exec('ROLLBACK');
        throw err;
      }
    }
  }

  close(): void {
    this.sql.close();
  }
}
