import type {
  OperationContext,
  RepositoryKeyMaterial,
  ResolvedAuthority,
  RestoreId,
  RestoreQuarantineDirective,
  RestoreResult,
  SecondFactorProof,
  SnapshotId,
  SnapshotProvenanceManifest,
} from '../ports/backup-repository-port.ts';
import type { ResolvedBackupDependencies } from '../service/deps.ts';
import type { RepositoryBinding } from '../repository/repository-binding.ts';
import type { OperationResult } from '../errors/refusal-mapping.ts';
import {
  refusalFromOutcome,
  refusalResult,
  successResult,
} from '../errors/refusal-mapping.ts';
import {
  canonicalJsonStringify,
  DefaultProvenanceManifestCodec,
} from '../snapshots/provenance-manifest.ts';
import {
  cloneDirective,
  cloneRestoreResult,
  validateRestoreRecordQuarantine,
  type RestoreRecord,
} from './quarantine-store.ts';
import type { OperationDeadline } from '../bounds/timeout.ts';
import { deadlineAbortReason } from '../bounds/timeout.ts';
import { raceWithTimeout } from '../bounds/timeout.ts';

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function targetRefForRestore(
  restoreId: string,
  tenantId: string,
  wikiId: string,
): string {
  return `restore-target:${tenantId}:${wikiId}:${restoreId}`;
}

export class StoreRestoreCoordinator {
  readonly #deps: ResolvedBackupDependencies;
  readonly #codec = new DefaultProvenanceManifestCodec();

  constructor(deps: ResolvedBackupDependencies) {
    this.#deps = deps;
  }

