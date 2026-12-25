import type {
  LiveLinkEnd,
  ReferenceRecord,
  TombstoneRecord,
} from '../ports/interlink-port.ts';
import type { RetentionPolicy } from './retention-policy.ts';

export function createTombstone(
  retention: RetentionPolicy,
  at: string,
  end?: LiveLinkEnd,
): TombstoneRecord {
  const retentionWindowDays = retention.windowDays();
  return {
    reason: 'publication_gate_closed',
    at,
    ...(end !== undefined ? { end } : {}),
    retentionWindowDays,
    purgeAfter: retention.purgeAfter(at),
  };
}

export function tombstoneReference(
  record: ReferenceRecord,
  retention: RetentionPolicy,
  at: string,
  end?: LiveLinkEnd,
): ReferenceRecord {
  const tombstone = createTombstone(retention, at, end);
  return {
    ...record,
    state: 'tombstoned',
    updatedAt: at,
    tombstone,
  };
}

export function isReferencePurgeDue(
  record: ReferenceRecord,
  retention: RetentionPolicy,
  now: string,
): boolean {
  if (!record.tombstone) return false;
  return retention.isPurgeDue(record.tombstone, now);
}
