import type {
  BackupPosture,
  ExportSnapshot,
  OperationContext,
  Outcome,
  ResolvedAuthority,
  SecondFactorProof,
  SnapshotId,
  SnapshotProvenanceManifest,
  SnapshotRecord,
  SnapshotWriteOutcome,
} from '../ports/backup-repository-port.ts';
import type { ResolvedBackupDependencies } from '../service/deps.ts';
import type { RepositoryBinding } from '../repository/repository-binding.ts';
import type { StagedWrite } from '../repository/restic-repository.ts';
import { DefaultProvenanceManifestCodec } from './provenance-manifest.ts';
import type { OperationResult } from '../errors/refusal-mapping.ts';
import {
  deferredResult,
  refusalFromOutcome,
  refusalResult,
  successResult,
} from '../errors/refusal-mapping.ts';
import type { OperationDeadline } from '../bounds/timeout.ts';
import { deadlineAbortReason } from '../bounds/timeout.ts';
import { raceWithTimeout } from '../bounds/timeout.ts';

const TIMEOUT = Symbol('timeout');

async function pullExportWithTimeout(
  deps: ResolvedBackupDependencies,
  input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly posture: BackupPosture;
  },
  deadline: OperationDeadline,
): Promise<Outcome<unknown> | typeof TIMEOUT> {
  const raced = await deadline.race(
    deps.exportPort.pullExportSnapshot({
      ctx: input.ctx,
      authority: input.authority,
      wikiId: input.wikiId,
      posture: input.posture,
    }) as Promise<Outcome<unknown>>,
  );
  if (raced.status === 'timeout') return TIMEOUT;
  if (raced.status === 'error') throw raced.error;
  return raced.value;
}

export class SnapshotWriter {
  readonly #deps: ResolvedBackupDependencies;
  readonly #codec = new DefaultProvenanceManifestCodec();

  constructor(deps: ResolvedBackupDependencies) {
    this.#deps = deps;
  }

