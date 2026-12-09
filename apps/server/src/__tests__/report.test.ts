import { describe, expect, it } from 'vitest';
import { RunOptionsSchema, type AttemptDTO, type RunDTO, type TaskDTO } from '@buildflow/shared';
import { buildReport, busyTime, peakConcurrency, renderReportMarkdown } from '../report/report';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

let nextId = 1;
function attempt(taskId: string, start: number, end: number | null, extra: Partial<AttemptDTO> = {}): AttemptDTO {
  return {
    id: nextId++,
    taskId,
    attempt: 1,
    revision: 0,
    status: 'SUCCEEDED',
    error: null,
    startedAt: iso(start),
    finishedAt: end === null ? null : iso(end),
    durationMs: end === null ? null : end - start,
    inputTokens: 100,
    outputTokens: 50,
    ...extra,
  };
}

function task(key: string, dependsOn: string[], extra: Partial<TaskDTO> = {}): TaskDTO {
  return {
    id: `run:${key}`,
    runId: 'run',
    key,
    name: key.toUpperCase(),
    description: key,
    agentType: 'backend_developer',
    dependsOn,
    requiresApproval: false,
    status: 'SUCCEEDED',
    attempt: 1,
    maxAttempts: 3,
    revision: 0,
    feedback: null,
    output: { summary: `${key} summary`, artifactPaths: [`${key}/out.md`], notes: [] },
    outputSource: 'agent',
    error: null,
    nextRetryAt: null,
    position: 0,
    startedAt: null,
    finishedAt: null,
    updatedAt: iso(0),
    ...extra,
  };
}

describe('interval metrics', () => {
  it('computes peak concurrency (back-to-back is not concurrent)', () => {
    expect(peakConcurrency([attempt('a', 0, 10), attempt('b', 10, 20)], T0)).toBe(1);
    expect(peakConcurrency([attempt('a', 0, 10), attempt('b', 5, 20), attempt('c', 6, 8)], T0)).toBe(3);
  });

  it('computes busy time as the union of intervals', () => {
    expect(busyTime([attempt('a', 0, 10), attempt('b', 5, 20), attempt('c', 30, 40)], T0)).toBe(30);
    expect(busyTime([], T0)).toBe(0);
  });
});

describe('buildReport', () => {
  it('summarises a diamond run with retries and a human intervention', () => {
    const run: RunDTO = {
      id: 'run',
      prompt: 'Build X',
      status: 'COMPLETED',
      options: RunOptionsSchema.parse({}),
      plan: null,
      planSource: 'mock',
      planWarnings: [],
      error: null,
      createdAt: iso(0),
      updatedAt: iso(0),
      startedAt: iso(0),
      finishedAt: iso(100),
    };
    const tasks = [
      task('a', []),
      task('b', ['a']),
      task('c', ['a'], { agentType: 'reviewer', output: { summary: 'ok', artifactPaths: [], notes: [], verdict: 'PASS' } }),
      task('d', ['b', 'c']),
    ];
    const attempts = [
      attempt('run:a', 0, 10),
      attempt('run:b', 10, 20, { status: 'FAILED', error: { code: 'X', message: 'boom', retryable: true } }),
      attempt('run:b', 25, 60, { attempt: 2 }),
      attempt('run:c', 10, 30),
      attempt('run:d', 60, 70),
    ];
    const events = [
      { id: 1, runId: 'run', taskId: null, type: 'human.action' as const, payload: { action: 'approve_plan' }, createdAt: iso(0) },
    ];
    const report = buildReport({ run, tasks, attempts, events, now: new Date(T0 + 1000) });

    expect(report.criticalPath).toEqual({ taskKeys: ['a', 'b', 'd'], durationMs: 10 + 45 + 10 });
    expect(report.totals).toMatchObject({ tasks: 4, succeeded: 4, attempts: 5, retries: 1, recoveredFailures: 1, inputTokens: 500, artifacts: 3 });
    expect(report.peakConcurrency).toBe(2);
    expect(report.sumTaskMs).toBe(10 + 45 + 20 + 10);
    expect(report.busyMs).toBe(70); // [0,30] ∪ [25,60] ∪ [60,70] = [0,70]
    expect(report.parallelSpeedup).toBeCloseTo(85 / 70, 2);
    expect(report.wallClockMs).toBe(100);
    expect(report.verdict).toBe('PASS');
    expect(report.humanInterventions).toEqual([{ at: iso(0), action: 'approve_plan', taskKey: null, detail: null }]);

    const md = renderReportMarkdown(report);
    expect(md).toContain('# BuildFlow execution report');
    expect(md).toContain('a → b → d');
  });
});
