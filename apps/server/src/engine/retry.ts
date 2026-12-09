import { ZodError } from 'zod';
import type { TaskErrorInfo } from '@buildflow/shared';

/**
 * Error raised by agents/providers with an explicit retry decision.
 * `retryAfterMs` carries server-provided hints (e.g. Gemini 429 retryDelay).
 */
export class AgentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'AgentError';
  }
}

export interface ClassifiedError extends TaskErrorInfo {
  retryAfterMs?: number;
}

const MAX_MESSAGE_LENGTH = 1000;
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET']);

function truncate(message: string): string {
  return message.length > MAX_MESSAGE_LENGTH ? `${message.slice(0, MAX_MESSAGE_LENGTH)}…` : message;
}

/** Decide whether a failure is worth retrying automatically. */
export function classifyError(err: unknown): ClassifiedError {
  if (err instanceof AgentError) {
    return {
      code: err.code,
      message: truncate(err.message),
      retryable: err.retryable,
      ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
    };
  }
  if (err instanceof ZodError) {
    const detail = err.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    return { code: 'INVALID_OUTPUT', message: truncate(`Agent output failed validation: ${detail}`), retryable: true };
  }
  if (err instanceof SyntaxError) {
    return { code: 'INVALID_OUTPUT', message: truncate(`Agent output was not valid JSON: ${err.message}`), retryable: true };
  }
  if (err instanceof Error) {
    if (err.name === 'TimeoutError') {
      return { code: 'TIMEOUT', message: 'Task attempt timed out', retryable: true };
    }
    if (err.name === 'AbortError') {
      return { code: 'ABORTED', message: 'Task attempt was aborted', retryable: false };
    }
    if (err.name === 'WorkspaceError') {
      return { code: 'INVALID_OUTPUT', message: truncate(err.message), retryable: true };
    }
    const code = (err as NodeJS.ErrnoException).code ?? (err.cause as NodeJS.ErrnoException | undefined)?.code;
    if ((code && NETWORK_CODES.has(code)) || /fetch failed|network/i.test(err.message)) {
      return { code: 'NETWORK', message: truncate(err.message), retryable: true };
    }
    return { code: 'INTERNAL', message: truncate(err.message || err.name), retryable: true };
  }
  return { code: 'INTERNAL', message: truncate(String(err)), retryable: true };
}

export interface BackoffPolicy {
  baseMs: number;
  capMs: number;
}

/**
 * Exponential backoff with "full jitter" (AWS architecture blog): a uniformly random delay in
 * [0, min(cap, base * 2^(n-1))], where n is the number of failed attempts so far.
 * Jitter de-synchronises retries of parallel tasks hitting the same rate-limited API.
 */
export function computeBackoffMs(failedAttempts: number, policy: BackoffPolicy, random: () => number = Math.random): number {
  const n = Math.max(1, failedAttempts);
  const ceiling = Math.min(policy.capMs, policy.baseMs * 2 ** (n - 1));
  return Math.round(random() * ceiling);
}

/** Abortable sleep: rejects with the signal's reason when aborted. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Settles with `promise`, or rejects as soon as `signal` aborts — guarantees an attempt ends
 * at its timeout even if the underlying work ignores the signal.
 */
export function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Runs `fn` with automatic retries for retryable errors (used by the planner's LLM calls). */
export async function withRetries<T>(
  fn: (attempt: number) => Promise<T>,
  options: BackoffPolicy & { maxAttempts: number; signal: AbortSignal; random?: () => number },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (options.signal.aborted) throw err;
      const info = classifyError(err);
      if (!info.retryable || attempt >= options.maxAttempts) throw err;
      const delay = Math.max(computeBackoffMs(attempt, options, options.random), info.retryAfterMs ?? 0);
      await sleep(delay, options.signal);
    }
  }
}
