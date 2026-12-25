import { createHash } from 'node:crypto';
import { DeterministicClock, createIdSource } from '../../shared/clock.ts';
import type { Clock, IdGenerator } from '../ports/service-surface-port.ts';

export function createServiceClock(start: Date | string = '2026-01-01T00:00:00.000Z'): Clock {
  const clock = new DeterministicClock(start);
  return {
    now(): string {
      return clock.now().toISOString();
    },
  };
}

export function createServiceIdGenerator(prefix = 'api'): IdGenerator {
  const source = createIdSource();
  let requestCounter = 0;
  let correlationCounter = 0;
  return {
    requestId(): string {
      requestCounter += 1;
      return `${prefix}-req-${source.next('r')}-${String(requestCounter).padStart(4, '0')}`;
    },
    correlationId(): string {
      correlationCounter += 1;
      return `${prefix}-corr-${source.next('c')}-${String(correlationCounter).padStart(4, '0')}`;
    },
    rateLimitKey(credentialKeyMaterial: string): string {
      const digest = createHash('sha256')
        .update(typeof credentialKeyMaterial === 'string' ? credentialKeyMaterial : '')
        .digest('hex');
      return `rl-${digest.slice(0, 32)}`;
    },
  };
}

export function rateLimitKeyForRequest(ids: IdGenerator, material: string): string {
  try {
    return ids.rateLimitKey(material);
  } catch {
    return ids.rateLimitKey('');
  }
}
