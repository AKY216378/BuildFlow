import { afterEach, describe, expect, it } from 'vitest';
import type { PlanSpec, RunEvent } from '@buildflow/shared';
import { ConflictError, ValidationError } from '../engine/errors';
import { AgentError, sleep } from '../engine/retry';
import {
  createHarness,
  DIAMOND_PLAN,
  makeTempDir,
  options,
  output,
  ScriptedRunner,
  TEMPLATE_PLAN,
  waitFor,
  type Harness,
} from './helpers';

let h: Harness | undefined;
afterEach(() => {
  h?.close();
  h = undefined;
});

const startedAt = (h: Harness, runId: string, key: string) =>
  Date.parse(h.store.listAttempts(runId).find((a) => a.taskId === `${runId}:${key}`)!.startedAt);
const finishedAt = (h: Harness, runId: string, key: string) => Date.parse(h.detail(runId).tasks.find((t) => t.key === key)!.finishedAt!);

function independentPlan(count: number): PlanSpec {
  return {
    summary: 'fan-out',
    tasks: Array.from({ length: count }, (_, i) => ({
      key: `task_${i}`,
      name: `Task ${i}`,
      description: 'independent',
      agentType: 'backend_developer' as const,
      dependsOn: [],
      requiresApproval: false,
    })),
  };
}

describe('planning', () => {
  it('moves PLANNING -> AWAITING_PLAN_APPROVAL with the generated plan', async () => {
    h = createHarness();
    const run = h.orchestrator.createRun({ prompt: 'Build an expense management application', options: options() });
    expect(run.status).toBe('PLANNING');
    const d = await h.waitForRun(run.id, 'AWAITING_PLAN_APPROVAL');
    expect(d.run.planSource).toBe('mock');
    expect(d.run.plan!.tasks).toHaveLength(7);
    expect(d.tasks).toHaveLength(0); // tasks are materialised only on approval
  });

  it('validates plan edits and records them as human edits', async () => {
    h = createHarness();
    const run = h.orchestrator.createRun({ prompt: 'Build an expense management application', options: options() });
    await h.waitForRun(run.id, 'AWAITING_PLAN_APPROVAL');
    const cyclic = { summary: '', tasks: [{ ...DIAMOND_PLAN.tasks[0]!, dependsOn: ['d_task'] }, ...DIAMOND_PLAN.tasks.slice(1)] };
    expect(() => h!.orchestrator.updatePlan(run.id, cyclic)).toThrow(ValidationError);
    const updated = h.orchestrator.updatePlan(run.id, DIAMOND_PLAN);
    expect(updated.planSource).toBe('human');
    expect(updated.plan!.tasks.map((t) => t.key)).toEqual(['a_task', 'b_task', 'c_task', 'd_task']);
  });

  it('can regenerate the plan and rejects plan actions in the wrong state', async () => {
    h = createHarness();
    const run = h.orchestrator.createRun({ prompt: 'Build an expense management application', options: options() });
    await h.waitForRun(run.id, 'AWAITING_PLAN_APPROVAL');
    expect(h.orchestrator.regeneratePlan(run.id).status).toBe('PLANNING');
    await h.waitForRun(run.id, 'AWAITING_PLAN_APPROVAL');
    h.orchestrator.approvePlan(run.id);
    expect(() => h!.orchestrator.approvePlan(run.id)).toThrow(ConflictError);
    expect(() => h!.orchestrator.updatePlan(run.id, DIAMOND_PLAN)).toThrow(ConflictError);
  });

  it('rejects agent modes that are not configured', () => {
    h = createHarness();
    expect(() => h!.orchestrator.createRun({ prompt: 'Build something nice', options: options({ agentMode: 'gemini' }) })).toThrow(
      /not available/,
    );
  });
});

