import type {
  ExpectedProvenance,
  OperationContext,
  ResolvedAuthority,
  SecondFactorProof,
  SnapshotId,
  SnapshotVerification,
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
} from './provenance-manifest.ts';
import type { OperationDeadline } from '../bounds/timeout.ts';
import { deadlineAbortReason } from '../bounds/timeout.ts';

export class SnapshotVerifier {
  readonly #deps: ResolvedBackupDependencies;
  readonly #codec = new DefaultProvenanceManifestCodec();

  constructor(deps: ResolvedBackupDependencies) {
    this.#deps = deps;
  }

  async verifySnapshot(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly binding: RepositoryBinding;
    readonly snapshotId: SnapshotId;
    readonly expectedProvenance?: ExpectedProvenance;
    readonly secondFactor?: SecondFactorProof;
    readonly deadline: OperationDeadline;
  }): Promise<OperationResult<SnapshotVerification>> {
    const deps = this.#deps;
    const operation = 'verifySnapshot';
    const deadline = input.deadline;
    const baseDetail = {
      wikiId: input.wikiId,
      tenantId: input.authority.tenantId,
      repositoryId: input.binding.repositoryId,
    };
    const timeoutRefusal = (): OperationResult<SnapshotVerification> =>
      refusalResult(operation, 'upstream_unavailable', {
        detail: { ...baseDetail, reason: deadlineAbortReason(deadline) },
      });
    if (deadline.signal.aborted) return timeoutRefusal();

    // REV-09: key/posture capability gate runs BEFORE snapshot existence
    // lookup so missing key/escrow posture is identical for known and unknown
    // snapshot IDs (no existence oracle).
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
    try {
      const adapter = deps.repositoryFactory.open(input.binding, deps.clock, deps.faults);
      const call = { operation, signal: deadline.signal } as const;
      const foundRace = await deadline.race(
        adapter.findSnapshot(input.binding, input.snapshotId, input.authority, call),
      );
      if (foundRace.status === 'timeout') return timeoutRefusal();
      if (foundRace.status === 'error') throw foundRace.error;
      const found = foundRace.value;
      if (!found.ok) {
        if (found.refusal === 'snapshot_not_found') {
          // Unknown and foreign snapshot IDs emit the same outcome/log shape;
          // omit the requested snapshot ID from detail.
          return refusalResult(operation, 'snapshot_not_found', {
            field: 'snapshotId',
            detail: { ...baseDetail },
          });
        }
        return refusalFromOutcome(operation, found, { ...baseDetail });
      }

      const verifiedRace = await deadline.race(
        adapter.verifyIntegrity(
          input.binding,
          input.snapshotId,
          keyLease.material,
          call,
        ),
      );
      if (verifiedRace.status === 'timeout') return timeoutRefusal();
      if (verifiedRace.status === 'error') throw verifiedRace.error;
      const verified = verifiedRace.value;
      if (!verified.ok) {
        if (verified.refusal === 'snapshot_not_found') {
          return refusalResult(operation, 'snapshot_not_found', {
            field: 'snapshotId',
            detail: { ...baseDetail },
          });
        }
        if (verified.refusal === 'snapshot_integrity_failed') {
          return refusalResult(operation, 'snapshot_integrity_failed', {
            field: verified.field ?? 'snapshotId',
            detail: { ...baseDetail },
          });
        }
        return refusalFromOutcome(operation, verified, { ...baseDetail });
      }
      const manifestOutcome = this.#codec.validateStoredManifest(
        verified.value.manifest,
        input.binding,
        input.wikiId,
      );
      if (!manifestOutcome.ok) {
        return refusalFromOutcome(operation, manifestOutcome, { ...baseDetail });
      }
      const manifest = manifestOutcome.value;
      if (
        verified.value.documentManifest === undefined ||
        canonicalJsonStringify(verified.value.documentManifest) !==
          canonicalJsonStringify(manifest)
      ) {
        return refusalResult(operation, 'snapshot_integrity_failed', {
          field: 'provenance',
          detail: { ...baseDetail },
        });
      }
      if (!verified.value.manifestChunkMatches) {
        return refusalResult(operation, 'snapshot_integrity_failed', {
          field: 'provenance',
          detail: { ...baseDetail },
        });
      }
      const matches = this.#codec.matchesExpected(manifest, input.expectedProvenance);
      if (!matches.ok) {
        return refusalFromOutcome(operation, matches, { ...baseDetail });
      }
      const checkedAt = deps.clock.now();
      return successResult(
        operation,
        'backup.snapshot.verified',
        {
          snapshotId: input.snapshotId,
          verified: true as const,
          repositoryFormat: 'restic' as const,
          manifest,
          checkedAt,
        },
        {
          ...baseDetail,
          snapshotId: input.snapshotId,
          createdAt: manifest.createdAt,
        },
      );
    } finally {
      keyLease.release();
    }
  }
}
