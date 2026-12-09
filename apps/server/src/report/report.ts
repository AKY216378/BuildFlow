import {
  AGENT_LABELS,
  criticalPath,
  type AttemptDTO,
  type HumanAction,
  type HumanIntervention,
  type ReportTask,
  type RunDTO,
  type RunEvent,
  type RunReport,
  type TaskDTO,
} from '@buildflow/shared';

const ms = (iso: string) => Date.parse(iso);

function attemptInterval(a: AttemptDTO, nowMs: number): [number, number] {
  const start = ms(a.startedAt);
  const end = a.finishedAt ? ms(a.finishedAt) : nowMs;
  return [start, Math.max(start, end)];
}

/** Maximum number of attempts that overlapped in time (sweep line over start/end points). */
export function peakConcurrency(attempts: readonly AttemptDTO[], nowMs: number): number {
  const points: [time: number, delta: number][] = [];
  for (const a of attempts) {
    const [start, end] = attemptInterval(a, nowMs);
    points.push([start, +1], [end, -1]);
  }
  // At equal timestamps process ends before starts: back-to-back tasks are not concurrent.
  points.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let current = 0;
  let peak = 0;
  for (const [, delta] of points) {
    current += delta;
    peak = Math.max(peak, current);
  }
  return peak;
}

/** Length of the union of all attempt intervals (time when at least one task was running). */
export function busyTime(attempts: readonly AttemptDTO[], nowMs: number): number {
  const intervals = attempts.map((a) => attemptInterval(a, nowMs)).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curStart = -Infinity;
  let curEnd = -Infinity;
  for (const [start, end] of intervals) {
    if (start > curEnd) {
      if (curEnd > curStart) total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    } else {
      curEnd = Math.max(curEnd, end);
    }
  }
  if (curEnd > curStart) total += curEnd - curStart;
  return total;
}

export function buildReport(input: {
  run: RunDTO;
  tasks: readonly TaskDTO[];
  attempts: readonly AttemptDTO[];
  events: readonly RunEvent[];
  now?: Date;
}): RunReport {
  const { run, tasks, attempts, events } = input;
  const nowMs = (input.now ?? new Date()).getTime();

  const attemptsByTask = new Map<string, AttemptDTO[]>();
  for (const a of attempts) {
    if (!attemptsByTask.has(a.taskId)) attemptsByTask.set(a.taskId, []);
    attemptsByTask.get(a.taskId)!.push(a);
  }

  const activeMsByKey = new Map<string, number>();
  const reportTasks: ReportTask[] = tasks.map((t) => {
    const own = attemptsByTask.get(t.id) ?? [];
    const activeMs = own.reduce((sum, a) => {
      const [start, end] = attemptInterval(a, nowMs);
      return sum + (end - start);
    }, 0);
    activeMsByKey.set(t.key, activeMs);
    const lastFailed = [...own].reverse().find((a) => a.error);
    return {
      key: t.key,
      name: t.name,
      agentType: t.agentType,
      status: t.status,
      dependsOn: t.dependsOn,
      attempts: own.length,
      revisions: t.revision,
      activeMs,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      outputSource: t.outputSource,
      summary: t.output?.summary ?? null,
      artifactPaths: t.output?.artifactPaths ?? [],
      lastError: t.error ?? lastFailed?.error ?? null,
    };
  });

  const critical = criticalPath(tasks, (key) => activeMsByKey.get(key) ?? 0);
  const sumTaskMs = [...activeMsByKey.values()].reduce((a, b) => a + b, 0);
  const startMs = run.startedAt ? ms(run.startedAt) : null;
  const endMs = run.finishedAt ? ms(run.finishedAt) : nowMs;
  const wallClockMs = startMs === null ? null : Math.max(0, endMs - startMs);
  const busyMs = busyTime(attempts, nowMs);

  const humanInterventions: HumanIntervention[] = events
    .filter((e) => e.type === 'human.action')
    .map((e) => ({
      at: e.createdAt,
      action: e.payload.action as HumanAction,
      taskKey: (e.payload.taskKey as string | undefined) ?? null,
      detail: (e.payload.detail as string | undefined) ?? null,
    }));

  const reviewer = [...tasks].reverse().find((t) => t.agentType === 'reviewer' && t.output?.verdict);
  const count = (status: TaskDTO['status']) => tasks.filter((t) => t.status === status).length;
  const recoveredFailures = tasks.filter(
    (t) => t.status === 'SUCCEEDED' && (attemptsByTask.get(t.id) ?? []).some((a) => a.status === 'FAILED'),
  ).length;

  return {
    runId: run.id,
    prompt: run.prompt,
    status: run.status,
    agentMode: run.options.agentMode,
    planSource: run.planSource,
    planSummary: run.plan?.summary ?? null,
    generatedAt: new Date(nowMs).toISOString(),
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    wallClockMs,
    tasks: reportTasks,
    totals: {
      tasks: tasks.length,
      succeeded: count('SUCCEEDED'),
      skipped: count('SKIPPED'),
      failed: count('FAILED'),
      cancelled: count('CANCELLED'),
      attempts: attempts.length,
      // Automatic retries: attempts beyond the first within a retry cycle.
      retries: attempts.filter((a) => a.attempt > 1).length,
      recoveredFailures,
      inputTokens: attempts.reduce((s, a) => s + (a.inputTokens ?? 0), 0),
      outputTokens: attempts.reduce((s, a) => s + (a.outputTokens ?? 0), 0),
      artifacts: reportTasks.reduce((s, t) => s + t.artifactPaths.length, 0),
    },
    criticalPath: { taskKeys: critical.keys, durationMs: critical.duration },
    peakConcurrency: peakConcurrency(attempts, nowMs),
    sumTaskMs,
    busyMs,
    parallelSpeedup: busyMs > 0 ? Math.round((sumTaskMs / busyMs) * 100) / 100 : null,
    humanInterventions,
    verdict: reviewer?.output?.verdict ?? null,
  };
}

