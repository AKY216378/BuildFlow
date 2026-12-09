import { randomUUID } from 'node:crypto';
import {
  AgentOutputSchema,
  computeReadyKeys,
  DEPENDENCY_SATISFIED_STATUSES,
  type EditOutputRequest,
  type HumanAction,
  type RunDetailDTO,
  type RunDTO,
  type RunEvent,
  type RunOptions,
  type RunReport,
  type RunStatus,
  type RunSummaryDTO,
  type TaskDTO,
  type TaskOutput,
  type TaskStatus,
} from '@buildflow/shared';
import type { AgentBackends } from '../agents/backends';
import { validatePlan } from '../agents/planner';
import type { AgentUsage } from '../agents/types';
import { nowIso, taskIdFor, type NewEvent, type RunPatch, type Store, type TaskPatch } from '../db/store';
import { buildReport } from '../report/report';
import type { Workspace } from '../workspace/workspace';
import { buildTaskContext } from './contextBuilder';
import { ConflictError, NotFoundError, ValidationError } from './errors';
import { EventBus } from './eventBus';
import { AgentError, classifyError, computeBackoffMs, raceWithSignal } from './retry';
import { assertRunTransition, assertTaskTransition, isTerminalRunStatus } from './stateMachine';

export interface OrchestratorSettings {
  taskTimeoutMs: number;
  retryBaseMs: number;
  retryCapMs: number;
  /** How many times a human may reject a gated task's output. */
  maxRevisions: number;
}

export interface Logger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export interface OrchestratorDeps {
  store: Store;
  workspace: Workspace;
  backends: AgentBackends;
  settings: OrchestratorSettings;
  logger?: Logger;
  /** Injectable for deterministic tests. */
  random?: () => number;
}

type Emit = (event: NewEvent) => void;

/** In-memory handles for work in flight; everything else lives in SQLite. */
interface RunRuntime {
  controllers: Map<string, AbortController>;
  retryTimers: Map<string, ReturnType<typeof setTimeout>>;
  planning: AbortController | null;
  planningToken: number;
}

const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ['RUNNING', 'PAUSED', 'NEEDS_ATTENTION'];
const MAX_RETRY_DELAY_MS = 5 * 60_000;

/**
 * The orchestrator: plans runs, schedules DAG tasks onto agents with bounded parallelism,
 * retries transient failures with backoff, checkpoints every transition to SQLite, recovers
 * after restarts and exposes human-in-the-loop commands.
 *
 * Concurrency model: Node runs this on one thread and every state change happens inside a
 * synchronous SQLite transaction (`commit`), so commands, timers and agent completions can
 * never interleave half-way through a transition. Agent work is the only async part; when it
 * settles, the result is applied only if the task is still in the attempt that started it
 * (stale results from cancelled/superseded attempts are discarded).
 */
export class Orchestrator {
  readonly bus = new EventBus();
  private readonly runtimes = new Map<string, RunRuntime>();
  private readonly pendingTicks = new Set<string>();
  private stopped = false;
  private readonly logger: Logger;
  private readonly random: () => number;

  constructor(private readonly deps: OrchestratorDeps) {
    this.logger = deps.logger ?? silentLogger;
    this.random = deps.random ?? Math.random;
  }

  /* ================================================================ */
  /* Queries                                                           */
  /* ================================================================ */

  get availableModes(): string[] {
    return Object.keys(this.deps.backends);
  }

  listRuns(): RunSummaryDTO[] {
    return this.deps.store.listRuns();
  }

  getRun(runId: string): RunDTO {
    return this.requireRun(runId);
  }

  getRunDetail(runId: string): RunDetailDTO {
    const run = this.requireRun(runId);
    return { run, tasks: this.deps.store.listTasks(runId), attempts: this.deps.store.listAttempts(runId) };
  }

  listEvents(runId: string, afterId = 0): RunEvent[] {
    this.requireRun(runId);
    return this.deps.store.listEvents(runId, afterId);
  }

