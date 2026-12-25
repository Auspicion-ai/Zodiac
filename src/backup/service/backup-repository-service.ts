import { randomUUID } from 'node:crypto';
import type {
  BackupRefusalName,
  BackupRepositoryPort,
  GetRestoreStatusInput,
  ListSnapshotsInput,
  Outcome,
  PruneResult,
  PruneSnapshotsInput,
  ReconcileRestoreInput,
  ReconcileRestoreInput as ReconcileInput,
  RestoreReconciliation,
  RestoreResult,
  RestoreStatus,
  RestoreStoreInput,
  SnapshotPage,
  SnapshotVerification,
  SnapshotWriteOutcome,
  VerifySnapshotInput,
  WriteSnapshotInput,
  BackupOperationName,
} from '../ports/backup-repository-port.ts';
import type { BackupDependencies, ResolvedBackupDependencies } from './deps.ts';
import type { ValidationErrorInfo } from './validation.ts';
import type { OperationResult } from '../errors/refusal-mapping.ts';
import type { RestoreRecord } from '../restore/quarantine-store.ts';
import {
  deferredResult,
  refusalFromOutcome,
  refusalResult,
  successResult,
} from '../errors/refusal-mapping.ts';
import { createOperationDeadline, deadlineAbortReason } from '../bounds/timeout.ts';
import { validateRestoreRecordQuarantine } from '../restore/quarantine-store.ts';
import {
  readCanonicalBounds,
} from '../bounds/limits-adapter.ts';
import { DefaultKeyCapabilityGate } from '../keys/key-capability-seam.ts';
import {
  IdentityAuthorityGate,
} from '../authority/authority-gate.ts';
import { IdentityAclCheck } from '../authority/acl-check.ts';
import {
  buildLogRecord,
  RedactedEventLogger,
  safeCtxIds,
} from '../logging/redacted-events.ts';
import { SnapshotWriter } from '../snapshots/snapshot-writer.ts';
import { SnapshotVerifier } from '../snapshots/snapshot-verifier.ts';
import { SnapshotLister } from '../snapshots/snapshot-lister.ts';
import { SnapshotPruner } from '../snapshots/snapshot-pruner.ts';
import { GenerationSweep } from '../retention/generation-sweep.ts';
import { StoreRestoreCoordinator } from '../restore/store-restore.ts';
import { RestoreReconciler } from '../restore/reconcile.ts';
import {
  cloneDirective,
  cloneRestoreAuthorization,
  cloneRestoreResult,
} from '../restore/quarantine-store.ts';
import {
  validateListInput,
  validatePruneInput,
  validateRestoreIdInput,
  validateRestoreInput,
  validateVerifyInput,
  validateWriteInput,
} from './validation.ts';

function sanitizeErrorClass(error: unknown): string {
  if (error instanceof Error) {
    const name = error.name;
    if (typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) return name;
    return 'Error';
  }
  return 'NonError';
}

function resolveDependencies(deps: BackupDependencies): ResolvedBackupDependencies {
  const bounds = readCanonicalBounds(deps.retentionWindowDays);
  const resolvedLogger = deps.logger;
  if (
    typeof deps.cursorSigningKey !== 'string' ||
    Buffer.byteLength(deps.cursorSigningKey, 'utf8') < 32
  ) {
    throw new Error(
      'backup requires an explicit cursorSigningKey of at least 32 UTF-8 bytes; no fallback key is allowed',
    );
  }
  const instanceId = deps.holderInstanceId ?? randomUUID();
  let holderCounter = 0;
  const holderIdSource = {
    next: (): string => {
      holderCounter += 1;
      return `holder:${instanceId}:${String(holderCounter)}`;
    },
  };
  return {
    identity: deps.identity,
    keyCustody: deps.keyCustody,
    exportPort: deps.exportPort,
    keyCapabilityGate:
      deps.keyCapabilityGate ?? new DefaultKeyCapabilityGate(deps.keyCustody, { clock: deps.clock }),
    authorityGate:
      deps.authorityGate ?? new IdentityAuthorityGate(deps.identity, deps.clock),
    aclCheck: deps.aclCheck ?? new IdentityAclCheck(deps.identity),
    repositoryBinding: deps.repositoryBinding,
    repositoryFactory: deps.repositoryFactory,
    leaseStore: deps.leaseStore,
    fence: deps.fence,
    quarantineStore: deps.quarantineStore,
    quarantine: deps.quarantine,
    clock: deps.clock,
    ids: deps.ids,
    faults: deps.faults,
    logger: resolvedLogger,
    bounds,
    leaseTtlSeconds:
      deps.leaseTtlSeconds !== undefined ? deps.leaseTtlSeconds : bounds.requestTimeoutSeconds,
    requestTimeoutMs:
      deps.requestTimeoutMs !== undefined ? deps.requestTimeoutMs : bounds.requestTimeoutMs,
    cursorSigningKey: deps.cursorSigningKey,
    holderIdSource,
  };
}