describe('scheduling', () => {
  it('runs the template DAG to completion respecting dependencies', async () => {
    const runner = new ScriptedRunner(20);
    h = createHarness({ runner, plan: TEMPLATE_PLAN });
    const runId = await h.startRun();
    await h.waitForTask(runId, 'final_verification', 'AWAITING_APPROVAL');
    h.orchestrator.approveTask(runId, 'final_verification');
    const d = await h.waitForRun(runId, 'COMPLETED');

    for (const task of d.tasks) {
      for (const dep of task.dependsOn) {
        expect(startedAt(h, runId, task.key), `${task.key} after ${dep}`).toBeGreaterThanOrEqual(finishedAt(h, runId, dep));
      }
    }
    // database/backend and frontend tracks overlap after architecture.
    expect(runner.peak).toBe(2);
    expect(d.run.finishedAt).not.toBeNull();
    const report = h.orchestrator.getReport(runId);
    expect(report.status).toBe('COMPLETED');
    expect(report.verdict).toBe('PASS');
    expect(report.criticalPath.taskKeys[0]).toBe('requirements_analysis');
  });

  it('never exceeds maxConcurrency', async () => {
    const runner = new ScriptedRunner(25);
    h = createHarness({ runner, plan: independentPlan(6) });
    const runId = await h.startRun({ maxConcurrency: 2 });
    await h.waitForRun(runId, 'COMPLETED');
    expect(runner.peak).toBe(2);
    expect(runner.calls).toHaveLength(6);
  });

  it('passes upstream outputs and artifacts downstream (blackboard)', async () => {
    const runner = new ScriptedRunner(5);
    h = createHarness({ runner, plan: DIAMOND_PLAN });
    const runId = await h.startRun();
    await h.waitForRun(runId, 'COMPLETED');
    const joinCtx = runner.callsFor('d_task')[0]!;
    // Direct dependencies first, then transitive ancestors (each once, even via two paths).
    expect(joinCtx.upstream.map((u) => [u.key, u.relation])).toEqual([
      ['b_task', 'direct'],
      ['c_task', 'direct'],
      ['a_task', 'transitive'],
    ]);
    expect(joinCtx.upstream[0]!.summary).toBe('b_task done');
    expect(joinCtx.upstream[0]!.artifacts[0]).toMatchObject({ path: 'b_task/out.md', content: '# b_task done' });
    expect(joinCtx.artifactManifest).toEqual([]);
    // Siblings that are not ancestors only appear in the manifest.
    expect(runner.callsFor('b_task')[0]!.artifactManifest).toEqual([]);
    expect(h.workspace.listArtifacts(runId)).toHaveLength(4);
  });

  it('gives agents the files of transitive ancestors (e.g. backend sees the architecture API contract)', async () => {
    const runner = new ScriptedRunner(5).on('architecture_design', async () => ({
      output: { summary: 'contract', artifacts: [{ path: 'api-contract.md', content: 'GET /api/budgets' }], notes: [] },
    }));
    h = createHarness({ runner, plan: TEMPLATE_PLAN });
    const runId = await h.startRun();
    await h.waitForTask(runId, 'final_verification', 'AWAITING_APPROVAL');
    const backendCtx = runner.callsFor('backend_development')[0]!;
    // backend -> database_design -> architecture_design: the contract is two hops away.
    const architecture = backendCtx.upstream.find((u) => u.key === 'architecture_design')!;
    expect(architecture.relation).toBe('transitive');
    expect(architecture.artifacts[0]).toMatchObject({ path: 'architecture_design/api-contract.md', content: 'GET /api/budgets' });
    expect(backendCtx.upstream[0]!.key).toBe('database_design');
    // frontend_development is a parallel sibling, not an ancestor: manifest only.
    expect(backendCtx.upstream.some((u) => u.key === 'frontend_development')).toBe(false);
  });
});

