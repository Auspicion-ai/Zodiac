import type {
  BackupRepositoryPort,
  CatalogPort,
  DeletionCompletionBlocker,
  DeletionSweepStep,
  IdentityPort,
  KeyCustodyPort,
  OperationContext,
  PublicationRecord,
  PublicationRefusalName,
  ResolvedAuthority,
  DeletionStepStatus,
} from '../ports/publication-port.ts';
import type { PublicationStoreAdapter } from '../ports/publication-store-adapter.ts';
import type { TimeoutSeam } from '../bounds/timeout.ts';
import { isRetentionWindowOpen } from './retention.ts';
import { DiscoveryWithdrawal } from '../discovery/advertisement-registry.ts';
import type { PublicationFaultInjector } from '../bounds/faults.ts';
import type { SolomonClient } from '../discovery/solomon-client.ts';
import { KeyMetadataGate } from '../keys/key-metadata-gate.ts';
import { refusalSeverity, sanitizeRefusal } from '../errors/refusal-mapping.ts';

export interface SweepStepLog {
  readonly level: 'warn' | 'error';
  readonly event: 'publication.sweep_step_failed';
  readonly refusal: PublicationRefusalName;
  readonly field: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface SweepStepExecution {
  readonly status: DeletionStepStatus;
  readonly attempts: number;
  readonly lastRefusal?: PublicationRefusalName;
  readonly blockedBy?: DeletionCompletionBlocker;
  readonly patch?: {
    readonly catalogPublicRowsWithdrawn?: boolean;
    readonly privateRowsPurged?: boolean;
    readonly discoveryWithdrawn?: boolean;
    readonly keyState?: KeyCustodyPort extends never ? never : NonNullable<PublicationRecord['deletion']>['keyState'];
  };
  readonly log?: SweepStepLog;
  readonly infoEvents?: readonly string[];
}

export interface SweepStepRunnerDeps {
  readonly store: PublicationStoreAdapter;
  readonly catalog: CatalogPort;
  readonly backup: BackupRepositoryPort;
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly solomonClient: SolomonClient;
  readonly faults: PublicationFaultInjector;
  readonly timeout: TimeoutSeam;
}

export class SweepStepRunner {
  readonly #store: PublicationStoreAdapter;
  readonly #catalog: CatalogPort;
  readonly #backup: BackupRepositoryPort;
  readonly #identity: IdentityPort;
  readonly #keyGate: KeyMetadataGate;
  readonly #discoveryWithdrawal: DiscoveryWithdrawal;
  readonly #timeout: TimeoutSeam;

