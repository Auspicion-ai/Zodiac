import type {
  OperationContext,
  PruneResult,
  RepositoryId,
  RepositoryPruneResult,
  ResolvedAuthority,
  SecondFactorProof,
} from '../ports/backup-repository-port.ts';
import type { ResolvedBackupDependencies } from '../service/deps.ts';
import type { RepositoryBinding } from '../repository/repository-binding.ts';
import type { RepositoryLease } from '../repository/lease-store.ts';
import type { ResticRepository } from '../repository/restic-repository.ts';
import type { OperationResult } from '../errors/refusal-mapping.ts';
import {
  refusalFromOutcome,
  refusalResult,
  successResult,
} from '../errors/refusal-mapping.ts';
import type { OperationDeadline } from '../bounds/timeout.ts';
import { deadlineAbortReason } from '../bounds/timeout.ts';
import { raceWithTimeout } from '../bounds/timeout.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

interface PreparedRepository {
  readonly binding: RepositoryBinding;
  readonly lease: RepositoryLease;
  readonly adapter: ResticRepository;
  readonly snapshotIds: readonly import('../ports/backup-repository-port.ts').SnapshotId[];
}

export class GenerationSweep {
  readonly #deps: ResolvedBackupDependencies;

  constructor(deps: ResolvedBackupDependencies) {
    this.#deps = deps;
  }

  async sweepDeletedWikiGenerations(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly repositoryId?: RepositoryId;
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
      mode: 'deleted_wiki_generations',
    };
    const timeoutRefusal = (
      extra: Readonly<Record<string, string | number | boolean>> = {},
    ): OperationResult<PruneResult> =>
      refusalResult(operation, 'upstream_unavailable', {
        detail: { ...baseDetail, reason: deadlineAbortReason(deadline), ...extra },
      });
    if (deadline.signal.aborted) return timeoutRefusal();

    // D-17: read local tenant deletion state and enforce the retention window
    // before any key-capability, lease or repository access/mutation.
    const tenantRace = await deadline.race(
      deps.identity.getTenantRecord({
        ctx: input.ctx,
        authority: input.authority,
        tenantId: input.authority.tenantId,
      }),
    );
    if (tenantRace.status === 'timeout') return timeoutRefusal();
    if (tenantRace.status === 'error') throw tenantRace.error;
    const tenantOutcome = tenantRace.value;
    if (!tenantOutcome.ok) {
      if (tenantOutcome.refusal === 'wiki_not_found') {
        return refusalResult(operation, 'wiki_not_found', {
          field: 'wikiId',
          ...(tenantOutcome.subject !== undefined ? { subject: tenantOutcome.subject } : {}),
        });
      }
      return refusalFromOutcome(operation, tenantOutcome, {});
    }
    const record = tenantOutcome.value;
    if (record.wikiId !== input.wikiId || record.tenantId !== input.authority.tenantId) {
      return refusalResult(operation, 'wiki_not_found', { field: 'wikiId' });
    }
    const nowMs = Date.parse(deps.clock.now());
    const requestedMs =
      typeof record.deletionRequestedAt === 'string'
        ? Date.parse(record.deletionRequestedAt)
        : Number.NaN;
    const windowMs = deps.bounds.retentionWindowDays * DAY_MS;
    const deletionEligible =
      (record.state === 'deletion_requested' || record.state === 'deleted') &&
      Number.isFinite(requestedMs) &&
      Number.isFinite(nowMs) &&
      nowMs - requestedMs >= windowMs;
    if (!deletionEligible) {
      return refusalResult(operation, 'forbidden', {
        subject: 'deletion.retention_window',
        detail: { ...baseDetail, retentionWindowDays: deps.bounds.retentionWindowDays },
      });
    }