  /** Final report for finished runs; a live snapshot for runs still in progress. */
  getReport(runId: string): RunReport {
    const run = this.requireRun(runId);
    if (isTerminalRunStatus(run.status)) {
      const stored = this.deps.store.getRunReport(runId);
      if (stored) return stored;
    }
    return this.buildReportFor(runId);
  }

  /* ================================================================ */
  /* Run lifecycle commands                                            */
  /* ================================================================ */

  createRun(input: { prompt: string; options: RunOptions }): RunDTO {
    const mode = input.options.agentMode;
    if (!this.deps.backends[mode]) {
      throw new ValidationError(
        `Agent mode "${mode}" is not available on this server${mode === 'gemini' ? ' (GEMINI_API_KEY is not configured)' : ''}`,
      );
    }
    const id = randomUUID();
    this.commit((emit) => {
      this.deps.store.insertRun({ id, prompt: input.prompt, status: 'PLANNING', options: input.options });
      emit({ runId: id, type: 'run.created', payload: { options: input.options } });
    });
    this.startPlanning(id);
    return this.requireRun(id);
  }

  updatePlan(runId: string, planInput: unknown): RunDTO {
    const result = validatePlan(planInput);
    if (!result.ok) throw new ValidationError('The edited plan is invalid', result.errors);
    this.commit((emit) => {
      const run = this.requireRun(runId);
      this.expectRunStatus(run, ['AWAITING_PLAN_APPROVAL'], 'edit the plan');
      this.deps.store.updateRun(runId, { plan: result.plan, planSource: 'human' });
      emit({ runId, type: 'plan.updated', payload: { taskCount: result.plan.tasks.length } });
      this.human(emit, runId, 'edit_plan', { detail: `${result.plan.tasks.length} tasks` });
    });
    return this.requireRun(runId);
  }

  approvePlan(runId: string): RunDTO {
    this.commit((emit) => {
      const run = this.requireRun(runId);
      this.expectRunStatus(run, ['AWAITING_PLAN_APPROVAL'], 'approve the plan');
      const check = validatePlan(run.plan);
      if (!check.ok) throw new ValidationError('The stored plan is invalid', check.errors);
      this.deps.store.deleteTasks(runId);
      this.deps.store.insertTasks(runId, check.plan.tasks, run.options.maxAttempts);
      this.human(emit, runId, 'approve_plan', { detail: `${check.plan.tasks.length} tasks` });
      this.setRunStatus(run, 'RUNNING', emit, { patch: { startedAt: nowIso() } });
    });
    this.scheduleTick(runId);
    return this.requireRun(runId);
  }

  regeneratePlan(runId: string): RunDTO {
    this.commit((emit) => {
      const run = this.requireRun(runId);
      this.expectRunStatus(run, ['AWAITING_PLAN_APPROVAL'], 'regenerate the plan');
      this.human(emit, runId, 'regenerate_plan');
      this.setRunStatus(run, 'PLANNING', emit, { patch: { plan: null, planSource: null, planWarnings: [] } });
    });
    this.startPlanning(runId);
    return this.requireRun(runId);
  }

  pauseRun(runId: string): RunDTO {
    this.commit((emit) => {
      const run = this.requireRun(runId);
      this.expectRunStatus(run, ['RUNNING'], 'pause');
      this.human(emit, runId, 'pause');
      this.setRunStatus(run, 'PAUSED', emit, { reason: 'Paused by a human: in-flight tasks finish, no new tasks start' });
    });
    return this.requireRun(runId);
  }

  resumeRun(runId: string): RunDTO {
    this.commit((emit) => {
      const run = this.requireRun(runId);
      this.expectRunStatus(run, ['PAUSED'], 'resume');
      this.human(emit, runId, 'resume');
      this.setRunStatus(run, 'RUNNING', emit);
    });
    this.scheduleTick(runId);
    return this.requireRun(runId);
  }

