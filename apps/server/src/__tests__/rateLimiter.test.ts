import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenBucket } from '../agents/rateLimiter';

describe('TokenBucket', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('grants the first token immediately and spaces the rest by the rate', async () => {
    const bucket = new TokenBucket(60, 1, () => Date.now()); // 1 per second
    const granted: number[] = [];
    const start = Date.now();
    const all = [1, 2, 3].map((i) => bucket.acquire().then(() => granted.push(i)));

    await vi.advanceTimersByTimeAsync(0);
    expect(granted).toEqual([1]);
    await vi.advanceTimersByTimeAsync(999);
    expect(granted).toEqual([1]);
    await vi.advanceTimersByTimeAsync(1);
    expect(granted).toEqual([1, 2]);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(all);
    expect(granted).toEqual([1, 2, 3]); // FIFO
    expect(Date.now() - start).toBe(2_000);
  });

  it('removes aborted waiters from the queue', async () => {
    const bucket = new TokenBucket(60, 1, () => Date.now());
    await bucket.acquire(); // drain the only token
    const controller = new AbortController();
    const waiting = bucket.acquire(controller.signal);
    expect(bucket.pending).toBe(1);
    controller.abort(new Error('cancelled'));
    await expect(waiting).rejects.toThrow('cancelled');
    expect(bucket.pending).toBe(0);
  });

  it('allows bursts up to capacity', async () => {
    const bucket = new TokenBucket(60, 3, () => Date.now());
    let granted = 0;
    for (let i = 0; i < 4; i++) void bucket.acquire().then(() => granted++);
    await vi.advanceTimersByTimeAsync(0);
    expect(granted).toBe(3);
  });

  it('validates its configuration', () => {
    expect(() => new TokenBucket(0)).toThrow();
    expect(() => new TokenBucket(10, 0)).toThrow();
  });
});
