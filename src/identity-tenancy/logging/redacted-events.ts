import { getLimitNumber } from '../../shared/canonical.ts';
import { redactDetail, type StructuredLogger, type StructuredLogEntry } from '../../shared/logging.ts';
import { isOperationActive } from '../operation-scope.ts';
import type { IdentityRefusalName } from '../ports/identity-port.ts';

export interface LogIds {
  readonly requestId: string;
  readonly correlationId: string;
}

export interface RefusalLogInput {
  readonly operation: string;
  readonly ids: LogIds;
  readonly refusal: IdentityRefusalName;
  readonly field?: string;
  readonly subject?: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface AuditLogInput {
  readonly operation: string;
  readonly ids: LogIds;
  readonly subject?: string;
  readonly field?: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

function boundDetail(detail: Readonly<Record<string, unknown>> | undefined): Readonly<Record<string, string | number | boolean>> {
  const redacted = redactDetail(detail);
  const maxBytes = getLimitNumber('log_detail_bytes_max');
  if (Buffer.byteLength(JSON.stringify(redacted), 'utf8') <= maxBytes) return redacted;
  const out: Record<string, string | number | boolean> = {};
  let used = 2;
  for (const [key, value] of Object.entries(redacted)) {
    const piece = Buffer.byteLength(JSON.stringify({ [key]: value }), 'utf8');
    if (used + piece > maxBytes - 2) break;
    out[key] = value;
    used += piece;
  }
  return out;
}

export class ComponentLogger {
  #sink: StructuredLogger;

  constructor(sink: StructuredLogger) {
    this.#sink = sink;
  }

  refusal(input: RefusalLogInput): void {
    const level = input.refusal === 'internal_error' ? 'error' : 'warn';
    const hasSubjectOrField = input.field !== undefined || input.subject !== undefined;
    const entry: StructuredLogEntry = {
      level,
      subsystem: 'identity-tenancy',
      event: `${input.operation}.refused`,
      operation: input.operation,
      refusal: input.refusal,
      requestId: input.ids.requestId,
      correlationId: input.ids.correlationId,
      ...(input.field !== undefined ? { field: input.field } : {}),
      ...(input.subject !== undefined
        ? { subject: input.subject }
        : !hasSubjectOrField
          ? { subject: 'operation' }
          : {}),
      detail: boundDetail(input.detail),
    };
    this.#sink.refusal(entry);
  }

  audit(input: AuditLogInput): void {
    if (!isOperationActive()) return;
    const entry: StructuredLogEntry = {
      level: 'info',
      subsystem: 'identity-tenancy',
      event: `${input.operation}.audit`,
      operation: input.operation,
      requestId: input.ids.requestId,
      correlationId: input.ids.correlationId,
      ...(input.field !== undefined ? { field: input.field } : {}),
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      detail: boundDetail(input.detail),
    };
    this.#sink.audit(entry);
  }
}
