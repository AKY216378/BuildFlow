import type { RunEvent, RunStatus, TaskStatus } from '@buildflow/shared';

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s % 60)}s`;
}

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatRelative(iso: string, now = Date.now()): string {
  const diff = Math.round((now - Date.parse(iso)) / 1000);
  if (diff < 5) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

export const STATUS_LABEL: Record<RunStatus | TaskStatus, string> = {
  PLANNING: 'Planning',
  AWAITING_PLAN_APPROVAL: 'Plan review',
  RUNNING: 'Running',
  PAUSED: 'Paused',
  NEEDS_ATTENTION: 'Needs attention',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  CANCELLED: 'Cancelled',
  PENDING: 'Pending',
  RETRY_WAIT: 'Retrying',
  AWAITING_APPROVAL: 'Awaiting approval',
  SUCCEEDED: 'Succeeded',
  SKIPPED: 'Skipped',
};

const ACTION_LABEL: Record<string, string> = {
  approve_plan: 'approved the plan',
  edit_plan: 'edited the plan',
  regenerate_plan: 'asked for a new plan',
  pause: 'paused the run',
  resume: 'resumed the run',
  cancel: 'cancelled the run',
  approve_task: 'approved',
  reject_task: 'rejected',
  retry_task: 'retried',
  skip_task: 'skipped',
  edit_output: 'supplied output for',
};

export type EventTone = 'info' | 'good' | 'warn' | 'bad' | 'human';

/** Human-readable one-liner for the activity timeline. */
export function describeEvent(e: RunEvent): { text: string; tone: EventTone } {
  const p = e.payload as Record<string, unknown>;
  const key = typeof p.key === 'string' ? p.key : typeof p.taskKey === 'string' ? p.taskKey : '';
  switch (e.type) {
    case 'run.created':
      return { text: 'Run created', tone: 'info' };
    case 'run.status_changed': {
      const to = p.to as RunStatus;
      const tone: EventTone = to === 'COMPLETED' ? 'good' : to === 'FAILED' || to === 'CANCELLED' ? 'bad' : to === 'NEEDS_ATTENTION' ? 'warn' : 'info';
      return { text: `Run → ${STATUS_LABEL[to] ?? to}${p.reason ? ` — ${String(p.reason)}` : ''}`, tone };
    }
    case 'run.recovered':
      return { text: `Recovered after server restart (${String(p.interruptedTasks)} interrupted task(s) re-queued)`, tone: 'warn' };
    case 'plan.generated': {
      const warnings = Array.isArray(p.warnings) ? p.warnings.length : 0;
      return { text: `Planner produced ${String(p.taskCount)} tasks (source: ${String(p.source)})${warnings ? `, ${warnings} warning(s)` : ''}`, tone: 'info' };
    }
    case 'plan.updated':
      return { text: `Plan updated (${String(p.taskCount)} tasks)`, tone: 'human' };
    case 'task.status_changed': {
      const to = p.to as TaskStatus;
      const tone: EventTone = to === 'SUCCEEDED' ? 'good' : to === 'FAILED' ? 'bad' : to === 'RETRY_WAIT' || to === 'AWAITING_APPROVAL' ? 'warn' : 'info';
      return { text: `${key} → ${STATUS_LABEL[to] ?? to}${p.reason ? ` — ${String(p.reason)}` : ''}`, tone };
    }
    case 'task.attempt_started':
      return { text: `${key}: attempt ${String(p.attempt)}/${String(p.maxAttempts)} started${Number(p.revision) > 0 ? ` (revision ${String(p.revision)})` : ''}`, tone: 'info' };
    case 'task.attempt_succeeded':
      return { text: `${key}: attempt ${String(p.attempt)} succeeded in ${formatDuration(Number(p.durationMs))}`, tone: 'good' };
    case 'task.attempt_failed': {
      const err = p.error as { code?: string; message?: string } | undefined;
      return { text: `${key}: attempt ${String(p.attempt)} failed — ${err?.code ?? 'ERROR'}: ${err?.message ?? ''}`, tone: 'bad' };
    }
    case 'task.retry_scheduled':
      return { text: `${key}: retry #${String(p.nextAttempt)} in ${formatDuration(Number(p.delayMs))} (backoff + jitter)`, tone: 'warn' };
    case 'human.action': {
      const action = String(p.action);
      const label = ACTION_LABEL[action] ?? action;
      const detail = typeof p.detail === 'string' ? ` — “${p.detail}”` : '';
      return { text: `Human ${label}${key ? ` ${key}` : ''}${detail}`, tone: 'human' };
    }
    case 'run.report_ready':
      return { text: `Execution report ready${p.verdict ? ` (verdict: ${String(p.verdict)})` : ''}`, tone: 'good' };
    default:
      return { text: e.type, tone: 'info' };
  }
}