  async restoreStore(input: {
    readonly ctx: OperationContext;
    readonly restoreId: RestoreId;
    readonly operatorSessionRef: string;
    readonly authority: ResolvedAuthority;
    readonly keyAuthorities?: readonly ResolvedAuthority[];
    readonly wikiId: string;
    readonly binding: RepositoryBinding;
    readonly snapshotId: SnapshotId;
    readonly secondFactor?: SecondFactorProof;
    readonly deadline: OperationDeadline;
  }): Promise<OperationResult<RestoreResult>> {
    const deps = this.#deps;
    const operation = 'restoreStore';
    const deadline = input.deadline;
    const timeoutMs = deps.requestTimeoutMs;
    const baseDetail = {
      wikiId: input.wikiId,
      tenantId: input.authority.tenantId,
      repositoryId: input.binding.repositoryId,
    };
    const timeoutRefusal = (
      extraDetail: Readonly<Record<string, string | number | boolean>> = {},
    ): OperationResult<RestoreResult> =>
      refusalResult(operation, 'upstream_unavailable', {
        detail: { ...baseDetail, reason: deadlineAbortReason(deadline), ...extraDetail },
      });
    if (deadline.signal.aborted) return timeoutRefusal();
    const adapter = deps.repositoryFactory.open(input.binding, deps.clock, deps.faults);
    const call = { operation, signal: deadline.signal } as const;

    const supplied = input.keyAuthorities !== undefined ? input.keyAuthorities : [input.authority];
    const authorityByWiki = new Map<string, ResolvedAuthority>();
    for (const candidate of supplied) {
      if (candidate.wikiId !== undefined && !authorityByWiki.has(candidate.wikiId)) {
        authorityByWiki.set(candidate.wikiId, candidate);
      }
    }

    const validateAuthorities = async (
      affectedList: readonly string[],
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly result: OperationResult<RestoreResult> }> => {
      for (const affected of affectedList) {
        const candidate = authorityByWiki.get(affected);
        if (candidate === undefined || candidate.wikiId !== affected) {
          return {
            ok: false,
            result: refusalResult(operation, 'key_unavailable', { field: 'key' }),
          };
        }
        if (candidate.role !== 'owner') {
          return {
            ok: false,
            result: refusalResult(operation, 'forbidden', { field: 'authority' }),
          };
        }
        if (
          affected === input.wikiId &&
          candidate.tenantId !== input.authority.tenantId
        ) {
          return {
            ok: false,
            result: refusalResult(operation, 'forbidden', { field: 'authority' }),
          };
        }
      }
      for (const affected of affectedList) {
        const candidate = authorityByWiki.get(affected);
        if (candidate === undefined) {
          return {
            ok: false,
            result: refusalResult(operation, 'key_unavailable', { field: 'key' }),
          };
        }
        const authorizedRace = await deadline.race(
          deps.authorityGate.authorizeWiki(
            input.ctx,
            candidate,
            affected,
            'key.repository',
          ),
        );
        if (authorizedRace.status === 'timeout') {
          return { ok: false, result: timeoutRefusal() };
        }
        if (authorizedRace.status === 'error') throw authorizedRace.error;
        if (!authorizedRace.value.ok) {
          return {
            ok: false,
            result: refusalFromOutcome(operation, authorizedRace.value, {}),
          };
        }
      }
      return { ok: true };
    };

    const runPosturePrecheck = async (
      candidate: ResolvedAuthority,
    ): Promise<OperationResult<RestoreResult> | null> => {
      const posture = await deadline.race(
        deps.keyCapabilityGate.checkPosture({
          ctx: input.ctx,
          authority: candidate,
          wikiId: input.wikiId,
          ...(input.secondFactor !== undefined ? { secondFactor: input.secondFactor } : {}),
          signal: deadline.signal,
        }),
      );
      if (posture.status === 'timeout') return timeoutRefusal();
      if (posture.status === 'error') throw posture.error;
      if (!posture.value.ok) {
        return refusalFromOutcome(operation, posture.value, {});
      }
      return null;
    };

    // Read-only restore plan from committed metadata. No key posture/KMS/key
    // capability call occurs before this read, and D-27 authorizeSystemRestore
    // is called before any key posture precheck or key-capability issuance.
    const planRace = await deadline.race(
      adapter.resolveRestorePlan(input.binding, input.snapshotId, input.authority, call),
    );
    if (planRace.status === 'timeout') return timeoutRefusal();
    if (planRace.status === 'error') throw planRace.error;
    const plan = planRace.value;
    if (!plan.ok) {
      if (plan.refusal === 'snapshot_not_found') {
        // Eliminate an avoidable existence signal: run the same strict order
        // (system restore authorization -> authority validation -> metadata
        // key posture) for an unknown snapshot before returning not_found.
        const preAuthRace = await deadline.race(
          deps.authorityGate.authorizeSystemRestore({
            ctx: input.ctx,
            operatorSessionRef: input.operatorSessionRef,
            restoreId: input.restoreId,
            affectedWikiIds: [input.wikiId],
          }),
        );
        if (preAuthRace.status === 'timeout') return timeoutRefusal();
        if (preAuthRace.status === 'error') throw preAuthRace.error;
        if (!preAuthRace.value.ok) {
          return refusalFromOutcome(operation, preAuthRace.value, {});
        }
        const validated = await validateAuthorities([input.wikiId]);
        if (!validated.ok) return validated.result;
        const candidate = authorityByWiki.get(input.wikiId) ?? input.authority;
        const postureFailure = await runPosturePrecheck(candidate);
        if (postureFailure !== null) return postureFailure;
        return refusalResult(operation, 'snapshot_not_found', {
          field: 'snapshotId',
          detail: { ...baseDetail },
        });
      }
      if (plan.refusal === 'snapshot_integrity_failed') {
        return refusalResult(operation, 'snapshot_integrity_failed', {
          field: plan.field ?? 'snapshotId',
          detail: { ...baseDetail },
        });
      }
      return refusalFromOutcome(operation, plan, { ...baseDetail });
    }
    const manifestOutcome = this.#codec.validateStoredManifest(
      plan.value.manifest,
      input.binding,
      input.wikiId,
    );
    if (!manifestOutcome.ok) {
      return refusalFromOutcome(operation, manifestOutcome, { ...baseDetail });
    }
    const manifest: SnapshotProvenanceManifest = manifestOutcome.value;
    if (
      plan.value.documentManifest === undefined ||
      canonicalJsonStringify(plan.value.documentManifest) !== canonicalJsonStringify(manifest)
    ) {
      return refusalResult(operation, 'snapshot_integrity_failed', {
        field: 'provenance',
        detail: { ...baseDetail },
      });
    }
    const affectedWikiIds =
      manifest.affectedWikiIds !== undefined
        ? [...manifest.affectedWikiIds]
        : [manifest.wikiId];
    if (!arraysEqual(affectedWikiIds, plan.value.affectedWikiIds)) {
      return refusalResult(operation, 'snapshot_integrity_failed', {
        field: 'provenance',
        detail: { ...baseDetail },
      });
    }

