interface Waiter {
  resolve: () => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * FIFO token bucket. Free-tier LLM APIs enforce requests-per-minute limits; throttling on the
 * client turns would-be 429 errors into short waits shared fairly by all parallel agents.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  private readonly queue: Waiter[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly ratePerMinute: number,
    private readonly capacity = 1,
    private readonly now: () => number = Date.now,
  ) {
    if (!(ratePerMinute > 0)) throw new Error('ratePerMinute must be > 0');
    if (!(capacity >= 1)) throw new Error('capacity must be >= 1');
    this.tokens = capacity;
    this.lastRefill = now();
  }

  /** Resolves when a token is granted; rejects with the signal's reason if aborted first. */
  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, ...(signal ? { signal } : {}) };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(signal.reason);
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.queue.push(waiter);
      this.drain();
    });
  }

  get pending(): number {
    return this.queue.length;
  }

  private refill(): void {
    const now = this.now();
    const elapsed = Math.max(0, now - this.lastRefill);
    this.lastRefill = now;
    this.tokens = Math.min(this.capacity, this.tokens + (elapsed * this.ratePerMinute) / 60_000);
  }

  private drain(): void {
    this.refill();
    while (this.queue.length > 0 && this.tokens >= 1) {
      this.tokens -= 1;
      const waiter = this.queue.shift()!;
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.resolve();
    }
    if (this.queue.length > 0 && this.timer === null) {
      const waitMs = Math.max(1, Math.ceil(((1 - this.tokens) * 60_000) / this.ratePerMinute));
      this.timer = setTimeout(() => {
        this.timer = null;
        this.drain();
      }, waitMs);
    }
  }
}
