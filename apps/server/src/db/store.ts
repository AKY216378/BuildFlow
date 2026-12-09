import type {
  AgentType,
  AttemptDTO,
  AttemptStatus,
  PlanSource,
  PlanSpec,
  PlanTask,
  RunDTO,
  RunEvent,
  RunEventType,
  RunOptions,
  RunReport,
  RunStatus,
  RunSummaryDTO,
  TaskDTO,
  TaskErrorInfo,
  TaskOutput,
  TaskStatus,
} from '@buildflow/shared';
import type { DB } from './database';

/* ------------------------------------------------------------------ */
/* Row shapes                                                          */
/* ------------------------------------------------------------------ */

interface RunRow {
  id: string;
  prompt: string;
  status: string;
  options_json: string;
  plan_json: string | null;
  plan_source: string | null;
  plan_warnings_json: string;
  error: string | null;
  report_json: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface TaskRow {
  id: string;
  run_id: string;
  key: string;
  name: string;
  description: string;
  agent_type: string;
  depends_on_json: string;
  requires_approval: number;
  status: string;
  attempt: number;
  max_attempts: number;
  revision: number;
  feedback: string | null;
  output_json: string | null;
  output_source: string | null;
  error_json: string | null;
  next_retry_at: string | null;
  position: number;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

interface AttemptRow {
  id: number;
  task_id: string;
  run_id: string;
  attempt: number;
  revision: number;
  status: string;
  error_json: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
}

interface EventRow {
  id: number;
  run_id: string;
  task_id: string | null;
  type: string;
  payload_json: string;
  created_at: string;
}

/* ------------------------------------------------------------------ */
/* Patch types                                                         */
/* ------------------------------------------------------------------ */

export interface RunPatch {
  status?: RunStatus;
  plan?: PlanSpec | null;
  planSource?: PlanSource | null;
  planWarnings?: string[];
  error?: string | null;
  report?: RunReport | null;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export interface TaskPatch {
  status?: TaskStatus;
  description?: string;
  attempt?: number;
  revision?: number;
  feedback?: string | null;
  output?: TaskOutput | null;
  outputSource?: 'agent' | 'human' | null;
  error?: TaskErrorInfo | null;
  nextRetryAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export interface AttemptPatch {
  status: AttemptStatus;
  error?: TaskErrorInfo | null;
  finishedAt: string;
  durationMs: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
}

export interface NewEvent {
  runId: string;
  taskId?: string | null;
  type: RunEventType;
  payload?: Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const toJson = (value: unknown): string | null => (value === null || value === undefined ? null : JSON.stringify(value));
const fromJson = <T>(value: string | null): T | null => (value === null ? null : (JSON.parse(value) as T));

type Serializer = (value: never) => unknown;
const identity: Serializer = (v) => v;
const json: Serializer = (v) => toJson(v);

const RUN_COLUMNS: Record<keyof RunPatch, [column: string, serialize: Serializer]> = {
  status: ['status', identity],
  plan: ['plan_json', json],
  planSource: ['plan_source', identity],
  planWarnings: ['plan_warnings_json', (v: string[]) => JSON.stringify(v)],
  error: ['error', identity],
  report: ['report_json', json],
  startedAt: ['started_at', identity],
  finishedAt: ['finished_at', identity],
};

const TASK_COLUMNS: Record<keyof TaskPatch, [column: string, serialize: Serializer]> = {
  status: ['status', identity],
  description: ['description', identity],
  attempt: ['attempt', identity],
  revision: ['revision', identity],
  feedback: ['feedback', identity],
  output: ['output_json', json],
  outputSource: ['output_source', identity],
  error: ['error_json', json],
  nextRetryAt: ['next_retry_at', identity],
  startedAt: ['started_at', identity],
  finishedAt: ['finished_at', identity],
};

function mapRun(row: RunRow): RunDTO {
  return {
    id: row.id,
    prompt: row.prompt,
    status: row.status as RunStatus,
    options: JSON.parse(row.options_json) as RunOptions,
    plan: fromJson<PlanSpec>(row.plan_json),
    planSource: row.plan_source as PlanSource | null,
    planWarnings: JSON.parse(row.plan_warnings_json) as string[],
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function mapTask(row: TaskRow): TaskDTO {
  return {
    id: row.id,
    runId: row.run_id,
    key: row.key,
    name: row.name,
    description: row.description,
    agentType: row.agent_type as AgentType,
    dependsOn: JSON.parse(row.depends_on_json) as string[],
    requiresApproval: row.requires_approval === 1,
    status: row.status as TaskStatus,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    revision: row.revision,
    feedback: row.feedback,
    output: fromJson<TaskOutput>(row.output_json),
    outputSource: row.output_source as 'agent' | 'human' | null,
    error: fromJson<TaskErrorInfo>(row.error_json),
    nextRetryAt: row.next_retry_at,
    position: row.position,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
  };
}

function mapAttempt(row: AttemptRow): AttemptDTO {
  return {
    id: row.id,
    taskId: row.task_id,
    attempt: row.attempt,
    revision: row.revision,
    status: row.status as AttemptStatus,
    error: fromJson<TaskErrorInfo>(row.error_json),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs: row.duration_ms,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
  };
}

function mapEvent(row: EventRow): RunEvent {
  return {
    id: row.id,
    runId: row.run_id,
    taskId: row.task_id,
    type: row.type as RunEventType,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

export const nowIso = (): string => new Date().toISOString();

/** Task ids are derived from (run, key): stable across restarts and plan re-approval. */
export const taskIdFor = (runId: string, taskKey: string): string => `${runId}:${taskKey}`;

/* ------------------------------------------------------------------ */
/* Store                                                               */
/* ------------------------------------------------------------------ */

/**
 * Synchronous persistence layer (better-sqlite3). Because every call is synchronous and Node
 * is single-threaded, a `transaction()` callback is atomic with respect to all other engine
 * code — this is what makes the orchestrator's state transitions race-free.
 */
export class Store {
  constructor(private readonly db: DB) {}

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  close(): void {
    this.db.close();
  }

  /* ---------------- runs ---------------- */

  insertRun(run: { id: string; prompt: string; status: RunStatus; options: RunOptions }): RunDTO {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO runs (id, prompt, status, options_json, created_at, updated_at)
         VALUES (@id, @prompt, @status, @options, @now, @now)`,
      )
      .run({ id: run.id, prompt: run.prompt, status: run.status, options: JSON.stringify(run.options), now });
    return this.getRun(run.id)!;
  }

  getRun(id: string): RunDTO | undefined {
    const row = this.db.prepare(`SELECT * FROM runs WHERE id = ?`).get(id) as RunRow | undefined;
    return row ? mapRun(row) : undefined;
  }

  getRunReport(id: string): RunReport | null {
    const row = this.db.prepare(`SELECT report_json FROM runs WHERE id = ?`).get(id) as
      | { report_json: string | null }
      | undefined;
    return row ? fromJson<RunReport>(row.report_json) : null;
  }

  listRunsByStatus(statuses: readonly RunStatus[]): RunDTO[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT * FROM runs WHERE status IN (${placeholders}) ORDER BY created_at`)
      .all(...statuses) as RunRow[];
    return rows.map(mapRun);
  }

  listRuns(limit = 100): RunSummaryDTO[] {
    const rows = this.db.prepare(`SELECT * FROM runs ORDER BY created_at DESC LIMIT ?`).all(limit) as RunRow[];
    const counts = this.db
      .prepare(`SELECT run_id, status, COUNT(*) AS n FROM tasks GROUP BY run_id, status`)
      .all() as { run_id: string; status: TaskStatus; n: number }[];
    const byRun = new Map<string, Partial<Record<TaskStatus, number>>>();
    for (const c of counts) {
      if (!byRun.has(c.run_id)) byRun.set(c.run_id, {});
      byRun.get(c.run_id)![c.status] = c.n;
    }
    return rows.map((row) => {
      const run = mapRun(row);
      const taskCounts = byRun.get(run.id) ?? {};
      const taskTotal = Object.values(taskCounts).reduce((a, b) => a + (b ?? 0), 0);
      return { ...run, taskCounts, taskTotal };
    });
  }

  updateRun(id: string, patch: RunPatch): void {
    this.update('runs', RUN_COLUMNS, id, patch);
  }

  /* ---------------- tasks ---------------- */

  insertTasks(runId: string, tasks: readonly PlanTask[], maxAttempts: number): void {
    const now = nowIso();
    const insert = this.db.prepare(
      `INSERT INTO tasks (id, run_id, key, name, description, agent_type, depends_on_json, requires_approval,
                          status, attempt, max_attempts, revision, position, updated_at)
       VALUES (@id, @runId, @key, @name, @description, @agentType, @dependsOn, @requiresApproval,
               'PENDING', 0, @maxAttempts, 0, @position, @now)`,
    );
    tasks.forEach((task, position) => {
      insert.run({
        id: taskIdFor(runId, task.key),
        runId,
        key: task.key,
        name: task.name,
        description: task.description,
        agentType: task.agentType,
        dependsOn: JSON.stringify(task.dependsOn),
        requiresApproval: task.requiresApproval ? 1 : 0,
        maxAttempts,
        position,
        now,
      });
    });
  }

  deleteTasks(runId: string): void {
    this.db.prepare(`DELETE FROM tasks WHERE run_id = ?`).run(runId);
  }

  getTask(id: string): TaskDTO | undefined {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as TaskRow | undefined;
    return row ? mapTask(row) : undefined;
  }

  listTasks(runId: string): TaskDTO[] {
    const rows = this.db.prepare(`SELECT * FROM tasks WHERE run_id = ? ORDER BY position`).all(runId) as TaskRow[];
    return rows.map(mapTask);
  }

  updateTask(id: string, patch: TaskPatch): void {
    this.update('tasks', TASK_COLUMNS, id, patch);
  }

  /* ---------------- attempts ---------------- */

  insertAttempt(a: { taskId: string; runId: string; attempt: number; revision: number; startedAt: string }): number {
    const result = this.db
      .prepare(
        `INSERT INTO task_attempts (task_id, run_id, attempt, revision, status, started_at)
         VALUES (?, ?, ?, ?, 'RUNNING', ?)`,
      )
      .run(a.taskId, a.runId, a.attempt, a.revision, a.startedAt);
    return Number(result.lastInsertRowid);
  }

  finishAttempt(id: number, patch: AttemptPatch): void {
    this.db
      .prepare(
        `UPDATE task_attempts
            SET status = ?, error_json = ?, finished_at = ?, duration_ms = ?, input_tokens = ?, output_tokens = ?
          WHERE id = ?`,
      )
      .run(
        patch.status,
        toJson(patch.error ?? null),
        patch.finishedAt,
        patch.durationMs,
        patch.inputTokens ?? null,
        patch.outputTokens ?? null,
        id,
      );
  }

  /** Closes attempts still marked RUNNING for a task (crash recovery / cancellation). */
  finishOpenAttempts(taskId: string, status: 'INTERRUPTED' | 'CANCELLED', finishedAt: string): void {
    const open = this.db
      .prepare(`SELECT id, started_at FROM task_attempts WHERE task_id = ? AND status = 'RUNNING'`)
      .all(taskId) as { id: number; started_at: string }[];
    for (const row of open) {
      const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(row.started_at));
      this.finishAttempt(row.id, { status, finishedAt, durationMs });
    }
  }

  countAttempts(taskId: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM task_attempts WHERE task_id = ?`).get(taskId) as { n: number };
    return row.n;
  }

  listAttempts(runId: string): AttemptDTO[] {
    const rows = this.db
      .prepare(`SELECT * FROM task_attempts WHERE run_id = ? ORDER BY id`)
      .all(runId) as AttemptRow[];
    return rows.map(mapAttempt);
  }

  /* ---------------- events ---------------- */

  appendEvent(event: NewEvent): RunEvent {
    const createdAt = nowIso();
    const result = this.db
      .prepare(`INSERT INTO events (run_id, task_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(event.runId, event.taskId ?? null, event.type, JSON.stringify(event.payload ?? {}), createdAt);
    return {
      id: Number(result.lastInsertRowid),
      runId: event.runId,
      taskId: event.taskId ?? null,
      type: event.type,
      payload: event.payload ?? {},
      createdAt,
    };
  }

  listEvents(runId: string, afterId = 0, limit = 5000): RunEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM events WHERE run_id = ? AND id > ? ORDER BY id LIMIT ?`)
      .all(runId, afterId, limit) as EventRow[];
    return rows.map(mapEvent);
  }

  /* ---------------- internals ---------------- */

  private update<P extends object>(
    table: 'runs' | 'tasks',
    columns: Record<keyof P, [string, Serializer]>,
    id: string,
    patch: P,
  ): void {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      const mapping = columns[field as keyof P];
      if (!mapping) throw new Error(`Unknown ${table} field "${field}"`);
      sets.push(`${mapping[0]} = ?`);
      values.push(mapping[1](value as never));
    }
    sets.push('updated_at = ?');
    values.push(nowIso());
    this.db.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }
}