    // D-27 strict order: system/operator restore authority covering the exact
    // affected wiki set MUST be validated BEFORE key posture precheck,
    // authority key revalidation, key-capability issuance or redemption.
    const restoreAuthRace = await deadline.race(
      deps.authorityGate.authorizeSystemRestore({
        ctx: input.ctx,
        operatorSessionRef: input.operatorSessionRef,
        restoreId: input.restoreId,
        affectedWikiIds,
      }),
    );
    if (restoreAuthRace.status === 'timeout') return timeoutRefusal();
    if (restoreAuthRace.status === 'error') throw restoreAuthRace.error;
    if (!restoreAuthRace.value.ok) {
      return refusalFromOutcome(operation, restoreAuthRace.value, {});
    }
    const restoreAuthorization = restoreAuthRace.value.value;

    // REV2-02 / REV-04: revalidate every affected-wiki authority BEFORE using
    // its tenant/wiki scope for quarantine checks, key posture, or KeyCustody.
    const validatedAuthorities = await validateAuthorities(affectedWikiIds);
    if (!validatedAuthorities.ok) return validatedAuthorities.result;

    // Idempotent replay: same restoreId/snapshot/wiki/repository/tenant returns
    // the existing committed result and directive without duplicate records or
    // resetting reconciliation progress.
    const replayRace = await deadline.race(
      deps.quarantineStore.replayCommitted({
        restoreId: input.restoreId,
        tenantId: input.authority.tenantId,
        wikiId: input.wikiId,
        snapshotId: input.snapshotId,
        repositoryId: input.binding.repositoryId,
      }),
    );
    if (replayRace.status === 'timeout') return timeoutRefusal();
    if (replayRace.status === 'error') throw replayRace.error;
    const replay = replayRace.value;
    if (!replay.ok) return refusalFromOutcome(operation, replay, { ...baseDetail });
    let replayRecord: RestoreRecord | undefined;
    if (replay.value !== null) {
      const existing = replay.value;
      const quarantineValid = validateRestoreRecordQuarantine(existing);
      if (!quarantineValid.ok) {
        return refusalResult(operation, 'quarantined', {
          subject: 'restore.quarantine',
          detail: { ...baseDetail },
        });
      }
      if (
        existing.repositoryId !== input.binding.repositoryId ||
        existing.snapshotId !== input.snapshotId ||
        existing.wikiId !== input.wikiId ||
        existing.tenantId !== input.authority.tenantId ||
        !arraysEqual(existing.affectedWikiIds, affectedWikiIds)
      ) {
        return refusalResult(operation, 'quarantined', {
          subject: 'restore.quarantine',
          detail: { ...baseDetail },
        });
      }
      const reconciledWikiIds = existing.affectedWikiIds.filter(
        (w) => existing.perWikiState.get(w) === 'reconciled',
      );
      const allReconciled =
        existing.reconciledAt !== undefined &&
        reconciledWikiIds.length === existing.affectedWikiIds.length;
      if (allReconciled) {
        // Fully reconciled restore: never re-stage/re-activate or reset
        // reconciliation progress. Return the existing committed result only.
        const result: RestoreResult = cloneRestoreResult(existing.restoreResult);
        return successResult(operation, 'backup.restore.completed', result, {
          ...baseDetail,
          restoreId: existing.restoreId,
          snapshotId: existing.snapshotId,
          affectedCount: existing.affectedWikiIds.length,
          replay: true,
          reconciled: true,
          state: 'quarantined',
          durable: true,
        });
      }
      if (reconciledWikiIds.length > 0) {
        // Partially reconciled restore: fail closed without staging,
        // activation, overwrite or visibility/quarantine bypass.
        return refusalResult(operation, 'quarantined', {
          subject: 'restore.quarantine',
          detail: {
            ...baseDetail,
            reconciledCount: reconciledWikiIds.length,
            quarantinedCount: existing.affectedWikiIds.length - reconciledWikiIds.length,
          },
        });
      }
      const targetRef = targetRefForRestore(input.restoreId, input.authority.tenantId, input.wikiId);
      const activatedRace = await deadline.race(
        adapter.isRestoreActivated(input.binding, targetRef),
      );
      if (activatedRace.status === 'timeout') return timeoutRefusal();
      if (activatedRace.status === 'error') throw activatedRace.error;
      if (activatedRace.value) {
        const result: RestoreResult = cloneRestoreResult(existing.restoreResult);
        return successResult(operation, 'backup.restore.completed', result, {
          ...baseDetail,
          restoreId: existing.restoreId,
          snapshotId: existing.snapshotId,
          affectedCount: existing.affectedWikiIds.length,
          replay: true,
          state: 'quarantined',
          durable: true,
        });
      }
      replayRecord = existing;
    } else {
      const existingByIdRace = await deadline.race(
        deps.quarantineStore.lookupByRestoreId(
          input.restoreId,
          input.authority.tenantId,
        ),
      );
      if (existingByIdRace.status === 'timeout') return timeoutRefusal();
      if (existingByIdRace.status === 'error') throw existingByIdRace.error;
      if (!existingByIdRace.value.ok) {
        return refusalFromOutcome(operation, existingByIdRace.value, { ...baseDetail });
      }
      if (existingByIdRace.value.value !== null) {
        return refusalResult(operation, 'snapshot_conflict', {
          field: 'restoreId',
          detail: { repositoryId: input.binding.repositoryId },
        });
      }
    }

