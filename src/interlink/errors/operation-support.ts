import { AsyncLocalStorage } from 'node:async_hooks';
import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { TimeoutRaceResult } from '../bounds/runtime.ts';
import type { OperationReporter } from '../logging/redacted-events.ts';
import type {
  InterlinkRefusalName,
  Outcome,
} from '../ports/interlink-port.ts';
import { refuse, sanitizeDependencyRefusal, type RefusalOutcome } from './refusal-mapping.ts';

interface OperationDeadline {
  readonly operation: string;
  readonly startMs: number;
}

const deadlineStorage = new AsyncLocalStorage<OperationDeadline>();

export async function runWithOperationDeadline<T>(
  runtime: InterlinkRuntime,
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  const startMs = Date.parse(runtime.clock.now());
  return deadlineStorage.run(
    { operation, startMs: Number.isFinite(startMs) ? startMs : 0 },
    fn,
  );
}

function effectiveStartMs(runtime: InterlinkRuntime, operation: string, fallback: number): number {
  const current = deadlineStorage.getStore();
  if (current && current.operation === operation) return current.startMs;
  return fallback;
}

export function nowMs(runtime: InterlinkRuntime): number {
  const parsed = Date.parse(runtime.clock.now());
  return Number.isFinite(parsed) ? parsed : 0;
}

export function nowIso(runtime: InterlinkRuntime): string {
  return new Date(nowMs(runtime)).toISOString();
}

function deadlineInfo(
  runtime: InterlinkRuntime,
  operation: string,
  startMs: number,
): { readonly exceeded: boolean; readonly remainingMs: number } {
  if (runtime.timeout.expired(operation)) return { exceeded: true, remainingMs: 0 };
  const current = Date.parse(runtime.clock.now());
  const limitMs = runtime.limits.requestTimeoutSeconds() * 1000;
  if (!Number.isFinite(current) || !Number.isFinite(startMs)) {
    return { exceeded: false, remainingMs: limitMs };
  }
  const elapsed = current - startMs;
  if (elapsed >= limitMs) return { exceeded: true, remainingMs: 0 };
  return { exceeded: false, remainingMs: Math.max(1, limitMs - elapsed) };
}

async function raceDependency<T>(
  runtime: InterlinkRuntime,
  operation: string,
  fn: () => Promise<T>,
  timeoutMs: number,
): Promise<TimeoutRaceResult<T>> {
  if (runtime.timeout.race) {
    return runtime.timeout.race(operation, fn, timeoutMs);
  }
  try {
    const value = await fn();
    return { kind: 'value', value };
  } catch (error) {
    return { kind: 'error', error };
  }
}

interface Normalized<T> {
  readonly outcome: Outcome<T>;
  readonly malformed: boolean;
}

function normalizeOutcome<T>(raw: unknown): Normalized<T> {
  try {
    if (!raw || typeof raw !== 'object') {
      return { outcome: refuse('internal_error'), malformed: true };
    }
    const outcome = raw as Record<string, unknown>;
    if (outcome.ok === true) {
      return { outcome: { ok: true, value: outcome.value as T }, malformed: false };
    }
    if (outcome.ok === false) {
      const refusal = sanitizeDependencyRefusal(outcome.refusal);
      const field = typeof outcome.field === 'string' ? outcome.field : undefined;
      const subject = typeof outcome.subject === 'string' ? outcome.subject : undefined;
      return {
        outcome: refuse(refusal, {
          ...(field !== undefined ? { field } : {}),
          ...(subject !== undefined ? { subject } : {}),
        }),
        malformed: false,
      };
    }
    return { outcome: refuse('internal_error'), malformed: true };
  } catch {
    return { outcome: refuse('internal_error'), malformed: true };
  }
}

export async function callDependency<T>(
  runtime: InterlinkRuntime,
  operation: string,
  fn: () => Promise<Outcome<T>>,
): Promise<Outcome<T>> {
  const fallbackStart = Date.parse(runtime.clock.now());
  const startMs = effectiveStartMs(runtime, operation, fallbackStart);
  const before = deadlineInfo(runtime, operation, startMs);
  if (before.exceeded) return refuse('upstream_unavailable');
  const raced = await raceDependency(runtime, operation, fn, before.remainingMs);
  if (raced.kind === 'timeout') return refuse('upstream_unavailable');
  if (raced.kind === 'error') return refuse('upstream_unavailable');
  const after = deadlineInfo(runtime, operation, startMs);
  if (after.exceeded) return refuse('upstream_unavailable');
  const normalized = normalizeOutcome<T>(raced.value as unknown);
  return normalized.outcome;
}

export interface MutationCallResult<T> {
  readonly outcome: Outcome<T>;
  readonly uncertain: boolean;
}

export async function callMutationDependency<T>(
  runtime: InterlinkRuntime,
  operation: string,
  fn: () => Promise<Outcome<T>>,
): Promise<MutationCallResult<T>> {
  const fallbackStart = Date.parse(runtime.clock.now());
  const startMs = effectiveStartMs(runtime, operation, fallbackStart);
  const before = deadlineInfo(runtime, operation, startMs);
  if (before.exceeded) {
    return { outcome: refuse('upstream_unavailable'), uncertain: false };
  }
  const raced = await raceDependency(runtime, operation, fn, before.remainingMs);
  if (raced.kind === 'timeout') {
    return { outcome: refuse('upstream_unavailable'), uncertain: true };
  }
  if (raced.kind === 'error') {
    return { outcome: refuse('upstream_unavailable'), uncertain: true };
  }
  const normalized = normalizeOutcome<T>(raced.value as unknown);
  // A successful external mutation is not turned into a refusal just because
  // the clock crossed the deadline after the mutation landed.
  return { outcome: normalized.outcome, uncertain: normalized.malformed };
}


export async function callCompensationDependency<T>(
  runtime: InterlinkRuntime,
  operation: string,
  fn: () => Promise<Outcome<T>>,
): Promise<MutationCallResult<T>> {
  const limitMs = runtime.limits.requestTimeoutSeconds() * 1000;
  const raced = await raceDependency(runtime, operation, fn, limitMs);
  if (raced.kind === 'timeout' || raced.kind === 'error') {
    return { outcome: refuse('upstream_unavailable'), uncertain: true };
  }
  const normalized = normalizeOutcome<T>(raced.value as unknown);
  return { outcome: normalized.outcome, uncertain: normalized.malformed };
}

export function refusedBy(
  reporter: OperationReporter,
  refusal: InterlinkRefusalName,
  options: {
    readonly subject?: string;
    readonly field?: string;
    readonly detail?: Readonly<Record<string, string | number | boolean>>;
  } = {},
): RefusalOutcome {
  reporter.refusal(refusal, {
    ...(options.subject !== undefined ? { subject: options.subject } : {}),
    ...(options.field !== undefined ? { field: options.field } : {}),
    ...(options.detail !== undefined ? { detail: options.detail } : {}),
  });
  return refuse(refusal, {
    ...(options.field !== undefined ? { field: options.field } : {}),
    ...(options.subject !== undefined ? { subject: options.subject } : {}),
  });
}

export function checkRateLimit(
  runtime: InterlinkRuntime,
  operation: string,
  authority: { readonly tenantId: string; readonly wikiId: string; readonly principalId: string },
): boolean {
  const key = `${operation}|${authority.tenantId}|${authority.wikiId}|${authority.principalId}`;
  return runtime.rateLimiter.allow(key, nowMs(runtime), runtime.limits.rateLimitRequestsPerMinute());
}
