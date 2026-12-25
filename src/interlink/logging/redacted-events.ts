import { redactDetail } from '../../shared/logging.ts';
import { refusalLevel } from '../errors/refusal-mapping.ts';
import type { InterlinkRefusalName } from '../ports/interlink-port.ts';

export interface InterlinkLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly subsystem: 'interlink';
  readonly event: string;
  readonly operation: string;
  readonly refusal?: InterlinkRefusalName;
  readonly correlationId: string;
  readonly requestId: string;
  readonly subject?: string;
  readonly field?: string;
  readonly detail: Readonly<Record<string, string | number | boolean>>;
}

export interface InterlinkLogSink {
  emit(entry: InterlinkLogEntry): void;
}

export class InMemoryInterlinkLogSink implements InterlinkLogSink {
  readonly entries: InterlinkLogEntry[] = [];

  emit(entry: InterlinkLogEntry): void {
    this.entries.push(entry);
  }
}

export interface SafeLogIds {
  readonly requestId: string;
  readonly correlationId: string;
}

function safeId(value: unknown, fallback: string, maxBytes: number): string {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  if (Buffer.byteLength(value, 'utf8') > maxBytes) return fallback;
  if (/[\0\r\n]/.test(value)) return fallback;
  return value;
}

export function extractSafeLogIds(rawCtx: unknown, maxBytes = 128): SafeLogIds {
  let requestId: unknown;
  let correlationId: unknown;
  try {
    if (rawCtx && typeof rawCtx === 'object' && !Array.isArray(rawCtx)) {
      requestId = (rawCtx as Record<string, unknown>).requestId;
      correlationId = (rawCtx as Record<string, unknown>).correlationId;
    }
  } catch {
    // hostile getter/Proxy: use safe fallbacks
  }
  return {
    requestId: safeId(requestId, 'unknown-request', maxBytes),
    correlationId: safeId(correlationId, 'unknown-correlation', maxBytes),
  };
}

function safeField(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value.length <= 128 && Buffer.byteLength(value, 'utf8') <= 128) return value;
  return value.slice(0, 128);
}

export class InterlinkLogger {
  readonly #sink: InterlinkLogSink;

  constructor(sink: InterlinkLogSink = new InMemoryInterlinkLogSink()) {
    this.#sink = sink;
  }

  emit(entry: InterlinkLogEntry): void {
    const normalized: InterlinkLogEntry = {
      level: entry.level,
      subsystem: 'interlink',
      event: entry.event,
      operation: entry.operation,
      ...(entry.refusal !== undefined ? { refusal: entry.refusal } : {}),
      correlationId: entry.correlationId,
      requestId: entry.requestId,
      ...(entry.subject !== undefined ? { subject: safeField(entry.subject) } : {}),
      ...(entry.field !== undefined ? { field: safeField(entry.field) } : {}),
      detail: redactDetail(entry.detail),
    };
    try {
      this.#sink.emit(normalized);
    } catch {
      // logging must never break an operation
    }
  }

  refusal(input: {
    readonly operation: string;
    readonly refusal: InterlinkRefusalName;
    readonly ids: SafeLogIds;
    readonly subject?: string;
    readonly field?: string;
    readonly detail?: Readonly<Record<string, string | number | boolean>>;
  }): void {
    this.emit({
      level: refusalLevel(input.refusal),
      subsystem: 'interlink',
      event: 'interlink.refusal',
      operation: input.operation,
      refusal: input.refusal,
      correlationId: input.ids.correlationId,
      requestId: input.ids.requestId,
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.field !== undefined ? { field: input.field } : {}),
      detail: input.detail ?? {},
    });
  }

  deliveryFailed(input: {
    readonly operation: string;
    readonly ids: SafeLogIds;
    readonly subject?: string;
    readonly detail?: Readonly<Record<string, string | number | boolean>>;
  }): void {
    this.emit({
      level: 'error',
      subsystem: 'interlink',
      event: 'interlink.live_link.delivery_failed',
      operation: input.operation,
      refusal: 'internal_error',
      correlationId: input.ids.correlationId,
      requestId: input.ids.requestId,
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      detail: input.detail ?? {},
    });
  }

  audit(input: {
    readonly event: string;
    readonly operation: string;
    readonly ids: SafeLogIds;
    readonly subject?: string;
    readonly detail?: Readonly<Record<string, string | number | boolean>>;
  }): void {
    this.emit({
      level: 'info',
      subsystem: 'interlink',
      event: input.event,
      operation: input.operation,
      correlationId: input.ids.correlationId,
      requestId: input.ids.requestId,
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      detail: input.detail ?? {},
    });
  }
}

export class OperationReporter {
  readonly #logger: InterlinkLogger;
  readonly operation: string;
  readonly ids: SafeLogIds;
  #logged = false;

  constructor(logger: InterlinkLogger, operation: string, ids: SafeLogIds) {
    this.#logger = logger;
    this.operation = operation;
    this.ids = ids;
  }

  get logged(): boolean {
    return this.#logged;
  }

  refusal(
    refusal: InterlinkRefusalName,
    details: {
      readonly subject?: string;
      readonly field?: string;
      readonly detail?: Readonly<Record<string, string | number | boolean>>;
    } = {},
  ): void {
    if (this.#logged) return;
    this.#logged = true;
    this.#logger.refusal({
      operation: this.operation,
      refusal,
      ids: this.ids,
      ...(details.subject !== undefined ? { subject: details.subject } : {}),
      ...(details.field !== undefined ? { field: details.field } : {}),
      ...(details.detail !== undefined ? { detail: details.detail } : {}),
    });
  }

  deliveryFailed(details: {
    readonly subject?: string;
    readonly detail?: Readonly<Record<string, string | number | boolean>>;
  } = {}): void {
    if (this.#logged) return;
    this.#logged = true;
    this.#logger.deliveryFailed({
      operation: this.operation,
      ids: this.ids,
      ...(details.subject !== undefined ? { subject: details.subject } : {}),
      ...(details.detail !== undefined ? { detail: details.detail } : {}),
    });
  }

  audit(
    event: string,
    details: {
      readonly subject?: string;
      readonly detail?: Readonly<Record<string, string | number | boolean>>;
    } = {},
  ): void {
    this.#logged = true;
    this.#logger.audit({
      event,
      operation: this.operation,
      ids: this.ids,
      ...(details.subject !== undefined ? { subject: details.subject } : {}),
      ...(details.detail !== undefined ? { detail: details.detail } : {}),
    });
  }
}
