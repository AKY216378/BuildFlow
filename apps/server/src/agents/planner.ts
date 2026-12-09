import {
  AGENT_TYPES,
  MAX_PLAN_TASKS,
  PlanSpecSchema,
  validateDag,
  type PlanSpec,
} from '@buildflow/shared';
import { withRetries, type BackoffPolicy } from '../engine/retry';
import { AGENT_PROFILES } from './profiles';
import type { LlmClient, PlanInput, PlanResult, Planner } from './types';

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

export type PlanValidation = { ok: true; plan: PlanSpec } | { ok: false; errors: string[] };

/**
 * Schema validation (zod) + structural DAG validation. Dependency lists are de-duplicated
 * as a harmless normalisation; everything else that is wrong is reported, never guessed.
 */
export function validatePlan(input: unknown): PlanValidation {
  const parsed = PlanSpecSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.length > 0 ? i.path.join('.') : '(root)'}: ${i.message}`),
    };
  }
  const plan: PlanSpec = {
    ...parsed.data,
    tasks: parsed.data.tasks.map((t) => ({ ...t, dependsOn: [...new Set(t.dependsOn)] })),
  };
  const issues = validateDag(plan.tasks);
  if (issues.length > 0) return { ok: false, errors: issues.map((i) => i.message) };
  return { ok: true, plan };
}

/* ------------------------------------------------------------------ */
/* Fallback template                                                   */
/* ------------------------------------------------------------------ */

/**
 * Deterministic plan used by mock mode and whenever the LLM cannot produce a valid DAG.
 * Shape: requirements -> architecture -> {database -> backend, frontend} -> testing -> verification
 */
export function buildTemplatePlan(prompt: string): PlanSpec {
  const brief = prompt.length > 160 ? `${prompt.slice(0, 157)}...` : prompt;
  return {
    summary: `Standard full-stack delivery pipeline for: "${brief}". Database/backend and frontend tracks run in parallel after architecture, then converge for integration testing and a gated final verification.`,
    tasks: [
      {
        key: 'requirements_analysis',
        name: 'Requirement Analysis',
        description: 'Turn the project brief into numbered functional/non-functional requirements, user stories and acceptance criteria.',
        agentType: 'requirements_analyst',
        dependsOn: [],
        requiresApproval: false,
      },
      {
        key: 'architecture_design',
        name: 'Architecture & API Contract',
        description: 'Choose the tech stack, define components and data flow, and specify the REST API contract used by backend and frontend.',
        agentType: 'architect',
        dependsOn: ['requirements_analysis'],
        requiresApproval: false,
      },
      {
        key: 'database_design',
        name: 'Database Design',
        description: 'Design the relational schema (DDL with constraints and indexes) that supports every requirement and API endpoint.',
        agentType: 'database_designer',
        dependsOn: ['architecture_design'],
        requiresApproval: false,
      },
      {
        key: 'backend_development',
        name: 'Backend Development',
        description: 'Implement the API server, business logic, validation and data access according to the API contract and schema.',
        agentType: 'backend_developer',
        dependsOn: ['database_design'],
        requiresApproval: false,
      },
      {
        key: 'frontend_development',
        name: 'Frontend Development',
        description: 'Implement the UI (pages, components, API client) against the API contract.',
        agentType: 'frontend_developer',
        dependsOn: ['architecture_design'],
        requiresApproval: false,
      },
      {
        key: 'integration_testing',
        name: 'Integration Testing',
        description: 'Write a requirement-traced test plan and integration tests covering backend and frontend together.',
        agentType: 'test_engineer',
        dependsOn: ['backend_development', 'frontend_development'],
        requiresApproval: false,
      },
      {
        key: 'final_verification',
        name: 'Final Verification',
        description: 'Review all deliverables against the requirements, list defects and risks, and issue a release verdict.',
        agentType: 'reviewer',
        dependsOn: ['integration_testing'],
        requiresApproval: true,
      },
    ],
  };
}

/* ------------------------------------------------------------------ */
/* LLM planner                                                         */
/* ------------------------------------------------------------------ */

export const PLAN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'Two or three sentences describing the delivery strategy.' },
    tasks: {
      type: 'array',
      description: `Between 4 and ${MAX_PLAN_TASKS} tasks forming a DAG.`,
      items: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Unique snake_case id, e.g. "backend_development".' },
          name: { type: 'string', description: 'Short human-readable title.' },
          description: { type: 'string', description: 'What the agent must produce, specific to this project.' },
          agentType: { type: 'string', enum: [...AGENT_TYPES] },
          dependsOn: { type: 'array', items: { type: 'string' }, description: 'Keys of tasks that must finish first.' },
          requiresApproval: { type: 'boolean', description: 'True if a human must approve the output before downstream tasks run.' },
        },
        required: ['key', 'name', 'description', 'agentType', 'dependsOn', 'requiresApproval'],
      },
    },
  },
  required: ['summary', 'tasks'],
};

export function buildPlannerSystemPrompt(): string {
  const agents = AGENT_TYPES.map((t) => `- ${t}: ${AGENT_PROFILES[t].capability}`).join('\n');
  return [
    'You are the Planner agent of BuildFlow, an orchestrator that delivers software projects with specialised AI agents.',
    'Decompose the project into a directed acyclic graph (DAG) of tasks. Each task is executed by exactly one agent type:',
    agents,
    '',
    'Rules:',
    `- Use between 4 and ${MAX_PLAN_TASKS} tasks; keys are unique snake_case identifiers.`,
    '- dependsOn may only reference keys of other tasks in the plan; the graph must have no cycles.',
    '- Maximise safe parallelism: tasks that do not need each other\'s output must not depend on each other.',
    '- Start with requirement analysis. End with exactly one reviewer task (final verification) that depends, directly or transitively, on every other task, with requiresApproval = true.',
    '- Make descriptions specific to this project (entities, features, constraints), not generic.',
    'Respond ONLY with JSON matching the provided schema.',
  ].join('\n');
}

/** Enforces policy on LLM-generated plans: reviewer tasks are always human-gated. */
function applyPlanPolicy(plan: PlanSpec): PlanSpec {
  return {
    ...plan,
    tasks: plan.tasks.map((t) => (t.agentType === 'reviewer' ? { ...t, requiresApproval: true } : t)),
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    return { __parseError: (err as Error).message };
  }
}

function errorsFor(raw: unknown): string[] {
  if (raw && typeof raw === 'object' && '__parseError' in raw) {
    return [`Response was not valid JSON: ${(raw as { __parseError: string }).__parseError}`];
  }
  const result = validatePlan(raw);
  return result.ok ? [] : result.errors;
}

export class LlmPlanner implements Planner {
  constructor(
    private readonly llm: LlmClient,
    private readonly retry: BackoffPolicy & { maxAttempts: number },
  ) {}

  /**
   * 1. Ask the LLM for a plan.  2. Validate (schema + DAG).  3. On failure, ask once more with
   * the validation errors (self-repair).  4. If still invalid or the API is unavailable, fall
   * back to the deterministic template so the run is never blocked by the planner.
   */
  async plan(input: PlanInput): Promise<PlanResult> {
    const system = buildPlannerSystemPrompt();
    const basePrompt = `Project brief:\n${input.prompt}`;
    const call = (prompt: string) =>
      withRetries(
        () => this.llm.generateJson({ system, prompt, jsonSchema: PLAN_JSON_SCHEMA, signal: input.signal, temperature: 0.2 }),
        { ...this.retry, signal: input.signal },
      );

    const warnings: string[] = [];
    try {
      const first = parseJson((await call(basePrompt)).text);
      const firstErrors = errorsFor(first);
      if (firstErrors.length === 0) {
        return { plan: applyPlanPolicy((validatePlan(first) as { ok: true; plan: PlanSpec }).plan), source: 'llm', warnings };
      }
      warnings.push(`First plan was invalid: ${firstErrors.slice(0, 5).join('; ')}`);

      const repairPrompt = `${basePrompt}\n\nYour previous plan was rejected by the validator:\n${firstErrors
        .map((e) => `- ${e}`)
        .join('\n')}\n\nPrevious plan:\n${JSON.stringify(first).slice(0, 12_000)}\n\nReturn a corrected plan.`;
      const second = parseJson((await call(repairPrompt)).text);
      const secondErrors = errorsFor(second);
      if (secondErrors.length === 0) {
        return {
          plan: applyPlanPolicy((validatePlan(second) as { ok: true; plan: PlanSpec }).plan),
          source: 'llm_repaired',
          warnings,
        };
      }
      warnings.push(`Repaired plan was still invalid: ${secondErrors.slice(0, 5).join('; ')}`);
    } catch (err) {
      if (input.signal.aborted) throw err;
      warnings.push(`Planner LLM call failed: ${(err as Error).message}`);
    }
    warnings.push('Using the built-in template plan instead.');
    return { plan: buildTemplatePlan(input.prompt), source: 'fallback', warnings };
  }
}
