import { AGENT_LABELS, AgentOutputSchema } from '@buildflow/shared';
import { AgentError } from '../engine/retry';
import { AGENT_PROFILES, agentOutputJsonSchema } from './profiles';
import type { AgentContext, AgentExecution, AgentRunner, LlmClient, UpstreamArtifact } from './types';

const MAX_FILES_PER_RESPONSE = 8;

function renderArtifacts(artifacts: readonly UpstreamArtifact[]): string {
  return artifacts
    .map((a) => `--- file: ${a.path}${a.truncated ? ' (truncated)' : ''} ---\n${a.content}`)
    .join('\n\n');
}

export function buildAgentSystemPrompt(ctx: AgentContext): string {
  const profile = AGENT_PROFILES[ctx.task.agentType];
  return [
    `You are the ${profile.title} agent in BuildFlow, a multi-agent software delivery pipeline.`,
    `Mission: ${profile.mission}`,
    '',
    'Expected deliverables:',
    ...profile.deliverables.map((d) => `- ${d}`),
    '',
    'Guidelines:',
    ...profile.guidelines.map((g) => `- ${g}`),
    '- Build on the upstream outputs you are given; stay consistent with their decisions, names, paths and payloads.',
    '- Write every file as normally formatted source/markdown with real line breaks and indentation. Never minify or put a file on a single line.',
    `- Produce at most ${MAX_FILES_PER_RESPONSE} files. Keep each file focused (well under 400 lines).`,
    '- File paths are relative to your own task folder (e.g. "src/server.ts"), never absolute, never containing "..".',
    '',
    'Respond ONLY with a JSON object matching the provided schema.',
  ].join('\n');
}

export function buildAgentUserPrompt(ctx: AgentContext): string {
  const sections: string[] = [];
  sections.push(`## Project brief\n${ctx.projectPrompt}`);
  if (ctx.planSummary) sections.push(`## Overall delivery plan\n${ctx.planSummary}`);
  sections.push(`## Your task: ${ctx.task.name} (\`${ctx.task.key}\`)\n${ctx.task.description}`);

  if (ctx.upstream.length > 0) {
    const parts = ctx.upstream.map((u) => {
      const relation = u.relation === 'direct' ? 'direct dependency' : 'earlier stage';
      const header = `### ${u.name} (\`${u.key}\`, ${AGENT_LABELS[u.agentType]}, ${relation})`;
      if (u.status === 'SKIPPED') {
        return `${header}\nThis task was SKIPPED by a human operator. Make reasonable assumptions for anything it would have produced.`;
      }
      const notes = u.notes.length > 0 ? `\nNotes:\n${u.notes.map((n) => `- ${n}`).join('\n')}` : '';
      const source = u.outputSource === 'human' ? ' (written by a human operator)' : '';
      const files = u.artifacts.length > 0 ? `\n\n${renderArtifacts(u.artifacts)}` : '';
      return `${header}\nSummary${source}:\n${u.summary ?? '(none)'}${notes}${files}`;
    });
    sections.push(`## Outputs of earlier tasks (direct dependencies first)\n\n${parts.join('\n\n')}`);
  }

  if (ctx.artifactManifest.length > 0) {
    sections.push(`## Other files already in the workspace\n${ctx.artifactManifest.map((p) => `- ${p}`).join('\n')}`);
  }

  if (ctx.feedback) {
    const previous = ctx.previousOutput
      ? `\n\nYour previous output summary:\n${ctx.previousOutput.summary}${
          ctx.previousOutput.artifacts.length > 0 ? `\n\n${renderArtifacts(ctx.previousOutput.artifacts)}` : ''
        }`
      : '';
    sections.push(
      `## Reviewer feedback — your previous output was REJECTED\nAddress every point below in a complete revised output.\n\n${ctx.feedback}${previous}`,
    );
  }

  if (ctx.previousError) {
    sections.push(`## Your previous attempt failed\n${ctx.previousError}\nAvoid repeating this failure.`);
  }

  return sections.join('\n\n');
}

/** One generic agent implementation; behaviour is specialised by the role profile. */
export class LlmAgentRunner implements AgentRunner {
  constructor(private readonly llm: LlmClient) {}

  async execute(ctx: AgentContext): Promise<AgentExecution> {
    const profile = AGENT_PROFILES[ctx.task.agentType];
    const response = await this.llm.generateJson({
      system: buildAgentSystemPrompt(ctx),
      prompt: buildAgentUserPrompt(ctx),
      jsonSchema: agentOutputJsonSchema(profile.requiresVerdict),
      signal: ctx.signal,
      temperature: 0.4,
    });
    // SyntaxError / ZodError are classified as retryable INVALID_OUTPUT by the engine.
    const output = AgentOutputSchema.parse(JSON.parse(response.text));
    if (profile.requiresVerdict && !output.verdict) {
      throw new AgentError('INVALID_OUTPUT', 'Reviewer output is missing the required "verdict" field', true);
    }
    return { output, usage: response.usage };
  }
}