describe('retries', () => {
  it('retries transient failures with backoff and then succeeds', async () => {
    let calls = 0;
    const runner = new ScriptedRunner(5).on('b_task', async () => {
      calls++;
      if (calls < 3) throw new AgentError('UPSTREAM_UNAVAILABLE', `flaky ${calls}`, true);
      return { output: output('b ok') };
    });
    h = createHarness({ runner, plan: DIAMOND_PLAN });
    const runId = await h.startRun({ maxAttempts: 3 });
    const d = await h.waitForRun(runId, 'COMPLETED');
    const b = d.tasks.find((t) => t.key === 'b_task')!;
    expect(b.attempt).toBe(3);
    expect(d.attempts.filter((a) => a.taskId === b.id).map((a) => a.status)).toEqual(['FAILED', 'FAILED', 'SUCCEEDED']);
    const events = h.orchestrator.listEvents(runId);
    expect(events.filter((e) => e.type === 'task.retry_scheduled')).toHaveLength(2);
    // the second attempt is told why the first one failed
    expect(runner.callsFor('b_task')[1]!.previousError).toBe('flaky 1');
  });

  it('does not retry non-retryable errors', async () => {
    const runner = new ScriptedRunner(5).on('b_task', async () => {
      throw new AgentError('AUTH', 'invalid key', false);
    });
    h = createHarness({ runner, plan: DIAMOND_PLAN });
    const runId = await h.startRun({ maxAttempts: 3 });
    const d = await h.waitForRun(runId, 'NEEDS_ATTENTION');
    const b = d.tasks.find((t) => t.key === 'b_task')!;
    expect(b.status).toBe('FAILED');
    expect(b.attempt).toBe(1);
    expect(b.error).toMatchObject({ code: 'AUTH', retryable: false });
  });

  it('times out hung attempts even if the agent ignores the abort signal', async () => {
    let calls = 0;
    const runner = new ScriptedRunner(5).on('a_task', async () => {
      calls++;
      if (calls === 1) return new Promise(() => {}); // hangs forever
      return { output: output('a ok') };
    });
    h = createHarness({ runner, plan: DIAMOND_PLAN, settings: { taskTimeoutMs: 60 } });
    const runId = await h.startRun();
    const d = await h.waitForRun(runId, 'COMPLETED');
    expect(d.attempts.find((a) => a.taskId === `${runId}:a_task`)!.error?.code).toBe('TIMEOUT');
  });

  it('treats invalid agent output as a retryable failure', async () => {
    let calls = 0;
    const runner = new ScriptedRunner(5).on('a_task', async () => {
      calls++;
      if (calls === 1) return { output: { summary: '', artifacts: [], notes: [] } }; // empty summary is invalid
      return { output: output('a ok') };
    });
    h = createHarness({ runner, plan: DIAMOND_PLAN });
    const runId = await h.startRun();
    const d = await h.waitForRun(runId, 'COMPLETED');
    expect(d.attempts.find((a) => a.taskId === `${runId}:a_task`)!.error?.code).toBe('INVALID_OUTPUT');
  });
});