    let bindings: readonly RepositoryBinding[];
    if (input.repositoryId !== undefined) {
      const resolvedRace = await deadline.race(
        deps.repositoryBinding.resolve(
          input.ctx,
          input.authority,
          input.repositoryId,
          { signal: deadline.signal },
        ),
      );
      if (resolvedRace.status === 'timeout') return timeoutRefusal();
      if (resolvedRace.status === 'error') throw resolvedRace.error;
      const resolved = resolvedRace.value;
      if (!resolved.ok) {
        return refusalFromOutcome(operation, resolved, {});
      }
      bindings = [resolved.value];
    } else {
      const listedRace = await deadline.race(
        deps.repositoryBinding.listBoundRepositories(
          input.ctx,
          input.authority,
          { signal: deadline.signal },
        ),
      );
      if (listedRace.status === 'timeout') return timeoutRefusal();
      if (listedRace.status === 'error') throw listedRace.error;
      const listed = listedRace.value;
      if (!listed.ok) {
        return refusalFromOutcome(operation, listed, {});
      }
      bindings = listed.value;
    }
    if (bindings.length === 0) {
      const empty: PruneResult = { mode: 'deleted_wiki_generations', repositories: [] };
      return successResult(operation, 'backup.snapshot.pruned', empty, {
        ...baseDetail,
        repositoryCount: 0,
        deletedSnapshotCount: 0,
        rotatedCount: 0,
      });
    }