  cancelRun(runId: string): RunDTO {
    this.commit((emit) => {
      const run = this.requireRun(runId);
      if (isTerminalRunStatus(run.status)) throw new ConflictError(`Run is already ${run.status}`);
      const now = nowIso();
      for (const task of this.deps.store.listTasks(runId)) {
        if (task.status === 'SUCCEEDED' || task.status === 'SKIPPED' || task.status === 'CANCELLED') continue;
        if (task.status === 'RUNNING') this.deps.store.finishOpenAttempts(task.id, 'CANCELLED', now);
        this.setTaskStatus(task, 'CANCELLED', emit, { patch: { finishedAt: now, nextRetryAt: null } });
      }
      this.human(emit, runId, 'cancel');
      this.setRunStatus(run, 'CANCELLED', emit, { patch: { finishedAt: now } });
      this.storeReport(runId, emit);
    });
    // Abort in-flight work only after the CANCELLED state is committed, so the settling
    // attempts see a non-RUNNING task and discard their results.
    const rt = this.runtimes.get(runId);
    if (rt) {
      rt.controllers.forEach((c) => c.abort());
      rt.retryTimers.forEach((t) => clearTimeout(t));
      rt.retryTimers.clear();
      rt.planning?.abort();
      rt.planning = null;
      rt.planningToken++;
    }
    return this.requireRun(runId);
  }

  /* ================================================================ */
  /* Human-in-the-loop task commands                                   */
  /* ================================================================ */

  approveTask(runId: string, taskKey: string): RunDetailDTO {
    this.taskCommand(runId, taskKey, 'approve_task', ['AWAITING_APPROVAL'], (task, emit) => {
      this.setTaskStatus(task, 'SUCCEEDED', emit, { reason: 'Approved by a human', patch: { finishedAt: nowIso() } });
      return null;
    });
    return this.getRunDetail(runId);
  }

  rejectTask(runId: string, taskKey: string, feedback: string): RunDetailDTO {
    this.taskCommand(runId, taskKey, 'reject_task', ['AWAITING_APPROVAL'], (task, emit) => {
      if (task.revision >= this.deps.settings.maxRevisions) {
        throw new ConflictError(
          `Task "${taskKey}" reached the revision limit (${this.deps.settings.maxRevisions}); approve it or edit its output instead`,
        );
      }
      this.setTaskStatus(task, 'PENDING', emit, {
        reason: 'Rejected by a human; re-running with feedback',
        patch: { revision: task.revision + 1, feedback, attempt: 0, finishedAt: null },
      });
      return feedback;
    });
    return this.getRunDetail(runId);
  }

  retryTask(runId: string, taskKey: string): RunDetailDTO {
    this.taskCommand(runId, taskKey, 'retry_task', ['FAILED'], (task, emit) => {
      // The previous error stays on the task so the next attempt can learn from it.
      this.setTaskStatus(task, 'PENDING', emit, {
        reason: 'Manual retry requested',
        patch: { attempt: 0, finishedAt: null, nextRetryAt: null },
      });
      return null;
    });
    return this.getRunDetail(runId);
  }

  skipTask(runId: string, taskKey: string): RunDetailDTO {
    this.taskCommand(runId, taskKey, 'skip_task', ['PENDING', 'FAILED'], (task, emit) => {
      this.setTaskStatus(task, 'SKIPPED', emit, {
        reason: 'Skipped by a human; dependents will proceed without its output',
        patch: { finishedAt: nowIso() },
      });
      return null;
    });
    return this.getRunDetail(runId);
  }

