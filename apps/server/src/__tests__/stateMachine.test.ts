import { describe, expect, it } from 'vitest';
import { RUN_STATUSES, TASK_STATUSES, type RunStatus, type TaskStatus } from '@buildflow/shared';
import { IllegalTransitionError } from '../engine/errors';
import {
  assertRunTransition,
  assertTaskTransition,
  canTransitionRun,
  canTransitionTask,
  isTerminalRunStatus,
  isTerminalTaskStatus,
} from '../engine/stateMachine';

const LEGAL_RUN: Array<[RunStatus, RunStatus]> = [
  ['PLANNING', 'AWAITING_PLAN_APPROVAL'],
  ['PLANNING', 'FAILED'],
  ['PLANNING', 'CANCELLED'],
  ['AWAITING_PLAN_APPROVAL', 'RUNNING'],
  ['AWAITING_PLAN_APPROVAL', 'PLANNING'],
  ['AWAITING_PLAN_APPROVAL', 'CANCELLED'],
  ['RUNNING', 'PAUSED'],
  ['RUNNING', 'NEEDS_ATTENTION'],
  ['RUNNING', 'COMPLETED'],
  ['RUNNING', 'CANCELLED'],
  ['PAUSED', 'RUNNING'],
  ['PAUSED', 'CANCELLED'],
  ['NEEDS_ATTENTION', 'RUNNING'],
  ['NEEDS_ATTENTION', 'CANCELLED'],
];

const LEGAL_TASK: Array<[TaskStatus, TaskStatus]> = [
  ['PENDING', 'RUNNING'],
  ['PENDING', 'SKIPPED'],
  ['PENDING', 'CANCELLED'],
  ['RUNNING', 'SUCCEEDED'],
  ['RUNNING', 'AWAITING_APPROVAL'],
  ['RUNNING', 'RETRY_WAIT'],
  ['RUNNING', 'FAILED'],
  ['RUNNING', 'PENDING'],
  ['RUNNING', 'CANCELLED'],
  ['RETRY_WAIT', 'PENDING'],
  ['RETRY_WAIT', 'CANCELLED'],
  ['AWAITING_APPROVAL', 'SUCCEEDED'],
  ['AWAITING_APPROVAL', 'PENDING'],
  ['AWAITING_APPROVAL', 'CANCELLED'],
  ['FAILED', 'PENDING'],
  ['FAILED', 'SKIPPED'],
  ['FAILED', 'SUCCEEDED'],
  ['FAILED', 'CANCELLED'],
];

describe('run state machine', () => {
  it('allows exactly the documented transitions', () => {
    const legal = new Set(LEGAL_RUN.map(([a, b]) => `${a}>${b}`));
    for (const from of RUN_STATUSES) {
      for (const to of RUN_STATUSES) {
        expect(canTransitionRun(from, to), `${from} -> ${to}`).toBe(legal.has(`${from}>${to}`));
      }
    }
  });

  it('throws IllegalTransitionError (HTTP 409) for illegal transitions', () => {
    expect(() => assertRunTransition('COMPLETED', 'RUNNING')).toThrow(IllegalTransitionError);
    try {
      assertRunTransition('PAUSED', 'COMPLETED');
    } catch (err) {
      expect((err as IllegalTransitionError).statusCode).toBe(409);
    }
    expect(() => assertRunTransition('RUNNING', 'PAUSED')).not.toThrow();
  });

  it('treats COMPLETED, FAILED and CANCELLED as terminal', () => {
    expect(RUN_STATUSES.filter(isTerminalRunStatus).sort()).toEqual(['CANCELLED', 'COMPLETED', 'FAILED']);
  });
});

describe('task state machine', () => {
  it('allows exactly the documented transitions', () => {
    const legal = new Set(LEGAL_TASK.map(([a, b]) => `${a}>${b}`));
    for (const from of TASK_STATUSES) {
      for (const to of TASK_STATUSES) {
        expect(canTransitionTask(from, to), `${from} -> ${to}`).toBe(legal.has(`${from}>${to}`));
      }
    }
  });

  it('rejects resurrecting finished tasks', () => {
    expect(() => assertTaskTransition('SUCCEEDED', 'PENDING')).toThrow(IllegalTransitionError);
    expect(() => assertTaskTransition('SKIPPED', 'RUNNING')).toThrow(IllegalTransitionError);
    expect(() => assertTaskTransition('CANCELLED', 'PENDING')).toThrow(IllegalTransitionError);
  });

  it('treats SUCCEEDED, SKIPPED and CANCELLED as terminal', () => {
    expect(TASK_STATUSES.filter(isTerminalTaskStatus).sort()).toEqual(['CANCELLED', 'SKIPPED', 'SUCCEEDED']);
  });
});