describe('failure handling and human intervention', () => {
  const failingRunner = () =>
    new ScriptedRunner(5).on('b_task', async () => {
      throw new AgentError('BUILD_FAILED', 'does not compile', true);
    });

  it('keeps independent branches running and then waits for a human', async () => {
    h = createHarness({ runner: failingRunner(), plan: DIAMOND_PLAN });
    const runId = await h.startRun({ maxAttempts: 2 });
    const d = await h.waitForRun(runId, 'NEEDS_ATTENTION');
    const status = Object.fromEntries(d.tasks.map((t) => [t.key, t.status]));
    expect(status).toEqual({ a_task: 'SUCCEEDED', b_task: 'FAILED', c_task: 'SUCCEEDED', d_task: 'PENDING' });
    const reason = h.orchestrator.listEvents(runId).filter((e) => e.type === 'run.status_changed').at(-1)!.payload.reason;
    expect(reason).toMatch(/b_task \(FAILED\)/);
  });

  it('manual retry resets the attempt budget and resumes the run', async () => {
    let fail = true;
    const runner = new ScriptedRunner(5).on('b_task', async () => {
      if (fail) throw new AgentError('BUILD_FAILED', 'does not compile', true);
      return { output: output('fixed') };
    });
    h = createHarness({ runner, plan: DIAMOND_PLAN });
    const runId = await h.startRun({ maxAttempts: 2 });
    await h.waitForRun(runId, 'NEEDS_ATTENTION');
    fail = false;
    const after = h.orchestrator.retryTask(runId, 'b_task');
    expect(after.run.status).toBe('RUNNING');
    expect(after.tasks.find((t) => t.key === 'b_task')!.attempt).toBe(0);
    const d = await h.waitForRun(runId, 'COMPLETED');
    expect(d.tasks.find((t) => t.key === 'b_task')!.output!.summary).toBe('fixed');
    expect(h.orchestrator.getReport(runId).humanInterventions.map((x) => x.action)).toEqual(['approve_plan', 'retry_task']);
  });

  it('skip lets dependents proceed and tells them the input was skipped', async () => {
    const runner = failingRunner();
    h = createHarness({ runner, plan: DIAMOND_PLAN });
    const runId = await h.startRun({ maxAttempts: 1 });
    await h.waitForRun(runId, 'NEEDS_ATTENTION');
    h.orchestrator.skipTask(runId, 'b_task');
    const d = await h.waitForRun(runId, 'COMPLETED');
    expect(d.tasks.find((t) => t.key === 'b_task')!.status).toBe('SKIPPED');
    const joinCtx = runner.callsFor('d_task')[0]!;
    expect(joinCtx.upstream.find((u) => u.key === 'b_task')!.status).toBe('SKIPPED');
  });

  it('a human can supply the output of a failed task', async () => {
    const runner = failingRunner();
    h = createHarness({ runner, plan: DIAMOND_PLAN });
    const runId = await h.startRun({ maxAttempts: 1 });
    await h.waitForRun(runId, 'NEEDS_ATTENTION');
    h.orchestrator.editTaskOutput(runId, 'b_task', {
      summary: 'Hand-written backend',
      artifacts: [{ path: 'server.ts', content: 'export const ok = true;' }],
    });
    const d = await h.waitForRun(runId, 'COMPLETED');
    const b = d.tasks.find((t) => t.key === 'b_task')!;
    expect(b).toMatchObject({ status: 'SUCCEEDED', outputSource: 'human', error: null });
    expect(h.workspace.readArtifact(runId, 'b_task/server.ts')).toBe('export const ok = true;');
    const joinCtx = runner.callsFor('d_task')[0]!;
    expect(joinCtx.upstream.find((u) => u.key === 'b_task')).toMatchObject({ summary: 'Hand-written backend', outputSource: 'human' });
  });

  it('rejects task commands in invalid states', async () => {
    h = createHarness({ runner: new ScriptedRunner(5), plan: DIAMOND_PLAN });
    const runId = await h.startRun();
    await h.waitForRun(runId, 'COMPLETED');
    expect(() => h!.orchestrator.retryTask(runId, 'a_task')).toThrow(ConflictError);
    expect(() => h!.orchestrator.approveTask(runId, 'a_task')).toThrow(ConflictError);
    expect(() => h!.orchestrator.skipTask(runId, 'ghost_task')).toThrow(/Run is COMPLETED/);
  });
});