  editTaskOutput(runId: string, taskKey: string, input: EditOutputRequest): RunDetailDTO {
    this.taskCommand(runId, taskKey, 'edit_output', ['FAILED', 'AWAITING_APPROVAL'], (task, emit) => {
      const artifactPaths = input.artifacts
        ? this.deps.workspace.writeTaskArtifacts(runId, task.key, input.artifacts)
        : (task.output?.artifactPaths ?? []);
      const output: TaskOutput = {
        summary: input.summary,
        artifactPaths,
        notes: ['Output provided by a human operator.'],
        ...(task.output?.verdict ? { verdict: task.output.verdict } : {}),
      };
      this.setTaskStatus(task, 'SUCCEEDED', emit, {
        reason: 'Output supplied by a human',
        patch: { output, outputSource: 'human', error: null, finishedAt: nowIso() },
      });
      return `${artifactPaths.length} file(s)`;
    });
    return this.getRunDetail(runId);
  }

  /* ================================================================ */
  /* Recovery & shutdown                                               */
  /* ================================================================ */

  /**
   * Rebuilds in-memory state from the database after a (re)start: interrupted attempts are
   * closed and their tasks re-queued, pending backoff timers are re-armed, planning restarts.
   */
  recover(): { recoveredRuns: number } {
    const active = this.deps.store.listRunsByStatus(['PLANNING', 'RUNNING', 'PAUSED', 'NEEDS_ATTENTION']);
    for (const run of active) {
      if (run.status === 'PLANNING') {
        this.startPlanning(run.id);
        continue;
      }
      const retries: [taskId: string, delayMs: number][] = [];
      this.commit((emit) => {
        const now = nowIso();
        let interrupted = 0;
        for (const task of this.deps.store.listTasks(run.id)) {
          if (task.status === 'RUNNING') {
            this.deps.store.finishOpenAttempts(task.id, 'INTERRUPTED', now);
            // The interrupted attempt counts, but the task always gets at least one more try.
            this.setTaskStatus(task, 'PENDING', emit, {
              reason: 'Attempt interrupted by a server restart; re-queued',
              patch: { attempt: Math.min(task.attempt, task.maxAttempts - 1) },
            });
            interrupted++;
          } else if (task.status === 'RETRY_WAIT') {
            const dueIn = task.nextRetryAt ? Date.parse(task.nextRetryAt) - Date.now() : 0;
            retries.push([task.id, Math.max(0, dueIn)]);
          }
        }
        emit({
          runId: run.id,
          type: 'run.recovered',
          payload: { status: run.status, interruptedTasks: interrupted, pendingRetries: retries.length },
        });
      });
      for (const [taskId, delay] of retries) this.armRetryTimer(run.id, taskId, delay);
      if (run.status === 'RUNNING') this.scheduleTick(run.id);
      this.logger.info('Recovered run', { runId: run.id, status: run.status });
    }
    return { recoveredRuns: active.length };
  }

  /**
   * Stops all in-memory work without touching persisted state (process shutdown or a
   * simulated crash in tests). Running tasks stay RUNNING in the DB and are recovered later.
   */
  shutdown(): void {
    this.stopped = true;
    for (const rt of this.runtimes.values()) {
      rt.controllers.forEach((c) => c.abort(new Error('Orchestrator shutting down')));
      rt.retryTimers.forEach((t) => clearTimeout(t));
      rt.planning?.abort(new Error('Orchestrator shutting down'));
    }
    this.runtimes.clear();
    this.pendingTicks.clear();
  }

  /* ================================================================ */
  /* Planning                                                          */
  /* ================================================================ */

