import type {
  Clock,
  ExternalSurface,
  IdGenerator,
  Outcome,
  RateLimitPolicy,
  ServiceOperationId,
} from '../ports/service-surface-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';

interface Bucket {
  readonly windowStart: number;
  count: number;
}

export const DEFAULT_RATE_LIMIT_MAX_BUCKETS = 1024;

export class RateLimiter {
  readonly limits: LimitsAdapter;
  readonly policy: RateLimitPolicy;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly maxBuckets: number;
  readonly #buckets: Map<string, Bucket> = new Map();

  constructor(
    limits: LimitsAdapter,
    policy: RateLimitPolicy,
    clock: Clock,
    ids: IdGenerator,
    maxBuckets: number = DEFAULT_RATE_LIMIT_MAX_BUCKETS,
  ) {
    this.limits = limits;
    this.policy = policy;
    this.clock = clock;
    this.ids = ids;
    this.maxBuckets = Number.isInteger(maxBuckets) && maxBuckets > 0 ? maxBuckets : DEFAULT_RATE_LIMIT_MAX_BUCKETS;
  }

  bucketCount(): number {
    return this.#buckets.size;
  }

  validatePolicy(): Outcome<true> {
    if (typeof this.policy !== 'object' || this.policy === null) {
      return { ok: false, refusal: 'validation_error', subject: 'rate_limit.requests_per_minute' };
    }
    const rpm = this.policy.requestsPerMinute;
    if (typeof rpm !== 'number' || !Number.isFinite(rpm) || !Number.isInteger(rpm) || rpm <= 0) {
      return { ok: false, refusal: 'validation_error', subject: 'rate_limit.requests_per_minute' };
    }
    if (this.policy.enabled === false) {
      return { ok: false, refusal: 'validation_error', subject: 'rate_limit.requests_per_minute' };
    }
    return { ok: true, value: true };
  }

  check(input: {
    readonly key: string;
    readonly surface: ExternalSurface;
    readonly operation: ServiceOperationId | string;
  }): Outcome<true> {
    const valid = this.validatePolicy();
    if (!valid.ok) return valid;
    let nowMs: number;
    try {
      nowMs = Date.parse(this.clock.now());
      if (!Number.isFinite(nowMs)) nowMs = 0;
    } catch {
      nowMs = 0;
    }
    const windowStart = Math.floor(nowMs / 60000) * 60000;
    const limit = this.policy.requestsPerMinute;
    let key: string;
    try {
      key = this.ids.rateLimitKey(typeof input.key === 'string' ? input.key : '');
    } catch {
      key = 'rate-key-fallback';
    }
    let bucket = this.#buckets.get(key);
    if (bucket) {
      // Refresh LRU order.
      this.#buckets.delete(key);
      this.#buckets.set(key, bucket);
    }
    if (!bucket || bucket.windowStart !== windowStart) {
      if (!bucket && this.#buckets.size >= this.maxBuckets) {
        const oldest = this.#buckets.keys().next().value as string | undefined;
        if (oldest !== undefined) this.#buckets.delete(oldest);
      }
      bucket = { windowStart, count: 0 };
      this.#buckets.set(key, bucket);
    }
    if (bucket.count >= limit) {
      return { ok: false, refusal: 'rate_limited' };
    }
    bucket.count += 1;
    return { ok: true, value: true };
  }

  refund(inputKey: string): void {
    let key: string;
    try {
      key = this.ids.rateLimitKey(typeof inputKey === 'string' ? inputKey : '');
    } catch {
      return;
    }
    const bucket = this.#buckets.get(key);
    if (!bucket) return;
    if (bucket.count > 0) bucket.count -= 1;
    if (bucket.count === 0) this.#buckets.delete(key);
  }

  reset(): void {
    this.#buckets.clear();
  }
}
