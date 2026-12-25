import { getLimitNumber } from '../../shared/canonical.ts';

export const LOG_DETAIL_BYTES_MAX = getLimitNumber('log_detail_bytes_max');
export const CORRELATION_ID_BYTES_MAX = getLimitNumber('correlation_id_bytes_max');
export const JSON_REQUEST_BODY_BYTES_MAX = getLimitNumber('json_request_body_bytes_max');
export const REQUEST_TIMEOUT_SECONDS = getLimitNumber('request_timeout_seconds');
export const RATE_LIMIT_REQUESTS_PER_MINUTE = getLimitNumber('rate_limit_requests_per_minute');
export const RETENTION_WINDOW_DAYS = getLimitNumber('retention_window_days') as 30;

export const REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_SECONDS * 1000;
export const MAX_EVIDENCE_ITEMS = Math.max(1, Math.floor(JSON_REQUEST_BODY_BYTES_MAX / 64));

export class OperationDeadline {
  readonly #deadlineAt: number;
  readonly #now: () => number;

  constructor(timeoutMs: number, now: () => number = () => Date.now()) {
    this.#now = now;
    this.#deadlineAt = now() + timeoutMs;
  }

  remaining(): number {
    return Math.max(0, this.#deadlineAt - this.#now());
  }

  expired(): boolean {
    return this.remaining() <= 0;
  }
}

export function createOperationDeadline(
  timeoutMs?: number,
  now: () => number = () => Date.now(),
): OperationDeadline {
  return new OperationDeadline(timeoutMs ?? REQUEST_TIMEOUT_MS, now);
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

export function serializeByteLength(value: unknown): number | undefined {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return undefined;
    return utf8ByteLength(serialized);
  } catch {
    return undefined;
  }
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T,
): Promise<T> {
  if (timeoutMs <= 0) return onTimeout();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeout()), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