  async writeSnapshot(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly binding: RepositoryBinding;
    readonly posture: BackupPosture;
    readonly expectedPreviousSnapshotId?: SnapshotId | null;
    readonly secondFactor?: SecondFactorProof;
    readonly deadline: OperationDeadline;
  }): Promise<OperationResult<SnapshotWriteOutcome>> {
    const deps = this.#deps;
    const operation = 'writeSnapshot';
    const additive = input.posture === 'additive';
    const deadline = input.deadline;
    const timeoutMs = deps.requestTimeoutMs;
    const baseDetail = {
      wikiId: input.wikiId,
      tenantId: input.authority.tenantId,
      repositoryId: input.binding.repositoryId,
    };
    const availabilityFailure = (
      reason: string,
      retryAfterMs?: number,
      extraDetail: Readonly<Record<string, string | number | boolean>> = {},
    ): OperationResult<SnapshotWriteOutcome> => {
      if (additive) {
        return deferredResult(operation, retryAfterMs, {
          ...baseDetail,
          ...(reason !== undefined ? { reason } : {}),
          ...extraDetail,
        });
      }
      return refusalResult(operation, 'upstream_unavailable', {
        detail: { ...baseDetail, reason, ...extraDetail },
      });
    };
    if (deadline.signal.aborted) {
      return availabilityFailure(deadlineAbortReason(deadline));
    }

    const pull = await pullExportWithTimeout(
      deps,
      {
        ctx: input.ctx,
        authority: input.authority,
        wikiId: input.wikiId,
        posture: input.posture,
      },
      deadline,
    );
    if (pull === TIMEOUT) {
      return availabilityFailure(deadlineAbortReason(deadline));
    }
    if (!pull.ok) {
      if (pull.refusal === 'upstream_unavailable') {
        return availabilityFailure('upstream_unavailable');
      }
      if (pull.refusal === 'payload_too_large') {
        return refusalResult(operation, 'payload_too_large', {
          ...(pull.field !== undefined ? { field: pull.field } : {}),
          ...(pull.subject !== undefined ? { subject: pull.subject } : {}),
          detail: { origin: 'gnosis-sync' },
        });
      }
      return refusalFromOutcome(operation, pull, {});
    }
    const pulled = pull.value as
      | { readonly status: 'ready'; readonly snapshot: ExportSnapshot }
      | {
          readonly status: 'deferred';
          readonly refusal: 'upstream_unavailable';
          readonly retryAfterMs?: number;
        };
    if (pulled === null || typeof pulled !== 'object' || typeof pulled.status !== 'string') {
      return refusalResult(operation, 'snapshot_integrity_failed', {
        field: 'provenance',
        detail: { ...baseDetail },
      });
    }
    if (pulled.status === 'deferred') {
      if (additive) {
        return deferredResult(operation, pulled.retryAfterMs, {
          ...baseDetail,
          reason: 'upstream_unavailable',
        });
      }
      return refusalResult(operation, 'upstream_unavailable', {
        detail: { ...baseDetail, reason: 'upstream_unavailable' },
      });
    }
    if (pulled.status !== 'ready') {
      return refusalResult(operation, 'snapshot_integrity_failed', {
        field: 'provenance',
        detail: { ...baseDetail },
      });
    }
    const validated = this.#codec.validateExportSnapshot(pulled.snapshot, input.wikiId);
    if (!validated.ok) {
      return refusalFromOutcome(operation, validated, { ...baseDetail });
    }
    const content = validated.value;
    const contentDetail = {
      ...baseDetail,
      documents: content.counts.documents,
      facts: content.counts.facts,
      ignoredUnknown: content.counts.ignoredUnknown,
    };

    if (deadline.expired()) return availabilityFailure(deadlineAbortReason(deadline));
    const keyLeaseRace = await deadline.race(
      deps.keyCapabilityGate.acquire({
        ctx: input.ctx,
        authority: input.authority,
        wikiId: input.wikiId,
        operation: 'repository.encrypt',
        ...(input.secondFactor !== undefined ? { secondFactor: input.secondFactor } : {}),
        signal: deadline.signal,
      }),
    );
    if (keyLeaseRace.status === 'timeout') return availabilityFailure(deadlineAbortReason(deadline));
    if (keyLeaseRace.status === 'error') throw keyLeaseRace.error;
    const keyLeaseOutcome = keyLeaseRace.value;
    if (!keyLeaseOutcome.ok) {
      return refusalFromOutcome(operation, keyLeaseOutcome, {});
    }
    const keyLease = keyLeaseOutcome.value;
    if (deadline.expired()) {
      keyLease.release();
      return availabilityFailure(deadlineAbortReason(deadline));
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
      return availabilityFailure(deadlineAbortReason(deadline));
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
          field: 'expectedPreviousSnapshotId',
          detail: { repositoryId: input.binding.repositoryId },
        });
      }
      return refusalFromOutcome(operation, leaseOutcome, {});
    }
    const lease = leaseOutcome.value;
    const call = { operation, signal: deadline.signal } as const;
    let staged: StagedWrite | undefined;
    let committed = false;
    let ambiguousMutation = false;
    let retainLease = false;
    try {
      const adapter = deps.repositoryFactory.open(input.binding, deps.clock, deps.faults);
      const listedRace = await deadline.race(
        adapter.listCommittedSnapshots(input.binding, input.wikiId, call),
      );
      if (listedRace.status === 'timeout') return availabilityFailure(deadlineAbortReason(deadline));
      if (listedRace.status === 'error') throw listedRace.error;
      const listed = listedRace.value;
      if (!listed.ok) {
        if (listed.refusal === 'upstream_unavailable') {
          return availabilityFailure('repository_read_unavailable');
        }
        return refusalFromOutcome(operation, listed, { ...baseDetail });
      }
      const baseCheck = deps.fence.assertBase(
        input.binding,
        input.expectedPreviousSnapshotId,
        listed.value,
      );
      if (!baseCheck.ok) {
        return refusalFromOutcome(operation, baseCheck, {
          repositoryId: input.binding.repositoryId,
        });
      }
      const previousSnapshotId: SnapshotId | null =
        listed.value.length > 0
          ? listed.value[listed.value.length - 1]?.snapshotId ?? null
          : null;
      const createdAt = deps.clock.now();
      const manifest: SnapshotProvenanceManifest = this.#codec.buildManifest(
        input.binding,
        content.provenance,
        [input.wikiId],
        previousSnapshotId,
        createdAt,
      );
      const snapshotId = deps.ids.snapshotId();
      if (deadline.expired()) {
        return availabilityFailure(deadlineAbortReason(deadline));
      }
      const beginRace = await deadline.race(
        adapter.beginWrite(
          input.binding,
          manifest,
          content,
          keyLease.material,
          call,
          snapshotId,
        ),
      );
      if (beginRace.status === 'timeout') {
        ambiguousMutation = true;
        retainLease = true;
        return availabilityFailure(deadlineAbortReason(deadline), undefined, {
          ambiguousMutation: true,
          recoveryRequired: true,
          fencingRetained: true,
        });
      }
      if (beginRace.status === 'error') throw beginRace.error;
      const begin = beginRace.value;
      if (!begin.ok) {
        if (begin.refusal === 'upstream_unavailable') {
          return availabilityFailure('repository_write_unavailable');
        }
        return refusalFromOutcome(operation, begin, { ...baseDetail });
      }
      staged = begin.value;
      if (deadline.expired()) {
        return availabilityFailure(deadlineAbortReason(deadline));
      }
      const commitRace = await deadline.race(
        adapter.commitSnapshot(
          input.binding,
          staged,
          lease,
          input.expectedPreviousSnapshotId,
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
      if (commitRace.status === 'timeout') {
        ambiguousMutation = true;
        retainLease = true;
        return availabilityFailure(deadlineAbortReason(deadline), undefined, {
          ambiguousMutation: true,
          recoveryRequired: true,
          fencingRetained: true,
        });
      }
      if (commitRace.status === 'error') throw commitRace.error;
      const commit = commitRace.value;
      if (!commit.ok) {
        try {
          await raceWithTimeout(staged.abort(), timeoutMs);
        } catch {
          // ignore cleanup failure
        }
        if (commit.refusal === 'upstream_unavailable') {
          return availabilityFailure('repository_write_unavailable');
        }
        if (commit.refusal === 'snapshot_conflict') {
          return refusalResult(operation, 'snapshot_conflict', {
            field: commit.field ?? 'expectedPreviousSnapshotId',
            detail: { repositoryId: input.binding.repositoryId },
          });
        }
        return refusalFromOutcome(operation, commit, { ...baseDetail });
      }
      committed = true;
      const snapshot: SnapshotRecord = {
        snapshotId: commit.value.snapshotId,
        repositoryId: input.binding.repositoryId,
        manifest,
        repositoryFormat: 'restic',
        chunking: 'content-defined',
        encryption: 'client-side',
        artifactDigest: commit.value.artifactDigest,
      };
      return successResult(
        operation,
        'backup.snapshot.written',
        { status: 'written' as const, snapshot },
        {
          ...contentDetail,
          snapshotId: commit.value.snapshotId,
        },
      );
    } finally {
      if (staged !== undefined && !committed && !ambiguousMutation) {
        try {
          await raceWithTimeout(staged.abort(), timeoutMs);
        } catch {
          // ignore cleanup failure
        }
      }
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
