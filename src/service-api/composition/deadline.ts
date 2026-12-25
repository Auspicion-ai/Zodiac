import { AsyncLocalStorage } from 'node:async_hooks';

export class OperationDeadline {
  readonly timeoutMs: number;
  readonly startedAtMs: number;
  readonly controller: AbortController;
  #expired: boolean;

  constructor(timeoutMs: number) {
    this.timeoutMs = Math.max(1, timeoutMs);
    this.startedAtMs = Date.now();
    this.controller = new AbortController();
    this.#expired = false;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  elapsedMs(): number {
    return Date.now() - this.startedAtMs;
  }

  remainingMs(): number {
    return Math.max(0, this.timeoutMs - this.elapsedMs());
  }

  expired(): boolean {
    return this.#expired || this.controller.signal.aborted || this.elapsedMs() >= this.timeoutMs;
  }

  abort(): void {
    if (!this.#expired) {
      this.#expired = true;
      try {
        this.controller.abort();
      } catch {
        // ignore abort failures
      }
    }
  }
}

const deadlineStorage = new AsyncLocalStorage<OperationDeadline>();

export function runWithDeadline<T>(deadline: OperationDeadline, fn: () => Promise<T>): Promise<T> {
  return deadlineStorage.run(deadline, fn);
}

export function currentDeadline(): OperationDeadline | undefined {
  return deadlineStorage.getStore();
}

export function deadlineExpired(): boolean {
  const deadline = deadlineStorage.getStore();
  return deadline ? deadline.expired() : false;
}

export function deadlineSignal(): AbortSignal | undefined {
  return deadlineStorage.getStore()?.signal;
}

/**
 * Attach the active deadline AbortSignal to a port input as a non-enumerable
 * optional property so ports that support cancellation can observe it without
 * changing the declared dependency port interfaces or deep-shape equality.
 */
export function withDeadlineSignal<T extends object>(input: T): T {
  const signal = deadlineSignal();
  if (!signal) return input;
  const copy = { ...input } as T;
  try {
    Object.defineProperty(copy, 'signal', {
      value: signal,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // ignore
  }
  return copy;
}
