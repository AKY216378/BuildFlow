import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunOptionsSchema, type AgentOutput, type PlanSpec, type RunDetailDTO, type RunOptions } from '@buildflow/shared';
import type { AgentBackends } from '../agents/backends';
import { buildTemplatePlan } from '../agents/planner';
import { MockAgentRunner, MockPlanner } from '../agents/providers/mock';
import type { AgentContext, AgentExecution, AgentRunner, PlanInput, PlanResult, Planner } from '../agents/types';
import { openDatabase } from '../db/database';
import { Store } from '../db/store';
import { Orchestrator, type OrchestratorSettings } from '../engine/orchestrator';
import { sleep } from '../engine/retry';
import { Workspace } from '../workspace/workspace';

export const FAST_SETTINGS: OrchestratorSettings = {
  taskTimeoutMs: 5_000,
  retryBaseMs: 5,
  retryCapMs: 20,
  maxRevisions: 2,
};

export const FAST_MOCK = { latencyMinMs: 0, latencyMaxMs: 5, flakyFailureRate: 0.45 };

export function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'buildflow-test-'));
}

export function options(overrides: Partial<RunOptions> = {}): RunOptions {
  return RunOptionsSchema.parse(overrides);
}

/** Polls `predicate` until it returns a truthy value (or throws after `timeoutMs`). */
export async function waitFor<T>(predicate: () => T | undefined | null | false, timeoutMs = 5_000, label = 'condition'): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await sleep(5);
  }
}

/** Planner returning a fixed plan (lets tests use arbitrary DAG shapes). */
export class FixedPlanner implements Planner {
  constructor(private readonly fixed: PlanSpec) {}
  async plan(_input: PlanInput): Promise<PlanResult> {
    return { plan: this.fixed, source: 'mock', warnings: [] };
  }
}

type Behaviour = (ctx: AgentContext) => Promise<AgentExecution>;

export function output(summary: string, extra: Partial<AgentOutput> = {}): AgentOutput {
  return { summary, artifacts: [{ path: 'out.md', content: `# ${summary}` }], notes: [], ...extra };
}

/**
 * Test runner with per-task scripted behaviour. Records every call and the peak number of
 * concurrently executing tasks.
 */
export class ScriptedRunner implements AgentRunner {
  readonly calls: AgentContext[] = [];
  active = 0;
  peak = 0;
  private readonly behaviours = new Map<string, Behaviour>();

  constructor(private readonly defaultDelayMs = 20) {}

  on(taskKey: string, behaviour: Behaviour): this {
    this.behaviours.set(taskKey, behaviour);
    return this;
  }

  callsFor(taskKey: string): AgentContext[] {
    return this.calls.filter((c) => c.task.key === taskKey);
  }

  async execute(ctx: AgentContext): Promise<AgentExecution> {
    this.calls.push(ctx);
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    try {
      const behaviour = this.behaviours.get(ctx.task.key);
      if (behaviour) return await behaviour(ctx);
      await sleep(this.defaultDelayMs, ctx.signal);
      return {
        output: output(`${ctx.task.key} done`, ctx.task.agentType === 'reviewer' ? { verdict: 'PASS' } : {}),
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    } finally {
      this.active--;
    }
  }
}

export interface Harness {
  dir: string;
  dbFile: string;
  store: Store;
  workspace: Workspace;
  orchestrator: Orchestrator;
  detail(runId: string): RunDetailDTO;
  /** Creates a run, waits for its plan and approves it. */
  startRun(opts?: Partial<RunOptions>, prompt?: string): Promise<string>;
  waitForRun(runId: string, status: string, timeoutMs?: number): Promise<RunDetailDTO>;
  waitForTask(runId: string, key: string, status: string, timeoutMs?: number): Promise<RunDetailDTO>;
  close(): void;
}

export function createHarness(config: {
  runner?: AgentRunner;
  planner?: Planner;
  plan?: PlanSpec;
  settings?: Partial<OrchestratorSettings>;
  dir?: string;
  backends?: AgentBackends;
} = {}): Harness {
  const dir = config.dir ?? makeTempDir();
  const dbFile = path.join(dir, 'test.db');
  const store = new Store(openDatabase(dbFile));
  const workspace = new Workspace(path.join(dir, 'workspaces'));
  const planner = config.planner ?? (config.plan ? new FixedPlanner(config.plan) : new MockPlanner(FAST_MOCK));
  const runner = config.runner ?? new MockAgentRunner(FAST_MOCK);
  const orchestrator = new Orchestrator({
    store,
    workspace,
    backends: config.backends ?? { mock: { planner, runner } },
    settings: { ...FAST_SETTINGS, ...config.settings },
    random: () => 0.5,
  });

  const detail = (runId: string) => orchestrator.getRunDetail(runId);
  const harness: Harness = {
    dir,
    dbFile,
    store,
    workspace,
    orchestrator,
    detail,
    async startRun(opts = {}, prompt = 'Build an expense management application') {
      const run = orchestrator.createRun({ prompt, options: options(opts) });
      await harness.waitForRun(run.id, 'AWAITING_PLAN_APPROVAL');
      orchestrator.approvePlan(run.id);
      return run.id;
    },
    waitForRun(runId, status, timeoutMs = 5_000) {
      return waitFor(() => {
        const d = detail(runId);
        return d.run.status === status ? d : null;
      }, timeoutMs, `run ${status}`);
    },
    waitForTask(runId, key, status, timeoutMs = 5_000) {
      return waitFor(() => {
        const d = detail(runId);
        return d.tasks.find((t) => t.key === key)?.status === status ? d : null;
      }, timeoutMs, `task ${key} ${status}`);
    },
    close() {
      orchestrator.shutdown();
      store.close();
      if (!config.dir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return harness;
}

/** a -> {b, c} -> d : the smallest DAG with a parallel section. */
export const DIAMOND_PLAN: PlanSpec = {
  summary: 'diamond',
  tasks: [
    { key: 'a_task', name: 'A', description: 'root', agentType: 'requirements_analyst', dependsOn: [], requiresApproval: false },
    { key: 'b_task', name: 'B', description: 'left', agentType: 'backend_developer', dependsOn: ['a_task'], requiresApproval: false },
    { key: 'c_task', name: 'C', description: 'right', agentType: 'frontend_developer', dependsOn: ['a_task'], requiresApproval: false },
    { key: 'd_task', name: 'D', description: 'join', agentType: 'test_engineer', dependsOn: ['b_task', 'c_task'], requiresApproval: false },
  ],
};

export const TEMPLATE_PLAN = buildTemplatePlan('Build an expense management application');
