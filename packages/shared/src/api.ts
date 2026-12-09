import { z } from 'zod';
import {
  ArtifactSchema,
  RunOptionsSchema,
  type AgentMode,
  type AgentType,
  type AttemptStatus,
  type PlanSource,
  type PlanSpec,
  type RunOptions,
  type RunStatus,
  type TaskOutput,
  type TaskStatus,
  type Verdict,
} from './domain';

/* ------------------------------------------------------------------ */
/* Requests                                                            */
/* ------------------------------------------------------------------ */

export const CreateRunRequestSchema = z.object({
  prompt: z.string().trim().min(10, 'Describe the project in at least 10 characters').max(4000),
  // prefault: an omitted `options` is parsed as {} so every field gets its default.
  options: RunOptionsSchema.prefault({}),
});
export type CreateRunRequest = z.input<typeof CreateRunRequestSchema>;

export const RejectTaskRequestSchema = z.object({
  feedback: z.string().trim().min(3, 'Feedback must be at least 3 characters').max(4000),
});
export type RejectTaskRequest = z.infer<typeof RejectTaskRequestSchema>;

export const EditOutputRequestSchema = z.object({
  summary: z.string().trim().min(1).max(8000),
  artifacts: z.array(ArtifactSchema).max(20).optional(),
});
export type EditOutputRequest = z.infer<typeof EditOutputRequestSchema>;

/* ------------------------------------------------------------------ */
/* DTOs                                                                */
/* ------------------------------------------------------------------ */

export interface TaskErrorInfo {
  code: string;
  message: string;
  retryable: boolean;
}

export interface TaskDTO {
  id: string;
  runId: string;
  key: string;
  name: string;
  description: string;
  agentType: AgentType;
  dependsOn: string[];
  requiresApproval: boolean;
  status: TaskStatus;
  /** Attempts used in the current retry cycle (reset by manual retry / rejection). */
  attempt: number;
  maxAttempts: number;
  /** Number of times a human rejected the output and asked for a revision. */
  revision: number;
  feedback: string | null;
  output: TaskOutput | null;
  outputSource: 'agent' | 'human' | null;
  error: TaskErrorInfo | null;
  nextRetryAt: string | null;
  position: number;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface AttemptDTO {
  id: number;
  taskId: string;
  attempt: number;
  revision: number;
  status: AttemptStatus;
  error: TaskErrorInfo | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface RunDTO {
  id: string;
  prompt: string;
  status: RunStatus;
  options: RunOptions;
  plan: PlanSpec | null;
  planSource: PlanSource | null;
  planWarnings: string[];
  error: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface RunSummaryDTO extends RunDTO {
  taskTotal: number;
  taskCounts: Partial<Record<TaskStatus, number>>;
}

export interface RunDetailDTO {
  run: RunDTO;
  tasks: TaskDTO[];
  attempts: AttemptDTO[];
}

export interface ArtifactInfo {
  /** Relative to the run workspace: `<taskKey>/<file path>`. */
  path: string;
  taskKey: string;
  size: number;
}

export interface ServerConfigDTO {
  geminiAvailable: boolean;
  geminiModel: string | null;
  defaultAgentMode: AgentMode;
  limits: { maxConcurrency: number; maxAttempts: number };
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

export const RUN_EVENT_TYPES = [
  'run.created',
  'run.status_changed',
  'run.recovered',
  'plan.generated',
  'plan.updated',
  'task.status_changed',
  'task.attempt_started',
  'task.attempt_succeeded',
  'task.attempt_failed',
  'task.retry_scheduled',
  'human.action',
  'run.report_ready',
] as const;
export type RunEventType = (typeof RUN_EVENT_TYPES)[number];

export const HUMAN_ACTIONS = [
  'approve_plan',
  'edit_plan',
  'regenerate_plan',
  'pause',
  'resume',
  'cancel',
  'approve_task',
  'reject_task',
  'retry_task',
  'skip_task',
  'edit_output',
] as const;
export type HumanAction = (typeof HUMAN_ACTIONS)[number];

export interface RunEvent {
  id: number;
  runId: string;
  taskId: string | null;
  type: RunEventType;
  payload: Record<string, unknown>;
  createdAt: string;
}

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

export interface ReportTask {
  key: string;
  name: string;
  agentType: AgentType;
  status: TaskStatus;
  dependsOn: string[];
  attempts: number;
  revisions: number;
  activeMs: number;
  startedAt: string | null;
  finishedAt: string | null;
  outputSource: 'agent' | 'human' | null;
  summary: string | null;
  artifactPaths: string[];
  lastError: TaskErrorInfo | null;
}

export interface HumanIntervention {
  at: string;
  action: HumanAction;
  taskKey: string | null;
  detail: string | null;
}

export interface RunReport {
  runId: string;
  prompt: string;
  status: RunStatus;
  agentMode: AgentMode;
  planSource: PlanSource | null;
  planSummary: string | null;
  generatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  wallClockMs: number | null;
  tasks: ReportTask[];
  totals: {
    tasks: number;
    succeeded: number;
    skipped: number;
    failed: number;
    cancelled: number;
    attempts: number;
    retries: number;
    recoveredFailures: number;
    inputTokens: number;
    outputTokens: number;
    artifacts: number;
  };
  criticalPath: { taskKeys: string[]; durationMs: number };
  peakConcurrency: number;
  /** Sum of every task's active (attempt) time. */
  sumTaskMs: number;
  /** Time during which at least one task was executing (excludes waiting for humans/backoff). */
  busyMs: number;
  /** sumTaskMs / busyMs: average number of tasks executing in parallel while work was happening. */
  parallelSpeedup: number | null;
  humanInterventions: HumanIntervention[];
  verdict: Verdict | null;
}