export class BackupRepositoryService implements BackupRepositoryPort {
  readonly #deps: ResolvedBackupDependencies;
  readonly #logger: RedactedEventLogger;
  readonly #writer: SnapshotWriter;
  readonly #verifier: SnapshotVerifier;
  readonly #lister: SnapshotLister;
  readonly #pruner: SnapshotPruner;
  readonly #sweep: GenerationSweep;
  readonly #restore: StoreRestoreCoordinator;
  readonly #reconciler: RestoreReconciler;

  constructor(deps: BackupDependencies) {
    this.#deps = resolveDependencies(deps);
    this.#logger = new RedactedEventLogger(this.#deps.logger);
    this.#writer = new SnapshotWriter(this.#deps);
    this.#verifier = new SnapshotVerifier(this.#deps);
    this.#lister = new SnapshotLister(this.#deps);
    this.#pruner = new SnapshotPruner(this.#deps);
    this.#sweep = new GenerationSweep(this.#deps);
    this.#restore = new StoreRestoreCoordinator(this.#deps);
    this.#reconciler = new RestoreReconciler(this.#deps);
  }

  #validationResult<T>(
    operation: BackupOperationName,
    error: ValidationErrorInfo,
  ): OperationResult<T> {
    return refusalResult<T>(operation, error.refusal, {
      ...(error.field !== undefined ? { field: error.field } : {}),
      ...(error.subject !== undefined ? { subject: error.subject } : {}),
      ...(error.detail !== undefined ? { detail: error.detail } : {}),
    });
  }

  async #run<T>(
    operation: BackupOperationName,
    rawInput: unknown,
    handler: () => Promise<OperationResult<T>>,
  ): Promise<Outcome<T>> {
    const ids = safeCtxIds(
      rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)['ctx']
        : undefined,
      this.#deps.bounds.correlationIdBytesMax,
    );
    let result: OperationResult<T>;
    try {
      result = await handler();
    } catch (error) {
      result = refusalResult<T>(operation, 'internal_error', {
        detail: { errorClass: sanitizeErrorClass(error) },
      });
    }
    const outcomeRefusal = result.outcome.ok ? undefined : result.outcome.refusal;
    const outcomeField = result.outcome.ok ? undefined : result.outcome.field;
    const outcomeSubject = result.outcome.ok ? undefined : result.outcome.subject;
    const record = buildLogRecord({
      level: result.level,
      event: result.event,
      operation: result.operation,
      refusal: result.refusal ?? outcomeRefusal,
      ctx: undefined,
      requestId: ids.requestId,
      correlationId: ids.correlationId,
      ...(result.field !== undefined || outcomeField !== undefined
        ? { field: result.field ?? outcomeField }
        : {}),
      ...(result.subject !== undefined || outcomeSubject !== undefined
        ? { subject: result.subject ?? outcomeSubject }
        : {}),
      detail: result.detail,
    });
    this.#logger.emit(record);
    return result.outcome;
  }

  #safeValidate<T>(
    operation: BackupOperationName,
    validate: () => { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ValidationErrorInfo },
  ): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly result: OperationResult<never> } {
    try {
      const checked = validate();
      if (!checked.ok) return { ok: false, result: this.#validationResult(operation, checked.error) };
      return { ok: true, value: checked.value };
    } catch {
      return {
        ok: false,
        result: this.#validationResult(operation, {
          refusal: 'validation_error',
          field: 'input',
        }),
      };
    }
  }

  async writeSnapshot(input: WriteSnapshotInput): Promise<Outcome<SnapshotWriteOutcome>> {
    return this.#run('writeSnapshot', input, async () => {
      const validated = this.#safeValidate('writeSnapshot', () =>
        validateWriteInput(input, this.#deps.bounds),
      );
      if (!validated.ok) return validated.result;
      const v = validated.value;
      const deadline = createOperationDeadline(this.#deps.requestTimeoutMs, v.signal);
      const writeTimeout = (): OperationResult<SnapshotWriteOutcome> => {
        const detail = {
          wikiId: v.wikiId,
          tenantId: v.authority.tenantId,
          reason: deadlineAbortReason(deadline),
        };
        return v.posture === 'additive'
          ? deferredResult('writeSnapshot', undefined, detail)
          : refusalResult('writeSnapshot', 'upstream_unavailable', { detail });
      };
      if (deadline.signal.aborted) return writeTimeout();
      const authorizedRace = await deadline.race(
        this.#deps.authorityGate.authorizeWiki(
          v.ctx,
          v.authority,
          v.wikiId,
          'key.repository',
        ),
      );
      if (authorizedRace.status === 'timeout') return writeTimeout();
      if (authorizedRace.status === 'error') throw authorizedRace.error;
      const authorized = authorizedRace.value;
      if (!authorized.ok) return refusalFromOutcome('writeSnapshot', authorized, {});
      const quarantinedRace = await deadline.race(
        this.#deps.quarantine.isQuarantined(v.wikiId, v.authority.tenantId),
      );
      if (quarantinedRace.status === 'timeout') return writeTimeout();
      if (quarantinedRace.status === 'error') throw quarantinedRace.error;
      const quarantined = quarantinedRace.value;
      if (!quarantined.ok) return refusalFromOutcome('writeSnapshot', quarantined, {});
      if (quarantined.value) {
        return refusalResult('writeSnapshot', 'quarantined', {
          subject: 'restore.quarantine',
          detail: { wikiId: v.wikiId },
        });
      }
      const bindingRace = await deadline.race(
        this.#deps.repositoryBinding.resolve(
          v.ctx,
          v.authority,
          v.repositoryId,
          { signal: deadline.signal },
        ),
      );
      if (bindingRace.status === 'timeout') return writeTimeout();
      if (bindingRace.status === 'error') throw bindingRace.error;
      const binding = bindingRace.value;
      if (!binding.ok) return refusalFromOutcome('writeSnapshot', binding, {});
      return this.#writer.writeSnapshot({
        ctx: v.ctx,
        authority: v.authority,
        wikiId: v.wikiId,
        binding: binding.value,
        posture: v.posture,
        ...(v.expectedPreviousSnapshotId !== undefined
          ? { expectedPreviousSnapshotId: v.expectedPreviousSnapshotId }
          : {}),
        ...(v.secondFactor !== undefined ? { secondFactor: v.secondFactor } : {}),
        deadline,
      });
    });
  }

  async verifySnapshot(input: VerifySnapshotInput): Promise<Outcome<SnapshotVerification>> {
    return this.#run('verifySnapshot', input, async () => {
      const validated = this.#safeValidate('verifySnapshot', () =>
        validateVerifyInput(input, this.#deps.bounds),
      );
      if (!validated.ok) return validated.result;
      const v = validated.value;
      const deadline = createOperationDeadline(this.#deps.requestTimeoutMs, v.signal);
      if (deadline.signal.aborted) {
        return refusalResult('verifySnapshot', 'upstream_unavailable', {
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId, reason: deadlineAbortReason(deadline) },
        });
      }
      const authorizedRace = await deadline.race(
        this.#deps.authorityGate.authorizeWiki(
          v.ctx,
          v.authority,
          v.wikiId,
          'key.repository',
        ),
      );
      if (authorizedRace.status === 'timeout') {
        return refusalResult('verifySnapshot', 'upstream_unavailable', {
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId, reason: deadlineAbortReason(deadline) },
        });
      }
      if (authorizedRace.status === 'error') throw authorizedRace.error;
      const authorized = authorizedRace.value;
      if (!authorized.ok) return refusalFromOutcome('verifySnapshot', authorized, {});
      const bindingRace = await deadline.race(
        this.#deps.repositoryBinding.resolve(
          v.ctx,
          v.authority,
          v.repositoryId,
          { signal: deadline.signal },
        ),
      );
      if (bindingRace.status === 'timeout') {
        return refusalResult('verifySnapshot', 'upstream_unavailable', {
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId, reason: deadlineAbortReason(deadline) },
        });
      }
      if (bindingRace.status === 'error') throw bindingRace.error;
      const binding = bindingRace.value;
      if (!binding.ok) return refusalFromOutcome('verifySnapshot', binding, {});
      return this.#verifier.verifySnapshot({
        ctx: v.ctx,
        authority: v.authority,
        wikiId: v.wikiId,
        binding: binding.value,
        snapshotId: v.snapshotId,
        ...(v.expectedProvenance !== undefined
          ? { expectedProvenance: v.expectedProvenance }
          : {}),
        ...(v.secondFactor !== undefined ? { secondFactor: v.secondFactor } : {}),
        deadline,
      });
    });
  }

  async listSnapshots(input: ListSnapshotsInput): Promise<Outcome<SnapshotPage>> {
    return this.#run('listSnapshots', input, async () => {
      const validated = this.#safeValidate('listSnapshots', () =>
        validateListInput(input, this.#deps.bounds),
      );
      if (!validated.ok) return validated.result;
      const v = validated.value;
      const deadline = createOperationDeadline(this.#deps.requestTimeoutMs, v.signal);
      if (deadline.signal.aborted) {
        return refusalResult('listSnapshots', 'upstream_unavailable', {
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId, reason: deadlineAbortReason(deadline) },
        });
      }
      const authorizedRace = await deadline.race(
        this.#deps.authorityGate.authorizeWiki(
          v.ctx,
          v.authority,
          v.wikiId,
          'wiki.read',
        ),
      );
      if (authorizedRace.status === 'timeout') {
        return refusalResult('listSnapshots', 'upstream_unavailable', {
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId, reason: deadlineAbortReason(deadline) },
        });
      }
      if (authorizedRace.status === 'error') throw authorizedRace.error;
      const authorized = authorizedRace.value;
      if (!authorized.ok) return refusalFromOutcome('listSnapshots', authorized, {});
      const bindingRace = await deadline.race(
        this.#deps.repositoryBinding.resolve(
          v.ctx,
          v.authority,
          v.repositoryId,
          { signal: deadline.signal },
        ),
      );
      if (bindingRace.status === 'timeout') {
        return refusalResult('listSnapshots', 'upstream_unavailable', {
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId, reason: deadlineAbortReason(deadline) },
        });
      }
      if (bindingRace.status === 'error') throw bindingRace.error;
      const binding = bindingRace.value;
      if (!binding.ok) return refusalFromOutcome('listSnapshots', binding, {});
      return this.#lister.listSnapshots({
        ctx: v.ctx,
        authority: v.authority,
        wikiId: v.wikiId,
        binding: binding.value,
        ...(v.cursor !== undefined ? { cursor: v.cursor } : {}),
        limit: v.limit,
        deadline,
      });
    });
  }

  async pruneSnapshots(input: PruneSnapshotsInput): Promise<Outcome<PruneResult>> {
    return this.#run('pruneSnapshots', input, async () => {
      const validated = this.#safeValidate('pruneSnapshots', () =>
        validatePruneInput(input, this.#deps.bounds),
      );
      if (!validated.ok) return validated.result;
      const v = validated.value;
      const deadline = createOperationDeadline(this.#deps.requestTimeoutMs, v.signal);
      const pruneTimeout = (): OperationResult<PruneResult> =>
        refusalResult('pruneSnapshots', 'upstream_unavailable', {
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId, reason: deadlineAbortReason(deadline) },
        });
      if (deadline.signal.aborted) return pruneTimeout();
      const authorizedRace = await deadline.race(
        this.#deps.authorityGate.authorizeWiki(
          v.ctx,
          v.authority,
          v.wikiId,
          'key.repository',
        ),
      );
      if (authorizedRace.status === 'timeout') return pruneTimeout();
      if (authorizedRace.status === 'error') throw authorizedRace.error;
      const authorized = authorizedRace.value;
      if (!authorized.ok) return refusalFromOutcome('pruneSnapshots', authorized, {});
      const deletionRace = await deadline.race(
        this.#deps.authorityGate.authorizeWiki(
          v.ctx,
          v.authority,
          v.wikiId,
          'wiki.delete',
        ),
      );
      if (deletionRace.status === 'timeout') return pruneTimeout();
      if (deletionRace.status === 'error') throw deletionRace.error;
      const deletionAuthorized = deletionRace.value;
      if (!deletionAuthorized.ok) {
        return refusalFromOutcome('pruneSnapshots', deletionAuthorized, {});
      }
      if (v.mode === 'explicit_snapshots') {
        const bindingRace = await deadline.race(
          this.#deps.repositoryBinding.resolve(
            v.ctx,
            v.authority,
            v.repositoryId,
            { signal: deadline.signal },
          ),
        );
        if (bindingRace.status === 'timeout') return pruneTimeout();
        if (bindingRace.status === 'error') throw bindingRace.error;
        const binding = bindingRace.value;
        if (!binding.ok) return refusalFromOutcome('pruneSnapshots', binding, {});
        return this.#pruner.pruneExplicit({
          ctx: v.ctx,
          authority: v.authority,
          wikiId: v.wikiId,
          binding: binding.value,
          snapshotIds: v.snapshotIds ?? [],
          ...(v.expectedLatestSnapshotId !== undefined
            ? { expectedLatestSnapshotId: v.expectedLatestSnapshotId }
            : {}),
          ...(v.secondFactor !== undefined ? { secondFactor: v.secondFactor } : {}),
          deadline,
        });
      }
      return this.#sweep.sweepDeletedWikiGenerations({
        ctx: v.ctx,
        authority: v.authority,
        wikiId: v.wikiId,
        ...(v.repositoryId !== undefined ? { repositoryId: v.repositoryId } : {}),
        ...(v.secondFactor !== undefined ? { secondFactor: v.secondFactor } : {}),
        deadline,
      });
    });
  }

  async restoreStore(input: RestoreStoreInput): Promise<Outcome<RestoreResult>> {
    return this.#run('restoreStore', input, async () => {
      const validated = this.#safeValidate('restoreStore', () =>
        validateRestoreInput(input, this.#deps.bounds),
      );
      if (!validated.ok) return validated.result;
      const v = validated.value;
      const deadline = createOperationDeadline(this.#deps.requestTimeoutMs, v.signal);
      if (deadline.signal.aborted) {
        return refusalResult('restoreStore', 'upstream_unavailable', {
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId, reason: deadlineAbortReason(deadline) },
        });
      }
      const bindingRace = await deadline.race(
        this.#deps.repositoryBinding.resolve(
          v.ctx,
          v.authority,
          v.repositoryId,
          { signal: deadline.signal },
        ),
      );
      if (bindingRace.status === 'timeout') {
        return refusalResult('restoreStore', 'upstream_unavailable', {
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId, reason: deadlineAbortReason(deadline) },
        });
      }
      if (bindingRace.status === 'error') throw bindingRace.error;
      const binding = bindingRace.value;
      if (!binding.ok) return refusalFromOutcome('restoreStore', binding, {});
      return this.#restore.restoreStore({
        ctx: v.ctx,
        restoreId: v.restoreId,
        operatorSessionRef: v.operatorSessionRef,
        authority: v.authority,
        ...(v.keyAuthorities !== undefined ? { keyAuthorities: v.keyAuthorities } : {}),
        wikiId: v.wikiId,
        binding: binding.value,
        snapshotId: v.snapshotId,
        ...(v.secondFactor !== undefined ? { secondFactor: v.secondFactor } : {}),
        deadline,
      });
    });
  }

  async getRestoreStatus(input: GetRestoreStatusInput): Promise<Outcome<RestoreStatus>> {
    return this.#run('getRestoreStatus', input, async () => {
      const validated = this.#safeValidate('getRestoreStatus', () =>
        validateRestoreIdInput(input, this.#deps.bounds),
      );
      if (!validated.ok) return validated.result;
      const v = validated.value;
      const deadline = createOperationDeadline(this.#deps.requestTimeoutMs, v.signal);
      const statusTimeout = (): OperationResult<RestoreStatus> =>
        refusalResult('getRestoreStatus', 'upstream_unavailable', {
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId, reason: deadlineAbortReason(deadline) },
        });
      if (deadline.signal.aborted) return statusTimeout();
      const authorizedRace = await deadline.race(
        this.#deps.authorityGate.authorizeWiki(
          v.ctx,
          v.authority,
          v.wikiId,
          'wiki.read',
        ),
      );
      if (authorizedRace.status === 'timeout') return statusTimeout();
      if (authorizedRace.status === 'error') throw authorizedRace.error;
      const authorized = authorizedRace.value;
      if (!authorized.ok) return refusalFromOutcome('getRestoreStatus', authorized, {});
      const foundRace = await deadline.race(
        this.#deps.quarantineStore.get(
          v.restoreId,
          v.authority.tenantId,
          v.wikiId,
        ),
      );
      if (foundRace.status === 'timeout') return statusTimeout();
      if (foundRace.status === 'error') throw foundRace.error;
      const found = foundRace.value;
      if (!found.ok) return refusalFromOutcome('getRestoreStatus', found, {});
      if (found.value === null) {
        return refusalResult('getRestoreStatus', 'snapshot_not_found', {
          field: 'restoreId',
          detail: {
            wikiId: v.wikiId,
            tenantId: v.authority.tenantId,
          },
        });
      }
      const record: RestoreRecord = found.value;
      const quarantineValid = validateRestoreRecordQuarantine(record);
      if (!quarantineValid.ok) {
        return refusalResult('getRestoreStatus', 'quarantined', {
          subject: 'restore.quarantine',
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId },
        });
      }
      const quarantinedWikiIds = record.affectedWikiIds.filter(
        (w) => record.perWikiState.get(w) === 'quarantined',
      );
      const reconciledWikiIds = record.affectedWikiIds.filter(
        (w) => record.perWikiState.get(w) === 'reconciled',
      );
      const status: RestoreStatus = {
        restoreId: record.restoreId,
        snapshotId: record.snapshotId,
        wikiId: record.wikiId,
        affectedWikiIds: [...record.affectedWikiIds],
        quarantinedWikiIds,
        reconciledWikiIds,
        quarantine: cloneDirective(record.quarantine),
        restoreAuthorization: cloneRestoreAuthorization(record.restoreAuthorization),
        restoreResult: cloneRestoreResult(record.restoreResult),
        createdAt: record.createdAt,
        ...(record.reconciledAt !== undefined ? { reconciledAt: record.reconciledAt } : {}),
      };
      return successResult('getRestoreStatus', 'backup.restore.status', status, {
        restoreId: record.restoreId,
        wikiId: record.wikiId,
        tenantId: record.tenantId,
        repositoryId: record.repositoryId,
        snapshotId: record.snapshotId,
        affectedCount: record.affectedWikiIds.length,
        quarantinedCount: quarantinedWikiIds.length,
        reconciledCount: reconciledWikiIds.length,
      });
    });
  }

  async reconcileRestore(
    input: ReconcileRestoreInput | ReconcileInput,
  ): Promise<Outcome<RestoreReconciliation>> {
    return this.#run('reconcileRestore', input, async () => {
      const validated = this.#safeValidate('reconcileRestore', () =>
        validateRestoreIdInput(input, this.#deps.bounds),
      );
      if (!validated.ok) return validated.result;
      const v = validated.value;
      const deadline = createOperationDeadline(this.#deps.requestTimeoutMs, v.signal);
      if (deadline.signal.aborted) {
        return refusalResult('reconcileRestore', 'upstream_unavailable', {
          detail: { wikiId: v.wikiId, tenantId: v.authority.tenantId, reason: deadlineAbortReason(deadline) },
        });
      }
      return this.#reconciler.reconcileRestore({
        ctx: v.ctx,
        authority: v.authority,
        wikiId: v.wikiId,
        restoreId: v.restoreId,
        deadline,
      });
    });
  }

  // Internal recovery seam invoked on service restart/reconstruction. Re-asserts
  // committed quarantines (durable store is the source of truth) and emits the
  // recovered audit event for each committed restore record.
  async recoverOnStartup(): Promise<Outcome<readonly RestoreRecord[]>> {
    const emitRefusal = (
      refusal: import('../ports/backup-repository-port.ts').BackupRefusalName,
      options: { readonly subject?: string; readonly detail?: Readonly<Record<string, string | number | boolean>> } = {},
    ): Outcome<never> => {
      const result = refusalResult('restoreStore', refusal, {
        ...(options.subject !== undefined ? { subject: options.subject } : {}),
        detail: options.detail ?? {},
      });
      this.#logger.emit(
        buildLogRecord({
          level: result.level,
          event: result.event,
          operation: 'restoreStore',
          refusal: result.refusal,
          ctx: undefined,
          requestId: 'startup-recovery',
          correlationId: 'startup-recovery',
          ...(options.subject !== undefined ? { subject: options.subject } : {}),
          detail: options.detail ?? {},
        }),
      );
      return result.outcome;
    };
    try {
      const deadline = createOperationDeadline(this.#deps.requestTimeoutMs);
      const recoveredRace = await deadline.race(
        this.#deps.quarantineStore.recoverOnStartup(this.#deps.clock.now()),
      );
      if (recoveredRace.status === 'timeout') {
        return emitRefusal('upstream_unavailable', { detail: { reason: deadlineAbortReason(deadline) } });
      }
      if (recoveredRace.status === 'error') {
        return emitRefusal('internal_error', {
          detail: { errorClass: sanitizeErrorClass(recoveredRace.error) },
        });
      }
      const recovered = recoveredRace.value;
      if (!recovered.ok) {
        return emitRefusal(recovered.refusal, {
          ...(recovered.subject !== undefined ? { subject: recovered.subject } : {}),
          detail: { recovered: true },
        });
      }
      for (const record of recovered.value) {
        const quarantineValid = validateRestoreRecordQuarantine(record);
        if (!quarantineValid.ok) {
          return emitRefusal('quarantined', {
            subject: 'restore.quarantine',
            detail: { recovered: true, restoreId: record.restoreId },
          });
        }
      }
      for (const record of recovered.value) {
        const log = buildLogRecord({
          level: 'info',
          event: 'backup.restore.completed',
          operation: 'restoreStore',
          ctx: undefined,
          requestId: 'startup-recovery',
          correlationId: 'startup-recovery',
          detail: {
            restoreId: record.restoreId,
            snapshotId: record.snapshotId,
            repositoryId: record.repositoryId,
            wikiId: record.wikiId,
            affectedCount: record.affectedWikiIds.length,
            state: 'quarantined',
            durable: true,
            recovered: true,
          },
        });
        this.#logger.emit(log);
      }
      return recovered;
    } catch (error) {
      return emitRefusal('internal_error', {
        detail: { errorClass: sanitizeErrorClass(error) },
      });
    }
  }
}

export type { BackupRefusalName };
