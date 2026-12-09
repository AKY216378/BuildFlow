import { ApiError, GoogleGenAI } from '@google/genai';
import { AgentError } from '../../engine/retry';
import { TokenBucket } from '../rateLimiter';
import type { LlmClient, LlmRequest, LlmResponse } from '../types';

export interface GeminiOptions {
  apiKey: string;
  model: string;
  requestsPerMinute: number;
  timeoutMs: number;
}

/** Parses Google's `retryDelay` hint (e.g. "37s" or "1.5s") from a 429 error body. */
export function parseRetryDelayMs(message: string): number | undefined {
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(message) ?? /retry in (\d+(?:\.\d+)?)s/i.exec(message);
  return match ? Math.ceil(Number(match[1]) * 1000) : undefined;
}

/** Maps Gemini API failures onto the engine's retry policy. */
export function mapGeminiError(err: unknown, model: string): AgentError {
  if (err instanceof AgentError) return err;
  if (err instanceof ApiError) {
    const message = err.message ?? '';
    switch (true) {
      case err.status === 429 && /limit:\s*0\b/.test(message):
        return new AgentError(
          'QUOTA_UNAVAILABLE',
          `Model "${model}" has no quota for this API key (limit: 0). Pick a free-tier model via GEMINI_MODEL.`,
          false,
        );
      case err.status === 429 && /per ?day|PerDay/i.test(message):
        return new AgentError('DAILY_QUOTA_EXHAUSTED', `Daily request quota for "${model}" is exhausted. Try again tomorrow or use mock mode.`, false);
      case err.status === 429:
        return new AgentError('RATE_LIMITED', 'Gemini rate limit hit (429)', true, parseRetryDelayMs(message));
      case err.status === 401 || err.status === 403:
        return new AgentError('AUTH', `Gemini rejected the API key (${err.status})`, false);
      case err.status === 404:
        return new AgentError('MODEL_NOT_FOUND', `Gemini model "${model}" was not found (404)`, false);
      case err.status === 400:
        return new AgentError('BAD_REQUEST', `Gemini rejected the request: ${message.slice(0, 500)}`, false);
      case err.status >= 500:
        return new AgentError('UPSTREAM_UNAVAILABLE', `Gemini server error (${err.status})`, true);
      default:
        return new AgentError('LLM_ERROR', `Gemini error ${err.status}: ${message.slice(0, 500)}`, true);
    }
  }
  if (err instanceof Error) {
    return new AgentError('NETWORK', `Gemini request failed: ${err.message}`, true);
  }
  return new AgentError('LLM_ERROR', String(err), true);
}

export class GeminiClient implements LlmClient {
  private readonly ai: GoogleGenAI;
  private readonly limiter: TokenBucket;
  readonly model: string;

  constructor(private readonly options: GeminiOptions) {
    this.ai = new GoogleGenAI({ apiKey: options.apiKey });
    this.limiter = new TokenBucket(options.requestsPerMinute, 1);
    this.model = options.model;
  }

  async generateJson(request: LlmRequest): Promise<LlmResponse> {
    // Waiting for a rate-limit token is cancellable but does not count toward the timeout.
    await this.limiter.acquire(request.signal);
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const signal = AbortSignal.any([request.signal, timeout]);
    try {
      const response = await this.ai.models.generateContent({
        model: this.model,
        contents: request.prompt,
        config: {
          systemInstruction: request.system,
          responseMimeType: 'application/json',
          responseJsonSchema: request.jsonSchema,
          temperature: request.temperature ?? 0.4,
          abortSignal: signal,
        },
      });
      const text = response.text;
      if (!text) {
        const reason = response.candidates?.[0]?.finishReason ?? 'unknown';
        throw new AgentError('EMPTY_RESPONSE', `Gemini returned no text (finishReason: ${reason})`, true);
      }
      const usage = response.usageMetadata;
      return {
        text,
        usage: {
          inputTokens: usage?.promptTokenCount ?? 0,
          outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
        },
      };
    } catch (err) {
      if (request.signal.aborted) throw request.signal.reason; // cancelled by the orchestrator
      if (timeout.aborted) throw new AgentError('TIMEOUT', `Gemini call exceeded ${this.options.timeoutMs} ms`, true);
      throw mapGeminiError(err, this.model);
    }
  }
}
