import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* Statuses                                                            */
/* ------------------------------------------------------------------ */

export const RUN_STATUSES = [
  'PLANNING',
  'AWAITING_PLAN_APPROVAL',
  'RUNNING',
  'PAUSED',
  'NEEDS_ATTENTION',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];

export const TASK_STATUSES = [
  'PENDING',
  'RUNNING',
  'RETRY_WAIT',
  'AWAITING_APPROVAL',
  'SUCCEEDED',
  'FAILED',
  'SKIPPED',
  'CANCELLED',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** A dependency in one of these states lets downstream tasks start. */
export const DEPENDENCY_SATISFIED_STATUSES: readonly TaskStatus[] = ['SUCCEEDED', 'SKIPPED'];

export const ATTEMPT_STATUSES = ['RUNNING', 'SUCCEEDED', 'FAILED', 'INTERRUPTED', 'CANCELLED'] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

/* ------------------------------------------------------------------ */
/* Agents & plans                                                      */
/* ------------------------------------------------------------------ */

export const AGENT_TYPES = [
  'requirements_analyst',
  'architect',
  'database_designer',
  'backend_developer',
  'frontend_developer',
  'test_engineer',
  'reviewer',
] as const;
export const AgentTypeSchema = z.enum(AGENT_TYPES);
export type AgentType = z.infer<typeof AgentTypeSchema>;

export const AGENT_LABELS: Record<AgentType, string> = {
  requirements_analyst: 'Requirements Analyst',
  architect: 'Software Architect',
  database_designer: 'Database Designer',
  backend_developer: 'Backend Developer',
  frontend_developer: 'Frontend Developer',
  test_engineer: 'Test Engineer',
  reviewer: 'Reviewer',
};

export const TASK_KEY_REGEX = /^[a-z][a-z0-9_]{1,47}$/;
export const MAX_PLAN_TASKS = 12;

export const PlanTaskSchema = z.object({
  key: z.string().regex(TASK_KEY_REGEX, 'key must be snake_case: lowercase letters, digits, underscores (2-48 chars)'),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(2000),
  agentType: AgentTypeSchema,
  dependsOn: z.array(z.string()).max(MAX_PLAN_TASKS).default([]),
  requiresApproval: z.boolean().default(false),
});
export type PlanTask = z.infer<typeof PlanTaskSchema>;

export const PlanSpecSchema = z.object({
  summary: z.string().trim().max(2000).default(''),
  tasks: z.array(PlanTaskSchema).min(1).max(MAX_PLAN_TASKS),
});
export type PlanSpec = z.infer<typeof PlanSpecSchema>;

export const PLAN_SOURCES = ['llm', 'llm_repaired', 'fallback', 'mock', 'human'] as const;
export type PlanSource = (typeof PLAN_SOURCES)[number];

/* ------------------------------------------------------------------ */
/* Agent output                                                        */
/* ------------------------------------------------------------------ */

export const VERDICTS = ['PASS', 'PASS_WITH_ISSUES', 'FAIL'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const MAX_ARTIFACTS_PER_TASK = 20;
export const MAX_ARTIFACT_BYTES = 200_000;

export const ArtifactSchema = z.object({
  path: z.string().trim().min(1).max(200),
  content: z.string().max(MAX_ARTIFACT_BYTES),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const AgentOutputSchema = z.object({
  summary: z.string().trim().min(1).max(8000),
  artifacts: z.array(ArtifactSchema).max(MAX_ARTIFACTS_PER_TASK).default([]),
  notes: z.array(z.string().max(1000)).max(20).default([]),
  verdict: z.enum(VERDICTS).optional(),
});
export type AgentOutput = z.infer<typeof AgentOutputSchema>;

/** What is persisted for a finished task (artifact contents live in the workspace). */
export interface TaskOutput {
  summary: string;
  /** Paths relative to the run workspace, e.g. `backend_development/src/server.ts`. */
  artifactPaths: string[];
  notes: string[];
  verdict?: Verdict;
}

/* ------------------------------------------------------------------ */
/* Run options                                                         */
/* ------------------------------------------------------------------ */

export const AGENT_MODES = ['mock', 'gemini'] as const;
export type AgentMode = (typeof AGENT_MODES)[number];

export const MOCK_SCENARIOS = ['happy', 'flaky', 'hard_failure'] as const;
export type MockScenario = (typeof MOCK_SCENARIOS)[number];

export const MAX_CONCURRENCY_LIMIT = 4;
export const MAX_ATTEMPTS_LIMIT = 5;

export const RunOptionsSchema = z.object({
  agentMode: z.enum(AGENT_MODES).default('mock'),
  maxConcurrency: z.number().int().min(1).max(MAX_CONCURRENCY_LIMIT).default(3),
  maxAttempts: z.number().int().min(1).max(MAX_ATTEMPTS_LIMIT).default(3),
  mockScenario: z.enum(MOCK_SCENARIOS).default('happy'),
});
export type RunOptions = z.infer<typeof RunOptionsSchema>;
