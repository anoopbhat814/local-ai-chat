import { QueueTimeoutError } from '../domain/errors';
import { ENV } from '../config/env.config';

export class ConcurrencyLimiter {
  private activeCount = 0;
  private queue: (() => void)[] = [];

  constructor(private maxConcurrency: number) {}

  /**
   * Runs a task respecting the concurrency limit. Queues the task if limits are exceeded.
   */
  public async run<T>(task: () => Promise<T>, timeoutMs: number = ENV.QUEUE_TIMEOUT_MS): Promise<T> {
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount++;
      try {
        return await task();
      } finally {
        this.activeCount--;
        this.next();
      }
    }

    return new Promise<T>((resolve, reject) => {
      let timedOut = false;
      let timer: NodeJS.Timeout | null = null;

      const runTask = () => {
        if (timedOut) return;
        if (timer) clearTimeout(timer);
        
        this.activeCount++;
        task()
          .then(resolve)
          .catch(reject)
          .finally(() => {
            this.activeCount--;
            this.next();
          });
      };

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          const idx = this.queue.indexOf(runTask);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          reject(new QueueTimeoutError());
        }, timeoutMs);
      }

      this.queue.push(runTask);
    });
  }

  private next(): void {
    if (this.queue.length > 0 && this.activeCount < this.maxConcurrency) {
      const nextTask = this.queue.shift();
      if (nextTask) {
        nextTask();
      }
    }
  }
}

// Global Concurrency Limiters for heavy execution modes
export const StealthLimiter = new ConcurrencyLimiter(ENV.DEEPSEEK_STEALTH_CONCURRENCY);
export const CdpLimiter = new ConcurrencyLimiter(1); // CDP runs strictly single-threaded to prevent cursor & focus collision
