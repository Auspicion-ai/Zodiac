import type {
  DeploymentLogEvent,
  DeploymentRefusalName,
  LogLevel,
  OperationContext,
  Outcome,
  RedactedDetail,
  RedactStructuredLogInput,
  StructuredLogRecord,
} from '../interface.ts';
import {
  CORRELATION_ID_BYTES_MAX,
  LOG_DETAIL_BYTES_MAX,
  serializeByteLength,
} from '../bounds/limits.ts';
import {
  guardedRead,
  isDeploymentRefusalName,
  isSafeContextId,
  isSafeField,
  isSafeLogicalId,
  ok,
  refuse,
  safeObjectSnapshot,
  safeSubject,
} from '../errors/refusal-mapping.ts';
import {
  buildDetailForEvent,
  isDeploymentLogEvent,
  isDeploymentLogLevel,
  isDeploymentOperation,
  validateAllowlistedDetail,
  type LogRedactorLimits,
} from './log-schema.ts';

export type { LogRedactorLimits };

export type LogSink = (record: StructuredLogRecord) => void;

const FALLBACK_REQUEST_ID = 'dep-invalid-request';
const FALLBACK_CORRELATION_ID = 'dep-invalid-correlation';

export interface ContextValidationSuccess {
  readonly ok: true;
  readonly ctx: OperationContext;
}

export interface ContextValidationFailure {
  readonly ok: false;
  readonly refusal: DeploymentRefusalName;
  readonly field: string;
  readonly reason: 'surface' | 'ctx';
}

export type ContextValidationResult = ContextValidationSuccess | ContextValidationFailure;

export interface ValidateContextOptions {
  readonly requireInternal: boolean;
  readonly exactIdFields?: boolean;
  readonly maxCorrelationIdBytes?: number;
}

export function validateOperationContext(
  ctx: unknown,
  options: ValidateContextOptions,
): ContextValidationResult {
  try {
    if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
      return { ok: false, refusal: 'validation_error', field: 'ctx', reason: 'ctx' };
    }
    const surface = guardedRead(ctx, 'surface');
    if (surface !== 'http' && surface !== 'mcp' && surface !== 'internal') {
      return { ok: false, refusal: 'validation_error', field: 'ctx', reason: 'ctx' };
    }
    if (options.requireInternal && surface !== 'internal') {
      return { ok: false, refusal: 'forbidden', field: 'ctx.surface', reason: 'surface' };
    }
    const maxBytes = options.maxCorrelationIdBytes ?? CORRELATION_ID_BYTES_MAX;
    const requestId = guardedRead(ctx, 'requestId');
    if (!isSafeContextId(requestId, maxBytes)) {
      return {
        ok: false,
        refusal: 'validation_error',
        field: options.exactIdFields === true ? 'requestId' : 'ctx',
        reason: 'ctx',
      };
    }
    const correlationId = guardedRead(ctx, 'correlationId');
    if (!isSafeContextId(correlationId, maxBytes)) {
      return {
        ok: false,
        refusal: 'validation_error',
        field: options.exactIdFields === true ? 'correlationId' : 'ctx',
        reason: 'ctx',
      };
    }
    return {
      ok: true,
      ctx: {
        requestId,
        correlationId,
        surface,
      },
    };
  } catch {
    return { ok: false, refusal: 'validation_error', field: 'ctx', reason: 'ctx' };
  }
}

export function safeContextIds(ctx: unknown): { requestId: string; correlationId: string } {
  const requestId = guardedRead(ctx, 'requestId');
  const correlationId = guardedRead(ctx, 'correlationId');
  return {
    requestId: isSafeContextId(requestId) ? requestId : FALLBACK_REQUEST_ID,
    correlationId: isSafeContextId(correlationId) ? correlationId : FALLBACK_CORRELATION_ID,
  };
}

export interface LogRecordFields {
  readonly level: LogLevel;
  readonly event: DeploymentLogEvent;
  readonly operation: string;
  readonly refusal?: DeploymentRefusalName;
  readonly subject?: string;
  readonly field?: string;
  readonly detail?: RedactedDetail;
}

