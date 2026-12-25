export type TimedResult<T> =
  | { readonly status: 'ok'; readonly value: T }
  | { readonly status: 'timeout' }
  | { readonly status: 'error'; readonly error: unknown };

export type AbortCause = 'caller' | 'timeout' | null;

export interface OperationDeadline {
  readonly timeoutMs: number;
  readonly deadlineAt: number;
  readonly signal: AbortSignal;
  remainingMs(): number;
  expired(): boolean;
  abort(): void;
  abortCause(): AbortCause;
  race<T>(promise: Promise<T>): Promise<TimedResult<T>>;
}

export function deadlineAbortReason(
  deadline: OperationDeadline,
): 'aborted' | 'timeout' {
  return deadline.abortCause() === 'caller' ? 'aborted' : 'timeout';
}

function combineSignals(
  timeoutSignal: AbortSignal,
  externalSignal: AbortSignal | undefined,
): AbortSignal {
  if (externalSignal === undefined) return timeoutSignal;
  if (externalSignal.aborted) return externalSignal;
  const anyFn = (AbortSignal as unknown as {
    any?: (signals: AbortSignal[]) => AbortSignal;
  }).any;
  if (typeof anyFn === 'function') {
    return anyFn.call(AbortSignal, [externalSignal, timeoutSignal]);
  }
  const controller = new AbortController();
  const abort = (): void => {
    if (!controller.signal.aborted) controller.abort();
  };
  if (timeoutSignal.aborted) abort();
  timeoutSignal.addEventListener('abort', abort, { once: true });
  externalSignal.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

async function racePromise<T>(
  promise: Promise<T>,
  remainingMs: number,
  signal: AbortSignal,
  onTimeout: () => void,
): Promise<TimedResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  // Always attach rejection handlers immediately so a late rejection after
  // timeout/abort cannot become an unhandled rejection.
  const wrapped = promise.then(
    (value) => ({ status: 'ok' as const, value }),
    (error: unknown) => ({ status: 'error' as const, error }),
  );
  try {
    if (signal.aborted || remainingMs <= 0) {
      void wrapped;
      return { status: 'timeout' };
    }
    const timeout = new Promise<{ readonly status: 'timeout' }>((resolve) => {
      const finish = (): void => resolve({ status: 'timeout' as const });
      abortListener = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        finish();
      };
      signal.addEventListener('abort', abortListener, { once: true });
      timer = setTimeout(() => {
        onTimeout();
        finish();
      }, Math.max(1, remainingMs));
    });
    return await Promise.race([wrapped, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abortListener !== undefined) signal.removeEventListener('abort', abortListener);
  }
}

export function createOperationDeadline(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): OperationDeadline {
  const normalized = Math.max(1, timeoutMs);
  const deadlineAt = Date.now() + normalized;
  const timeoutController = new AbortController();
  const signal = combineSignals(timeoutController.signal, externalSignal);
  const abort = (): void => {
    if (!timeoutController.signal.aborted) timeoutController.abort();
  };
  return {
    timeoutMs: normalized,
    deadlineAt,
    signal,
    remainingMs: () => Math.max(0, deadlineAt - Date.now()),
    expired: () =>
      signal.aborted || Date.now() >= deadlineAt,
    abort,
    abortCause: () => {
      if (externalSignal?.aborted === true) return 'caller';
      if (timeoutController.signal.aborted) return 'timeout';
      return null;
    },
    race: <T>(promise: Promise<T>): Promise<TimedResult<T>> =>
      racePromise(
        promise,
        Math.max(0, deadlineAt - Date.now()),
        signal,
        () => {
          abort();
        },
      ),
  };
}

// Bounds a single dependency phase by a timeout. Prefer
// createOperationDeadline() plus deadline.race() so all phases of one operation
// share one operation-wide deadline and AbortSignal.
export async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<TimedResult<T>> {
  const deadline = createOperationDeadline(timeoutMs);
  return deadline.race(promise);
}

export function isTimeout<T>(
  result: TimedResult<T>,
): result is { readonly status: 'timeout' } {
  return result.status === 'timeout';
}
