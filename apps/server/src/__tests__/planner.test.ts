import { describe, expect, it } from 'vitest';
import { ApiError } from '@google/genai';
import { buildTemplatePlan, LlmPlanner, validatePlan } from '../agents/planner';
import { mapGeminiError, parseRetryDelayMs } from '../agents/providers/gemini';
import type { LlmClient, LlmRequest, LlmResponse } from '../agents/types';
import { AgentError } from '../engine/retry';
import { options } from './helpers';

/** Fake LLM returning queued responses (strings) or throwing queued errors. */
class FakeLlm implements LlmClient {
  readonly model = 'fake';
  readonly requests: LlmRequest[] = [];
  constructor(private readonly queue: Array<string | Error>) {}
  async generateJson(request: LlmRequest): Promise<LlmResponse> {
    this.requests.push(request);
    const next = this.queue.shift();
    if (next === undefined) throw new Error('FakeLlm queue exhausted');
    if (next instanceof Error) throw next;
    return { text: next, usage: { inputTokens: 1, outputTokens: 1 } };
  }
}

const task = (key: string, dependsOn: string[] = [], agentType = 'backend_developer') => ({
  key,
  name: key,
  description: `do ${key}`,
  agentType,
  dependsOn,
  requiresApproval: false,
});

const validPlan = {
  summary: 'ok',
  tasks: [task('requirements', [], 'requirements_analyst'), task('build', ['requirements']), task('verify', ['build'], 'reviewer')],
};
const cyclicPlan = { summary: 'bad', tasks: [task('a_task', ['b_task']), task('b_task', ['a_task'])] };

const input = () => ({ runId: 'r1', prompt: 'Build a todo app', options: options(), signal: new AbortController().signal });
const retry = { maxAttempts: 2, baseMs: 1, capMs: 2 };

describe('validatePlan', () => {
  it('accepts the template plan', () => {
    expect(validatePlan(buildTemplatePlan('x')).ok).toBe(true);
  });

  it('reports schema errors with paths', () => {
    const result = validatePlan({ tasks: [{ key: 'Bad Key', name: '', agentType: 'wizard' }] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join('\n')).toMatch(/tasks\.0\.key/);
      expect(result.errors.join('\n')).toMatch(/tasks\.0\.agentType/);
    }
  });

  it('reports DAG errors (cycles, unknown deps) and de-duplicates deps', () => {
    const cyclic = validatePlan(cyclicPlan);
    expect(cyclic.ok).toBe(false);
    if (!cyclic.ok) expect(cyclic.errors[0]).toMatch(/cycle/i);

    const unknown = validatePlan({ summary: '', tasks: [task('a_task', ['ghost'])] });
    expect(unknown.ok).toBe(false);

    const dup = validatePlan({ summary: '', tasks: [task('a_task'), task('b_task', ['a_task', 'a_task'])] });
    expect(dup.ok && dup.plan.tasks[1]!.dependsOn).toEqual(['a_task']);
  });

  it('rejects plans that are too large', () => {
    const tasks = Array.from({ length: 13 }, (_, i) => task(`t_${i}`));
    expect(validatePlan({ summary: '', tasks }).ok).toBe(false);
  });
});

describe('LlmPlanner', () => {
  it('uses a valid LLM plan and forces the reviewer approval gate', async () => {
    const llm = new FakeLlm([JSON.stringify(validPlan)]);
    const result = await new LlmPlanner(llm, retry).plan(input());
    expect(result.source).toBe('llm');
    expect(result.plan.tasks.map((t) => t.key)).toEqual(['requirements', 'build', 'verify']);
    expect(result.plan.tasks.find((t) => t.key === 'verify')!.requiresApproval).toBe(true);
    expect(llm.requests[0]!.system).toMatch(/directed acyclic graph/);
  });

  it('self-repairs an invalid plan by feeding back validator errors', async () => {
    const llm = new FakeLlm([JSON.stringify(cyclicPlan), JSON.stringify(validPlan)]);
    const result = await new LlmPlanner(llm, retry).plan(input());
    expect(result.source).toBe('llm_repaired');
    expect(llm.requests[1]!.prompt).toMatch(/rejected by the validator/);
    expect(llm.requests[1]!.prompt).toMatch(/cycle/i);
    expect(result.warnings[0]).toMatch(/invalid/);
  });

  it('falls back to the template when repair also fails', async () => {
    const llm = new FakeLlm(['not json', JSON.stringify(cyclicPlan)]);
    const result = await new LlmPlanner(llm, retry).plan(input());
    expect(result.source).toBe('fallback');
    expect(result.plan).toEqual(buildTemplatePlan('Build a todo app'));
    expect(result.warnings.some((w) => /template/.test(w))).toBe(true);
  });

  it('retries transient LLM errors, then falls back on fatal ones', async () => {
    const transient = new FakeLlm([new AgentError('RATE_LIMITED', '429', true), JSON.stringify(validPlan)]);
    expect((await new LlmPlanner(transient, retry).plan(input())).source).toBe('llm');

    const fatal = new FakeLlm([new AgentError('AUTH', 'bad key', false)]);
    const result = await new LlmPlanner(fatal, retry).plan(input());
    expect(result.source).toBe('fallback');
    expect(result.warnings[0]).toMatch(/bad key/);
  });

  it('propagates cancellation instead of falling back', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    const llm = new FakeLlm([new Error('aborted')]);
    await expect(new LlmPlanner(llm, retry).plan({ ...input(), signal: controller.signal })).rejects.toThrow();
  });
});

describe('Gemini error mapping', () => {
  const api = (status: number, message: string) => new ApiError({ status, message });

  it('maps rate limits, quotas and auth errors onto the retry policy', () => {
    expect(mapGeminiError(api(429, '{"retryDelay": "12s"}'), 'm')).toMatchObject({ code: 'RATE_LIMITED', retryable: true, retryAfterMs: 12_000 });
    expect(mapGeminiError(api(429, 'Quota exceeded ... limit: 0, model: x'), 'm')).toMatchObject({ code: 'QUOTA_UNAVAILABLE', retryable: false });
    expect(mapGeminiError(api(429, 'GenerateRequestsPerDayPerProjectPerModel'), 'm')).toMatchObject({ code: 'DAILY_QUOTA_EXHAUSTED', retryable: false });
    expect(mapGeminiError(api(403, 'denied'), 'm')).toMatchObject({ code: 'AUTH', retryable: false });
    expect(mapGeminiError(api(404, 'nope'), 'm')).toMatchObject({ code: 'MODEL_NOT_FOUND', retryable: false });
    expect(mapGeminiError(api(400, 'bad schema'), 'm')).toMatchObject({ code: 'BAD_REQUEST', retryable: false });
    expect(mapGeminiError(api(503, 'overloaded'), 'm')).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE', retryable: true });
    expect(mapGeminiError(new TypeError('fetch failed'), 'm')).toMatchObject({ code: 'NETWORK', retryable: true });
  });

  it('parses retry delay hints', () => {
    expect(parseRetryDelayMs('"retryDelay": "1.5s"')).toBe(1_500);
    expect(parseRetryDelayMs('Please retry in 37.2s.')).toBe(37_200);
    expect(parseRetryDelayMs('no hint')).toBeUndefined();
  });
});
