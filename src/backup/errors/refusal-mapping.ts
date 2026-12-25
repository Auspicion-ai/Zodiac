import type {
  BackupLogEventName,
  BackupOperationName,
  BackupRefusalName,
  Outcome,
} from '../ports/backup-repository-port.ts';

export interface RefusalDetails {
  readonly field?: string;
  readonly subject?: string;
}

export function refuseBackup(
  refusal: BackupRefusalName,
  details: RefusalDetails = {},
): Outcome<never> {
  return {
    ok: false,
    refusal,
    ...(details.field !== undefined ? { field: details.field } : {}),
    ...(details.subject !== undefined ? { subject: details.subject } : {}),
  };
}

export function okOutcome<T>(value: T): Outcome<T> {
  return { ok: true, value };
}

// Internal operation result shape consumed by the service runtime so exactly
// one structured log is emitted for every outcome.
export interface OperationResult<T> {
  readonly outcome: Outcome<T>;
  readonly event: BackupLogEventName;
  readonly level: 'info' | 'warn' | 'error';
  readonly refusal?: BackupRefusalName;
  readonly detail: Readonly<Record<string, string | number | boolean>>;
  readonly field?: string;
  readonly subject?: string;
  readonly operation: BackupOperationName;
}

export function successResult<T>(
  operation: BackupOperationName,
  event: BackupLogEventName,
  value: T,
  detail: Readonly<Record<string, string | number | boolean>> = {},
): OperationResult<T> {
  return {
    outcome: okOutcome(value),
    event,
    level: 'info',
    detail,
    operation,
  };
}

export function deferredResult(
  operation: BackupOperationName,
  retryAfterMs: number | undefined,
  detail: Readonly<Record<string, string | number | boolean>> = {},
): OperationResult<{
  readonly status: 'deferred';
  readonly refusal: 'upstream_unavailable';
  readonly retryAfterMs?: number;
}> {
  return {
    outcome: okOutcome({
      status: 'deferred' as const,
      refusal: 'upstream_unavailable' as const,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    }),
    event: 'backup.snapshot.deferred',
    level: 'warn',
    refusal: 'upstream_unavailable',
    detail: {
      reason: 'upstream_unavailable',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...detail,
    },
    operation,
  };
}

export function refusalResult<T = never>(
  operation: BackupOperationName,
  refusal: BackupRefusalName,
  details: {
    readonly field?: string;
    readonly subject?: string;
    readonly detail?: Readonly<Record<string, string | number | boolean>>;
    readonly level?: 'warn' | 'error';
  } = {},
): OperationResult<T> {
  const level =
    details.level ??
    (refusal === 'upstream_unavailable' || refusal === 'internal_error'
      ? 'error'
      : 'warn');
  return {
    outcome: refuseBackup(refusal, {
      ...(details.field !== undefined ? { field: details.field } : {}),
      ...(details.subject !== undefined ? { subject: details.subject } : {}),
    }),
    event: 'backup.refusal',
    level,
    refusal,
    detail: details.detail ?? {},
    ...(details.field !== undefined ? { field: details.field } : {}),
    ...(details.subject !== undefined ? { subject: details.subject } : {}),
    operation,
  };
}

export function refusalFromOutcome<T = never>(
  operation: BackupOperationName,
  outcome: {
    readonly refusal: BackupRefusalName;
    readonly field?: string;
    readonly subject?: string;
  },
  detail: Readonly<Record<string, string | number | boolean>> = {},
): OperationResult<T> {
  return refusalResult(operation, outcome.refusal, {
    ...(outcome.field !== undefined ? { field: outcome.field } : {}),
    ...(outcome.subject !== undefined ? { subject: outcome.subject } : {}),
    detail,
  });
}
