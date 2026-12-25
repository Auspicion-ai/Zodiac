import type { Outcome, SyncRefusalName } from '../ports/gnosis-export-port.ts';

export interface RefusalOptions {
  readonly field?: string;
  readonly subject?: string;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
  readonly event?: string;
  readonly level?: 'debug' | 'info' | 'warn' | 'error';
  readonly retryAfterMs?: number;
}

const refusalBrand = new WeakSet<object>();

export class SyncRefusalSignal {
  readonly refusal: SyncRefusalName;
  readonly field?: string;
  readonly subject?: string;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
  readonly event?: string;
  readonly level?: 'debug' | 'info' | 'warn' | 'error';
  readonly retryAfterMs?: number;

  constructor(refusal: SyncRefusalName, options: RefusalOptions = {}) {
    refusalBrand.add(this);
    this.refusal = refusal;
    if (options.field !== undefined) this.field = options.field;
    if (options.subject !== undefined) this.subject = options.subject;
    if (options.detail !== undefined) this.detail = options.detail;
    if (options.event !== undefined) this.event = options.event;
    if (options.level !== undefined) this.level = options.level;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

export function raiseRefusal(refusal: SyncRefusalName, options: RefusalOptions = {}): never {
  throw new SyncRefusalSignal(refusal, options);
}

export function isSyncRefusalSignal(value: unknown): value is SyncRefusalSignal {
  try {
    if (value === null || typeof value !== 'object') return false;
    return refusalBrand.has(value);
  } catch {
    return false;
  }
}

export function refusalToOutcome(signal: SyncRefusalSignal): Outcome<never> {
  return {
    ok: false,
    refusal: signal.refusal,
    ...(signal.field !== undefined ? { field: signal.field } : {}),
    ...(signal.subject !== undefined ? { subject: signal.subject } : {}),
  };
}

export interface WireRefusalInput {
  readonly status: 400 | 401 | 404 | 409 | 502 | 503;
  readonly route: 'export' | 'changes' | 'settings';
  readonly upstreamRefusal?: string;
  readonly hasCursor?: boolean;
}

export function mapWireRefusal(input: WireRefusalInput): SyncRefusalName {
  const { status, route, hasCursor } = input;
  if (status === 404) return 'wiki_not_found';
  if (status === 401 || status === 502 || status === 503) return 'upstream_unavailable';
  if (status === 409) {
    if (route === 'settings') return 'settings_ownership_conflict';
    if (route === 'changes') return 'resync_required';
    return 'upstream_unavailable';
  }
  if (status === 400) {
    if ((route === 'export' || route === 'changes') && hasCursor === true) return 'cursor_invalid';
    return 'validation_error';
  }
  return 'validation_error';
}
