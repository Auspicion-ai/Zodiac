import { getRefusal } from '../../shared/canonical.ts';
import type {
  Outcome,
  ParsedServiceRequest,
  RefusalEnvelope,
  RequestIds,
  ServiceEnvelope,
  ServiceRefusalName,
  SuccessEnvelope,
} from '../ports/service-surface-port.ts';
import { SERVICE_REFUSAL_NAMES } from '../ports/service-surface-port.ts';

const SERVICE_REFUSAL_SET = new Set<string>(SERVICE_REFUSAL_NAMES);

export function isServiceRefusalName(value: unknown): value is ServiceRefusalName {
  return typeof value === 'string' && SERVICE_REFUSAL_SET.has(value);
}

export function okValue<T>(value: T): Outcome<T> {
  return { ok: true, value };
}

export function refuseValue<T = never>(
  refusal: ServiceRefusalName,
  details: { readonly field?: string; readonly subject?: string } = {},
): Outcome<T> {
  return {
    ok: false,
    refusal,
    ...(details.field !== undefined ? { field: sanitizeLogicalName(details.field) } : {}),
    ...(details.subject !== undefined ? { subject: sanitizeLogicalName(details.subject) } : {}),
  };
}

const LOGICAL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,255}$/;

export function sanitizeLogicalName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (!LOGICAL_NAME_PATTERN.test(value)) return undefined;
  return value;
}

export function isSafeOpaqueId(value: unknown, maxBytes = 256): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (Buffer.byteLength(value, 'utf8') > maxBytes) return false;
  return SAFE_ID_PATTERN.test(value);
}

export function refusalHttpStatus(refusal: ServiceRefusalName): number {
  const entry = getRefusal(refusal);
  if (entry && entry.phase === 'P1' && typeof entry.httpStatus === 'number') {
    return entry.httpStatus;
  }
  const fallback = getRefusal('internal_error');
  return fallback?.httpStatus ?? 500;
}

export interface LooseOutcome<T = unknown> {
  readonly ok: boolean;
  readonly value?: T;
  readonly refusal?: unknown;
  readonly field?: unknown;
  readonly subject?: unknown;
}

export function normalizeOutcome<T>(input: unknown): Outcome<T> {
  if (typeof input !== 'object' || input === null) {
    return refuseValue<T>('internal_error');
  }
  let ok: unknown;
  let value: unknown;
  let refusal: unknown;
  let field: unknown;
  let subject: unknown;
  try {
    const obj = input as Record<string, unknown>;
    ok = obj.ok;
    value = obj.value;
    refusal = obj.refusal;
    field = obj.field;
    subject = obj.subject;
  } catch {
    return refuseValue<T>('internal_error');
  }
  if (ok === true) return { ok: true, value: value as T };
  if (!isServiceRefusalName(refusal)) {
    return refuseValue<T>('internal_error');
  }
  const details: { field?: string; subject?: string } = {};
  const safeField = sanitizeLogicalName(field);
  const safeSubject = sanitizeLogicalName(subject);
  if (safeField !== undefined) details.field = safeField;
  if (safeSubject !== undefined) details.subject = safeSubject;
  return { ok: false, refusal, ...details };
}

export function enrichRefusal<T>(
  outcome: Outcome<T>,
  defaults: { readonly refusal?: ServiceRefusalName; readonly field?: string; readonly subject?: string },
): Outcome<T> {
  if (outcome.ok) return outcome;
  if (defaults.refusal !== undefined && outcome.refusal !== defaults.refusal) return outcome;
  const field = outcome.field ?? sanitizeLogicalName(defaults.field);
  const subject = outcome.subject ?? sanitizeLogicalName(defaults.subject);
  return {
    ok: false,
    refusal: outcome.refusal,
    ...(field !== undefined ? { field } : {}),
    ...(subject !== undefined ? { subject } : {}),
  };
}

export function failureLevel(refusal: ServiceRefusalName): 'warn' | 'error' {
  return refusal === 'internal_error' ? 'error' : 'warn';
}

export class RefusalMapper {
  toOutcome<T>(refusal: ServiceRefusalName, field?: string, subject?: string): Outcome<T> {
    return refuseValue<T>(refusal, { field, subject });
  }

  httpStatus(refusal: ServiceRefusalName): number {
    return refusalHttpStatus(refusal);
  }

  toEnvelope(request: ParsedServiceRequest, outcome: Outcome<unknown>): ServiceEnvelope<unknown> {
    const correlationId = request.ctx.correlationId;
    const requestId = request.ctx.requestId;
    if (outcome.ok) {
      const success: SuccessEnvelope<unknown> = {
        ok: true,
        value: outcome.value,
        correlationId,
        requestId,
      };
      return success;
    }
    const refusal: ServiceRefusalName = isServiceRefusalName(outcome.refusal)
      ? outcome.refusal
      : 'internal_error';
    const field = sanitizeLogicalName(outcome.field);
    const subject = sanitizeLogicalName(outcome.subject);
    return {
      ok: false,
      refusal,
      httpStatus: this.httpStatus(refusal),
      ...(field !== undefined ? { field } : {}),
      ...(subject !== undefined ? { subject } : {}),
      correlationId,
      requestId,
    };
  }

  toPreParseRefusal(
    ids: RequestIds,
    refusal: ServiceRefusalName,
    field?: string,
    subject?: string,
  ): RefusalEnvelope {
    const safeRefusal = isServiceRefusalName(refusal) ? refusal : 'internal_error';
    const safeField = sanitizeLogicalName(field);
    const safeSubject = sanitizeLogicalName(subject);
    return {
      ok: false,
      refusal: safeRefusal,
      httpStatus: this.httpStatus(safeRefusal),
      ...(safeField !== undefined ? { field: safeField } : {}),
      ...(safeSubject !== undefined ? { subject: safeSubject } : {}),
      correlationId: ids.correlationId,
      requestId: ids.requestId,
    };
  }

  successEnvelope<T>(ids: RequestIds, value: T): SuccessEnvelope<T> {
    return {
      ok: true,
      value,
      correlationId: ids.correlationId,
      requestId: ids.requestId,
    };
  }
}
