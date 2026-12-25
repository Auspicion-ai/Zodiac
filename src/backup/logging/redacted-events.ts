import { redactDetail } from '../../shared/logging.ts';
import type {
  BackupLogRecord,
  BackupOperationName,
  BackupRefusalName,
  BackupStructuredLogger,
  OperationContext,
} from '../ports/backup-repository-port.ts';
import { readCanonicalBounds } from '../bounds/limits-adapter.ts';

export type { BackupLogRecord, BackupStructuredLogger };

const LOG_ID_FALLBACK = 'invalid';

function safeLogId(value: unknown, maxBytes: number): string {
  if (typeof value !== 'string' || value.length === 0) return LOG_ID_FALLBACK;
  if (Buffer.byteLength(value, 'utf8') > maxBytes) return LOG_ID_FALLBACK;
  // Never log control characters or raw paths in correlation/request ids.
  if (/[\0\r\n]/.test(value) || /(?:^\/|^[A-Za-z]:\\|file:\/\/|\.\.\/)/.test(value)) {
    return LOG_ID_FALLBACK;
  }
  return value;
}

export function safeCtxIds(
  ctx: unknown,
  maxBytes: number = readCanonicalBounds().correlationIdBytesMax,
): { readonly requestId: string; readonly correlationId: string } {
  if (ctx === null || typeof ctx !== 'object' || Array.isArray(ctx)) {
    return { requestId: LOG_ID_FALLBACK, correlationId: LOG_ID_FALLBACK };
  }
  let requestId: unknown;
  let correlationId: unknown;
  try {
    requestId = (ctx as Record<string, unknown>)['requestId'];
    correlationId = (ctx as Record<string, unknown>)['correlationId'];
  } catch {
    return { requestId: LOG_ID_FALLBACK, correlationId: LOG_ID_FALLBACK };
  }
  return {
    requestId: safeLogId(requestId, maxBytes),
    correlationId: safeLogId(correlationId, maxBytes),
  };
}

// Field/subject values in structured logs are canonical identifiers only. Any
// attacker-controlled/unknown key name is redacted instead of echoed.
function safeLogToken(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return '[redacted]';
  if (Buffer.byteLength(value, 'utf8') > 128) return '[redacted]';
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value)) return '[redacted]';
  return value;
}

export function buildLogRecord(input: {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: BackupLogRecord['event'];
  readonly operation: BackupOperationName;
  readonly refusal?: BackupRefusalName;
  readonly ctx: OperationContext | undefined;
  readonly requestId?: string;
  readonly correlationId?: string;
  readonly subject?: string;
  readonly field?: string;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
}): BackupLogRecord {
  const bounds = readCanonicalBounds();
  const ids =
    input.requestId !== undefined && input.correlationId !== undefined
      ? { requestId: input.requestId, correlationId: input.correlationId }
      : safeCtxIds(input.ctx, bounds.correlationIdBytesMax);
  const detail = redactDetail(input.detail ?? {});
  const subject = safeLogToken(input.subject);
  const field = safeLogToken(input.field);
  return {
    level: input.level,
    subsystem: 'backup',
    event: input.event,
    operation: input.operation,
    ...(input.refusal !== undefined ? { refusal: input.refusal } : {}),
    correlationId: ids.correlationId,
    requestId: ids.requestId,
    ...(subject !== undefined ? { subject } : {}),
    ...(field !== undefined ? { field } : {}),
    detail,
  };
}

// Wraps an injected structured log sink. Logging failures never turn a port
// outcome into an uncaught exception or a second outcome.
export class RedactedEventLogger {
  readonly #sink: BackupStructuredLogger;

  constructor(sink: BackupStructuredLogger) {
    this.#sink = sink;
  }

  emit(record: BackupLogRecord): void {
    try {
      this.#sink.emit(record);
    } catch {
      // Observability sink failure is swallowed; the port outcome is already
      // computed and no stack trace or secret is surfaced.
    }
  }
}