  constructor(deps: SweepStepRunnerDeps) {
    this.#store = deps.store;
    this.#catalog = deps.catalog;
    this.#backup = deps.backup;
    this.#identity = deps.identity;
    this.#keyGate = new KeyMetadataGate(deps.keyCustody, deps.timeout);
    this.#discoveryWithdrawal = new DiscoveryWithdrawal({
      store: deps.store,
      solomon: deps.solomonClient,
      faults: deps.faults,
      timeout: deps.timeout,
    });
    this.#timeout = deps.timeout;
  }

  async execute(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly record: PublicationRecord;
    readonly step: DeletionSweepStep;
    readonly now: string;
    readonly operation: 'runDeletionSweep' | 'finalizeWikiDeletion';
  }): Promise<SweepStepExecution> {
    const { record, step, now, ctx, authority, operation } = input;
    const deletion = record.deletion;
    if (!deletion) {
      return {
        status: 'failed',
        attempts: step.attempts + 1,
        lastRefusal: 'validation_error',
        log: {
          level: 'warn',
          event: 'publication.sweep_step_failed',
          refusal: 'validation_error',
          field: 'state',
        },
      };
    }
    const wikiId = record.wikiId;
    if (step.step === 'discovery_withdrawal') {
      if (step.status === 'done') {
        return { status: 'done', attempts: step.attempts };
      }
      const result = await this.#discoveryWithdrawal.withdrawIfNeeded({
        ctx,
        wikiId,
        tenantId: record.tenantId,
        publicationRevision: record.revision,
        now,
        operation,
      });
      if (!result.outcome.ok) {
        const refusal = result.outcome.refusal;
        return {
          status: 'failed',
          attempts: step.attempts + 1,
          lastRefusal: refusal,
          log: {
            level: refusalSeverity(refusal),
            event: 'publication.sweep_step_failed',
            refusal,
            field: 'discovery_withdrawal',
            detail: { step: 'discovery_withdrawal' },
          },
        };
      }
      return {
        status: 'done',
        attempts: step.attempts + 1,
        patch: { discoveryWithdrawn: true },
        ...(result.info ? { infoEvents: ['discovery.withdrawn'] } : {}),
      };
    }
    if (step.step === 'interlink_resolution_fence') {
      if (deletion.tombstonePropagation !== 'pending') {
        return { status: 'done', attempts: Math.max(1, step.attempts) };
      }
      return {
        status: 'pending',
        attempts: step.attempts,
        blockedBy: 'tombstone_propagation',
      };
    }
    if (step.step === 'catalog_delete') {
      if (this.#timeout.expired(operation)) {
        return this.#failure(step, 'upstream_unavailable', 'catalog_delete', {
          step: 'catalog_delete',
        });
      }
      try {
        const result = await this.#catalog.deleteWikiCatalog({
          ctx,
          authority,
          wikiId,
        });
        if (!result.ok) {
          const refusal = sanitizeRefusal(result.refusal, 'upstream_unavailable');
          return this.#failure(step, refusal, 'catalog_delete', {
            step: 'catalog_delete',
          });
        }
        return {
          status: 'done',
          attempts: step.attempts + 1,
          patch: {
            catalogPublicRowsWithdrawn: result.value.publicRowsWithdrawn,
            privateRowsPurged: result.value.privateRowsPurged,
          },
        };
      } catch {
        return this.#failure(step, 'upstream_unavailable', 'catalog_delete', {
          step: 'catalog_delete',
        });
      }
    }
    if (step.step === 'backup_generations') {
      if (!isRetentionWindowOpen(deletion.earliestFinalizeAt, now)) {
        return {
          status: 'pending',
          attempts: step.attempts,
          blockedBy: 'retention_window',
        };
      }
      if (this.#timeout.expired(operation)) {
        return this.#failure(
          step,
          'upstream_unavailable',
          operation === 'finalizeWikiDeletion' ? 'backup' : 'backup_generations',
          { step: 'backup_generations' },
        );
      }
      try {
        const result = await this.#backup.pruneSnapshots({
          ctx,
          authority,
          wikiId,
          mode: 'deleted_wiki_generations',
        });
        if (!result.ok) {
          const refusal = sanitizeRefusal(result.refusal, 'upstream_unavailable');
          return this.#failure(
            step,
            refusal,
            operation === 'finalizeWikiDeletion' ? 'backup' : 'backup_generations',
            { step: 'backup_generations' },
          );
        }
        return { status: 'done', attempts: step.attempts + 1 };
      } catch {
        return this.#failure(
          step,
          'upstream_unavailable',
          operation === 'finalizeWikiDeletion' ? 'backup' : 'backup_generations',
          { step: 'backup_generations' },
        );
      }
    }
    if (step.step === 'tenant_deletion_request') {
      if (this.#timeout.expired(operation)) {
        return this.#failure(
          step,
          'upstream_unavailable',
          operation === 'finalizeWikiDeletion' ? 'identity' : 'tenant_deletion_request',
          { step: 'tenant_deletion_request' },
        );
      }
      try {
        const result = await this.#identity.requestTenantDeletion({
          ctx,
          authority,
          tenantId: record.tenantId,
        });
        if (!result.ok) {
          const refusal = sanitizeRefusal(result.refusal, 'upstream_unavailable');
          return this.#failure(
            step,
            refusal,
            operation === 'finalizeWikiDeletion' ? 'identity' : 'tenant_deletion_request',
            { step: 'tenant_deletion_request' },
          );
        }
        return { status: 'done', attempts: step.attempts + 1 };
      } catch {
        return this.#failure(
          step,
          'upstream_unavailable',
          operation === 'finalizeWikiDeletion' ? 'identity' : 'tenant_deletion_request',
          { step: 'tenant_deletion_request' },
        );
      }
    }
    // tenant_deletion_finalize
    if (!isRetentionWindowOpen(deletion.earliestFinalizeAt, now)) {
      return {
        status: 'pending',
        attempts: step.attempts,
        blockedBy: 'retention_window',
      };
    }
    const prerequisites: readonly string[] = [
      'discovery_withdrawal',
      'catalog_delete',
      'backup_generations',
      'tenant_deletion_request',
    ];
    for (const prerequisite of prerequisites) {
      const prerequisiteStep = deletion.steps.find((s) => s.step === prerequisite);
      if (!prerequisiteStep || prerequisiteStep.status !== 'done') {
        return {
          status: 'pending',
          attempts: step.attempts,
          blockedBy: 'step_pending',
        };
      }
    }
    const keyResult = await this.#keyGate.readMetadata({
      ctx,
      authority,
      operation,
    });
    if (!keyResult.ok) {
      const refusal = sanitizeRefusal(keyResult.refusal, 'upstream_unavailable');
      return {
        status: 'failed',
        attempts: step.attempts + 1,
        lastRefusal: refusal,
        log: {
          level: refusalSeverity(refusal),
          event: 'publication.sweep_step_failed',
          refusal,
          field: operation === 'finalizeWikiDeletion' ? 'identity' : 'key',
          detail: { step: 'tenant_deletion_finalize' },
        },
      };
    }
    if (this.#timeout.expired(operation)) {
      return this.#failure(
        step,
        'upstream_unavailable',
        operation === 'finalizeWikiDeletion' ? 'identity' : 'tenant_deletion_finalize',
        { step: 'tenant_deletion_finalize' },
      );
    }
    try {
      const result = await this.#identity.finalizeTenantDeletion({
        ctx,
        authority,
        tenantId: record.tenantId,
      });
      if (!result.ok) {
        const refusal = sanitizeRefusal(result.refusal, 'upstream_unavailable');
        return this.#failure(
          step,
          refusal,
          operation === 'finalizeWikiDeletion' ? 'identity' : 'tenant_deletion_finalize',
          { step: 'tenant_deletion_finalize' },
        );
      }
      return {
        status: 'done',
        attempts: step.attempts + 1,
        patch: { keyState: keyResult.value.state },
      };
    } catch {
      return this.#failure(
        step,
        'upstream_unavailable',
        operation === 'finalizeWikiDeletion' ? 'identity' : 'tenant_deletion_finalize',
        { step: 'tenant_deletion_finalize' },
      );
    }
  }

  #failure(
    step: DeletionSweepStep,
    refusal: PublicationRefusalName,
    field: string,
    detail: Readonly<Record<string, unknown>>,
  ): SweepStepExecution {
    return {
      status: 'failed',
      attempts: step.attempts + 1,
      lastRefusal: refusal,
      log: {
        level: refusalSeverity(refusal),
        event: 'publication.sweep_step_failed',
        refusal,
        field,
        detail,
      },
    };
  }
}
