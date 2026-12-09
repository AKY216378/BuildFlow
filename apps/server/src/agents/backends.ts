import type { AgentMode } from '@buildflow/shared';
import type { AppConfig } from '../config';
import { LlmAgentRunner } from './llmAgent';
import { LlmPlanner } from './planner';
import { GeminiClient } from './providers/gemini';
import { MockAgentRunner, MockPlanner } from './providers/mock';
import type { AgentBackend } from './types';

export type AgentBackends = Partial<Record<AgentMode, AgentBackend>>;

/** Mock is always available; Gemini only when an API key is configured. */
export function createBackends(config: AppConfig): AgentBackends {
  const backends: AgentBackends = {
    mock: { planner: new MockPlanner(config.mock), runner: new MockAgentRunner(config.mock) },
  };
  if (config.gemini) {
    const llm = new GeminiClient(config.gemini);
    backends.gemini = {
      planner: new LlmPlanner(llm, {
        maxAttempts: 3,
        baseMs: config.engine.retryBaseMs,
        capMs: config.engine.retryCapMs,
      }),
      runner: new LlmAgentRunner(llm),
    };
  }
  return backends;
}
