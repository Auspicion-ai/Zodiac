import { createHmac, timingSafeEqual } from 'node:crypto';
import { createIdSource, type IdSource } from '../../shared/clock.ts';
import { isSafeLogicalId } from '../../shared/validation.ts';
import type { InterlinkCursor } from '../ports/interlink-port.ts';

export interface InterlinkClock {
  now(): string;
}

export const systemInterlinkClock: InterlinkClock = {
  now: () => new Date().toISOString(),
};

export class DeterministicInterlinkClock implements InterlinkClock {
  #now: Date;

  constructor(start: Date | string) {
    this.#now = typeof start === 'string' ? new Date(start) : new Date(start.getTime());
  }

  now(): string {
    return this.#now.toISOString();
  }

  advanceMs(ms: number): void {
    this.#now = new Date(this.#now.getTime() + ms);
  }

  advanceSeconds(seconds: number): void {
    this.advanceMs(seconds * 1000);
  }

  advanceDays(days: number): void {
    this.advanceMs(days * 24 * 60 * 60 * 1000);
  }

  set(value: Date | string): void {
    this.#now = typeof value === 'string' ? new Date(value) : new Date(value.getTime());
  }
}

export type InterlinkIdSource = IdSource;

export function defaultInterlinkIdSource(): InterlinkIdSource {
  return createIdSource();
}

export interface InterlinkTokenSource {
  next(bytes?: number): string;
}

export class DeterministicTokenSource implements InterlinkTokenSource {
  #counter = 0;

  next(bytes = 32): string {
    this.#counter += 1;
    const body = `tok-${String(this.#counter).padStart(8, '0')}`;
    if (body.length >= bytes) return body.slice(0, bytes);
    return body.padEnd(bytes, 'x');
  }
}

export interface RateLimiterSeam {
  allow(key: string, nowMs: number, limitPerMinute: number): boolean;
}

export class InMemoryRateLimiter implements RateLimiterSeam {
  #buckets = new Map<string, { windowStart: number; count: number }>();

  allow(key: string, nowMs: number, limitPerMinute: number): boolean {
    if (!Number.isFinite(nowMs)) return false;
    const windowMs = 60_000;
    const windowStart = Math.floor(nowMs / windowMs) * windowMs;
    for (const [bucketKey, bucket] of this.#buckets) {
      if (bucket.windowStart !== windowStart) this.#buckets.delete(bucketKey);
    }
    const existing = this.#buckets.get(key);
    if (!existing || existing.windowStart !== windowStart) {
      this.#buckets.set(key, { windowStart, count: 1 });
      return limitPerMinute >= 1;
    }
    if (existing.count >= limitPerMinute) return false;
    existing.count += 1;
    return true;
  }
}

export type TimeoutRaceResult<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'timeout' };

export interface TimeoutSeam {
  expired(operation: string): boolean;
  race?<T>(
    operation: string,
    work: () => Promise<T>,
    timeoutMs: number,
  ): Promise<TimeoutRaceResult<T>>;
}

function raceWork<T>(
  work: () => Promise<T>,
  timeoutMs: number,
): Promise<TimeoutRaceResult<T>> {
  if (!(timeoutMs > 0)) return Promise.resolve({ kind: 'timeout' });
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ kind: 'timeout' });
    }, timeoutMs);
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ kind: 'value', value });
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ kind: 'error', error });
        },
      );
  });
}

export class NeverExpiringTimeout implements TimeoutSeam {
  expired(_operation: string): boolean {
    return false;
  }

  race<T>(
    _operation: string,
    work: () => Promise<T>,
    timeoutMs: number,
  ): Promise<TimeoutRaceResult<T>> {
    return raceWork(work, timeoutMs);
  }
}

export class InMemoryTimeoutSeam implements TimeoutSeam {
  readonly #expired = new Set<string>();
  raceMs?: number;
  hangForever = false;

  expire(operation: string): void {
    this.#expired.add(operation);
  }

  clear(operation?: string): void {
    if (operation === undefined) this.#expired.clear();
    else this.#expired.delete(operation);
  }

  expired(operation: string): boolean {
    return this.#expired.has(operation);
  }