    const keyLeaseRace = await deadline.race(
      deps.keyCapabilityGate.acquire({
        ctx: input.ctx,
        authority: input.authority,
        wikiId: input.wikiId,
        operation: 'repository.encrypt',
        ...(input.secondFactor !== undefined ? { secondFactor: input.secondFactor } : {}),
        allowPendingDestroy: true,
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
    const leases: RepositoryLease[] = [];
    const retainedLeaseTokens = new Set<string>();
    const call = { operation, signal: deadline.signal } as const;
    const fenceCheck = async (candidateLease: RepositoryLease): Promise<boolean> => {
      const currentRace = await deadline.race(
        deps.leaseStore.isCurrent(candidateLease, deps.clock.now(), {
          signal: deadline.signal,
        }),
      );
      if (currentRace.status !== 'ok') return false;
      const current = currentRace.value;
      return current.ok ? current.value : false;
    };

    try {
      // Phase 1: prepare/preflight every bound repository (leases + read-only
      // snapshot enumeration + rotation/fence preflight) before any
      // irreversible delete/repack/rotation mutation.
      const prepared: PreparedRepository[] = [];
      for (const binding of bindings) {
        const leaseRace = await deadline.race(
          deps.leaseStore.acquire({
            repositoryId: binding.repositoryId,
            operation,
            holderId: deps.holderIdSource.next(),
            ttlSeconds: deps.leaseTtlSeconds,
            now: deps.clock.now(),
            signal: deadline.signal,
          }),
        );
        if (leaseRace.status === 'timeout') {
          return timeoutRefusal({ failedRepositoryId: binding.repositoryId });
        }
        if (leaseRace.status === 'error') throw leaseRace.error;
        const leaseOutcome = leaseRace.value;
        if (!leaseOutcome.ok) {
          if (leaseOutcome.refusal === 'snapshot_conflict') {
            return refusalResult(operation, 'snapshot_conflict', {
              field: 'expectedLatestSnapshotId',
              detail: { repositoryId: binding.repositoryId },
            });
          }
          return refusalFromOutcome(operation, leaseOutcome, {
            repositoryId: binding.repositoryId,
          });
        }
        leases.push(leaseOutcome.value);
        const adapter = deps.repositoryFactory.open(binding, deps.clock, deps.faults);
        const listedRace = await deadline.race(
          adapter.listCommittedSnapshots(binding, input.wikiId, call),
        );
        if (listedRace.status === 'timeout') {
          return timeoutRefusal({ failedRepositoryId: binding.repositoryId });
        }
        if (listedRace.status === 'error') throw listedRace.error;
        const listed = listedRace.value;
        if (!listed.ok) {
          return refusalFromOutcome(operation, listed, {
            repositoryId: binding.repositoryId,
          });
        }
        const preflightRace = await deadline.race(
          adapter.preflightSweep(binding, leaseOutcome.value, call, fenceCheck),
        );
        if (preflightRace.status === 'timeout') {
          return timeoutRefusal({ failedRepositoryId: binding.repositoryId });
        }
        if (preflightRace.status === 'error') throw preflightRace.error;
        const preflight = preflightRace.value;
        if (!preflight.ok) {
          if (preflight.refusal === 'snapshot_conflict') {
            return refusalResult(operation, 'snapshot_conflict', {
              field: preflight.field ?? 'expectedLatestSnapshotId',
              detail: { repositoryId: binding.repositoryId },
            });
          }
          return refusalResult(operation, preflight.refusal, {
            ...(preflight.field !== undefined ? { field: preflight.field } : {}),
            ...(preflight.subject !== undefined ? { subject: preflight.subject } : {}),
            detail: {
              ...baseDetail,
              failedRepositoryId: binding.repositoryId,
              partialMutation: false,
              mutatedRepositoryCount: 0,
              mutatedSnapshotCount: 0,
              pendingRepositoryCount: prepared.length + 1,
              retryRequired: true,
            },
          });
        }
        prepared.push({
          binding,
          lease: leaseOutcome.value,
          adapter,
          snapshotIds: listed.value.map((s) => s.snapshotId),
        });
      }

      // Phase 2: atomic per-repository delete + repack + rotation evidence.
      // If a later repository fails, return a fail-closed refusal carrying
      // explicit structured partial-mutation evidence; retry is idempotent.
      const repositories: RepositoryPruneResult[] = [];
      let mutatedSnapshotCount = 0;
      for (const entry of prepared) {
        if (deadline.expired()) {
          return timeoutRefusal({
            failedRepositoryId: entry.binding.repositoryId,
            partialMutation: repositories.length > 0,
            mutatedRepositoryCount: repositories.length,
            mutatedSnapshotCount,
            pendingRepositoryCount: prepared.length - repositories.length,
            retryRequired: true,
          });
        }
        const mutationRace = await deadline.race(
          entry.adapter.deleteSnapshotsAndRotateKeyGeneration(
            entry.binding,
            entry.snapshotIds,
            entry.lease,
            undefined,
            keyLease.material,
            call,
            fenceCheck,
          ),
        );
        const partialDetail = {
          ...baseDetail,
          failedRepositoryId: entry.binding.repositoryId,
          partialMutation: repositories.length > 0,
          mutatedRepositoryCount: repositories.length,
          mutatedSnapshotCount,
          pendingRepositoryCount: prepared.length - repositories.length,
          retryRequired: true,
        };
        if (mutationRace.status === 'timeout') {
          retainedLeaseTokens.add(`${entry.binding.repositoryId}\u0000${entry.lease.fencingToken}`);
          return refusalResult(operation, 'upstream_unavailable', {
            detail: {
              ...partialDetail,
              reason: deadlineAbortReason(deadline),
              ambiguousMutation: true,
              recoveryRequired: true,
              fencingRetained: true,
            },
          });
        }
        if (mutationRace.status === 'error') {
          retainedLeaseTokens.add(`${entry.binding.repositoryId}\u0000${entry.lease.fencingToken}`);
          return refusalResult(operation, 'internal_error', {
            detail: {
              ...partialDetail,
              ambiguousMutation: true,
              recoveryRequired: true,
              fencingRetained: true,
            },
          });
        }
        const mutated = mutationRace.value;
        if (!mutated.ok) {
          if (mutated.refusal === 'snapshot_conflict') {
            return refusalResult(operation, 'snapshot_conflict', {
              field: mutated.field ?? 'expectedLatestSnapshotId',
              detail: partialDetail,
            });
          }
          return refusalResult(operation, mutated.refusal, {
            ...(mutated.field !== undefined ? { field: mutated.field } : {}),
            ...(mutated.subject !== undefined ? { subject: mutated.subject } : {}),
            detail: partialDetail,
          });
        }
        mutatedSnapshotCount += mutated.value.deletedSnapshotIds.length;
        repositories.push({
          repositoryId: entry.binding.repositoryId,
          deletedSnapshotIds: [...mutated.value.deletedSnapshotIds],
          remainingSnapshotCount: mutated.value.remainingSnapshotCount,
          repacked: true,
          residueVerified: true,
          keyGenerationRotated: mutated.value.keyGenerationRotated,
        });
      }
      const result: PruneResult = {
        mode: 'deleted_wiki_generations',
        repositories,
      };
      // D-29: backup returns backup-generation purge/repack/rotation evidence
      // only; publication owns tombstone propagation and global completion.
      return successResult(operation, 'backup.snapshot.pruned', result, {
        ...baseDetail,
        repositoryCount: repositories.length,
        deletedSnapshotCount: mutatedSnapshotCount,
        rotatedCount: repositories.filter((r) => r.keyGenerationRotated).length,
      });
    } finally {
      for (const lease of leases) {
        const tokenKey = `${lease.repositoryId}\u0000${lease.fencingToken}`;
        if (retainedLeaseTokens.has(tokenKey)) continue;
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