function fmtMs(value: number | null): string {
  if (value === null) return '—';
  if (value < 1000) return `${value} ms`;
  const s = value / 1000;
  return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function renderReportMarkdown(report: RunReport): string {
  const lines: string[] = [];
  lines.push(`# BuildFlow execution report`);
  lines.push('');
  lines.push(`**Project:** ${report.prompt}`);
  lines.push('');
  lines.push(`| | |`);
  lines.push(`|---|---|`);
  lines.push(`| Run | \`${report.runId}\` |`);
  lines.push(`| Status | **${report.status}** |`);
  lines.push(`| Agent mode | ${report.agentMode} |`);
  lines.push(`| Plan source | ${report.planSource ?? '—'} |`);
  lines.push(`| Wall clock (incl. human wait) | ${fmtMs(report.wallClockMs)} |`);
  lines.push(`| Busy time (any task executing) | ${fmtMs(report.busyMs)} |`);
  lines.push(`| Sum of task time | ${fmtMs(report.sumTaskMs)} |`);
  lines.push(`| Parallel speedup | ${report.parallelSpeedup ?? '—'}× (sum of task time / busy time; peak ${report.peakConcurrency} concurrent tasks) |`);
  lines.push(`| Critical path | ${report.criticalPath.taskKeys.join(' → ') || '—'} (${fmtMs(report.criticalPath.durationMs)}) |`);
  lines.push(`| Attempts / automatic retries | ${report.totals.attempts} / ${report.totals.retries} |`);
  lines.push(`| Failures recovered | ${report.totals.recoveredFailures} |`);
  lines.push(`| Tokens (in / out) | ${report.totals.inputTokens} / ${report.totals.outputTokens} |`);
  lines.push(`| Final verdict | ${report.verdict ?? '—'} |`);
  lines.push('');
  if (report.planSummary) {
    lines.push(`## Plan`);
    lines.push(report.planSummary);
    lines.push('');
  }
  lines.push(`## Tasks`);
  lines.push('');
  lines.push(`| Task | Agent | Status | Attempts | Revisions | Active time | Output by |`);
  lines.push(`|---|---|---|---|---|---|---|`);
  for (const t of report.tasks) {
    lines.push(
      `| ${cell(t.name)} (\`${t.key}\`) | ${AGENT_LABELS[t.agentType]} | ${t.status} | ${t.attempts} | ${t.revisions} | ${fmtMs(t.activeMs)} | ${t.outputSource ?? '—'} |`,
    );
  }
  lines.push('');
  for (const t of report.tasks) {
    lines.push(`### ${t.name}`);
    if (t.summary) lines.push(t.summary);
    if (t.artifactPaths.length > 0) lines.push('', `Files: ${t.artifactPaths.map((p) => `\`${p}\``).join(', ')}`);
    if (t.lastError) lines.push('', `Last error: \`${t.lastError.code}\` — ${t.lastError.message}`);
    lines.push('');
  }
  lines.push(`## Human interventions`);
  if (report.humanInterventions.length === 0) lines.push('None.');
  for (const h of report.humanInterventions) {
    lines.push(`- ${h.at} — **${h.action}**${h.taskKey ? ` on \`${h.taskKey}\`` : ''}${h.detail ? `: ${cell(h.detail)}` : ''}`);
  }
  lines.push('');
  lines.push(`_Generated ${report.generatedAt}_`);
  return lines.join('\n');
}