    // Key posture precheck (metadata-only plus optional non-mutating proof
    // verification seam) occurs after authorizeSystemRestore and authority
    // validation, before any key-capability issuance/redeem.
    const primaryCandidate = authorityByWiki.get(input.wikiId);
    if (primaryCandidate === undefined) {
      return refusalResult(operation, 'key_unavailable', { field: 'key' });
    }
    const postureFailure = await runPosturePrecheck(primaryCandidate);
    if (postureFailure !== null) return postureFailure;

    // Active quarantine gate for EVERY affected wiki (tenant scoped from the
    // identity-revalidated authority metadata), before any key-capability call
    // or staging. Same-restore replay is permitted.
    if (replayRecord === undefined) {
      for (const affected of affectedWikiIds) {
        const candidate = authorityByWiki.get(affected);
        if (candidate === undefined) {
          return refusalResult(operation, 'key_unavailable', { field: 'key' });
        }
        const quarantinedRace = await deadline.race(
          deps.quarantine.isQuarantined(affected, candidate.tenantId),
        );
        if (quarantinedRace.status === 'timeout') return timeoutRefusal();
        if (quarantinedRace.status === 'error') throw quarantinedRace.error;
        if (!quarantinedRace.value.ok) {
          return refusalFromOutcome(operation, quarantinedRace.value, { ...baseDetail });
        }
        if (quarantinedRace.value.value) {
          return refusalResult(operation, 'quarantined', {
            subject: 'restore.quarantine',
            detail: { wikiId: input.wikiId },
          });
        }
      }
    }

