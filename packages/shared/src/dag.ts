/**
 * Pure DAG algorithms shared by the orchestrator (scheduling, validation, reporting)
 * and the web UI (layout). Edges point from a task to the tasks it depends on.
 */
import { DEPENDENCY_SATISFIED_STATUSES, type TaskStatus } from './domain';

export interface DagNode {
  key: string;
  dependsOn: readonly string[];
}

export type DagIssueCode = 'DUPLICATE_KEY' | 'UNKNOWN_DEPENDENCY' | 'SELF_DEPENDENCY' | 'CYCLE';

export interface DagIssue {
  code: DagIssueCode;
  message: string;
  keys: string[];
}

/** Structural validation: unique keys, known dependencies, no self-edges, no cycles. */
export function validateDag(nodes: readonly DagNode[]): DagIssue[] {
  const issues: DagIssue[] = [];
  const keys = new Set<string>();
  for (const node of nodes) {
    if (keys.has(node.key)) {
      issues.push({ code: 'DUPLICATE_KEY', message: `Duplicate task key "${node.key}"`, keys: [node.key] });
    }
    keys.add(node.key);
  }
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (dep === node.key) {
        issues.push({
          code: 'SELF_DEPENDENCY',
          message: `Task "${node.key}" depends on itself`,
          keys: [node.key],
        });
      } else if (!keys.has(dep)) {
        issues.push({
          code: 'UNKNOWN_DEPENDENCY',
          message: `Task "${node.key}" depends on unknown task "${dep}"`,
          keys: [node.key, dep],
        });
      }
    }
  }
  // Cycle detection is only meaningful once keys and edges are well-formed.
  if (issues.length === 0) {
    const cycle = findCycle(nodes);
    if (cycle) {
      issues.push({
        code: 'CYCLE',
        message: `Dependency cycle: ${cycle.join(' -> ')} (each task depends on the next)`,
        keys: cycle,
      });
    }
  }
  return issues;
}

/**
 * Kahn's algorithm. Ties are broken by input order so the result is deterministic.
 * `remaining` is non-empty iff the graph contains a cycle (those nodes could not be ordered).
 */
export function topologicalSort(nodes: readonly DagNode[]): { order: string[]; remaining: string[] } {
  const index = new Map(nodes.map((n, i) => [n.key, i]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    inDegree.set(node.key, 0);
    dependents.set(node.key, []);
  }
  for (const node of nodes) {
    for (const dep of new Set(node.dependsOn)) {
      if (!index.has(dep)) continue; // unknown deps are reported by validateDag
      inDegree.set(node.key, (inDegree.get(node.key) ?? 0) + 1);
      dependents.get(dep)!.push(node.key);
    }
  }
  const byInputOrder = (a: string, b: string) => index.get(a)! - index.get(b)!;
  const ready = nodes.filter((n) => inDegree.get(n.key) === 0).map((n) => n.key);
  const order: string[] = [];
  while (ready.length > 0) {
    ready.sort(byInputOrder);
    const key = ready.shift()!;
    order.push(key);
    for (const child of dependents.get(key)!) {
      const remainingDeps = inDegree.get(child)! - 1;
      inDegree.set(child, remainingDeps);
      if (remainingDeps === 0) ready.push(child);
    }
  }
  const ordered = new Set(order);
  return { order, remaining: nodes.map((n) => n.key).filter((k) => !ordered.has(k)) };
}

/**
 * Returns one dependency cycle as a closed path (first key repeated at the end),
 * e.g. ["a", "b", "a"] meaning a depends on b which depends on a. Null if acyclic.
 */
export function findCycle(nodes: readonly DagNode[]): string[] | null {
  const deps = new Map(nodes.map((n) => [n.key, n.dependsOn]));
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];

  const visit = (key: string): string[] | null => {
    state.set(key, 'visiting');
    stack.push(key);
    for (const dep of deps.get(key) ?? []) {
      if (!deps.has(dep)) continue;
      const s = state.get(dep);
      if (s === 'visiting') {
        return [...stack.slice(stack.indexOf(dep)), dep];
      }
      if (s === undefined) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(key, 'done');
    return null;
  };

  for (const node of nodes) {
    if (!state.has(node.key)) {
      const found = visit(node.key);
      if (found) return found;
    }
  }
  return null;
}

/** Keys of PENDING tasks whose dependencies are all satisfied (SUCCEEDED or SKIPPED). */
export function computeReadyKeys(
  tasks: readonly { key: string; dependsOn: readonly string[]; status: TaskStatus }[],
): string[] {
  const statusByKey = new Map(tasks.map((t) => [t.key, t.status]));
  return tasks
    .filter(
      (t) =>
        t.status === 'PENDING' &&
        t.dependsOn.every((dep) => {
          const depStatus = statusByKey.get(dep);
          return depStatus !== undefined && DEPENDENCY_SATISFIED_STATUSES.includes(depStatus);
        }),
    )
    .map((t) => t.key);
}

/** Layer index per node = length of the longest dependency chain leading to it (roots are 0). */
export function computeRanks(nodes: readonly DagNode[]): Map<string, number> {
  const deps = new Map(nodes.map((n) => [n.key, n.dependsOn]));
  const ranks = new Map<string, number>();
  const visiting = new Set<string>();
  const rankOf = (key: string): number => {
    const cached = ranks.get(key);
    if (cached !== undefined) return cached;
    if (visiting.has(key)) return 0; // defensive: cycles are rejected elsewhere
    visiting.add(key);
    let rank = 0;
    for (const dep of deps.get(key) ?? []) {
      if (deps.has(dep)) rank = Math.max(rank, rankOf(dep) + 1);
    }
    visiting.delete(key);
    ranks.set(key, rank);
    return rank;
  };
  for (const node of nodes) rankOf(node.key);
  return ranks;
}

/** All transitive dependents of `key` (not including `key`). */
export function descendantsOf(nodes: readonly DagNode[], key: string): Set<string> {
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!dependents.has(dep)) dependents.set(dep, []);
      dependents.get(dep)!.push(node.key);
    }
  }
  const result = new Set<string>();
  const queue = [...(dependents.get(key) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (result.has(next)) continue;
    result.add(next);
    queue.push(...(dependents.get(next) ?? []));
  }
  return result;
}

/**
 * Longest weighted path through the DAG (the chain that bounds total runtime even with
 * unlimited parallelism). Assumes an acyclic graph.
 */
export function criticalPath(
  nodes: readonly DagNode[],
  weight: (key: string) => number,
): { keys: string[]; duration: number } {
  if (nodes.length === 0) return { keys: [], duration: 0 };
  const { order } = topologicalSort(nodes);
  const deps = new Map(nodes.map((n) => [n.key, n.dependsOn]));
  const finish = new Map<string, number>();
  const prev = new Map<string, string | null>();
  for (const key of order) {
    let bestDep: string | null = null;
    let bestFinish = -1;
    for (const dep of deps.get(key) ?? []) {
      const depFinish = finish.get(dep);
      if (depFinish !== undefined && depFinish > bestFinish) {
        bestFinish = depFinish;
        bestDep = dep;
      }
    }
    finish.set(key, Math.max(0, bestFinish) + Math.max(0, weight(key)));
    prev.set(key, bestDep);
  }
  let end = order[0]!;
  // `>=`: on ties prefer the node later in topological order, i.e. the longer chain.
  for (const key of order) if (finish.get(key)! >= finish.get(end)!) end = key;
  const keys: string[] = [];
  for (let cur: string | null = end; cur !== null; cur = prev.get(cur) ?? null) keys.unshift(cur);
  return { keys, duration: finish.get(end)! };
}