  race<T>(
    operation: string,
    work: () => Promise<T>,
    timeoutMs: number,
  ): Promise<TimeoutRaceResult<T>> {
    if (this.expired(operation)) return Promise.resolve({ kind: 'timeout' });
    if (this.hangForever) {
      return new Promise<TimeoutRaceResult<T>>((resolve) => {
        const ms = this.raceMs ?? timeoutMs;
        if (!(ms > 0)) {
          resolve({ kind: 'timeout' });
          return;
        }
        setTimeout(() => resolve({ kind: 'timeout' }), ms);
      });
    }
    const ms = this.raceMs ?? timeoutMs;
    return raceWork(work, ms);
  }
}

export type InterlinkFaultPoint = 'fault.interlink.delivery' | 'fault.interlink.transport';

export interface InterlinkFaultContext {
  readonly operation?: string;
  readonly referenceId?: string;
  readonly end?: string;
  readonly eventIndex?: number;
  readonly sequence?: number;
  readonly targetWikiId?: string;
}

export interface InterlinkFaultInjector {
  shouldFail(point: InterlinkFaultPoint, context: InterlinkFaultContext): boolean;
}

interface FaultRule {
  readonly point: InterlinkFaultPoint;
  readonly predicate?: (context: InterlinkFaultContext) => boolean;
  remaining: number;
}

export class InMemoryFaultInjector implements InterlinkFaultInjector {
  #rules: FaultRule[] = [];

  inject(
    point: InterlinkFaultPoint,
    predicate?: (context: InterlinkFaultContext) => boolean,
    options: { readonly remaining?: number } = {},
  ): void {
    const remaining = options.remaining ?? Number.POSITIVE_INFINITY;
    this.#rules.push({ point, ...(predicate ? { predicate } : {}), remaining });
  }

  clear(point?: InterlinkFaultPoint): void {
    if (point === undefined) this.#rules = [];
    else this.#rules = this.#rules.filter((r) => r.point !== point);
  }

  shouldFail(point: InterlinkFaultPoint, context: InterlinkFaultContext): boolean {
    for (const rule of this.#rules) {
      if (rule.point !== point || rule.remaining <= 0) continue;
      if (rule.predicate && !rule.predicate(context)) continue;
      rule.remaining -= 1;
      return true;
    }
    return false;
  }
}

const CURSOR_KEY_MIN_BYTES = 32;

export interface InterlinkCursorPayload {
  readonly v: 1;
  readonly op: string;
  readonly tenantId: string;
  readonly wikiId?: string;
  readonly filter?: string;
  readonly after: string;
}

export interface CursorExpectation {
  readonly op: string;
  readonly tenantId: string;
  readonly wikiId?: string;
  readonly filter?: string;
}

export interface CursorPosition {
  readonly after: string;
}

export class CursorCodec {
  readonly #key: Buffer;

  constructor(key: string | Uint8Array) {
    const bytes = typeof key === 'string' ? Buffer.from(key, 'utf8') : Buffer.from(key);
    if (bytes.byteLength < CURSOR_KEY_MIN_BYTES) {
      throw new Error('cursor signing key must be at least 32 bytes');
    }
    this.#key = bytes;
  }

  encode(payload: InterlinkCursorPayload): InterlinkCursor {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = createHmac('sha256', this.#key).update(encoded).digest('base64url');
    return `${encoded}.${signature}` as InterlinkCursor;
  }

  decode(cursor: unknown, expected: CursorExpectation): CursorPosition | undefined {
    if (typeof cursor !== 'string') return undefined;
    if (cursor.length === 0) return undefined;
    const parts = cursor.split('.');
    if (parts.length !== 2) return undefined;
    const [encoded, signature] = parts;
    if (!encoded || !signature) return undefined;
    if (!/^[A-Za-z0-9_-]+$/.test(encoded) || !/^[A-Za-z0-9_-]+$/.test(signature)) return undefined;
    let expectedSig: string;
    try {
      expectedSig = createHmac('sha256', this.#key).update(encoded).digest('base64url');
    } catch {
      return undefined;
    }
    const actualBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (actualBuf.byteLength !== expectedBuf.byteLength) return undefined;
    if (!timingSafeEqual(actualBuf, expectedBuf)) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown;
    } catch {
      return undefined;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record.v !== 1) return undefined;
    if (record.op !== expected.op) return undefined;
    if (record.tenantId !== expected.tenantId) return undefined;
    if (expected.wikiId !== undefined && record.wikiId !== expected.wikiId) return undefined;
    if (expected.filter !== undefined && record.filter !== expected.filter) return undefined;
    if (!isSafeLogicalId(record.after, 128)) return undefined;
    return { after: record.after };
  }
}
