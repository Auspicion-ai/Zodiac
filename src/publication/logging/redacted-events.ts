import { redactDetail } from '../../shared/logging.ts';
import type {
  Outcome,
  PublicationRefusalName,
} from '../ports/publication-port.ts';
import {
  refuseOutcome,
  refusalSeverity,
  sanitizeFieldToken,
  sanitizeRefusal,
  sanitizeSubjectToken,
  isSafeSubjectToken,
} from '../errors/refusal-mapping.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';

export interface PublicationLogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly subsystem: 'publication';
  readonly event: string;
  readonly operation: string;
  readonly refusal?: PublicationRefusalName;
  readonly requestId?: string;
  readonly correlationId?: string;
  readonly subject?: string;
  readonly field?: string;
  readonly detail: Readonly<Record<string, string | number | boolean>>;
}

export interface PublicationLogSink {
  emit(entry: PublicationLogEntry): void;
}

export interface LogContextSource {
  readonly ctx?: unknown;
}

function safeGet(obj: unknown, key: string): unknown {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function extractSafeIds(input: unknown, limits: LimitsAdapter): {
  readonly requestId: string;
  readonly correlationId: string;
} {
  try {
    const ctx = safeGet(input, 'ctx');
    const record =
      ctx !== null && typeof ctx === 'object' && !Array.isArray(ctx)
        ? (ctx as Record<string, unknown>)
        : undefined;
    const max = limits.correlationIdBytesMax();
    const safeId = (value: unknown): string => {
      if (typeof value !== 'string' || value.length === 0) return 'unknown';
      if (Buffer.byteLength(value, 'utf8') > max) return '[oversized]';
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/.test(value)) return '[invalid]';
      return value;
    };
    return {
      requestId: safeId(safeGet(record, 'requestId')),
      correlationId: safeId(safeGet(record, 'correlationId')),
    };
  } catch {
    return { requestId: 'unknown', correlationId: 'unknown' };
  }
}

const ALLOWED_DETAIL_KEYS = new Set([
  'state',
  'path',
  'step',
  'attempt',
  'revision',
  'propagation',
  'retentionWindowDays',
  'projection',
  'restoreId',
  'complete',
  'released',
  'reason',
  'gateState',
  'cursor',
  'kind',
  'projected',
]);

function byteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function safeDetail(
  detail: Readonly<Record<string, unknown>> | undefined,
  maxBytes: number,
): Readonly<Record<string, string | number | boolean>> {
  if (!detail) return {};
  try {
    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(detail)) {
      if (!ALLOWED_DETAIL_KEYS.has(key)) continue;
      filtered[key] = value;
    }
    const redacted = redactDetail(filtered) as Record<string, string | number | boolean>;
    if (byteLength(redacted) <= maxBytes) return redacted;
    const trimmed: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(redacted)) {
      const trial = { ...trimmed, [key]: value };
      if (byteLength(trial) <= maxBytes) {
        trimmed[key] = value;
        continue;
      }
      if (typeof value === 'string') {
        let lo = 0;
        let hi = value.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          const candidate = { ...trimmed, [key]: value.slice(0, mid) };
          if (byteLength(candidate) <= maxBytes) lo = mid;
          else hi = mid - 1;
        }
        if (lo > 0) {
          const candidate = { ...trimmed, [key]: value.slice(0, lo) };
          if (byteLength(candidate) <= maxBytes) trimmed[key] = value.slice(0, lo);
        }
      }
    }
    return trimmed;
  } catch {
    return {};
  }
}

