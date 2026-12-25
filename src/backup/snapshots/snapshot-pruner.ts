import type {
  OperationContext,
  PruneResult,
  ResolvedAuthority,
  SecondFactorProof,
  SnapshotId,
} from '../ports/backup-repository-port.ts';
import type { ResolvedBackupDependencies } from '../service/deps.ts';
import type { RepositoryBinding } from '../repository/repository-binding.ts';
import type { OperationResult } from '../errors/refusal-mapping.ts';
import {
  refusalFromOutcome,
  refusalResult,
  successResult,
} from '../errors/refusal-mapping.ts';
import type { OperationDeadline } from '../bounds/timeout.ts';
import { deadlineAbortReason } from '../bounds/timeout.ts';
import { raceWithTimeout } from '../bounds/timeout.ts';

export class SnapshotPruner {
  readonly #deps: ResolvedBackupDependencies;

  constructor(deps: ResolvedBackupDependencies) {
    this.#deps = deps;
  }

  async pruneExplicit(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly binding: RepositoryBinding;
    readonly snapshotIds: readonly SnapshotId[];
    readonly expectedLatestSnapshotId?: SnapshotId | null;
    readonly secondFactor?: SecondFactorProof;
    readonly deadline: OperationDeadline;
  }): Promise<OperationResult<PruneResult>> {
    const deps = this.#deps;
    const operation = 'pruneSnapshots';
    const deadline = input.deadline;
    const timeoutMs = deps.requestTimeoutMs;
    const baseDetail = {
      wikiId: input.wikiId,
      tenantId: input.authority.tenantId,
      repositoryId: input.binding.repositoryId,
      mode: 'explicit_snapshots',
    };
    const timeoutRefusal = (
      extra: Readonly<Record<string, string | number | boolean>> = {},
    ): OperationResult<PruneResult> =>
      refusalResult(operation, 'upstream_unavailable', {
        detail: { ...baseDetail, reason: deadlineAbortReason(deadline), ...extra },
      });
    if (deadline.signal.aborted) return timeoutRefusal();
    const keyLeaseRace = await deadline.race(
      deps.keyCapabilityGate.acquire({
        ctx: input.ctx,
        authority: input.authority,
        wikiId: input.wikiId,
        operation: 'repository.verify',
        ...(input.secondFactor !== undefined ? { secondFactor: input.secondFactor } : {}),
        signal: deadline.signal,
      }),
    );
    if (keyLeaseRace.status === 'timeout') return timeoutRefusal();
    if (keyLeaseRace.status === 'error') throw keyLeaseRace.error;
    const keyLeaseOutcome = keyLeaseRace.value;
    if (!keyLeaseOutcome.ok) {
      return refusalFromOutcome(operation, keyLeaseOutcome, {});
    }
    const keyLease = keyLeaseOutcome.value;
    if (deadline.expired()) {
      keyLease.release();
      return timeoutRefusal();
    }
    const leaseRace = await deadline.race(
      deps.leaseStore.acquire({
        repositoryId: input.binding.repositoryId,
        operation,
        holderId: deps.holderIdSource.next(),
        ttlSeconds: deps.leaseTtlSeconds,
        now: deps.clock.now(),
        signal: deadline.signal,
      }),
    );
    if (leaseRace.status === 'timeout') {
      keyLease.release();
      return timeoutRefusal();
    }
    if (leaseRace.status === 'error') {
      keyLease.release();
      throw leaseRace.error;
    }
    const leaseOutcome = leaseRace.value;
    if (!leaseOutcome.ok) {
      keyLease.release();
      if (leaseOutcome.refusal === 'snapshot_conflict') {
        return refusalResult(operation, 'snapshot_conflict', {
          field: 'expectedLatestSnapshotId',
          detail: { repositoryId: input.binding.repositoryId },
        });
      }
      return refusalFromOutcome(operation, leaseOutcome, {});
    }
    const lease = leaseOutcome.value;
    const call = { operation, signal: deadline.signal } as const;
    let retainLease = false;
    try {
      const adapter = deps.repositoryFactory.open(input.binding, deps.clock, deps.faults);
      const listedRace = await deadline.race(
        adapter.listCommittedSnapshots(input.binding, input.wikiId, call),
      );
      if (listedRace.status === 'timeout') return timeoutRefusal();
      if (listedRace.status === 'error') throw listedRace.error;
      const listed = listedRace.value;
      if (!listed.ok) {
        return refusalFromOutcome(operation, listed, { ...baseDetail });
      }
      const known = new Set(listed.value.map((s) => s.snapshotId));
      for (const id of input.snapshotIds) {
        if (!known.has(id)) {
          return refusalResult(operation, 'snapshot_not_found', {
            field: 'snapshotIds',
            detail: { ...baseDetail },
          });
        }
      }
      const baseCheck = deps.fence.assertPruneBase(
        input.binding,
        input.expectedLatestSnapshotId,
        listed.value,
      );
      if (!baseCheck.ok) {
        return refusalFromOutcome(operation, baseCheck, {
          repositoryId: input.binding.repositoryId,
        });
      }
      if (deadline.expired()) return timeoutRefusal();
      const deletedRace = await deadline.race(
        adapter.deleteSnapshotsAndRepack(
          input.binding,
          input.snapshotIds,
          lease,
          input.expectedLatestSnapshotId,
          keyLease.material,
          call,
          async (candidateLease) => {
            const currentRace = await deadline.race(
              deps.leaseStore.isCurrent(candidateLease, deps.clock.now(), {
                signal: deadline.signal,
              }),
            );
            if (currentRace.status !== 'ok') return false;
            const current = currentRace.value;
            return current.ok ? current.value : false;
          },
        ),
      );
      if (deletedRace.status === 'timeout') {
        retainLease = true;
        return timeoutRefusal({
          ambiguousMutation: true,
          recoveryRequired: true,
          fencingRetained: true,
        });
      }
      if (deletedRace.status === 'error') throw deletedRace.error;
      const deleted = deletedRace.value;
      if (!deleted.ok) {
        if (deleted.refusal === 'snapshot_conflict') {
          return refusalResult(operation, 'snapshot_conflict', {
            field: deleted.field ?? 'expectedLatestSnapshotId',
            detail: { repositoryId: input.binding.repositoryId },
          });
        }
        if (deleted.refusal === 'snapshot_not_found') {
          return refusalResult(operation, 'snapshot_not_found', {
            field: deleted.field ?? 'snapshotIds',
            detail: { ...baseDetail },
          });
        }
        return refusalFromOutcome(operation, deleted, { ...baseDetail });
      }
      const result: PruneResult = {
        mode: 'explicit_snapshots',
        repositoryId: input.binding.repositoryId,
        deletedSnapshotIds: [...deleted.value.deletedSnapshotIds],
        remainingSnapshotCount: deleted.value.remainingSnapshotCount,
        repacked: true,
        residueVerified: true,
        keyGenerationRotated: false,
      };
      return successResult(operation, 'backup.snapshot.pruned', result, {
        ...baseDetail,
        deletedSnapshotCount: deleted.value.deletedSnapshotIds.length,
        remainingSnapshotCount: deleted.value.remainingSnapshotCount,
        repacked: true,
        residueVerified: true,
      });
    } finally {
      if (!retainLease) {
        try {
          await raceWithTimeout(deps.leaseStore.release(lease), timeoutMs);
        } catch {
          // ignore cleanup failure
        }
      }
      keyLease.release();
    }
  }
}
