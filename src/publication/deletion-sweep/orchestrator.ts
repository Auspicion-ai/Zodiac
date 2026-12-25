import type {
  BackupRepositoryPort,
  CatalogPort,
  DeletionCompletionBlocker,
  DeletionStepName,
  DeletionSweepStatus,
  DeletionSweepStep,
  IdentityPort,
  KeyCustodyPort,
  OperationContext,
  Outcome,
  PublicationRecord,
  PublicationRefusalName,
  ResolvedAuthority,
} from '../ports/publication-port.ts';
import type { PublicationStoreAdapter } from '../ports/publication-store-adapter.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { PublicationClock, PublicationIdSource } from '../bounds/clock.ts';
import { addDaysIso, nowIso } from '../bounds/clock.ts';
import type { RedactedLogger } from '../logging/redacted-events.ts';
import type { AuthorityGate } from '../authority/authority-gate.ts';
import type { PublicationFaultInjector } from '../bounds/faults.ts';
import { okOutcome, refuseOutcome, sanitizeRefusal } from '../errors/refusal-mapping.ts';
import { defaultPublicationRecord } from '../one-way-publication/record.ts';
import { withdrawPendingRecord } from '../discovery/advertisement-registry.ts';
import {
  allSweepStepsDone,
  computeCompletionBlockers,
  isRetentionWindowOpen,
  recomputeStatusBlockers,
} from './retention.ts';
import { SweepStepRunner } from './steps.ts';
import { prepareTombstonePropagation } from '../tombstone/tombstone-propagation.ts';
import type { SolomonClient } from '../discovery/solomon-client.ts';
import type { TimeoutSeam } from '../bounds/timeout.ts';
import type { PerWikiFence } from '../bounds/fence.ts';

export interface DeletionSweepOrchestratorDeps {
  readonly store: PublicationStoreAdapter;
  readonly catalog: CatalogPort;
  readonly backup: BackupRepositoryPort;
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly solomonClient: SolomonClient;
  readonly faults: PublicationFaultInjector;
  readonly timeout: TimeoutSeam;
  readonly limits: LimitsAdapter;
  readonly clock: PublicationClock;
  readonly ids: PublicationIdSource;
  readonly logger: RedactedLogger;
  readonly authorityGate: AuthorityGate;
  readonly fence: PerWikiFence;
}

const STEP_ORDER: readonly DeletionStepName[] = [
  'discovery_withdrawal',
  'interlink_resolution_fence',
  'catalog_delete',
  'backup_generations',
  'tenant_deletion_request',
  'tenant_deletion_finalize',
];

export class DeletionSweepOrchestrator {
  readonly #deps: DeletionSweepOrchestratorDeps;
  readonly #runner: SweepStepRunner;

