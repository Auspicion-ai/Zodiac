import type {
  Outcome,
  RepositoryId,
  SnapshotId,
} from '../ports/backup-repository-port.ts';
import { okOutcome, refuseBackup } from '../errors/refusal-mapping.ts';

export interface CommittedSnapshotSummary {
  readonly snapshotId: SnapshotId;
  readonly repositoryId: RepositoryId;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly affectedWikiIds: readonly string[];
  readonly createdAt: string;
  readonly manifestVersion: 1;
  readonly manifest: import('../ports/backup-repository-port.ts').SnapshotProvenanceManifest;
}

export interface ConcurrencyFence {
  assertBase(
    binding: { readonly repositoryId: RepositoryId; readonly wikiId: string },
    expectedPreviousSnapshotId: SnapshotId | null | undefined,
    committed: readonly CommittedSnapshotSummary[],
  ): Outcome<true>;
  assertPruneBase(
    binding: { readonly repositoryId: RepositoryId; readonly wikiId: string },
    expectedLatestSnapshotId: SnapshotId | null | undefined,
    committed: readonly CommittedSnapshotSummary[],
  ): Outcome<true>;
}

export class DefaultConcurrencyFence implements ConcurrencyFence {
  assertBase(
    _binding: { readonly repositoryId: RepositoryId; readonly wikiId: string },
    expectedPreviousSnapshotId: SnapshotId | null | undefined,
    committed: readonly CommittedSnapshotSummary[],
  ): Outcome<true> {
    if (expectedPreviousSnapshotId === undefined) return okOutcome(true);
    const latest = committed.length > 0 ? committed[committed.length - 1]?.snapshotId ?? null : null;
    if (expectedPreviousSnapshotId === null) {
      if (latest !== null) {
        return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
      }
      return okOutcome(true);
    }
    if (latest !== expectedPreviousSnapshotId) {
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }
    return okOutcome(true);
  }

  assertPruneBase(
    _binding: { readonly repositoryId: RepositoryId; readonly wikiId: string },
    expectedLatestSnapshotId: SnapshotId | null | undefined,
    committed: readonly CommittedSnapshotSummary[],
  ): Outcome<true> {
    if (expectedLatestSnapshotId === undefined) return okOutcome(true);
    const latest = committed.length > 0 ? committed[committed.length - 1]?.snapshotId ?? null : null;
    if (expectedLatestSnapshotId === null) {
      if (latest !== null) {
        return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
      }
      return okOutcome(true);
    }
    if (latest !== expectedLatestSnapshotId) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    return okOutcome(true);
  }
}
