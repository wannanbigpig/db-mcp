import { withTimeout } from './async.js';
import { SafeError } from '../runtime/errors.js';

type Waiter = { limiters: ConcurrencyLimiter[]; reserved: boolean; grant(): void; reject(error: Error): void };

export class ConcurrencyLimiter {
  private active = 0;
  private readonly queue: Waiter[] = [];
  // A cancelled probe still runs until cleanup. Its successor may claim both
  // slots now, but must wait until both execution limits allow real work.
  private yielding = 0;
  private reserved = 0;

  private get assigned() { return this.active - this.yielding + this.reserved; }
  private get queued() { return this.queue.length - this.reserved; }

  constructor(private readonly maxConcurrent: number, private readonly maxQueued = 100) {
    if (!Number.isInteger(maxConcurrent) || maxConcurrent <= 0 || !Number.isInteger(maxQueued) || maxQueued <= 0) {
      throw new Error('maxConcurrent 和 maxQueued 必须是正整数');
    }
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  // Timeout here bounds only the queue. Active capacity is retained until task cleanup settles.
  async runCancellable<T>(task: () => Promise<T>, signal: AbortSignal, queueTimeoutMs: number, scope?: ConcurrencyLimiter): Promise<T> {
    const release = await this.acquireCancellable(signal, queueTimeoutMs, scope);
    try {
      if (signal.aborted) throw new SafeError('REQUEST_CANCELLED');
      return await task();
    } finally { release(); }
  }

  // Probes never queue. Register preemption in the same turn as admission so
  // even a lease arriving before the first driver call can claim the slots.
  async runProbe(task: () => Promise<void>, signal: AbortSignal, scope: ConcurrencyLimiter, preemptible: boolean): Promise<void> {
    const limiters = [this, scope];
    if (signal.aborted || limiters.some(limiter => limiter.queued) || !this.tryAcquire(limiters)) return;
    const onAbort = () => {
      for (const limiter of limiters) limiter.yielding++;
      this.drain();
    };
    if (preemptible) signal.addEventListener('abort', onAbort, { once: true });
    try {
      // Let the registry publish the probe's cancellation handle before I/O.
      await Promise.resolve();
      if (!signal.aborted) await task();
    } finally {
      if (preemptible) {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) for (const limiter of limiters) limiter.yielding--;
      }
      this.release(scope);
    }
  }

  // A timed-out connection can still be closing after the caller has returned.
  async acquireCancellable(signal: AbortSignal, queueTimeoutMs: number, scope?: ConcurrencyLimiter): Promise<() => void> {
    await this.acquire(queueTimeoutMs, undefined, signal, scope);
    return () => this.release(scope);
  }

  async runWithTimeout<T>(task: () => Promise<T>, timeoutMs: number, message: string): Promise<T> {
    const started = Date.now();
    await this.acquire(timeoutMs, message);
    let operation: Promise<T>;
    try {
      operation = Promise.resolve().then(task);
    } catch (error) {
      this.release();
      throw error;
    }
    void operation.then(() => this.release(), () => this.release());
    const remaining = timeoutMs > 0 ? Math.max(1, timeoutMs - (Date.now() - started)) : 0;
    return withTimeout(operation, remaining, message);
  }

  snapshot() {
    return {
      active: Math.max(this.active, this.assigned),
      queued: this.queued,
      maxConcurrent: this.maxConcurrent,
      maxQueued: this.maxQueued,
    };
  }

  private tryAcquire(limiters: ConcurrencyLimiter[]): boolean {
    if (limiters.some(limiter => limiter.active >= limiter.maxConcurrent || limiter.assigned >= limiter.maxConcurrent)) return false;
    for (const limiter of limiters) limiter.active++;
    return true;
  }

  private async acquire(timeoutMs = 0, timeoutMessage = '等待执行超时', signal?: AbortSignal, scope?: ConcurrencyLimiter): Promise<void> {
    const limiters = scope && scope !== this ? [this, scope] : [this];
    if (signal?.aborted) throw new SafeError('REQUEST_CANCELLED');
    if (this.tryAcquire(limiters)) return;

    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => { if (timer) clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
      const remove = () => {
        for (const limiter of limiters) {
          if (entry.reserved) limiter.reserved--;
          const index = limiter.queue.indexOf(entry);
          if (index >= 0) limiter.queue.splice(index, 1);
        }
      };
      const cancel = () => entry.reject(new SafeError('REQUEST_CANCELLED'));
      const entry: Waiter = {
        limiters,
        reserved: false,
        grant: () => {
          remove(); cleanup();
          for (const limiter of limiters) limiter.active += 1;
          resolve();
        },
        reject: error => {
          remove(); cleanup();
          if (entry.reserved) for (const limiter of limiters) limiter.drain();
          reject(error);
        },
      };
      for (const limiter of limiters) limiter.queue.push(entry);
      this.admit(entry);
      if (!entry.reserved && limiters.some(limiter => limiter.queued > limiter.maxQueued)) {
        entry.reject(signal ? new SafeError('BUDGET_EXCEEDED', { reason: 'queue_full' })
          : new Error(`并发等待队列已满（上限 ${this.maxQueued}）`));
        return;
      }
      signal?.addEventListener('abort', cancel, { once: true });
      if (timeoutMs > 0) {
        timer = setTimeout(() => entry.reject(signal
          ? new SafeError('REQUEST_CANCELLED', { reason: 'queue_timeout' }) : new Error(timeoutMessage)), timeoutMs);
      }
    });
  }

  private admit(entry: Waiter): void {
    if (!entry.reserved && entry.limiters.some(limiter => limiter.assigned >= limiter.maxConcurrent)) return;
    if (entry.limiters.every(limiter => limiter.active < limiter.maxConcurrent)) return entry.grant();
    // Only a retiring probe can leave assigned capacity below physical use.
    // Keep the same FIFO position, deadline and abort listener on both queues.
    if (!entry.reserved && entry.limiters.length === 2) {
      entry.reserved = true;
      for (const limiter of entry.limiters) limiter.reserved++;
    }
  }

  private drain(): void {
    for (const entry of [...this.queue]) this.admit(entry);
  }

  private release(scope?: ConcurrencyLimiter): void {
    const limiters = scope && scope !== this ? [this, scope] : [this];
    for (const limiter of limiters) limiter.active = Math.max(limiter.active - 1, 0);
    for (const limiter of limiters) limiter.drain();
  }
}