describe('approval gates', () => {
  const gatedPlan: PlanSpec = {
    summary: 'gated',
    tasks: [
      { ...DIAMOND_PLAN.tasks[0]! },
      { key: 'review', name: 'Review', description: 'final', agentType: 'reviewer', dependsOn: ['a_task'], requiresApproval: true },
    ],
  };

  it('pauses gated output for approval, blocking downstream until approved', async () => {
    h = createHarness({ runner: new ScriptedRunner(5), plan: gatedPlan });
    const runId = await h.startRun();
    const d = await h.waitForRun(runId, 'NEEDS_ATTENTION');
    expect(d.tasks.find((t) => t.key === 'review')!.status).toBe('AWAITING_APPROVAL');
    h.orchestrator.approveTask(runId, 'review');
    await h.waitForRun(runId, 'COMPLETED');
  });

  it('rejection re-runs the agent with feedback and its previous output, up to the revision limit', async () => {
    const runner = new ScriptedRunner(5);
    h = createHarness({ runner, plan: gatedPlan, settings: { maxRevisions: 1 } });
    const runId = await h.startRun();
    await h.waitForTask(runId, 'review', 'AWAITING_APPROVAL');

    h.orchestrator.rejectTask(runId, 'review', 'Cover the security requirements');
    const d = await waitFor(() => {
      const x = h!.detail(runId);
      const review = x.tasks.find((t) => t.key === 'review')!;
      return review.status === 'AWAITING_APPROVAL' && review.revision === 1 ? x : null;
    });
    expect(d.tasks.find((t) => t.key === 'review')!.feedback).toBe('Cover the security requirements');
    const revisionCtx = runner.callsFor('review')[1]!;
    expect(revisionCtx.feedback).toBe('Cover the security requirements');
    expect(revisionCtx.previousOutput?.summary).toBe('review done');
    expect(revisionCtx.previousOutput?.artifacts[0]?.path).toBe('review/out.md');

    expect(() => h!.orchestrator.rejectTask(runId, 'review', 'again please')).toThrow(/revision limit/);
    h.orchestrator.approveTask(runId, 'review');
    await h.waitForRun(runId, 'COMPLETED');
  });
});

describe('pause, resume and cancel', () => {
  it('pause lets in-flight work finish but starts nothing new', async () => {
    const runner = new ScriptedRunner(60);
    h = createHarness({ runner, plan: DIAMOND_PLAN });
    const runId = await h.startRun();
    await h.waitForTask(runId, 'a_task', 'RUNNING');
    h.orchestrator.pauseRun(runId);
    await h.waitForTask(runId, 'a_task', 'SUCCEEDED');
    await sleep(100);
    const paused = h.detail(runId);
    expect(paused.run.status).toBe('PAUSED');
    expect(paused.tasks.filter((t) => t.status === 'RUNNING')).toHaveLength(0);
    expect(runner.calls).toHaveLength(1);

    h.orchestrator.resumeRun(runId);
    await h.waitForRun(runId, 'COMPLETED');
    expect(() => h!.orchestrator.resumeRun(runId)).toThrow(ConflictError);
  });

  it('cancel aborts in-flight agents and finalises every task', async () => {
    let aborted = false;
    const runner = new ScriptedRunner(5).on('b_task', async (ctx) => {
      await new Promise((_, reject) =>
        ctx.signal.addEventListener('abort', () => {
          aborted = true;
          reject(ctx.signal.reason);
        }),
      );
      throw new Error('unreachable');
    });
    h = createHarness({ runner, plan: DIAMOND_PLAN });
    const runId = await h.startRun();
    await h.waitForTask(runId, 'b_task', 'RUNNING');
    h.orchestrator.cancelRun(runId);
    await waitFor(() => aborted, 2_000, 'abort');
    await sleep(30);
    const d = h.detail(runId);
    expect(d.run.status).toBe('CANCELLED');
    expect(Object.fromEntries(d.tasks.map((t) => [t.key, t.status]))).toMatchObject({
      a_task: 'SUCCEEDED',
      b_task: 'CANCELLED',
      d_task: 'CANCELLED',
    });
    expect(d.attempts.find((a) => a.taskId === `${runId}:b_task`)!.status).toBe('CANCELLED');
    expect(h.orchestrator.getReport(runId).status).toBe('CANCELLED');
    expect(() => h!.orchestrator.cancelRun(runId)).toThrow(ConflictError);
  });
});

