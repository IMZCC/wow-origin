import { AsyncLocalStorage } from 'node:async_hooks';

export const DEFAULT_LX_MAX_REQUESTS_PER_WINDOW = 3;
export const DEFAULT_LX_RATE_WINDOW_MS = 1_000;
export const DEFAULT_LX_MAX_QUEUE_SIZE = 9;
export const DEFAULT_LX_MAX_WAIT_MS = 3_000;

export interface LxRateLimitOptions {
  maxRequests?: number;
  windowMs?: number;
  maxQueueSize?: number;
  maxWaitMs?: number;
}

export class LxRateLimitError extends Error {
  readonly code = 'LX_RATE_LIMITED';

  constructor(message: string) {
    super(message);
    this.name = 'LxRateLimitError';
  }
}

type QueuedWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

/**
 * 单音源滑动窗口限流器：
 * - 任意连续 windowMs（默认 1000ms）内最多放行 maxRequests（默认 3）次调用；
 * - 超频请求按 FIFO 排队等待下一个可用窗口槽位；
 * - 队列达到上限或超过等待预算时立即丢弃（抛出 LxRateLimitError），避免请求堆积雪崩。
 */
export class LxSourceRateLimiter {
  readonly maxRequests: number;
  readonly windowMs: number;
  readonly maxQueueSize: number;
  readonly maxWaitMs: number;

  private readonly timestamps: number[] = [];
  private readonly queue: QueuedWaiter[] = [];
  private scheduleTimer?: NodeJS.Timeout;
  private disposed = false;

  constructor(options: LxRateLimitOptions = {}) {
    this.maxRequests = Math.max(1, Math.floor(options.maxRequests ?? DEFAULT_LX_MAX_REQUESTS_PER_WINDOW));
    this.windowMs = Math.max(1, Math.floor(options.windowMs ?? DEFAULT_LX_RATE_WINDOW_MS));
    this.maxQueueSize = Math.max(0, Math.floor(options.maxQueueSize ?? DEFAULT_LX_MAX_QUEUE_SIZE));
    this.maxWaitMs = Math.max(0, Math.floor(options.maxWaitMs ?? DEFAULT_LX_MAX_WAIT_MS));
  }

  acquire(waitBudgetMs: number = this.maxWaitMs): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new LxRateLimitError('LX source rate limiter stopped'));
    }

    const now = performance.now();
    this.prune(now);

    if (this.queue.length === 0 && this.timestamps.length < this.maxRequests) {
      this.timestamps.push(now);
      return Promise.resolve();
    }

    const effectiveWaitMs = Math.min(this.maxWaitMs, Math.floor(waitBudgetMs));
    if (effectiveWaitMs <= 0 || this.queue.length >= this.maxQueueSize) {
      return Promise.reject(new LxRateLimitError(
        `LX source rate limit queue exceeded (${this.maxRequests}/${this.windowMs}ms)`
      ));
    }

    const runInCallerContext = AsyncLocalStorage.snapshot();

    return new Promise<void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        resolve: () => runInCallerContext(resolve),
        reject: (error) => runInCallerContext(() => reject(error)),
        timer: setTimeout(() => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          waiter.reject(new LxRateLimitError(
            `LX source rate limit wait timed out after ${effectiveWaitMs}ms`
          ));
        }, effectiveWaitMs)
      };
      waiter.timer.unref?.();
      this.queue.push(waiter);
      this.scheduleDrain();
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.scheduleTimer) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
    const pending = this.queue.splice(0, this.queue.length);
    const error = new LxRateLimitError('LX source rate limiter stopped');
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  private prune(now: number): void {
    while (this.timestamps.length > 0 && now - this.timestamps[0] >= this.windowMs) {
      this.timestamps.shift();
    }
  }

  private scheduleDrain(): void {
    if (this.disposed || this.scheduleTimer || this.queue.length === 0) return;

    const now = performance.now();
    this.prune(now);

    while (this.queue.length > 0 && this.timestamps.length < this.maxRequests) {
      const waiter = this.queue.shift()!;
      clearTimeout(waiter.timer);
      this.timestamps.push(now);
      waiter.resolve();
    }

    if (this.queue.length === 0 || this.timestamps.length === 0) return;

    const delayMs = Math.max(1, Math.ceil(this.timestamps[0] + this.windowMs - now));
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = undefined;
      this.scheduleDrain();
    }, delayMs);
    this.scheduleTimer.unref?.();
  }
}
