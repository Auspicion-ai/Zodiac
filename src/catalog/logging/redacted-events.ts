import type {
  CatalogRefusalName,
  OperationContext,
  StructuredLogRecord,
  StructuredLogger,
} from '../ports/catalog-port.ts';
import { redactDetail } from '../../shared/logging.ts';
import { CATALOG_LIMITS, sanitizeFieldToken } from '../bounds/limits.ts';
import { refusalLogLevel } from '../errors/refusal-mapping.ts';

const ALLOWED_DETAIL_KEYS = new Set([
  'tier',
  'mode',
  'generation',
  'policy',
  'policyState',
  'result',
  'state',
]);

export function sanitizeLogId(value: unknown, fallback = 'invalid'): string {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '');
  if (cleaned.length === 0) return fallback;
  if (Buffer.byteLength(cleaned, 'utf8') <= CATALOG_LIMITS.correlationIdBytesMax) return cleaned;
  let out = '';
  for (const ch of cleaned) {
    if (Buffer.byteLength(out + ch, 'utf8') > CATALOG_LIMITS.correlationIdBytesMax) break;
    out += ch;
  }
  return out.length > 0 ? out : fallback;
}

export function safeLogIds(ctx: unknown): {
  readonly correlationId: string;
  readonly requestId: string;
} {
  let correlationId: unknown;
  let requestId: unknown;
  try {
    if (ctx !== null && typeof ctx === 'object') {
      correlationId = (ctx as Record<string, unknown>).correlationId;
      requestId = (ctx as Record<string, unknown>).requestId;
    }
  } catch {
    correlationId = undefined;
    requestId = undefined;
  }
  return {
    correlationId: sanitizeLogId(correlationId),
    requestId: sanitizeLogId(requestId),
  };
}

function sanitizeDetail(
  detail: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string | number | boolean>> {
  if (!detail) return {};
  const allowed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (!ALLOWED_DETAIL_KEYS.has(key)) continue;
    allowed[key] = value;
  }
  return redactDetail(allowed);
}

function safeEmit(logger: StructuredLogger, record: StructuredLogRecord): void {
  try {
    logger.emit(record);
  } catch {
    // Logging must never turn a refusal or success into an uncaught throw.
  }
}

export function emitRefusal(input: {
  readonly logger: StructuredLogger;
  readonly ctx: OperationContext | unknown;
  readonly operation: string;
  readonly refusal: CatalogRefusalName;
  readonly field?: string;
  readonly subject?: string;
  readonly redactedDetail?: Readonly<Record<string, string | number | boolean>>;
}): void {
  const ids = safeLogIds(input.ctx);
  const record: StructuredLogRecord = {
    level: refusalLogLevel(input.refusal),
    subsystem: 'catalog',
    event: 'catalog.refusal',
    operation: input.operation,
    refusal: input.refusal,
    correlationId: ids.correlationId,
    requestId: ids.requestId,
    ...(input.subject !== undefined ? { subject: sanitizeLogId(input.subject, 'wiki') } : {}),
    ...(sanitizeFieldToken(input.field) !== undefined
      ? { field: sanitizeFieldToken(input.field) }
      : {}),
    detail: sanitizeDetail(input.redactedDetail),
  };
  safeEmit(input.logger, record);
}

export function emitCompleted(input: {
  readonly logger: StructuredLogger;
  readonly ctx: OperationContext | unknown;
  readonly operation: string;
  readonly event: string;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
}): void {
  const ids = safeLogIds(input.ctx);
  const record: StructuredLogRecord = {
    level: 'info',
    subsystem: 'catalog',
    event: input.event,
    operation: input.operation,
    correlationId: ids.correlationId,
    requestId: ids.requestId,
    detail: sanitizeDetail(input.detail),
  };
  safeEmit(input.logger, record);
}
