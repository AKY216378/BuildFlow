import { describe, expect, it } from 'vitest';
import {
  computeRanks,
  computeReadyKeys,
  criticalPath,
  descendantsOf,
  findCycle,
  topologicalSort,
  validateDag,
  type DagNode,
  type TaskStatus,
} from '@buildflow/shared';

const n = (key: string, ...dependsOn: string[]): DagNode => ({ key, dependsOn });

describe('validateDag', () => {
  it('accepts a valid DAG', () => {
    expect(validateDag([n('a'), n('b', 'a'), n('c', 'a'), n('d', 'b', 'c')])).toEqual([]);
  });

  it('reports duplicate keys, unknown and self dependencies', () => {
    const issues = validateDag([n('a'), n('a'), n('b', 'zzz'), n('c', 'c')]);
    expect(issues.map((i) => i.code).sort()).toEqual(['DUPLICATE_KEY', 'SELF_DEPENDENCY', 'UNKNOWN_DEPENDENCY']);
  });

  it('reports a cycle with its path', () => {
    const issues = validateDag([n('a', 'c'), n('b', 'a'), n('c', 'b'), n('d')]);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.code).toBe('CYCLE');
    const cycle = issues[0]!.keys;
    expect(cycle[0]).toBe(cycle[cycle.length - 1]); // closed path
    expect(new Set(cycle)).toEqual(new Set(['a', 'b', 'c']));
  });
});

describe('findCycle', () => {
  it('returns null for acyclic graphs', () => {
    expect(findCycle([n('a'), n('b', 'a')])).toBeNull();
  });
  it('finds a two-node cycle', () => {
    expect(findCycle([n('a', 'b'), n('b', 'a')])).toEqual(['a', 'b', 'a']);
  });
});

describe('topologicalSort (Kahn)', () => {
  it('orders dependencies first and breaks ties by input order', () => {
    const { order, remaining } = topologicalSort([n('d', 'b', 'c'), n('c', 'a'), n('b', 'a'), n('a')]);
    expect(remaining).toEqual([]);
    expect(order).toEqual(['a', 'c', 'b', 'd']);
  });
  it('leaves cyclic nodes unordered', () => {
    const { order, remaining } = topologicalSort([n('a'), n('b', 'c'), n('c', 'b')]);
    expect(order).toEqual(['a']);
    expect(remaining.sort()).toEqual(['b', 'c']);
  });
});

describe('computeReadyKeys', () => {
  const t = (key: string, status: TaskStatus, ...dependsOn: string[]) => ({ key, status, dependsOn });

  it('returns pending tasks whose deps all succeeded or were skipped', () => {
    const tasks = [
      t('a', 'SUCCEEDED'),
      t('b', 'SKIPPED'),
      t('c', 'PENDING', 'a', 'b'),
      t('d', 'PENDING', 'c'),
      t('e', 'PENDING'),
    ];
    expect(computeReadyKeys(tasks)).toEqual(['c', 'e']);
  });

  it('blocks on failed, running, awaiting-approval and retrying dependencies', () => {
    for (const status of ['FAILED', 'RUNNING', 'AWAITING_APPROVAL', 'RETRY_WAIT', 'PENDING'] as const) {
      expect(computeReadyKeys([t('a', status), t('b', 'PENDING', 'a')])).not.toContain('b');
    }
  });

  it('never returns tasks that are not PENDING', () => {
    expect(computeReadyKeys([t('a', 'RUNNING'), t('b', 'FAILED')])).toEqual([]);
  });
});

describe('computeRanks / descendantsOf', () => {
  const graph = [n('a'), n('b', 'a'), n('c', 'a'), n('d', 'b', 'c'), n('e', 'd'), n('x')];
  it('ranks by longest dependency chain', () => {
    const ranks = computeRanks(graph);
    expect(Object.fromEntries(ranks)).toEqual({ a: 0, b: 1, c: 1, d: 2, e: 3, x: 0 });
  });
  it('finds transitive dependents', () => {
    expect([...descendantsOf(graph, 'b')].sort()).toEqual(['d', 'e']);
    expect(descendantsOf(graph, 'e').size).toBe(0);
  });
});

describe('criticalPath', () => {
  it('follows the longest weighted chain', () => {
    const weights: Record<string, number> = { a: 1, b: 10, c: 2, d: 1 };
    const result = criticalPath([n('a'), n('b', 'a'), n('c', 'a'), n('d', 'b', 'c')], (k) => weights[k]!);
    expect(result).toEqual({ keys: ['a', 'b', 'd'], duration: 12 });
  });
  it('handles empty graphs and zero weights', () => {
    expect(criticalPath([], () => 1)).toEqual({ keys: [], duration: 0 });
    expect(criticalPath([n('a'), n('b', 'a')], () => 0)).toEqual({ keys: ['a', 'b'], duration: 0 });
  });
});