  private startPlanning(runId: string): void {
    const rt = this.runtime(runId);
    rt.planning?.abort();
    const controller = new AbortController();
    rt.planning = controller;
    const token = ++rt.planningToken;
    const isCurrent = () => !this.stopped && rt.planningToken === token && !controller.signal.aborted;

    void (async () => {
      try {
        const run = this.requireRun(runId);
        const backend = this.deps.backends[run.options.agentMode];
        if (!backend) throw new Error(`Agent mode "${run.options.agentMode}" is not configured on this server`);
        const result = await backend.planner.plan({
          runId,
          prompt: run.prompt,
          options: run.options,
          signal: controller.signal,
        });
        if (!isCurrent()) return;
        this.commit((emit) => {
          const current = this.requireRun(runId);
          if (current.status !== 'PLANNING') return;
          this.deps.store.updateRun(runId, { plan: result.plan, planSource: result.source, planWarnings: result.warnings });
          emit({
            runId,
            type: 'plan.generated',
            payload: { source: result.source, taskCount: result.plan.tasks.length, warnings: result.warnings },
          });
          this.setRunStatus(current, 'AWAITING_PLAN_APPROVAL', emit);
        });
      } catch (err) {
        if (!isCurrent()) return;
        this.logger.error('Planning failed', { runId, error: String(err) });
        this.commit((emit) => {
          const current = this.deps.store.getRun(runId);
          if (!current || current.status !== 'PLANNING') return;
          this.setRunStatus(current, 'FAILED', emit, {
            reason: 'Planning failed',
            patch: { error: (err as Error).message ?? String(err), finishedAt: nowIso() },
          });
        });
      } finally {
        if (rt.planning === controller) rt.planning = null;
      }
    })();
  }

  /* ================================================================ */
  /* Scheduling                                                        */
  /* ================================================================ */

  /** Coalesces scheduling requests: many triggers in one turn of the event loop -> one tick. */
  private scheduleTick(runId: string): void {
    if (this.stopped || this.pendingTicks.has(runId)) return;
    this.pendingTicks.add(runId);
    setImmediate(() => {
      this.pendingTicks.delete(runId);
      if (this.stopped) return;
      try {
        this.tick(runId);
      } catch (err) {
        this.logger.error('Scheduler tick failed', { runId, error: String(err) });
      }
    });
  }

  /**
   * One scheduling pass: complete the run if every task is done, otherwise start ready tasks
   * up to the concurrency limit, or flag the run NEEDS_ATTENTION when it can make no progress
   * without a human.
   */
  private tick(runId: string): void {
    const run = this.deps.store.getRun(runId);
    if (!run || run.status !== 'RUNNING') return;
    const tasks = this.deps.store.listTasks(runId);

    if (tasks.length > 0 && tasks.every((t) => DEPENDENCY_SATISFIED_STATUSES.includes(t.status))) {
      this.completeRun(runId);
      return;
    }

    const running = tasks.filter((t) => t.status === 'RUNNING').length;
    const readyKeys = new Set(computeReadyKeys(tasks));
    const ready = tasks.filter((t) => readyKeys.has(t.key)); // plan order = priority
    const slots = Math.max(0, run.options.maxConcurrency - running);
    const toLaunch = ready.slice(0, slots);
    for (const task of toLaunch) this.launchTask(run, task, tasks);

    const waitingForBackoff = tasks.some((t) => t.status === 'RETRY_WAIT');
    if (running + toLaunch.length === 0 && !waitingForBackoff) {
      const blockers = tasks.filter((t) => t.status === 'FAILED' || t.status === 'AWAITING_APPROVAL');
      this.commit((emit) => {
        this.setRunStatus(run, 'NEEDS_ATTENTION', emit, {
          reason: `Waiting for a human: ${blockers.map((t) => `${t.key} (${t.status})`).join(', ') || 'unknown blocker'}`,
        });
      });
    }
  }

  private launchTask(run: RunDTO, task: TaskDTO, snapshot: readonly TaskDTO[]): void {
    const attempt = task.attempt + 1;
    const invocation = this.deps.store.countAttempts(task.id) + 1;
    const previousError = task.error?.message ?? null;
    const startedAt = nowIso();
    const startedMs = Date.now();

    const attemptId = this.commit((emit) => {
      this.setTaskStatus(task, 'RUNNING', emit, {
        patch: { attempt, error: null, nextRetryAt: null, startedAt: task.startedAt ?? startedAt, finishedAt: null },
      });
      const id = this.deps.store.insertAttempt({ taskId: task.id, runId: run.id, attempt, revision: task.revision, startedAt });
      emit({
        runId: run.id,
        taskId: task.id,
        type: 'task.attempt_started',
        payload: { key: task.key, attempt, maxAttempts: task.maxAttempts, invocation, revision: task.revision },
      });
      return id;
    });

    const rt = this.runtime(run.id);
    const controller = new AbortController();
    rt.controllers.set(task.id, controller);

    this.runAttempt(run, task, snapshot, { attempt, invocation, previousError }, controller.signal)
      .then(
        (result) => this.onAttemptSucceeded(run.id, task.id, attempt, attemptId, startedMs, result),
        (error: unknown) => this.onAttemptFailed(run.id, task.id, attempt, attemptId, startedMs, error),
      )
      .catch((err: unknown) => this.logger.error('Failed to record attempt result', { taskId: task.id, error: String(err) }))
      .finally(() => {
        if (rt.controllers.get(task.id) === controller) rt.controllers.delete(task.id);
      });
  }

