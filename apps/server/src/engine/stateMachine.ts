import type { RunStatus, TaskStatus } from '@buildflow/shared';
import { IllegalTransitionError } from './errors';

/**
 * Single source of truth for legal lifecycle transitions. Every status write in the
 * orchestrator goes through assertRunTransition / assertTaskTransition.
 */
export const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  PLANNING: ['AWAITING_PLAN_APPROVAL', 'FAILED', 'CANCELLED'],
  AWAITING_PLAN_APPROVAL: ['RUNNING', 'PLANNING', 'CANCELLED'],
  RUNNING: ['PAUSED', 'NEEDS_ATTENTION', 'COMPLETED', 'CANCELLED'],
  PAUSED: ['RUNNING', 'CANCELLED'],
  NEEDS_ATTENTION: ['RUNNING', 'CANCELLED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  // scheduled | skipped by a human | run cancelled
  PENDING: ['RUNNING', 'SKIPPED', 'CANCELLED'],
  // done | done but gated | transient failure | permanent failure | interrupted by a crash | cancelled
  RUNNING: ['SUCCEEDED', 'AWAITING_APPROVAL', 'RETRY_WAIT', 'FAILED', 'PENDING', 'CANCELLED'],
  // backoff elapsed -> re-queued
  RETRY_WAIT: ['PENDING', 'CANCELLED'],
  // approved | rejected with feedback (re-run) | cancelled
  AWAITING_APPROVAL: ['SUCCEEDED', 'PENDING', 'CANCELLED'],
  // manual retry | skipped | output supplied by a human | cancelled
  FAILED: ['PENDING', 'SKIPPED', 'SUCCEEDED', 'CANCELLED'],
  SUCCEEDED: [],
  SKIPPED: [],
  CANCELLED: [],
};

export function canTransitionRun(from: RunStatus, to: RunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from].includes(to);
}

export function assertRunTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransitionRun(from, to)) throw new IllegalTransitionError('run', from, to);
}

export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransitionTask(from, to)) throw new IllegalTransitionError('task', from, to);
}

export function isTerminalRunStatus(status: RunStatus): boolean {
  return RUN_TRANSITIONS[status].length === 0;
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TASK_TRANSITIONS[status].length === 0;
}
