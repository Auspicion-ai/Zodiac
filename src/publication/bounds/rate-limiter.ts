import type { Outcome } from '../ports/publication-port.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';
import type { PublicationClock } from './clock.ts';
import { nowIso } from './clock.ts';

export interface RateLimitKey {
  readonly operation: string;
  readonly wikiId?: string;
  readonly correlationId: string;
  readonly principalId?: string;
  readonly clientKey?: string;
}

export interface RateLimiter {
  check(key: RateLimitKey): Promise<Outcome<void>>;
}

export class SlidingWindowRateLimiter implements RateLimiter {
  readonly #clock: PublicationClock;
  readonly #limit: () => number;
  readonly #buckets = new Map<string, number[]>();

  constructor(clock: PublicationClock, limitPerMinute: () => number) {
    this.#clock = clock;
    this.#limit = limitPerMinute;
  }

  // Stable bucket identity: never include the per-request correlationId.
  // Public (authority-free) probes use the optional clientKey or anonymous
  // identity, so distinct correlation ids cannot evade the limit.
  #bucketKey(key: RateLimitKey): string {
    const principal = key.principalId ?? key.clientKey ?? 'anonymous';
    return `${key.operation}|${key.wikiId ?? '*'}|${principal}`;
  }

  async check(key: RateLimitKey): Promise<Outcome<void>> {
    const nowMs = Date.parse(nowIso(this.#clock));
    const windowStart = nowMs - 60_000;
    for (const [bucketKey, timestamps] of this.#buckets) {
      const kept = timestamps.filter((t) => t > windowStart);
      if (kept.length === 0) this.#buckets.delete(bucketKey);
      else if (kept.length !== timestamps.length) this.#buckets.set(bucketKey, kept);
    }
    const bucketKey = this.#bucketKey(key);
    const existing = this.#buckets.get(bucketKey) ?? [];
    const limit = this.#limit();
    if (existing.length >= limit) {
      return refuseOutcome('rate_limited', { field: 'rateLimit' });
    }
    existing.push(nowMs);
    this.#buckets.set(bucketKey, existing);
    return okOutcome(undefined);
  }

  /** Bounded-memory observability seam for tests/operators. */
  bucketCount(): number {
    return this.#buckets.size;
  }
}