  constructor(deps: DeletionSweepOrchestratorDeps) {
    this.#deps = deps;
    this.#runner = new SweepStepRunner({
      store: deps.store,
      catalog: deps.catalog,
      backup: deps.backup,
      identity: deps.identity,
      keyCustody: deps.keyCustody,
      solomonClient: deps.solomonClient,
      faults: deps.faults,
      timeout: deps.timeout,
    });
  }

  async #authorize(input: {
    readonly operation: string;
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly action: 'wiki.delete' | 'wiki.read';
    readonly now: string;
  }): Promise<Outcome<void>> {
    const result = await this.#deps.authorityGate.requireAction({
      ctx: input.ctx,
      authority: input.authority,
      wikiId: input.wikiId,
      action: input.action,
      operation: input.operation,
      now: input.now,
    });
    if (!result.ok) {
      this.#deps.logger.refusal({
        ctx: input.ctx,
        operation: input.operation,
        event: 'publication.deletion_refused',
        refusal: result.refusal,
        ...(result.field !== undefined ? { field: result.field } : {}),
        subject: result.subject ?? input.wikiId,
      });
      return refuseOutcome(result.refusal, {
        ...(result.field !== undefined ? { field: result.field } : {}),
        subject: result.subject ?? input.wikiId,
      });
    }
    return okOutcome(undefined);
  }

  #refuse(input: {
    readonly operation: string;
    readonly ctx: OperationContext;
    readonly refusal: PublicationRefusalName;
    readonly field?: string;
    readonly subject?: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  }): Outcome<never> {
    return this.#deps.logger.refusal({
      ctx: input.ctx,
      operation: input.operation,
      event: 'publication.deletion_refused',
      refusal: input.refusal,
      ...(input.field !== undefined ? { field: input.field } : {}),
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
    });
  }

  async #loadRecord(wikiId: string): Promise<PublicationRecord | null> {
    return await this.#deps.store.load(wikiId);
  }

  async request(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
  }): Promise<Outcome<DeletionSweepStatus>> {
    const operation = 'requestWikiDeletion';
    const now = nowIso(this.#deps.clock);
    const auth = await this.#authorize({
      operation,
      ctx: input.ctx,
      authority: input.authority,
      wikiId: input.wikiId,
      action: 'wiki.delete',
      now,
    });
    if (!auth.ok) return auth;
    const run = async (): Promise<Outcome<DeletionSweepStatus>> => {
      let existing: PublicationRecord | null;
      try {
        existing = await this.#loadRecord(input.wikiId);
      } catch {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'internal_error',
          field: 'store',
          subject: input.wikiId,
        });
      }
      if (existing !== null && existing.tenantId !== input.authority.tenantId) {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'wiki_not_found',
          field: 'wikiId',
          subject: input.wikiId,
        });
      }
      if (existing?.deletion) {
        return okOutcome(existing.deletion);
      }
      const record =
        existing ??
        defaultPublicationRecord({
          wikiId: input.wikiId,
          tenantId: input.authority.tenantId,
          encryptionLevel: input.authority.encryptionLevel,
          now,
        });
      const retentionWindowDays = this.#deps.limits.retentionWindowDays();
      const earliestFinalizeAt = addDaysIso(now, retentionWindowDays);
      const sweepId = this.#deps.ids.next('sweep');
      const tombstoneId = this.#deps.ids.next('tombstone');
      let existingDiscovery;
      try {
        existingDiscovery = await this.#deps.store.loadDiscovery(input.wikiId);
      } catch {
        existingDiscovery = null;
      }
      const wasPublished =
        record.state === 'published' ||
        existingDiscovery?.state === 'advertised' ||
        existingDiscovery?.state === 'withdraw_pending';
      const discoveryWithdrawn = !wasPublished;
      const steps: DeletionSweepStep[] = [
        wasPublished
          ? {
              step: 'discovery_withdrawal',
              status: 'pending',
              attempts: 0,
              updatedAt: now,
            }
          : {
              step: 'discovery_withdrawal',
              status: 'done',
              attempts: 0,
              updatedAt: now,
            },
        {
          step: 'interlink_resolution_fence',
          status: 'pending',
          attempts: 0,
          blockedBy: 'tombstone_propagation',
          updatedAt: now,
        },
        {
          step: 'catalog_delete',
          status: 'pending',
          attempts: 0,
          updatedAt: now,
        },
        {
          step: 'backup_generations',
          status: 'pending',
          attempts: 0,
          blockedBy: 'retention_window',
          updatedAt: now,
        },
        {
          step: 'tenant_deletion_request',
          status: 'pending',
          attempts: 0,
          updatedAt: now,
        },
        {
          step: 'tenant_deletion_finalize',
          status: 'pending',
          attempts: 0,
          blockedBy: 'retention_window',
          updatedAt: now,
        },
      ];
      const completionBlockedBy = computeCompletionBlockers(
        {
          earliestFinalizeAt,
          tombstonePropagation: 'pending',
          steps,
        },
        now,
      );
      let saved: PublicationRecord;
      try {
        const begun = await this.#deps.store.beginDeletion({
          wikiId: input.wikiId,
          tenantId: record.tenantId,
          expectedRevision: record.revision,
          encryptionLevel: input.authority.encryptionLevel,
          sweepId,
          tombstoneId,
          requestedAt: now,
          retentionWindowDays,
          earliestFinalizeAt,
          steps,
          closure: {
            state: 'closed',
            tombstoned: true,
            reason: 'deletion',
            publicationRevision: record.revision + 1,
            closedAt: now,
            tombstoneId,
          },
          discoveryWithdrawn,
          completionBlockedBy,
        });
        if (!begun.ok) {
          return this.#refuse({
            operation,
            ctx: input.ctx,
            refusal: begun.refusal,
            ...(begun.field !== undefined ? { field: begun.field } : {}),
            subject: begun.subject ?? input.wikiId,
          });
        }
        saved = begun.value;
      } catch {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'internal_error',
          field: 'store',
          subject: input.wikiId,
        });
      }
      if (wasPublished) {
        try {
          const discoveryRecord = withdrawPendingRecord({
            wikiId: input.wikiId,
            tenantId: saved.tenantId,
            publicationRevision: saved.revision,
            advertiseVectors: existingDiscovery?.advertiseVectors ?? false,
          });
          const savedDiscovery = await this.#deps.store.saveDiscovery({
            record: discoveryRecord,
            expectedPublicationRevision: saved.revision,
            requireNoDeletion: false,
          });
          if (!savedDiscovery.ok) {
            this.#deps.logger.emit({
              level: 'error',
              subsystem: 'publication',
              event: 'publication.state_refused',
              operation,
              refusal: sanitizeRefusal(savedDiscovery.refusal, 'internal_error'),
              requestId: input.ctx.requestId,
              correlationId: input.ctx.correlationId,
              subject: input.wikiId,
              field: 'discovery',
              detail: {},
            });
          }
        } catch {
          this.#deps.logger.emit({
            level: 'error',
            subsystem: 'publication',
            event: 'publication.state_refused',
            operation,
            refusal: 'internal_error',
            requestId: input.ctx.requestId,
            correlationId: input.ctx.correlationId,
            subject: input.wikiId,
            field: 'discovery',
            detail: {},
          });
        }
      }
      this.#deps.logger.audit({
        ctx: input.ctx,
        operation,
        event: 'publication.deletion_requested',
        subject: input.wikiId,
      });
      return okOutcome(saved.deletion as DeletionSweepStatus);
    };
    try {
      return await this.#deps.fence.run(input.wikiId, run);
    } catch {
      return this.#refuse({
        operation,
        ctx: input.ctx,
        refusal: 'internal_error',
        field: 'store',
        subject: input.wikiId,
      });
    }
  }

  async #executeSteps(input: {
    readonly operation: 'runDeletionSweep' | 'finalizeWikiDeletion';
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly initial: PublicationRecord;
    readonly now: string;
  }): Promise<Outcome<PublicationRecord>> {
    let current = input.initial;
    for (const stepName of STEP_ORDER) {
      const deletion = current.deletion;
      if (!deletion) break;
      const step = deletion.steps.find((s) => s.step === stepName);
      if (!step || step.status === 'done') continue;
      if (this.#deps.faults.isActive('fault.publication.delete_sweep')) {
        const nextStep: DeletionSweepStep = {
          step: step.step,
          status: 'failed',
          attempts: step.attempts + 1,
          lastRefusal: 'internal_error',
          updatedAt: input.now,
        };
        const steps = deletion.steps.map((s) => (s.step === step.step ? nextStep : s));
        const completionBlockedBy = computeCompletionBlockers(
          {
            earliestFinalizeAt: deletion.earliestFinalizeAt,
            tombstonePropagation: deletion.tombstonePropagation,
            steps,
          },
          input.now,
        );
        const saved = await this.#deps.store.saveSweepStep({
          wikiId: input.wikiId,
          expectedRevision: current.revision,
          expectedStepAttempts: step.attempts,
          step: step.step,
          status: 'failed',
          attempts: nextStep.attempts,
          lastRefusal: 'internal_error',
          updatedAt: input.now,
          statusPatch: {
            state: deletion.state === 'requested' ? 'in_progress' : deletion.state,
            completionBlockedBy,
          },
        });
        if (!saved.ok) {
          return this.#refuse({
            operation: input.operation,
            ctx: input.ctx,
            refusal: saved.refusal,
            ...(saved.field !== undefined ? { field: saved.field } : {}),
            subject: input.wikiId,
          });
        }
        this.#deps.logger.refusal({
          ctx: input.ctx,
          operation: input.operation,
          event: 'publication.sweep_step_failed',
          refusal: 'internal_error',
          field: 'sweep',
          subject: input.wikiId,
          detail: { step: 'sweep' },
          level: 'error',
        });
        const reloaded = await this.#loadRecord(input.wikiId);
        if (!reloaded) {
          return this.#refuse({
            operation: input.operation,
            ctx: input.ctx,
            refusal: 'internal_error',
            field: 'store',
            subject: input.wikiId,
          });
        }
        return okOutcome(reloaded);
      }
      const execution = await this.#runner.execute({
        ctx: input.ctx,
        authority: input.authority,
        record: current,
        step,
        now: input.now,
        operation: input.operation,
      });
      const desiredStep: DeletionSweepStep = {
        step: step.step,
        status: execution.status,
        attempts: execution.attempts,
        ...(execution.lastRefusal !== undefined
          ? { lastRefusal: execution.lastRefusal }
          : {}),
        ...(execution.blockedBy !== undefined ? { blockedBy: execution.blockedBy } : {}),
        updatedAt: input.now,
      };
      const changed =
        desiredStep.status !== step.status ||
        desiredStep.attempts !== step.attempts ||
        desiredStep.lastRefusal !== step.lastRefusal ||
        desiredStep.blockedBy !== step.blockedBy;
      if (!changed) continue;
      const steps = deletion.steps.map((s) =>
        s.step === step.step ? desiredStep : s,
      );
      const done = allSweepStepsDone(steps);
      const completionBlockedBy = computeCompletionBlockers(
        {
          earliestFinalizeAt: deletion.earliestFinalizeAt,
          tombstonePropagation: deletion.tombstonePropagation,
          steps,
        },
        input.now,
      );
      const nextState = done ? 'complete' : 'in_progress';
      const statusPatch: {
        state: 'in_progress' | 'complete';
        completedAt?: string;
        completionBlockedBy: readonly DeletionCompletionBlocker[];
      } = {
        state: nextState,
        completionBlockedBy,
        ...(done ? { completedAt: deletion.completedAt ?? input.now } : {}),
      };
      const saved = await this.#deps.store.saveSweepStep({
        wikiId: input.wikiId,
        expectedRevision: current.revision,
        expectedStepAttempts: step.attempts,
        step: step.step,
        status: desiredStep.status,
        attempts: desiredStep.attempts,
        ...(desiredStep.lastRefusal !== undefined
          ? { lastRefusal: desiredStep.lastRefusal }
          : {}),
        ...(desiredStep.blockedBy !== undefined
          ? { blockedBy: desiredStep.blockedBy }
          : {}),
        updatedAt: input.now,
        ...(execution.patch !== undefined ? { patch: execution.patch } : {}),
        statusPatch,
      });
      if (!saved.ok) {
        return this.#refuse({
          operation: input.operation,
          ctx: input.ctx,
          refusal: saved.refusal,
          ...(saved.field !== undefined ? { field: saved.field } : {}),
          subject: input.wikiId,
        });
      }
      if (execution.log) {
        this.#deps.logger.refusal({
          ctx: input.ctx,
          operation: input.operation,
          event: execution.log.event,
          refusal: execution.log.refusal,
          field: execution.log.field,
          subject: input.wikiId,
          ...(execution.log.detail !== undefined ? { detail: execution.log.detail } : {}),
          level: execution.log.level,
        });
      }
      if (execution.infoEvents) {
        for (const event of execution.infoEvents) {
          this.#deps.logger.audit({
            ctx: input.ctx,
            operation: input.operation,
            event,
            subject: input.wikiId,
          });
        }
      }
      const reloaded = await this.#loadRecord(input.wikiId);
      if (!reloaded) {
        return this.#refuse({
          operation: input.operation,
          ctx: input.ctx,
          refusal: 'internal_error',
          field: 'store',
          subject: input.wikiId,
        });
      }
      current = reloaded;
    }
    return okOutcome(current);
  }

  async run(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
  }): Promise<Outcome<DeletionSweepStatus>> {
    const operation = 'runDeletionSweep';
    const now = nowIso(this.#deps.clock);
    const auth = await this.#authorize({
      operation,
      ctx: input.ctx,
      authority: input.authority,
      wikiId: input.wikiId,
      action: 'wiki.delete',
      now,
    });
    if (!auth.ok) return auth;
    const run = async (): Promise<Outcome<DeletionSweepStatus>> => {
      let record: PublicationRecord | null;
      try {
        record = await this.#loadRecord(input.wikiId);
      } catch {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'internal_error',
          field: 'store',
          subject: input.wikiId,
        });
      }
      if (record !== null && record.tenantId !== input.authority.tenantId) {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'wiki_not_found',
          field: 'wikiId',
          subject: input.wikiId,
        });
      }
      if (!record || record.deletion === null) {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'validation_error',
          field: 'state',
          subject: input.wikiId,
        });
      }
      const initialStatus = record.deletion;
      if (initialStatus.state === 'complete') {
        return okOutcome(recomputeStatusBlockers(initialStatus, now));
      }
      const executed = await this.#executeSteps({
        operation,
        ctx: input.ctx,
        authority: input.authority,
        wikiId: input.wikiId,
        initial: record,
        now,
      });
      if (!executed.ok) return executed;
      const finalRecord = executed.value;
      if (!finalRecord.deletion) {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'internal_error',
          field: 'state',
          subject: input.wikiId,
        });
      }
      const status = recomputeStatusBlockers(finalRecord.deletion, now);
      if (status.state === 'complete') {
        this.#deps.logger.audit({
          ctx: input.ctx,
          operation,
          event: 'publication.sweep_completed',
          subject: input.wikiId,
        });
      }
      return okOutcome(status);
    };
    try {
      return await this.#deps.fence.run(input.wikiId, run);
    } catch {
      return this.#refuse({
        operation,
        ctx: input.ctx,
        refusal: 'internal_error',
        field: 'store',
        subject: input.wikiId,
      });
    }
  }

  async finalize(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
  }): Promise<Outcome<DeletionSweepStatus>> {
    const operation = 'finalizeWikiDeletion';
    const now = nowIso(this.#deps.clock);
    const auth = await this.#authorize({
      operation,
      ctx: input.ctx,
      authority: input.authority,
      wikiId: input.wikiId,
      action: 'wiki.delete',
      now,
    });
    if (!auth.ok) return auth;
    const run = async (): Promise<Outcome<DeletionSweepStatus>> => {
      let record: PublicationRecord | null;
      try {
        record = await this.#loadRecord(input.wikiId);
      } catch {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'internal_error',
          field: 'store',
          subject: input.wikiId,
        });
      }
      if (record !== null && record.tenantId !== input.authority.tenantId) {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'wiki_not_found',
          field: 'wikiId',
          subject: input.wikiId,
        });
      }
      if (!record || record.deletion === null) {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'validation_error',
          field: 'state',
          subject: input.wikiId,
        });
      }
      if (!isRetentionWindowOpen(record.deletion.earliestFinalizeAt, now)) {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'forbidden',
          subject: 'deletion.retention_window',
        });
      }
      const executed = await this.#executeSteps({
        operation,
        ctx: input.ctx,
        authority: input.authority,
        wikiId: input.wikiId,
        initial: record,
        now,
      });
      if (!executed.ok) return executed;
      const finalRecord = executed.value;
      if (!finalRecord.deletion) {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'internal_error',
          field: 'state',
          subject: input.wikiId,
        });
      }
      const status = recomputeStatusBlockers(finalRecord.deletion, now);
      const backupDone = status.steps.find((s) => s.step === 'backup_generations')?.status === 'done';
      const tenantDone = status.steps.find((s) => s.step === 'tenant_deletion_finalize')?.status === 'done';
      if (backupDone && tenantDone) {
        this.#deps.logger.audit({
          ctx: input.ctx,
          operation,
          event: 'publication.deletion_finalized',
          subject: input.wikiId,
        });
      }
      if (status.state === 'complete') {
        this.#deps.logger.audit({
          ctx: input.ctx,
          operation,
          event: 'publication.sweep_completed',
          subject: input.wikiId,
        });
      }
      return okOutcome(status);
    };
    try {
      return await this.#deps.fence.run(input.wikiId, run);
    } catch {
      return this.#refuse({
        operation,
        ctx: input.ctx,
        refusal: 'internal_error',
        field: 'store',
        subject: input.wikiId,
      });
    }
  }

  async status(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
  }): Promise<Outcome<DeletionSweepStatus>> {
    const operation = 'getDeletionSweepStatus';
    const now = nowIso(this.#deps.clock);
    const auth = await this.#authorize({
      operation,
      ctx: input.ctx,
      authority: input.authority,
      wikiId: input.wikiId,
      action: 'wiki.read',
      now,
    });
    if (!auth.ok) return auth;
    const run = async (): Promise<Outcome<DeletionSweepStatus>> => {
      try {
        const record = await this.#loadRecord(input.wikiId);
        if (record !== null && record.tenantId !== input.authority.tenantId) {
          return this.#refuse({
            operation,
            ctx: input.ctx,
            refusal: 'wiki_not_found',
            field: 'wikiId',
            subject: input.wikiId,
          });
        }
        if (!record || record.deletion === null) {
          return this.#refuse({
            operation,
            ctx: input.ctx,
            refusal: 'validation_error',
            field: 'state',
            subject: input.wikiId,
          });
        }
        return okOutcome(recomputeStatusBlockers(record.deletion, now));
      } catch {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'internal_error',
          field: 'store',
          subject: input.wikiId,
        });
      }
    };
    try {
      return await this.#deps.fence.run(input.wikiId, run);
    } catch {
      return this.#refuse({
        operation,
        ctx: input.ctx,
        refusal: 'internal_error',
        field: 'store',
        subject: input.wikiId,
      });
    }
  }

  async recordTombstonePropagation(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly propagation: 'propagated' | 'recorded_lazy';
    readonly auditRef?: string;
  }): Promise<Outcome<DeletionSweepStatus>> {
    const operation = 'recordTombstonePropagation';
    const now = nowIso(this.#deps.clock);
    const auth = await this.#authorize({
      operation,
      ctx: input.ctx,
      authority: input.authority,
      wikiId: input.wikiId,
      action: 'wiki.delete',
      now,
    });
    if (!auth.ok) return auth;
    const run = async (): Promise<Outcome<DeletionSweepStatus>> => {
      let record: PublicationRecord | null;
      try {
        record = await this.#loadRecord(input.wikiId);
      } catch {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'internal_error',
          field: 'store',
          subject: input.wikiId,
        });
      }
      if (record !== null && record.tenantId !== input.authority.tenantId) {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'wiki_not_found',
          field: 'wikiId',
          subject: input.wikiId,
        });
      }
      if (!record || record.deletion === null) {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: 'validation_error',
          field: 'state',
          subject: input.wikiId,
        });
      }
      const prepared = prepareTombstonePropagation({
        status: record.deletion,
        propagation: input.propagation,
        ...(input.auditRef !== undefined ? { auditRef: input.auditRef } : {}),
        now,
      });
      const saved = await this.#deps.store.saveSweepStep({
        wikiId: input.wikiId,
        expectedRevision: record.revision,
        expectedStepAttempts: prepared.expectedAttempts,
        step: 'interlink_resolution_fence',
        status: 'done',
        attempts: prepared.attempts,
        updatedAt: now,
        patch: {
          tombstonePropagation: input.propagation,
          ...(input.propagation === 'recorded_lazy' && input.auditRef !== undefined
            ? { tombstoneAuditRef: input.auditRef }
            : {}),
        },
        statusPatch: {
          state: prepared.status.state,
          ...(prepared.status.completedAt !== undefined
            ? { completedAt: prepared.status.completedAt }
            : {}),
          completionBlockedBy: prepared.status.completionBlockedBy,
          tombstonePropagation: input.propagation,
          ...(input.propagation === 'recorded_lazy' && input.auditRef !== undefined
            ? { tombstoneAuditRef: input.auditRef }
            : {}),
        },
      });
      if (!saved.ok) {
        return this.#refuse({
          operation,
          ctx: input.ctx,
          refusal: saved.refusal,
          ...(saved.field !== undefined ? { field: saved.field } : {}),
          subject: input.wikiId,
        });
      }
      this.#deps.logger.audit({
        ctx: input.ctx,
        operation,
        event: 'publication.tombstone_propagated',
        subject: input.wikiId,
        detail: {
          propagation: input.propagation,
          ...(input.auditRef !== undefined ? { reason: 'lazy_audit' } : {}),
        },
      });
      if (prepared.becameComplete) {
        this.#deps.logger.audit({
          ctx: input.ctx,
          operation,
          event: 'publication.sweep_completed',
          subject: input.wikiId,
        });
      }
      return okOutcome(saved.value);
    };
    try {
      return await this.#deps.fence.run(input.wikiId, run);
    } catch {
      return this.#refuse({
        operation,
        ctx: input.ctx,
        refusal: 'internal_error',
        field: 'store',
        subject: input.wikiId,
      });
    }
  }
}
