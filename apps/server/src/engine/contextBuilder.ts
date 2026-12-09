import type { TaskDTO } from '@buildflow/shared';
import type { UpstreamArtifact, UpstreamContext } from '../agents/types';
import type { Workspace } from '../workspace/workspace';

/** Context-window budgets (characters) for upstream file contents handed to an agent. */
export const CONTEXT_BUDGET = {
  perFileChars: 12_000,
  upstreamTotalChars: 60_000,
  previousOutputChars: 30_000,
};

function readArtifacts(
  workspace: Workspace,
  runId: string,
  paths: readonly string[],
  budget: { remaining: number },
): UpstreamArtifact[] {
  const result: UpstreamArtifact[] = [];
  for (const path of paths) {
    if (budget.remaining <= 0) break;
    let content: string;
    try {
      content = workspace.readArtifact(runId, path);
    } catch {
      continue; // file removed or never written: skip rather than fail the downstream task
    }
    const take = Math.min(content.length, CONTEXT_BUDGET.perFileChars, budget.remaining);
    budget.remaining -= take;
    result.push({ path, content: content.slice(0, take), truncated: take < content.length });
  }
  return result;
}

/**
 * All ancestors of `task` in breadth-first order: direct dependencies first, then theirs, and
 * so on. Nearest-first ordering gives direct inputs priority within the context budget.
 */
export function ancestorsByDistance(tasks: readonly TaskDTO[], task: TaskDTO): { task: TaskDTO; direct: boolean }[] {
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const seen = new Set<string>();
  const result: { task: TaskDTO; direct: boolean }[] = [];
  let frontier = task.dependsOn;
  let direct = true;
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const key of frontier) {
      const ancestor = byKey.get(key);
      if (!ancestor || seen.has(key)) continue;
      seen.add(key);
      result.push({ task: ancestor, direct });
      next.push(...ancestor.dependsOn);
    }
    frontier = next;
    direct = false;
  }
  return result;
}

/**
 * Blackboard-style agent communication: a task sees the summaries and files of every task it
 * depends on, directly or transitively (nearest first, within a budget), plus a manifest of
 * everything else produced so far in the run.
 *
 * Transitive context matters: e.g. the backend depends on the database design, which depends
 * on the architecture. With direct inputs only, the backend never sees the API contract and
 * invents its own endpoints, breaking the frontend that did follow the contract.
 */
export function buildTaskContext(workspace: Workspace, runId: string, tasks: readonly TaskDTO[], task: TaskDTO) {
  const budget = { remaining: CONTEXT_BUDGET.upstreamTotalChars };
  const included = new Set<string>();

  const upstream: UpstreamContext[] = ancestorsByDistance(tasks, task).map(({ task: dep, direct }) => {
    const relation = direct ? 'direct' : 'transitive';
    if (dep.status === 'SKIPPED') {
      return {
        key: dep.key,
        name: dep.name,
        agentType: dep.agentType,
        relation,
        status: 'SKIPPED',
        summary: null,
        notes: [],
        outputSource: null,
        artifacts: [],
      };
    }
    const artifacts = readArtifacts(workspace, runId, dep.output?.artifactPaths ?? [], budget);
    artifacts.forEach((a) => included.add(a.path));
    return {
      key: dep.key,
      name: dep.name,
      agentType: dep.agentType,
      relation,
      status: 'SUCCEEDED',
      summary: dep.output?.summary ?? null,
      notes: dep.output?.notes ?? [],
      outputSource: dep.outputSource,
      artifacts,
    };
  });

  let artifactManifest: string[] = [];
  try {
    artifactManifest = workspace
      .listArtifacts(runId)
      .map((a) => a.path)
      .filter((p) => !included.has(p) && !p.startsWith(`${task.key}/`));
  } catch {
    artifactManifest = [];
  }

  const previousOutput =
    task.feedback && task.output
      ? {
          summary: task.output.summary,
          artifacts: readArtifacts(workspace, runId, task.output.artifactPaths, {
            remaining: CONTEXT_BUDGET.previousOutputChars,
          }),
        }
      : null;

  return { upstream, artifactManifest, previousOutput };
}
