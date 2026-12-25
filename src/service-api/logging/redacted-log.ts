import type {
  OneTimeReturnField,
  RouteOperationId,
  ServiceEnvelope,
  ServiceLogRecord,
  ServiceOperationId,
  ServiceRefusalName,
  RequestIds,
  StructuredLogSink,
  TransportLogOperation,
} from '../ports/service-surface-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import { isServiceRefusalName } from '../errors/refusal-mapping.ts';
import {
  ROUTE_OPERATION_IDS,
  TRANSPORT_LOG_OPERATIONS,
} from '../ports/service-surface-port.ts';

export type StructuredLogSinkLike =
  | StructuredLogSink
  | { log(record: ServiceLogRecord): void }
  | ((record: ServiceLogRecord) => void);

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type RedactedDetailValue = string | number | boolean | null;
export type RedactedDetail = Readonly<Record<string, RedactedDetailValue>>;

export const KNOWN_OPERATIONS = new Set<string>([...ROUTE_OPERATION_IDS, ...TRANSPORT_LOG_OPERATIONS]);
const EVENT_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/;

export const SAFE_DETAIL_KEYS: readonly string[] = [
  'httpStatus',
  'routeClass',
  'attempt',
  'step',
  'deferred',
  'partial',
  'state',
  'mode',
  'stage',
  'ready',
  'check',
];

const SECRET_KEY_PATTERN =
  /(token|secret|password|passphrase|cookie|capability|proof|escrow|wrapped|key|authorization|credential|assertion|session|body|payload|query|path|dsn|database|locator|stack|error)/i;
const RAW_PATH_PATTERN = /(?:^\/|^[A-Za-z]:\\|file:\/\/|\.\.\/|:\/\/)/;
const SAFE_DETAIL_VALUE_PATTERN = /^[A-Za-z0-9_.:@-]{0,128}$/;

const ONE_TIME_FIELDS: readonly OneTimeReturnField[] = [
  'deviceToken',
  'token',
  'sessionRef',
  'wrappedKey',
  'databaseId',
];

export class InMemoryServiceLogSink implements StructuredLogSink {
  readonly records: ServiceLogRecord[] = [];

  emit(record: ServiceLogRecord): void {
    this.records.push(record);
  }
}

export function createMemoryLogSink(): InMemoryServiceLogSink {
  return new InMemoryServiceLogSink();
}

function normalizeOperation(value: unknown): ServiceOperationId | RouteOperationId | TransportLogOperation {
  if (typeof value === 'string' && KNOWN_OPERATIONS.has(value)) {
    return value as ServiceOperationId | RouteOperationId | TransportLogOperation;
  }
  return 'transport.preparse';
}

function normalizeEvent(value: unknown, level: LogLevel): string {
  if (typeof value === 'string' && value.length <= 64 && EVENT_PATTERN.test(value)) return value;
  return level === 'error' ? 'request.internal_error' : 'request.refused';
}

function normalizeRefusal(value: unknown): ServiceRefusalName | undefined {
  if (value === undefined) return undefined;
  return isServiceRefusalName(value) ? value : 'internal_error';
}

function normalizeId(value: unknown, fallback: string, maxBytes: number): string {
  if (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= maxBytes &&
    ID_PATTERN.test(value)
  ) {
    return value;
  }
  return fallback;
}

function safeName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) ? value : undefined;
}

function safeStringValue(value: unknown): RedactedDetailValue | undefined {
  if (value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value.length > 128) return undefined;
    if (RAW_PATH_PATTERN.test(value)) return undefined;
    if (!SAFE_DETAIL_VALUE_PATTERN.test(value)) return undefined;
    return value;
  }
  return undefined;
}

export class RedactedLogEmitter {
  readonly sink: StructuredLogSinkLike;
  readonly limits: LimitsAdapter;

  constructor(sink: StructuredLogSinkLike, limits: LimitsAdapter) {
    this.sink = sink;
    this.limits = limits;
  }