  private async runAttempt(
    run: RunDTO,
    task: TaskDTO,
    snapshot: readonly TaskDTO[],
    meta: { attempt: number; invocation: number; previousError: string | null },
    signal: AbortSignal,
  ): Promise<{ output: TaskOutput; usage?: AgentUsage }> {
    const backend = this.deps.backends[run.options.agentMode];
    if (!backend) {
      throw new AgentError('BACKEND_UNAVAILABLE', `Agent mode "${run.options.agentMode}" is not configured on this server`, false);
    }
    const { upstream, artifactManifest, previousOutput } = buildTaskContext(this.deps.workspace, run.id, snapshot, task);
    const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(this.deps.settings.taskTimeoutMs)]);
    const execution = await raceWithSignal(
      backend.runner.execute({
        runId: run.id,
        projectPrompt: run.prompt,
        planSummary: run.plan?.summary ?? '',
        task: { key: task.key, name: task.name, description: task.description, agentType: task.agentType },
        upstream,
        artifactManifest,
        feedback: task.feedback,
        previousOutput,
        previousError: meta.previousError,
        attempt: meta.attempt,
        invocation: meta.invocation,
        maxAttempts: task.maxAttempts,
        options: run.options,
        signal: attemptSignal,
      }),
      attemptSignal,
    );
    const output = AgentOutputSchema.parse(execution.output);
    if (signal.aborted) throw signal.reason;
    const artifactPaths = this.deps.workspace.writeTaskArtifacts(run.id, task.key, output.artifacts);
    return {
      output: {
        summary: output.summary,
        artifactPaths,
        notes: output.notes,
        ...(output.verdict ? { verdict: output.verdict } : {}),
      },
      ...(execution.usage ? { usage: execution.usage } : {}),
    };
  }

  private onAttemptSucceeded(
    runId: string,
    taskId: string,
    attempt: number,
    attemptId: number,
    startedMs: number,
    result: { output: TaskOutput; usage?: AgentUsage },
  ): void {
    if (this.stopped) return;
    this.commit((emit) => {
      const task = this.deps.store.getTask(taskId);
      if (!task || task.status !== 'RUNNING' || task.attempt !== attempt) return; // stale result
      const finishedAt = nowIso();
      const durationMs = Date.now() - startedMs;
      this.deps.store.finishAttempt(attemptId, {
        status: 'SUCCEEDED',
        finishedAt,
        durationMs,
        inputTokens: result.usage?.inputTokens ?? null,
        outputTokens: result.usage?.outputTokens ?? null,
      });
      emit({ runId, taskId, type: 'task.attempt_succeeded', payload: { key: task.key, attempt, durationMs } });
      const gated = task.requiresApproval;
      this.setTaskStatus(task, gated ? 'AWAITING_APPROVAL' : 'SUCCEEDED', emit, {
        ...(gated ? { reason: 'Output ready for human review' } : {}),
        patch: { output: result.output, outputSource: 'agent', error: null, finishedAt: gated ? null : finishedAt },
      });
    });
    this.scheduleTick(runId);
  }

  private onAttemptFailed(
    runId: string,
    taskId: string,
    attempt: number,
    attemptId: number,
    startedMs: number,
    error: unknown,
  ): void {
    if (this.stopped) return;
    const info = classifyError(error);
    let retryDelayMs: number | null = null;
    this.commit((emit) => {
      const task = this.deps.store.getTask(taskId);
      if (!task || task.status !== 'RUNNING' || task.attempt !== attempt) return; // stale result
      const finishedAt = nowIso();
      const errorInfo = { code: info.code, message: info.message, retryable: info.retryable };
      this.deps.store.finishAttempt(attemptId, {
        status: 'FAILED',
        error: errorInfo,
        finishedAt,
        durationMs: Date.now() - startedMs,
      });
      emit({ runId, taskId, type: 'task.attempt_failed', payload: { key: task.key, attempt, error: errorInfo } });

      if (info.retryable && attempt < task.maxAttempts) {
        const backoff = computeBackoffMs(attempt, { baseMs: this.deps.settings.retryBaseMs, capMs: this.deps.settings.retryCapMs }, this.random);
        retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, Math.max(backoff, info.retryAfterMs ?? 0));
        const nextRetryAt = new Date(Date.now() + retryDelayMs).toISOString();
        this.setTaskStatus(task, 'RETRY_WAIT', emit, {
          reason: `${info.code}: retrying in ${retryDelayMs} ms`,
          patch: { error: errorInfo, nextRetryAt },
        });
        emit({
          runId,
          taskId,
          type: 'task.retry_scheduled',
          payload: { key: task.key, attempt, nextAttempt: attempt + 1, delayMs: retryDelayMs, nextRetryAt },
        });
      } else {
        this.setTaskStatus(task, 'FAILED', emit, {
          reason: info.retryable ? `Retries exhausted (${attempt}/${task.maxAttempts})` : `Non-retryable error: ${info.code}`,
          patch: { error: errorInfo, finishedAt },
        });
      }
    });
    if (retryDelayMs !== null) this.armRetryTimer(runId, taskId, retryDelayMs);
    this.scheduleTick(runId);
  }

  private armRetryTimer(runId: string, taskId: string, delayMs: number): void {
    const rt = this.runtime(runId);
    const existing = rt.retryTimers.get(taskId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      rt.retryTimers.delete(taskId);
      if (this.stopped) return;
      try {
        this.commit((emit) => {
          const task = this.deps.store.getTask(taskId);
          if (!task || task.status !== 'RETRY_WAIT') return;
          this.setTaskStatus(task, 'PENDING', emit, { reason: 'Backoff elapsed; re-queued', patch: { nextRetryAt: null } });
        });
        this.scheduleTick(runId);
      } catch (err) {
        this.logger.error('Retry timer failed', { runId, taskId, error: String(err) });
      }
    }, delayMs);
    rt.retryTimers.set(taskId, timer);
  }

  private completeRun(runId: string): void {
    this.commit((emit) => {
      const run = this.requireRun(runId);
      if (run.status !== 'RUNNING') return;
      this.setRunStatus(run, 'COMPLETED', emit, { patch: { finishedAt: nowIso() } });
      this.storeReport(runId, emit);
    });
    this.runtimes.delete(runId);
    this.logger.info('Run completed', { runId });
  }

  /* ================================================================ */
  /* Helpers                                                           */
  /* ================================================================ */

  /**
   * Runs `fn` in one SQLite transaction; events are appended inside it and published only
   * after commit (so subscribers never observe state that was rolled back).
   */
  private commit<T>(fn: (emit: Emit) => T): T {
    const events: RunEvent[] = [];
    const result = this.deps.store.transaction(() => fn((e) => events.push(this.deps.store.appendEvent(e))));
    for (const event of events) this.bus.publish(event);
    return result;
  }

  private taskCommand(
    runId: string,
    taskKey: string,
    action: HumanAction,
    allowed: readonly TaskStatus[],
    apply: (task: TaskDTO, emit: Emit) => string | null,
  ): void {
    this.commit((emit) => {
      const run = this.requireRun(runId);
      if (!ACTIVE_RUN_STATUSES.includes(run.status)) {
        throw new ConflictError(`Run is ${run.status}; task actions require a RUNNING, PAUSED or NEEDS_ATTENTION run`);
      }
      const task = this.requireTask(runId, taskKey);
      if (!allowed.includes(task.status)) {
        throw new ConflictError(`Cannot ${action.replace('_task', '').replace('_', ' ')} task "${taskKey}" while it is ${task.status}`);
      }
      const detail = apply(task, emit);
      this.human(emit, runId, action, { taskKey, taskId: task.id, ...(detail ? { detail } : {}) });
      if (run.status === 'NEEDS_ATTENTION') {
        this.setRunStatus(run, 'RUNNING', emit, { reason: `Resumed after human action: ${action}` });
      }
    });
    this.scheduleTick(runId);
  }

  private setRunStatus(run: RunDTO, to: RunStatus, emit: Emit, opts: { reason?: string; patch?: RunPatch } = {}): void {
    assertRunTransition(run.status, to);
    this.deps.store.updateRun(run.id, { ...opts.patch, status: to });
    emit({
      runId: run.id,
      type: 'run.status_changed',
      payload: { from: run.status, to, ...(opts.reason ? { reason: opts.reason } : {}) },
    });
  }

  private setTaskStatus(task: TaskDTO, to: TaskStatus, emit: Emit, opts: { reason?: string; patch?: TaskPatch } = {}): void {
    assertTaskTransition(task.status, to);
    this.deps.store.updateTask(task.id, { ...opts.patch, status: to });
    emit({
      runId: task.runId,
      taskId: task.id,
      type: 'task.status_changed',
      payload: { key: task.key, from: task.status, to, ...(opts.reason ? { reason: opts.reason } : {}) },
    });
  }

  private human(
    emit: Emit,
    runId: string,
    action: HumanAction,
    extra: { taskKey?: string; taskId?: string; detail?: string } = {},
  ): void {
    emit({
      runId,
      taskId: extra.taskId ?? null,
      type: 'human.action',
      payload: {
        action,
        ...(extra.taskKey ? { taskKey: extra.taskKey } : {}),
        ...(extra.detail ? { detail: extra.detail.slice(0, 500) } : {}),
      },
    });
  }

  private storeReport(runId: string, emit: Emit): void {
    const report = this.buildReportFor(runId);
    this.deps.store.updateRun(runId, { report });
    emit({ runId, type: 'run.report_ready', payload: { status: report.status, verdict: report.verdict } });
  }

  private buildReportFor(runId: string): RunReport {
    return buildReport({
      run: this.requireRun(runId),
      tasks: this.deps.store.listTasks(runId),
      attempts: this.deps.store.listAttempts(runId),
      events: this.deps.store.listEvents(runId),
    });
  }

  private expectRunStatus(run: RunDTO, allowed: readonly RunStatus[], action: string): void {
    if (!allowed.includes(run.status)) {
      throw new ConflictError(`Cannot ${action}: run is ${run.status} (expected ${allowed.join(' or ')})`);
    }
  }

  private requireRun(runId: string): RunDTO {
    const run = this.deps.store.getRun(runId);
    if (!run) throw new NotFoundError(`Run ${runId} not found`);
    return run;
  }

  private requireTask(runId: string, taskKey: string): TaskDTO {
    const task = this.deps.store.getTask(taskIdFor(runId, taskKey));
    if (!task) throw new NotFoundError(`Task "${taskKey}" not found in run ${runId}`);
    return task;
  }

  private runtime(runId: string): RunRuntime {
    let rt = this.runtimes.get(runId);
    if (!rt) {
      rt = { controllers: new Map(), retryTimers: new Map(), planning: null, planningToken: 0 };
      this.runtimes.set(runId, rt);
    }
    return rt;
  }
}
