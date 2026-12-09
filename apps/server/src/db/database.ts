import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type DB = Database.Database;

/**
 * Ordered, append-only migrations. `PRAGMA user_version` records how many have run,
 * so existing databases upgrade in place on boot.
 */
const MIGRATIONS: string[] = [
  /* 1: initial schema */ `
  CREATE TABLE runs (
    id                 TEXT PRIMARY KEY,
    prompt             TEXT NOT NULL,
    status             TEXT NOT NULL,
    options_json       TEXT NOT NULL,
    plan_json          TEXT,
    plan_source        TEXT,
    plan_warnings_json TEXT NOT NULL DEFAULT '[]',
    error              TEXT,
    report_json        TEXT,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL,
    started_at         TEXT,
    finished_at        TEXT
  );
  CREATE INDEX idx_runs_status ON runs(status);

  CREATE TABLE tasks (
    id                TEXT PRIMARY KEY,
    run_id            TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    key               TEXT NOT NULL,
    name              TEXT NOT NULL,
    description       TEXT NOT NULL,
    agent_type        TEXT NOT NULL,
    depends_on_json   TEXT NOT NULL,
    requires_approval INTEGER NOT NULL,
    status            TEXT NOT NULL,
    attempt           INTEGER NOT NULL DEFAULT 0,
    max_attempts      INTEGER NOT NULL,
    revision          INTEGER NOT NULL DEFAULT 0,
    feedback          TEXT,
    output_json       TEXT,
    output_source     TEXT,
    error_json        TEXT,
    next_retry_at     TEXT,
    position          INTEGER NOT NULL,
    started_at        TEXT,
    finished_at       TEXT,
    updated_at        TEXT NOT NULL,
    UNIQUE (run_id, key)
  );
  CREATE INDEX idx_tasks_run ON tasks(run_id);

  CREATE TABLE task_attempts (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id       TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    attempt       INTEGER NOT NULL,
    revision      INTEGER NOT NULL,
    status        TEXT NOT NULL,
    error_json    TEXT,
    started_at    TEXT NOT NULL,
    finished_at   TEXT,
    duration_ms   INTEGER,
    input_tokens  INTEGER,
    output_tokens INTEGER
  );
  CREATE INDEX idx_attempts_run ON task_attempts(run_id);
  CREATE INDEX idx_attempts_task ON task_attempts(task_id);

  CREATE TABLE events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id       TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    task_id      TEXT,
    type         TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at   TEXT NOT NULL
  );
  CREATE INDEX idx_events_run ON events(run_id, id);
  `,
];

export function migrate(db: DB): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let version = current; version < MIGRATIONS.length; version++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version]!);
      db.pragma(`user_version = ${version + 1}`);
    })();
  }
}

/** Opens (creating if needed) the SQLite database and brings its schema up to date. */
export function openDatabase(file: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new Database(file);
  // WAL: readers never block the single writer; NORMAL sync is durable across process crashes.
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}
