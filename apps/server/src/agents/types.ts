import type { AgentOutput, AgentType, PlanSource, PlanSpec, RunOptions } from '@buildflow/shared';

export interface UpstreamArtifact {
  path: string;
  content: string;
  truncated: boolean;
}

/** Output of an upstream task, handed to the downstream agent (blackboard pattern). */
export interface UpstreamContext {
  key: string;
  name: string;
  agentType: AgentType;
  /** `direct`: listed in dependsOn; `transitive`: an earlier stage further up the DAG. */
  relation: 'direct' | 'transitive';
  status: 'SUCCEEDED' | 'SKIPPED';
  summary: string | null;
  notes: string[];
  outputSource: 'agent' | 'human' | null;
  artifacts: UpstreamArtifact[];
}

export interface AgentContext {
  runId: string;
  projectPrompt: string;
  planSummary: string;
  task: { key: string; name: string; description: string; agentType: AgentType };
  upstream: UpstreamContext[];
  /** Every other file already in the run workspace (paths only). */
  artifactManifest: string[];
  /** Human feedback from a rejected approval gate; the agent must address it. */
  feedback: string | null;
  /** The task's previous output when it is being revised after feedback. */
  previousOutput: { summary: string; artifacts: UpstreamArtifact[] } | null;
  /** Error message of the previous failed attempt (helps the model self-correct). */
  previousError: string | null;
  /** Attempt number within the current retry cycle (1-based). */
  attempt: number;
  /** Total executions of this task across retries, manual retries and revisions (1-based). */
  invocation: number;
  maxAttempts: number;
  options: RunOptions;
  signal: AbortSignal;
}

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface AgentExecution {
  output: AgentOutput;
  usage?: AgentUsage;
}

/** Executes one task. Implementations must honour `ctx.signal`. */
export interface AgentRunner {
  execute(ctx: AgentContext): Promise<AgentExecution>;
}

export interface PlanInput {
  runId: string;
  prompt: string;
  options: RunOptions;
  signal: AbortSignal;
}

export interface PlanResult {
  plan: PlanSpec;
  source: PlanSource;
  warnings: string[];
}

export interface Planner {
  plan(input: PlanInput): Promise<PlanResult>;
}

/** A planner + task runner pair, selected per run by `options.agentMode`. */
export interface AgentBackend {
  planner: Planner;
  runner: AgentRunner;
}

/** Minimal LLM abstraction so planner/agents are provider-agnostic and testable with fakes. */
export interface LlmRequest {
  system: string;
  prompt: string;
  jsonSchema: Record<string, unknown>;
  signal: AbortSignal;
  temperature?: number;
}

export interface LlmResponse {
  text: string;
  usage: AgentUsage;
}

export interface LlmClient {
  readonly model: string;
  generateJson(request: LlmRequest): Promise<LlmResponse>;
}
