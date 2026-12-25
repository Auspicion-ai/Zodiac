import { getLimitNumber } from '../../shared/canonical.ts';
import type { NotificationBatch, Outcome } from '../ports/publication-port.ts';
import type { NotificationBatchBounds } from '../ports/publication-store-adapter.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';

export const NOTIFICATION_BATCH_FIELD = 'notificationBatch';

const DEFAULT_ROWS_KEY = 'publication_event_log_rows_max';
const DEFAULT_BYTES_KEY = 'publication_event_log_bytes_max';

export function defaultNotificationBatchBounds(): NotificationBatchBounds {
  return {
    rowsMax: getLimitNumber(DEFAULT_ROWS_KEY),
    bytesMax: getLimitNumber(DEFAULT_BYTES_KEY),
  };
}

function isPositiveInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

/**
 * Resolve optional per-wiki notification-batch bounds. When omitted, both caps
 * default to the canonical D-30 publication event-log limits so direct callers
 * are bounded too. Invalid/malformed bounds fail closed without mutation.
 */
export function resolveNotificationBatchBounds(
  bounds: unknown,
): Outcome<NotificationBatchBounds> {
  if (bounds === undefined) {
    try {
      const resolved = defaultNotificationBatchBounds();
      if (
        !isPositiveInteger(resolved.rowsMax) ||
        !isPositiveInteger(resolved.bytesMax)
      ) {
        return refuseOutcome('internal_error', {
          field: NOTIFICATION_BATCH_FIELD,
        });
      }
      return okOutcome(resolved);
    } catch {
      return refuseOutcome('internal_error', {
        field: NOTIFICATION_BATCH_FIELD,
      });
    }
  }
  try {
    if (bounds === null || typeof bounds !== 'object' || Array.isArray(bounds)) {
      return refuseOutcome('validation_error', {
        field: NOTIFICATION_BATCH_FIELD,
      });
    }
    const value = bounds as Record<string, unknown>;
    const rowsMax = value.rowsMax;
    const bytesMax = value.bytesMax;
    if (!isPositiveInteger(rowsMax) || !isPositiveInteger(bytesMax)) {
      return refuseOutcome('validation_error', {
        field: NOTIFICATION_BATCH_FIELD,
      });
    }
    return okOutcome({ rowsMax, bytesMax });
  } catch {
    return refuseOutcome('validation_error', {
      field: NOTIFICATION_BATCH_FIELD,
    });
  }
}

function notificationBatchBytes(batch: NotificationBatch): number {
  return Buffer.byteLength(JSON.stringify(batch), 'utf8');
}

function notificationBatchArrayBytes(entryBytesSum: number, count: number): number {
  // JSON array framing (brackets) + entry bytes + comma separators.
  return 2 + entryBytesSum + (count > 0 ? count - 1 : 0);
}

export type NotificationBatchSavePlan =
  | { readonly kind: 'duplicate'; readonly duplicate: NotificationBatch }
  | { readonly kind: 'refused' }
  | {
      readonly kind: 'save';
      readonly prunedBatchIds: readonly string[];
      readonly keptBatches: readonly NotificationBatch[];
    };

/**
 * Decide how a new notification batch affects a wiki's per-wiki notification
 * batch array under the D-30 row/byte caps.
 *
 * - Duplicate `batchId` is idempotent (checked before caps/pruning).
 * - Oldest DELIVERED batches (insertion order) are pruned only as needed.
 * - Undelivered/pending batches are never pruned; if they plus the new batch
 *   still exceed either cap (including a single batch over the byte cap), the
 *   save is refused with no pruning plan.
 * - Each batch is measured once (linear in the number of stored batches).
 */
export function planNotificationBatchSave(
  existing: readonly NotificationBatch[],
  batch: NotificationBatch,
  bounds: NotificationBatchBounds,
): NotificationBatchSavePlan {
  const duplicate = existing.find((candidate) => candidate.batchId === batch.batchId);
  if (duplicate !== undefined) {
    return { kind: 'duplicate', duplicate };
  }

  const measured = existing.map((candidate) => ({
    batch: candidate,
    bytes: notificationBatchBytes(candidate),
    delivered: candidate.deliveredAt !== undefined,
  }));
  let count = measured.length + 1;
  let sumBytes = notificationBatchBytes(batch);
  for (const entry of measured) sumBytes += entry.bytes;

  const exceeds = (): boolean =>
    count > bounds.rowsMax ||
    notificationBatchArrayBytes(sumBytes, count) > bounds.bytesMax;

  const prunedBatchIds: string[] = [];
  const keptBatches: NotificationBatch[] = [];
  for (const entry of measured) {
    if (exceeds() && entry.delivered) {
      prunedBatchIds.push(entry.batch.batchId);
      count -= 1;
      sumBytes -= entry.bytes;
    } else {
      keptBatches.push(entry.batch);
    }
  }

  if (exceeds()) return { kind: 'refused' };
  return { kind: 'save', prunedBatchIds, keptBatches };
}
