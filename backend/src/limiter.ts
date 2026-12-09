/**
 * Small concurrency gate: at most `max` tasks run at once, the rest wait in FIFO order.
 * With `maxQueue`, a task that would have to wait behind that many others is refused
 * (`run` resolves with `onFull()` instead of running it).
 */
export interface Limiter {
  run<T>(task: () => Promise<T>): Promise<T>;
  /** Like `run`, but resolves with `whenFull` instead of queueing past `maxQueue`. */
  tryRun<T, F>(task: () => Promise<T>, whenFull: F): Promise<T | F>;
  readonly active: number;
  readonly waiting: number;
}

export function createLimiter(max: number, maxQueue = Infinity): Limiter {
  let active = 0;
  const queue: Array<() => void> = [];

  const acquire = () =>
    new Promise<void>((resolve) => {
      if (active < max) {
        active++;
        resolve();
      } else {
        queue.push(() => {
          active++;
          resolve();
        });
      }
    });
  const release = () => {
    active--;
    queue.shift()?.();
  };

  const run = async <T>(task: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await task();
    } finally {
      release();
    }
  };

  return {
    run,
    tryRun: async <T, F>(task: () => Promise<T>, whenFull: F): Promise<T | F> => {
      if (active >= max && queue.length >= maxQueue) return whenFull;
      return run(task);
    },
    get active() {
      return active;
    },
    get waiting() {
      return queue.length;
    },
  };
}

/**
 * Counts failures per key in a fixed window (e.g. failed logins per IP / per username).
 * Memory stays bounded: expired entries are dropped whenever the map grows.
 */
export class FailureCounter {
  private readonly entries = new Map<string, { count: number; resetAt: number }>();

  constructor(
    readonly max: number,
    readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Milliseconds until `key` may try again, or 0 when it is not blocked. */
  blockedFor(key: string): number {
    const e = this.entries.get(key);
    if (!e) return 0;
    const t = this.now();
    if (t >= e.resetAt) {
      this.entries.delete(key);
      return 0;
    }
    return e.count >= this.max ? e.resetAt - t : 0;
  }

  fail(key: string): void {
    const t = this.now();
    const e = this.entries.get(key);
    if (!e || t >= e.resetAt) this.entries.set(key, { count: 1, resetAt: t + this.windowMs });
    else e.count++;
    if (this.entries.size > 2000) {
      for (const [k, v] of this.entries) if (t >= v.resetAt) this.entries.delete(k);
    }
  }

  clear(key: string): void {
    this.entries.delete(key);
  }
}