export function buildLogRecord(ctx: unknown, fields: LogRecordFields): StructuredLogRecord {
  const ids = safeContextIds(ctx);
  let detail: RedactedDetail | undefined;
  if (fields.detail !== undefined) {
    try {
      detail = buildDetailForEvent(fields.event, fields.detail);
    } catch {
      detail = undefined;
    }
  }
  const subject = fields.subject !== undefined ? safeSubject(fields.subject) : undefined;
  const field = fields.field !== undefined && isSafeField(fields.field) ? fields.field : undefined;
  return {
    level: fields.level,
    subsystem: 'deployment-licence',
    event: fields.event,
    operation: fields.operation,
    ...(fields.refusal !== undefined ? { refusal: fields.refusal } : {}),
    correlationId: ids.correlationId,
    requestId: ids.requestId,
    ...(subject !== undefined ? { subject } : {}),
    ...(field !== undefined ? { field } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
}

export function emitLogRecord(logSink: LogSink | undefined, record: StructuredLogRecord): void {
  if (logSink === undefined) return;
  try {
    logSink(record);
  } catch {
    // Logging must never make an operation throw or fail its Outcome contract.
  }
}

export interface EmitLogInput {
  readonly level?: LogLevel;
  readonly event: DeploymentLogEvent;
  readonly operation: string;
  readonly refusal?: DeploymentRefusalName;
  readonly field?: string;
  readonly subject?: string;
  readonly detail: RedactedDetail;
}

export function emitLog(
  logSink: LogSink | undefined,
  ctx: unknown,
  input: EmitLogInput,
): StructuredLogRecord {
  const record = buildLogRecord(ctx, {
    level: input.level ?? 'error',
    event: input.event,
    operation: input.operation,
    ...(input.refusal !== undefined ? { refusal: input.refusal } : {}),
    ...(input.field !== undefined ? { field: input.field } : {}),
    ...(input.subject !== undefined ? { subject: input.subject } : {}),
    detail: input.detail,
  });
  emitLogRecord(logSink, record);
  return record;
}

export function emitRefusalLog(
  logSink: LogSink | undefined,
  ctx: unknown,
  input: {
    readonly event: DeploymentLogEvent;
    readonly operation: string;
    readonly refusal: DeploymentRefusalName;
    readonly field?: string;
    readonly subject?: string;
    readonly detail: RedactedDetail;
  },
): StructuredLogRecord {
  return emitLog(logSink, ctx, {
    level: 'error',
    event: input.event,
    operation: input.operation,
    refusal: input.refusal,
    ...(input.field !== undefined ? { field: input.field } : {}),
    ...(input.subject !== undefined ? { subject: input.subject } : {}),
    detail: input.detail,
  });
}

export function emitSuccessLog(
  logSink: LogSink | undefined,
  ctx: OperationContext,
  input: {
    readonly event: DeploymentLogEvent;
    readonly operation: string;
    readonly detail: RedactedDetail;
  },
): StructuredLogRecord {
  return emitLog(logSink, ctx, {
    level: 'info',
    event: input.event,
    operation: input.operation,
    detail: input.detail,
  });
}

const DEFAULT_LIMITS: LogRedactorLimits = {
  maxDetailBytes: LOG_DETAIL_BYTES_MAX,
  maxCorrelationIdBytes: CORRELATION_ID_BYTES_MAX,
};

export class LogRedactor {
  readonly #limits: LogRedactorLimits;

  constructor(limits: LogRedactorLimits = DEFAULT_LIMITS) {
    this.#limits = limits;
  }

  async redact(input: RedactStructuredLogInput): Promise<Outcome<StructuredLogRecord>> {
    try {
      const inputSnapshot = safeObjectSnapshot(input);
      if (inputSnapshot === undefined) {
        return refuse<StructuredLogRecord>('validation_error', { field: 'ctx' });
      }
      const ctxResult = validateOperationContext(inputSnapshot.ctx, {
        requireInternal: true,
        exactIdFields: true,
        maxCorrelationIdBytes: this.#limits.maxCorrelationIdBytes,
      });
      if (!ctxResult.ok) {
        return refuse<StructuredLogRecord>(ctxResult.refusal, { field: ctxResult.field });
      }
      const ctx = ctxResult.ctx;
      const inputKeys = Object.keys(inputSnapshot);
      const extraInputKey = inputKeys.find((key) => key !== 'ctx' && key !== 'record');
      if (extraInputKey !== undefined) {
        return refuse<StructuredLogRecord>('validation_error', {
          field: isSafeField(extraInputKey) ? extraInputKey : 'record',
        });
      }
      if (!Object.hasOwn(inputSnapshot, 'record')) {
        return refuse<StructuredLogRecord>('validation_error', { field: 'record' });
      }
      const recordSnapshot = safeObjectSnapshot(inputSnapshot.record);
      if (recordSnapshot === undefined) {
        return refuse<StructuredLogRecord>('validation_error', { field: 'record' });
      }
      const record = recordSnapshot;
      const allowedRecordKeys = [
        'level',
        'event',
        'operation',
        'refusal',
        'subject',
        'field',
        'detail',
      ];
      const extraRecordKey = Object.keys(record).find(
        (key) => !allowedRecordKeys.includes(key),
      );
      if (extraRecordKey !== undefined) {
        return refuse<StructuredLogRecord>('validation_error', {
          field: isSafeField(extraRecordKey) ? extraRecordKey : 'record',
        });
      }
      if (!isDeploymentLogLevel(record.level)) {
        return refuse<StructuredLogRecord>('validation_error', { field: 'level' });
      }
      if (!isDeploymentLogEvent(record.event)) {
        return refuse<StructuredLogRecord>('validation_error', { field: 'event' });
      }
      if (!isDeploymentOperation(record.operation)) {
        return refuse<StructuredLogRecord>('validation_error', { field: 'operation' });
      }
      if (record.refusal !== undefined && !isDeploymentRefusalName(record.refusal)) {
        return refuse<StructuredLogRecord>('validation_error', { field: 'refusal' });
      }
      if (
        record.subject !== undefined &&
        !(typeof record.subject === 'string' && isSafeLogicalId(record.subject, 64))
      ) {
        return refuse<StructuredLogRecord>('validation_error', { field: 'subject' });
      }
      if (record.field !== undefined && !isSafeField(record.field)) {
        return refuse<StructuredLogRecord>('validation_error', { field: 'field' });
      }
      let detail: RedactedDetail | undefined;
      if (Object.hasOwn(record, 'detail') && record.detail !== undefined) {
        const detailBytes = serializeByteLength(record.detail);
        if (detailBytes === undefined) {
          return refuse<StructuredLogRecord>('validation_error', { field: 'detail' });
        }
        if (detailBytes > this.#limits.maxDetailBytes) {
          return refuse<StructuredLogRecord>('payload_too_large', { field: 'detail' });
        }
        let detailResult: ReturnType<typeof validateAllowlistedDetail>;
        try {
          detailResult = validateAllowlistedDetail(record.event, record.detail);
        } catch {
          detailResult = { ok: false };
        }
        if (!detailResult.ok || detailResult.detail === undefined) {
          return refuse<StructuredLogRecord>('validation_error', { field: 'detail' });
        }
        detail = detailResult.detail;
      }
      const built: StructuredLogRecord = {
        level: record.level,
        subsystem: 'deployment-licence',
        event: record.event,
        operation: record.operation,
        ...(record.refusal !== undefined
          ? { refusal: record.refusal as DeploymentRefusalName }
          : {}),
        correlationId: ctx.correlationId,
        requestId: ctx.requestId,
        ...(record.subject !== undefined ? { subject: record.subject as string } : {}),
        ...(record.field !== undefined ? { field: record.field as string } : {}),
        ...(detail !== undefined ? { detail } : {}),
      };
      return ok(built);
    } catch {
      return refuse<StructuredLogRecord>('validation_error', { field: 'record' });
    }
  }
}

export function redactionRejectionDescriptor(outcome: Outcome<unknown>): {
  readonly event: DeploymentLogEvent;
  readonly field: string;
  readonly detail: RedactedDetail;
} {
  if (!outcome.ok) {
    if (outcome.refusal === 'forbidden' && outcome.field === 'ctx.surface') {
      return {
        event: 'operator_surface_rejected',
        field: 'ctx.surface',
        detail: { stage: 'surface' },
      };
    }
    const field = outcome.field ?? 'record';
    if (outcome.refusal === 'payload_too_large' && field === 'detail') {
      return { event: 'log_record_rejected', field: 'detail', detail: { stage: 'size' } };
    }
    if (field === 'detail') {
      return { event: 'log_record_rejected', field: 'detail', detail: { stage: 'detail' } };
    }
    return { event: 'log_record_rejected', field, detail: { stage: 'schema' } };
  }
  return { event: 'log_record_rejected', field: 'record', detail: { stage: 'schema' } };
}