describe('checkpointing and crash recovery', () => {
  it('resumes a run after the process dies mid-execution without redoing finished work', async () => {
    const dir = makeTempDir();
    const slowRunner = new ScriptedRunner(5).on('b_task', (ctx) => sleep(10_000, ctx.signal).then(() => ({ output: output('never') })));
    const first = createHarness({ runner: slowRunner, plan: DIAMOND_PLAN, dir });
    const runId = await first.startRun();
    await first.waitForTask(runId, 'c_task', 'SUCCEEDED');
    await first.waitForTask(runId, 'b_task', 'RUNNING');
    first.close(); // simulated crash: in-memory state is gone, DB still says b_task RUNNING

    const runner = new ScriptedRunner(5);
    h = createHarness({ runner, plan: DIAMOND_PLAN, dir });
    expect(h.detail(runId).tasks.find((t) => t.key === 'b_task')!.status).toBe('RUNNING');
    const { recoveredRuns } = h.orchestrator.recover();
    expect(recoveredRuns).toBe(1);
    const d = await h.waitForRun(runId, 'COMPLETED');

    // Only the interrupted task and its dependent ran again in the new process.
    expect(runner.calls.map((c) => c.task.key).sort()).toEqual(['b_task', 'd_task']);
    const bAttempts = d.attempts.filter((a) => a.taskId === `${runId}:b_task`).map((a) => a.status);
    expect(bAttempts).toEqual(['INTERRUPTED', 'SUCCEEDED']);
    const recovered = h.orchestrator.listEvents(runId).find((e: RunEvent) => e.type === 'run.recovered')!;
    expect(recovered.payload).toMatchObject({ interruptedTasks: 1 });
  });

  it('re-arms pending retry timers after a restart', async () => {
    const dir = makeTempDir();
    const flaky = new ScriptedRunner(5).on('a_task', async () => {
      throw new AgentError('UPSTREAM_UNAVAILABLE', 'flaky', true);
    });
    const first = createHarness({ runner: flaky, plan: DIAMOND_PLAN, dir, settings: { retryBaseMs: 400, retryCapMs: 400 } });
    const runId = await first.startRun();
    await first.waitForTask(runId, 'a_task', 'RETRY_WAIT');
    first.close();

    h = createHarness({ runner: new ScriptedRunner(5), plan: DIAMOND_PLAN, dir });
    h.orchestrator.recover();
    await h.waitForRun(runId, 'COMPLETED');
    expect(h.detail(runId).tasks.find((t) => t.key === 'a_task')!.attempt).toBe(2);
  });

  it('restarts planning for runs that were still planning', async () => {
    const dir = makeTempDir();
    const first = createHarness({ dir });
    const run = first.orchestrator.createRun({ prompt: 'Build an expense management application', options: options() });
    first.close(); // before the planner returned

    h = createHarness({ dir });
    h.orchestrator.recover();
    await h.waitForRun(run.id, 'AWAITING_PLAN_APPROVAL');
  });
});

describe('mock scenarios', () => {
  it('hard_failure needs exactly one manual retry; flaky recovers on its own', async () => {
    h = createHarness();
    const hard = await h.startRun({ mockScenario: 'hard_failure', maxAttempts: 2 });
    const d = await h.waitForRun(hard, 'NEEDS_ATTENTION');
    expect(d.tasks.find((t) => t.key === 'backend_development')!.status).toBe('FAILED');
    h.orchestrator.retryTask(hard, 'backend_development');
    await h.waitForTask(hard, 'final_verification', 'AWAITING_APPROVAL');
    h.orchestrator.approveTask(hard, 'final_verification');
    await h.waitForRun(hard, 'COMPLETED');

    const flaky = await h.startRun({ mockScenario: 'flaky' });
    await h.waitForTask(flaky, 'final_verification', 'AWAITING_APPROVAL');
    const flakyDetail = h.detail(flaky);
    expect(flakyDetail.tasks.filter((t) => t.status === 'FAILED')).toHaveLength(0);
  });
});
