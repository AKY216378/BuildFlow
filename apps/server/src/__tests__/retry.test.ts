import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AgentError, classifyError, computeBackoffMs, raceWithSignal, sleep, withRetries } from '../engine/retry';
import { WorkspaceError } from '../workspace/workspace';

describe('computeBackoffMs (exponential, full jitter)', () => {
  const policy = { baseMs: 100, capMs: 1_000 };

  it('scales the ceiling exponentially and applies jitter', () => {
    expect(computeBackoffMs(1, policy, () => 0.999999)).toBe(100);
    expect(computeBackoffMs(2, policy, () => 0.999999)).toBe(200);
    expect(computeBackoffMs(3, policy, () => 0.999999)).toBe(400);
    expect(computeBackoffMs(3, policy, () => 0.5)).toBe(200);
    expect(computeBackoffMs(3, policy, () => 0)).toBe(0);
  });

  it('never exceeds the cap', () => {
    for (let attempt = 1; attempt < 30; attempt++) {
      expect(computeBackoffMs(attempt, policy, () => 0.999999)).toBeLessThanOrEqual(1_000);
    }
  });
});

describe('classifyError', () => {
  it('respects AgentError decisions and retry-after hints', () => {
    expect(classifyError(new AgentError('AUTH', 'bad key', false))).toEqual({ code: 'AUTH', message: 'bad key', retryable: false });
    expect(classifyError(new AgentError('RATE_LIMITED', '429', true, 3_000)).retryAfterMs).toBe(3_000);
  });

  it('treats malformed model output as retryable', () => {
    const zodError = z.object({ summary: z.string() }).safeParse({}).error!;
    expect(classifyError(zodError)).toMatchObject({ code: 'INVALID_OUTPUT', retryable: true });
    expect(classifyError(new SyntaxError('Unexpected token'))).toMatchObject({ code: 'INVALID_OUTPUT', retryable: true });
    expect(classifyError(new WorkspaceError('bad path'))).toMatchObject({ code: 'INVALID_OUTPUT', retryable: true });
  });

  it('distinguishes timeouts (retryable) from aborts (not retryable)', () => {
    expect(classifyError(new DOMException('t', 'TimeoutError'))).toMatchObject({ code: 'TIMEOUT', retryable: true });
    expect(classifyError(new DOMException('a', 'AbortError'))).toMatchObject({ code: 'ABORTED', retryable: false });
  });

  it('treats network failures as retryable', () => {
    const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    expect(classifyError(err)).toMatchObject({ code: 'NETWORK', retryable: true });
    expect(classifyError(new TypeError('fetch failed'))).toMatchObject({ code: 'NETWORK', retryable: true });
  });

  it('truncates very long messages', () => {
    expect(classifyError(new Error('x'.repeat(5_000))).message.length).toBeLessThanOrEqual(1_001);
  });
});

describe('sleep / raceWithSignal', () => {
  it('sleep rejects with the abort reason', async () => {
    const controller = new AbortController();
    const promise = sleep(10_000, controller.signal);
    controller.abort(new Error('stop'));
    await expect(promise).rejects.toThrow('stop');
  });

  it('raceWithSignal settles on abort even if the work never finishes', async () => {
    const never = new Promise<never>(() => {});
    await expect(raceWithSignal(never, AbortSignal.timeout(20))).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('raceWithSignal passes through results', async () => {
    await expect(raceWithSignal(Promise.resolve(42), new AbortController().signal)).resolves.toBe(42);
  });
});

describe('withRetries', () => {
  const policy = { baseMs: 1, capMs: 2, maxAttempts: 3, signal: new AbortController().signal };

  it('retries retryable errors until success', async () => {
    const fn = vi.fn().mockRejectedValueOnce(new AgentError('X', 'flaky', true)).mockResolvedValueOnce('ok');
    await expect(withRetries(fn, policy)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('does not retry non-retryable errors', async () => {
    const fn = vi.fn().mockRejectedValue(new AgentError('AUTH', 'nope', false));
    await expect(withRetries(fn, policy)).rejects.toThrow('nope');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('gives up after maxAttempts', async () => {
    const fn = vi.fn().mockRejectedValue(new AgentError('X', 'down', true));
    await expect(withRetries(fn, policy)).rejects.toThrow('down');
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