export function subjectFromInput(input: unknown, fallback = 'request'): string {
  try {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) return fallback;
    const wikiId = safeGet(input, 'wikiId');
    if (isSafeSubjectToken(wikiId)) return wikiId;
    const authority = safeGet(input, 'authority');
    if (authority !== null && typeof authority === 'object' && !Array.isArray(authority)) {
      const authWiki = safeGet(authority, 'wikiId');
      if (isSafeSubjectToken(authWiki)) return authWiki;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export class RedactedLogger {
  readonly entries: PublicationLogEntry[] = [];
  readonly #sink: PublicationLogSink | undefined;
  readonly #limits: LimitsAdapter;

  constructor(limits: LimitsAdapter, sink?: PublicationLogSink) {
    this.#limits = limits;
    this.#sink = sink;
  }

  #maxDetailBytes(): number {
    try {
      return this.#limits.logDetailBytesMax();
    } catch {
      return 4096;
    }
  }

  emit(entry: PublicationLogEntry): void {
    const detail = safeDetail(entry.detail, this.#maxDetailBytes());
    const safeRefusal = entry.refusal !== undefined
      ? sanitizeRefusal(entry.refusal, 'internal_error')
      : undefined;
    const safeRequestId = entry.requestId !== undefined
      ? sanitizeSubjectToken(entry.requestId, 'unknown')
      : undefined;
    const safeCorrelationId = entry.correlationId !== undefined
      ? sanitizeSubjectToken(entry.correlationId, 'unknown')
      : undefined;
    const safeSubject = entry.subject !== undefined
      ? sanitizeSubjectToken(entry.subject)
      : undefined;
    const safeField = entry.field !== undefined
      ? sanitizeFieldToken(entry.field)
      : undefined;
    const clean: PublicationLogEntry = {
      level: entry.level,
      subsystem: 'publication',
      event: entry.event,
      operation: entry.operation,
      ...(safeRefusal !== undefined ? { refusal: safeRefusal } : {}),
      ...(safeRequestId !== undefined ? { requestId: safeRequestId } : {}),
      ...(safeCorrelationId !== undefined ? { correlationId: safeCorrelationId } : {}),
      ...(safeSubject !== undefined ? { subject: safeSubject } : {}),
      ...(safeField !== undefined ? { field: safeField } : {}),
      detail,
    };
    this.entries.push(clean);
    try {
      this.#sink?.emit(clean);
    } catch {
      // Logging sinks are isolated; a sink failure must never throw to a caller.
    }
  }

  refusal(input: {
    readonly input?: unknown;
    readonly ctx?: unknown;
    readonly operation: string;
    readonly event: string;
    readonly refusal: PublicationRefusalName;
    readonly field?: string;
    readonly subject?: string;
    readonly detail?: Readonly<Record<string, unknown>>;
    readonly level?: 'warn' | 'error';
  }): Outcome<never> {
    const source = input.input !== undefined ? input.input : { ctx: input.ctx };
    const ids = extractSafeIds(source, this.#limits);
    const refusal = sanitizeRefusal(input.refusal, 'internal_error');
    const field = input.field !== undefined ? sanitizeFieldToken(input.field) : undefined;
    const subject = input.subject !== undefined
      ? sanitizeSubjectToken(input.subject)
      : subjectFromInput(source);
    this.emit({
      level: input.level ?? refusalSeverity(refusal),
      subsystem: 'publication',
      event: input.event,
      operation: input.operation,
      refusal,
      requestId: ids.requestId,
      correlationId: ids.correlationId,
      ...(field !== undefined ? { field } : {}),
      ...(subject !== undefined ? { subject } : {}),
      detail: safeDetail(input.detail, this.#maxDetailBytes()),
    });
    return refuseOutcome(refusal, {
      ...(field !== undefined ? { field } : {}),
      ...(subject !== undefined ? { subject } : {}),
    });
  }

  audit(input: {
    readonly input?: unknown;
    readonly ctx?: unknown;
    readonly operation: string;
    readonly event: string;
    readonly subject?: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  }): void {
    const source = input.input !== undefined ? input.input : { ctx: input.ctx };
    const ids = extractSafeIds(source, this.#limits);
    const subject = input.subject !== undefined
      ? sanitizeSubjectToken(input.subject)
      : subjectFromInput(source);
    this.emit({
      level: 'info',
      subsystem: 'publication',
      event: input.event,
      operation: input.operation,
      requestId: ids.requestId,
      correlationId: ids.correlationId,
      subject,
      detail: safeDetail(input.detail, this.#maxDetailBytes()),
    });
  }
}