  #emit(record: ServiceLogRecord): void {
    try {
      if (typeof this.sink === 'function') {
        this.sink(record);
        return;
      }
      const anySink = this.sink as unknown as {
        emit?: (r: ServiceLogRecord) => void;
        log?: (r: ServiceLogRecord) => void;
        refusal?: (r: ServiceLogRecord) => void;
      };
      if (typeof anySink.emit === 'function') anySink.emit(record);
      else if (typeof anySink.log === 'function') anySink.log(record);
      else if (typeof anySink.refusal === 'function') anySink.refusal(record);
    } catch {
      // Logging must never break the request boundary.
    }
  }

  refusal(input: {
    readonly level: LogLevel;
    readonly event: string;
    readonly operation: ServiceOperationId | RouteOperationId | TransportLogOperation;
    readonly refusal: ServiceRefusalName;
    readonly ids: RequestIds;
    readonly field?: string;
    readonly subject?: string;
    readonly detail?: RedactedDetail;
  }): void {
    let refusal = normalizeRefusal(input.refusal) ?? 'internal_error';
    let level = input.level;
    if (refusal === 'internal_error') level = 'error';
    const idsSafe = this.#safeIds(input.ids);
    const record: ServiceLogRecord = {
      level,
      subsystem: 'service-api',
      event: normalizeEvent(input.event, level),
      operation: normalizeOperation(input.operation),
      refusal,
      correlationId: idsSafe.correlationId,
      requestId: idsSafe.requestId,
      ...(safeName(input.field) !== undefined ? { field: safeName(input.field) } : {}),
      ...(safeName(input.subject) !== undefined ? { subject: safeName(input.subject) } : {}),
      ...(input.detail !== undefined ? { detail: this.redactDetail(input.detail, SAFE_DETAIL_KEYS) } : {}),
    };
    this.#emit(record);
  }

  event(input: {
    readonly level: LogLevel;
    readonly event: string;
    readonly operation: ServiceOperationId | RouteOperationId | TransportLogOperation;
    readonly ids: RequestIds;
    readonly refusal?: ServiceRefusalName;
    readonly subject?: string;
    readonly field?: string;
    readonly detail?: RedactedDetail;
  }): void {
    let refusal = normalizeRefusal(input.refusal);
    let level = input.level;
    if (refusal === 'internal_error') level = 'error';
    const idsSafe = this.#safeIds(input.ids);
    const record: ServiceLogRecord = {
      level,
      subsystem: 'service-api',
      event: normalizeEvent(input.event, level),
      operation: normalizeOperation(input.operation),
      ...(refusal !== undefined ? { refusal } : {}),
      correlationId: idsSafe.correlationId,
      requestId: idsSafe.requestId,
      ...(safeName(input.field) !== undefined ? { field: safeName(input.field) } : {}),
      ...(safeName(input.subject) !== undefined ? { subject: safeName(input.subject) } : {}),
      ...(input.detail !== undefined ? { detail: this.redactDetail(input.detail, SAFE_DETAIL_KEYS) } : {}),
    };
    this.#emit(record);
  }

  #safeIds(ids: RequestIds): RequestIds {
    let correlationRaw: unknown;
    let requestRaw: unknown;
    try {
      correlationRaw = ids?.correlationId;
      requestRaw = ids?.requestId;
    } catch {
      correlationRaw = undefined;
      requestRaw = undefined;
    }
    const maxBytes = this.limits.correlationIdBytesMax();
    return {
      correlationId: normalizeId(correlationRaw, 'redacted-correlation', maxBytes),
      requestId: normalizeId(requestRaw, 'redacted-request', maxBytes),
    };
  }

  redactDetail(input: unknown, allowedKeys: readonly string[]): RedactedDetail {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return {};
    const allowed = new Set(allowedKeys.filter((k) => SAFE_DETAIL_KEYS.includes(k)));
    const out: Record<string, RedactedDetailValue> = {};
    let keys: string[];
    try {
      keys = Object.keys(input as Record<string, unknown>);
    } catch {
      return {};
    }
    for (const key of keys) {
      if (!allowed.has(key)) continue;
      if (SECRET_KEY_PATTERN.test(key)) continue;
      if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(key)) continue;
      let raw: unknown;
      try {
        raw = (input as Record<string, unknown>)[key];
      } catch {
        continue;
      }
      const safe = safeStringValue(raw);
      if (safe === undefined) continue;
      out[key] = safe;
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(out);
    } catch {
      return {};
    }
    const maxBytes = this.limits.logDetailBytesMax();
    if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
      return {};
    }
    return out;
  }

  assertNeverLogFields(record: ServiceLogRecord): boolean {
    try {
      if (record.subsystem !== 'service-api') return false;
      if (!KNOWN_OPERATIONS.has(record.operation)) return false;
      if (!EVENT_PATTERN.test(record.event) || record.event.length > 64) return false;
      if (record.refusal !== undefined && !isServiceRefusalName(record.refusal)) return false;
      const allowedTop = new Set([
        'level',
        'subsystem',
        'event',
        'operation',
        'refusal',
        'correlationId',
        'requestId',
        'field',
        'subject',
        'detail',
      ]);
      for (const key of Object.keys(record)) {
        if (!allowedTop.has(key)) return false;
      }
      if (record.field !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(record.field)) {
        return false;
      }
      if (record.subject !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(record.subject)) {
        return false;
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/.test(record.correlationId)) return false;
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/.test(record.requestId)) return false;
      if (record.detail !== undefined) {
        for (const [key, value] of Object.entries(record.detail)) {
          if (!SAFE_DETAIL_KEYS.includes(key)) return false;
          if (SECRET_KEY_PATTERN.test(key)) return false;
          if (
            typeof value === 'string' &&
            (RAW_PATH_PATTERN.test(value) || !SAFE_DETAIL_VALUE_PATTERN.test(value))
          ) {
            return false;
          }
        }
        const bytes = Buffer.byteLength(JSON.stringify(record.detail), 'utf8');
        if (bytes > this.limits.logDetailBytesMax()) return false;
      }
      const text = JSON.stringify(record);
      if (RAW_PATH_PATTERN.test(text)) return false;
      return true;
    } catch {
      return false;
    }
  }

  assertOneTimeReturnAbsent(record: ServiceLogRecord, envelope: ServiceEnvelope): boolean {
    try {
      const serializedRecord = JSON.stringify(record);
      for (const field of ONE_TIME_FIELDS) {
        if (record.detail && Object.hasOwn(record.detail, field)) return false;
      }
      const values = new Set<string>();
      const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const item of value) visit(item);
          return;
        }
        if (typeof value === 'object' && value !== null) {
          let entries: [string, unknown][];
          try {
            entries = Object.entries(value as Record<string, unknown>);
          } catch {
            return;
          }
          for (const [key, child] of entries) {
            if ((ONE_TIME_FIELDS as readonly string[]).includes(key) && typeof child === 'string' && child.length > 0) {
              values.add(child);
              values.add(key);
            }
            visit(child);
          }
          return;
        }
      };
      visit(envelope);
      for (const value of values) {
        if (value.length >= 4 && serializedRecord.includes(value)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }
}

export type { ServiceLogRecord, StructuredLogSink };