    const keyLeases: Array<{ readonly release: () => void }> = [];
    const materialByWiki = new Map<string, RepositoryKeyMaterial>();
    try {
      for (const affected of affectedWikiIds) {
        const candidate = authorityByWiki.get(affected);
        if (candidate === undefined) {
          return refusalResult(operation, 'key_unavailable', { field: 'key' });
        }
        const keyLeaseRace = await deadline.race(
          deps.keyCapabilityGate.acquire({
            ctx: input.ctx,
            authority: candidate,
            wikiId: affected,
            operation: 'repository.decrypt',
            ...(input.secondFactor !== undefined ? { secondFactor: input.secondFactor } : {}),
            signal: deadline.signal,
          }),
        );
        if (keyLeaseRace.status === 'timeout') return timeoutRefusal();
        if (keyLeaseRace.status === 'error') throw keyLeaseRace.error;
        if (!keyLeaseRace.value.ok) {
          return refusalFromOutcome(operation, keyLeaseRace.value, {});
        }
        keyLeases.push(keyLeaseRace.value.value);
        materialByWiki.set(affected, keyLeaseRace.value.value.material);
      }
      const primaryMaterial = materialByWiki.get(input.wikiId);
      if (primaryMaterial === undefined) {
        return refusalResult(operation, 'key_unavailable', { field: 'key' });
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
      if (leaseRace.status === 'timeout') return timeoutRefusal();
      if (leaseRace.status === 'error') throw leaseRace.error;
      const leaseOutcome = leaseRace.value;
      if (!leaseOutcome.ok) {
        if (leaseOutcome.refusal === 'snapshot_conflict') {
          return refusalResult(operation, 'snapshot_conflict', {
            field: 'snapshotId',
            detail: { repositoryId: input.binding.repositoryId },
          });
        }
        return refusalFromOutcome(operation, leaseOutcome, {});
      }
      const lease = leaseOutcome.value;
      const targetRef = targetRefForRestore(input.restoreId, input.authority.tenantId, input.wikiId);
      let activated = false;
      let retainLease = false;
      try {
        if (deadline.expired()) {
          return timeoutRefusal({ restoreId: input.restoreId });
        }
        const stagedRace = await deadline.race(
          adapter.restoreWholeStore(
            input.binding,
            input.snapshotId,
            { targetRef },
            primaryMaterial,
            call,
          ),
        );
        if (stagedRace.status === 'timeout') {
          retainLease = true;
          return timeoutRefusal({
            restoreId: input.restoreId,
            ambiguousMutation: true,
            recoveryRequired: true,
            fencingRetained: true,
          });
        }
        if (stagedRace.status === 'error') throw stagedRace.error;
        const staged = stagedRace.value;
        if (!staged.ok) {
          if (staged.refusal === 'snapshot_not_found') {
            return refusalResult(operation, 'snapshot_not_found', {
              field: 'snapshotId',
              detail: { ...baseDetail },
            });
          }
          if (staged.refusal === 'snapshot_integrity_failed') {
            return refusalResult(operation, 'snapshot_integrity_failed', {
              field: staged.field ?? 'snapshotId',
              detail: { ...baseDetail },
            });
          }
          return refusalFromOutcome(operation, staged, { ...baseDetail });
        }
        if (!arraysEqual(staged.value.affectedWikiIds, affectedWikiIds)) {
          return refusalResult(operation, 'snapshot_integrity_failed', {
            field: 'provenance',
            detail: { ...baseDetail },
          });
        }
        if (
          staged.value.documentManifest === undefined ||
          canonicalJsonStringify(staged.value.documentManifest) !==
            canonicalJsonStringify(manifest) ||
          !staged.value.manifestChunkMatches
        ) {
          return refusalResult(operation, 'snapshot_integrity_failed', {
            field: 'provenance',
            detail: { ...baseDetail },
          });
        }
        const currentLeaseRace = await deadline.race(
          deps.leaseStore.isCurrent(lease, deps.clock.now(), { signal: deadline.signal }),
        );
        if (currentLeaseRace.status === 'timeout') {
          retainLease = true;
          return timeoutRefusal({
            restoreId: input.restoreId,
            ambiguousMutation: true,
            recoveryRequired: true,
            fencingRetained: true,
          });
        }
        if (currentLeaseRace.status === 'error') throw currentLeaseRace.error;
        if (!currentLeaseRace.value.ok) {
          return refusalFromOutcome(operation, currentLeaseRace.value, {});
        }
        if (!currentLeaseRace.value.value) {
          return refusalResult(operation, 'snapshot_conflict', {
            field: 'snapshotId',
            detail: { repositoryId: input.binding.repositoryId },
          });
        }

        let recordToActivate: RestoreRecord;
        if (replayRecord !== undefined) {
          // Committed-but-unactivated, fully quarantined replay: re-stage and
          // activate without duplicating a record or resetting progress.
          recordToActivate = replayRecord;
        } else {
          const committedAt = deps.clock.now();
          const directive: RestoreQuarantineDirective = Object.freeze({
            restoreId: input.restoreId,
            repositoryId: input.binding.repositoryId,
            snapshotId: input.snapshotId,
            wikiId: input.wikiId,
            affectedWikiIds: Object.freeze([...affectedWikiIds]),
            state: 'quarantined' as const,
            durable: true as const,
            persistedAt: committedAt,
          });
          const perWikiState = new Map<string, 'quarantined' | 'reconciled'>();
          const scopeTenants = new Map<string, string>();
          for (const affected of affectedWikiIds) {
            perWikiState.set(affected, 'quarantined');
            const candidate = authorityByWiki.get(affected);
            if (candidate !== undefined) scopeTenants.set(affected, candidate.tenantId);
          }
          const restoreResult: RestoreResult = {
            restoreId: input.restoreId,
            repositoryId: input.binding.repositoryId,
            snapshotId: input.snapshotId,
            wikiId: input.wikiId,
            affectedWikiIds: [...affectedWikiIds],
            scope: 'whole_store',
            state: 'quarantined',
            quarantine: directive,
            provenance: manifest.provenance,
            restoredAt: committedAt,
          };
          const record: RestoreRecord = {
            restoreId: input.restoreId,
            repositoryId: input.binding.repositoryId,
            snapshotId: input.snapshotId,
            wikiId: input.wikiId,
            tenantId: input.authority.tenantId,
            affectedWikiIds: [...affectedWikiIds],
            scope: 'whole_store',
            perWikiState,
            quarantine: directive,
            restoreAuthorization,
            restoreResult,
            createdAt: committedAt,
            scopeTenants,
          };
          if (deadline.expired()) {
            return timeoutRefusal({ restoreId: input.restoreId });
          }
          const commitRace = await deadline.race(
            deps.quarantineStore.commitRestoreAtomically(record, {
              signal: deadline.signal,
            }),
          );
          if (commitRace.status === 'timeout') {
            retainLease = true;
            return timeoutRefusal({
              restoreId: input.restoreId,
              ambiguousMutation: true,
              recoveryRequired: true,
              fencingRetained: true,
            });
          }
          if (commitRace.status === 'error') throw commitRace.error;
          const committed = commitRace.value;
          if (!committed.ok) {
            if (committed.refusal === 'quarantined') {
              return refusalResult(operation, 'quarantined', {
                subject: committed.subject ?? 'restore.quarantine',
              });
            }
            if (committed.refusal === 'snapshot_conflict') {
              return refusalResult(operation, 'snapshot_conflict', {
                field: committed.field ?? 'restoreId',
                detail: { repositoryId: input.binding.repositoryId },
              });
            }
            return refusalFromOutcome(operation, committed, { ...baseDetail });
          }
          recordToActivate = committed.value;
        }

        if (deadline.expired()) {
          return refusalResult(operation, 'upstream_unavailable', {
            detail: {
              ...baseDetail,
              restoreId: input.restoreId,
              reason: deadlineAbortReason(deadline),
              activationPending: true,
            },
          });
        }
        const activateRace = await deadline.race(
          adapter.activateRestore(input.binding, targetRef, input.restoreId, call),
        );
        if (activateRace.status === 'timeout') {
          retainLease = true;
          return refusalResult(operation, 'upstream_unavailable', {
            detail: {
              ...baseDetail,
              restoreId: input.restoreId,
              reason: deadlineAbortReason(deadline),
              activationPending: true,
              ambiguousMutation: true,
              recoveryRequired: true,
              fencingRetained: true,
            },
          });
        }
        if (activateRace.status === 'error') throw activateRace.error;
        if (!activateRace.value.ok) {
          return refusalResult(
            operation,
            activateRace.value.refusal === 'upstream_unavailable'
              ? 'upstream_unavailable'
              : activateRace.value.refusal,
            {
              ...(activateRace.value.field !== undefined
                ? { field: activateRace.value.field }
                : {}),
              ...(activateRace.value.subject !== undefined
                ? { subject: activateRace.value.subject }
                : {}),
              detail: {
                ...baseDetail,
                restoreId: input.restoreId,
                activationPending: true,
              },
            },
          );
        }
        activated = true;
        const result: RestoreResult = cloneRestoreResult(recordToActivate.restoreResult);
        return successResult(operation, 'backup.restore.completed', result, {
          ...baseDetail,
          restoreId: input.restoreId,
          snapshotId: input.snapshotId,
          affectedCount: recordToActivate.affectedWikiIds.length,
          state: 'quarantined',
          durable: true,
          replay: replayRecord !== undefined,
          ...(replayRecord !== undefined ? { reactivated: true } : {}),
        });
      } finally {
        if (!activated) {
          try {
            await raceWithTimeout(
              adapter.discardRestore(input.binding, targetRef),
              timeoutMs,
            );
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
      }
    } finally {
      for (const lease of keyLeases) lease.release();
    }
  }
}
