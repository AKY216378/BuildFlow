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
 * Blackboard-style agent communication: a task sees its direct dependencies' summaries and
 * files (within a budget) plus a manifest of everything else produced so far in the run.
 */
export function buildTaskContext(workspace: Workspace, runId: string, tasks: readonly TaskDTO[], task: TaskDTO) {
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const budget = { remaining: CONTEXT_BUDGET.upstreamTotalChars };
  const included = new Set<string>();

  const upstream: UpstreamContext[] = task.dependsOn.map((key) => {
    const dep = byKey.get(key)!;
    if (dep.status === 'SKIPPED') {
      return {
        key: dep.key,
        name: dep.name,
        agentType: dep.agentType,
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
