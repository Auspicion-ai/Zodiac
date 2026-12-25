import type { CatalogDeletionState } from '../ports/catalog-port.ts';
import type { StoredClosure, StoredDeletion } from '../storage/tenant-db.ts';
import { retentionWindowMs } from '../bounds/limits.ts';

export function computeEarliestFinalizeAt(now: string, retentionWindowDays: number): string {
  const nowMs = Date.parse(now);
  const safeNow = Number.isFinite(nowMs) ? nowMs : 0;
  return new Date(safeNow + retentionWindowMs(retentionWindowDays)).toISOString();
}

export function buildDeletionRequestState(input: {
  readonly now: string;
  readonly retentionWindowDays: number;
  readonly existing?: StoredDeletion;
}): StoredDeletion {
  if (
    input.existing &&
    input.existing.tombstoneActive &&
    input.existing.earliestFinalizeAt !== undefined
  ) {
    return {
      ...input.existing,
      withdrawnAt: input.existing.withdrawnAt ?? input.now,
    };
  }
  return {
    tombstoneActive: true,
    deletionRequestedAt: input.now,
    withdrawnAt: input.now,
    earliestFinalizeAt: computeEarliestFinalizeAt(input.now, input.retentionWindowDays),
    ...(input.existing?.privateRowsPurgedAt !== undefined
      ? { privateRowsPurgedAt: input.existing.privateRowsPurgedAt }
      : {}),
  };
}

export function isFinalizeWindowOpen(input: {
  readonly now: string;
  readonly earliestFinalizeAt?: string;
}): boolean {
  if (input.earliestFinalizeAt === undefined) return false;
  const nowMs = Date.parse(input.now);
  const earliestMs = Date.parse(input.earliestFinalizeAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(earliestMs)) return false;
  return nowMs >= earliestMs;
}

export function buildDeletionClosure(now: string, reason: 'deleting' | 'tombstoned' = 'deleting'): StoredClosure {
  return { closed: true, reason, updatedAt: now };
}

export function toCatalogDeletionState(wikiId: string, state: StoredDeletion): CatalogDeletionState {
  return {
    wikiId,
    publicRowsWithdrawn: true,
    privateRowsPurged: state.privateRowsPurgedAt !== undefined && state.tombstoneActive,
    tombstoneActive: state.tombstoneActive,
    ...(state.earliestFinalizeAt !== undefined
      ? { earliestFinalizeAt: state.earliestFinalizeAt }
      : {}),
  };
}
