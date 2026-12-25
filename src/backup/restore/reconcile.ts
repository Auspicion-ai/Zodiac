import type {
  OperationContext,
  ReconcileRestoreInput,
  RestoreId,
  RestoreReconciliation,
  ResolvedAuthority,
} from '../ports/backup-repository-port.ts';
import type { ResolvedBackupDependencies } from '../service/deps.ts';
import type { OperationResult } from '../errors/refusal-mapping.ts';
import {
  refusalFromOutcome,
  refusalResult,
  successResult,
} from '../errors/refusal-mapping.ts';
import { validateRestoreRecordQuarantine } from './quarantine-store.ts';
import type { OperationDeadline } from '../bounds/timeout.ts';
import { deadlineAbortReason } from '../bounds/timeout.ts';

export class RestoreReconciler {
  readonly #deps: ResolvedBackupDependencies;

  constructor(deps: ResolvedBackupDependencies) {
    this.#deps = deps;
  }

  async reconcileRestore(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly restoreId: RestoreId;
    readonly deadline: OperationDeadline;
  }): Promise<OperationResult<RestoreReconciliation>> {
    const deps = this.#deps;
    const operation = 'reconcileRestore';
    const deadline = input.deadline;
    const baseDetail = {
      wikiId: input.wikiId,
      tenantId: input.authority.tenantId,
      restoreId: input.restoreId,
    };
    const timeoutRefusal = (): OperationResult<RestoreReconciliation> =>
      refusalResult(operation, 'upstream_unavailable', {
        detail: { ...baseDetail, reason: deadlineAbortReason(deadline) },
      });
    if (deadline.signal.aborted) return timeoutRefusal();
    const authorizedRace = await deadline.race(
      deps.authorityGate.authorizeWiki(
        input.ctx,
        input.authority,
        input.wikiId,
        'wiki.write',
      ),
    );
    if (authorizedRace.status === 'timeout') return timeoutRefusal();
    if (authorizedRace.status === 'error') throw authorizedRace.error;
    const authorized = authorizedRace.value;
    if (!authorized.ok) {
      if (authorized.refusal === 'wiki_not_found') {
        return refusalResult(operation, 'wiki_not_found', {
          field: 'wikiId',
          ...(authorized.subject !== undefined ? { subject: authorized.subject } : {}),
        });
      }
      return refusalFromOutcome(operation, authorized, {});
    }
    const foundRace = await deadline.race(
      deps.quarantineStore.get(
        input.restoreId,
        input.authority.tenantId,
        input.wikiId,
      ),
    );
    if (foundRace.status === 'timeout') return timeoutRefusal();
    if (foundRace.status === 'error') throw foundRace.error;
    const found = foundRace.value;
    if (!found.ok) return refusalFromOutcome(operation, found, { ...baseDetail });
    if (found.value === null) {
      // Unknown and foreign restore IDs are indistinguishable.
      return refusalResult(operation, 'snapshot_not_found', {
        field: 'restoreId',
        detail: {
          wikiId: input.wikiId,
          tenantId: input.authority.tenantId,
        },
      });
    }
    const record = found.value;
    const quarantineValid = validateRestoreRecordQuarantine(record);
    if (!quarantineValid.ok) {
      return refusalResult(operation, 'quarantined', {
        subject: 'restore.quarantine',
        detail: { ...baseDetail },
      });
    }
    const aclRace = await deadline.race(
      deps.aclCheck.hasAclForPrincipal(input.ctx, input.authority),
    );
    if (aclRace.status === 'timeout') return timeoutRefusal();
    if (aclRace.status === 'error') throw aclRace.error;
    const acl = aclRace.value;
    if (!acl.ok) {
      if (acl.refusal === 'wiki_not_found') {
        return refusalResult(operation, 'wiki_not_found', {
          field: 'wikiId',
          ...(acl.subject !== undefined ? { subject: acl.subject } : {}),
        });
      }
      return refusalFromOutcome(operation, acl, {});
    }
    if (!acl.value.present) {
      // Inconsistent identity state: authorization succeeded but the ACL row
      // is missing. Fail closed and keep the wiki quarantined/private.
      return refusalResult(operation, 'quarantined', {
        subject: 'restore.acl',
        detail: {
          wikiId: input.wikiId,
          tenantId: input.authority.tenantId,
        },
      });
    }
    const alreadyReconciled = record.perWikiState.get(input.wikiId) === 'reconciled';
    const reconciledAt = deps.clock.now();
    if (deadline.expired()) return timeoutRefusal();
    const updatedRace = await deadline.race(
      deps.quarantineStore.markReconciled(
        input.restoreId,
        input.authority.tenantId,
        input.wikiId,
        reconciledAt,
        { signal: deadline.signal },
      ),
    );
    if (updatedRace.status === 'timeout') return timeoutRefusal();
    if (updatedRace.status === 'error') throw updatedRace.error;
    const updated = updatedRace.value;
    if (!updated.ok) {
      if (updated.refusal === 'snapshot_not_found') {
        return refusalResult(operation, 'snapshot_not_found', {
          field: 'restoreId',
          detail: {
            wikiId: input.wikiId,
            tenantId: input.authority.tenantId,
          },
        });
      }
      if (updated.refusal === 'quarantined') {
        return refusalResult(operation, 'quarantined', {
          subject: updated.subject ?? 'restore.quarantine',
          detail: { ...baseDetail },
        });
      }
      return refusalFromOutcome(operation, updated, { ...baseDetail });
    }
    const finalReconciledAt =
      updated.value.perWikiReconciledAt?.get(input.wikiId) ??
      updated.value.reconciledAt ??
      reconciledAt;
    return successResult(
      operation,
      'backup.restore.reconciled',
      {
        restoreId: input.restoreId,
        wikiId: input.wikiId,
        state: 'reconciled',
        reconciledAt: finalReconciledAt,
      },
      {
        ...baseDetail,
        allReconciled: updated.value.reconciledAt !== undefined,
        alreadyReconciled,
      },
    );
  }
}

export type { ReconcileRestoreInput };
