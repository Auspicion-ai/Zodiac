import type { InterlinkLimitsAdapter } from '../bounds/limits-adapter.ts';
import type { TombstoneRecord } from '../ports/interlink-port.ts';

export interface RetentionPolicy {
  windowDays(): number;
  purgeAfter(at: string): string;
  isPurgeDue(tombstone: TombstoneRecord, now: string): boolean;
}

export class RetentionPolicyImpl implements RetentionPolicy {
  readonly #limits: InterlinkLimitsAdapter;

  constructor(limits: InterlinkLimitsAdapter) {
    this.#limits = limits;
  }

  windowDays(): number {
    return this.#limits.retentionWindowDays();
  }

  purgeAfter(at: string): string {
    const base = Date.parse(at);
    if (!Number.isFinite(base)) {
      throw new Error('invalid tombstone timestamp');
    }
    const ms = this.windowDays() * 24 * 60 * 60 * 1000;
    return new Date(base + ms).toISOString();
  }

  isPurgeDue(tombstone: TombstoneRecord, now: string): boolean {
    const purgeAt = Date.parse(tombstone.purgeAfter);
    const nowMs = Date.parse(now);
    if (!Number.isFinite(purgeAt) || !Number.isFinite(nowMs)) return false;
    return purgeAt <= nowMs;
  }
}
