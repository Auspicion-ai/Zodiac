import type {
  CatalogPort,
  OperationContext,
  Outcome,
  PublicationRecord,
  PublicationRefusalName,
  ReleaseRestorePublicGateResult,
  RestoreAuthorization,
  RestoreGateClosureDirective,
  ResolvedAuthority,
} from '../ports/publication-port.ts';
import type { PublicationStoreAdapter } from '../ports/publication-store-adapter.ts';
import type { PublicationClock, PublicationIdSource } from '../bounds/clock.ts';
import { nowIso } from '../bounds/clock.ts';
import type { RedactedLogger } from '../logging/redacted-events.ts';
import type { AuthorityGate } from '../authority/authority-gate.ts';
import type { PerWikiFence } from '../bounds/fence.ts';
import type { TimeoutSeam } from '../bounds/timeout.ts';
import { okOutcome, refuseOutcome, sanitizeRefusal } from '../errors/refusal-mapping.ts';

export interface RestoreGateClosureDeps {
  readonly store: PublicationStoreAdapter;
  readonly catalog: CatalogPort;
  readonly clock: PublicationClock;
  readonly ids: PublicationIdSource;
  readonly logger: RedactedLogger;
  readonly authorityGate: AuthorityGate;
  readonly fence: PerWikiFence;
  readonly timeout: TimeoutSeam;
}

export class RestoreGateClosure {
  readonly #deps: RestoreGateClosureDeps;

  constructor(deps: RestoreGateClosureDeps) {
    this.#deps = deps;
  }

  async closeAll(input: {
    readonly ctx: OperationContext;
    readonly restoreAuthorization: RestoreAuthorization;
    readonly restoreId: string;
    readonly affectedWikiIds: readonly string[];
  }): Promise<Outcome<RestoreGateClosureDirective>> {
    const operation = 'closePublicGatesForRestore';
    const now = nowIso(this.#deps.clock);
    const auth = await this.#deps.authorityGate.requireRestoreAuthority({
      restoreAuthorization: input.restoreAuthorization,
      restoreId: input.restoreId,
      affectedWikiIds: input.affectedWikiIds,
      now,
    });
    if (!auth.ok) {
      return this.#deps.logger.refusal({
        ctx: input.ctx,
        operation,
        event: 'publication.state_refused',
        refusal: auth.refusal,
        ...(auth.field !== undefined ? { field: auth.field } : {}),
        subject: auth.subject ?? 'restore.authority',
      });
    }
    let existing: RestoreGateClosureDirective | null = null;
    try {
      existing = await this.#deps.store.loadRestoreDirective(input.restoreId);
    } catch {
      existing = null;
    }
    let allMarkedClosedBefore = existing?.complete === true && existing.pendingWikiIds.length === 0;
    if (allMarkedClosedBefore) {
      for (const wikiId of input.affectedWikiIds) {
        let marked = false;
        try {
          marked = await this.#deps.store.isRestoreClosed(input.restoreId, wikiId);
        } catch {
          marked = false;
        }
        if (!marked) {
          allMarkedClosedBefore = false;
          break;
        }
      }
    }
    const directiveId = existing?.directiveId ?? this.#deps.ids.next('directive');
    const closedWikiIds: string[] = [];
    const pendingWikiIds: string[] = [];
    for (const wikiId of input.affectedWikiIds) {
      const outcome = await this.#deps.fence.run(wikiId, async () => {
        try {
          return await this.#deps.store.closeWikiForRestore({
            wikiId,
            restoreId: input.restoreId,
            closedAt: now,
          });
        } catch {
          return refuseOutcome('internal_error', {
            field: 'affectedWikiIds',
            subject: wikiId,
          });
        }
      });
      if (outcome.ok) {
        closedWikiIds.push(wikiId);
      } else {
        pendingWikiIds.push(wikiId);
        this.#deps.logger.refusal({
          ctx: input.ctx,
          operation,
          event: 'publication.state_refused',
          refusal: 'internal_error',
          field: 'affectedWikiIds',
          subject: wikiId,
          level: 'error',
        });
      }
    }
    const complete =
      pendingWikiIds.length === 0 &&
      closedWikiIds.length === input.affectedWikiIds.length &&
      input.affectedWikiIds.every((wikiId) => closedWikiIds.includes(wikiId));
    if (
      complete &&
      allMarkedClosedBefore &&
      existing !== null &&
      existing.complete &&
      existing.pendingWikiIds.length === 0 &&
      existing.affectedWikiIds.length === input.affectedWikiIds.length &&
      input.affectedWikiIds.every((wikiId) => existing.closedWikiIds.includes(wikiId))
    ) {
      this.#deps.logger.audit({
        ctx: input.ctx,
        operation,
        event: 'publication.restore_gates_closed',
        subject: input.restoreId,
        detail: { complete: true },
      });
      return okOutcome(existing);
    }
    const directive: RestoreGateClosureDirective = {
      directiveId,
      restoreId: input.restoreId,
      affectedWikiIds: [...input.affectedWikiIds],
      closedWikiIds,
      pendingWikiIds,
      complete,
      persistedAt: now,
    };
    try {
      const saved = await this.#deps.store.saveRestoreClosureDirective(directive);
      if (!saved.ok) {
        this.#deps.logger.refusal({
          ctx: input.ctx,
          operation,
          event: 'publication.state_refused',
          refusal: 'internal_error',
          field: 'restoreDirective',
          subject: input.restoreId,
          level: 'error',
        });
        return refuseOutcome('internal_error', {
          field: 'restoreDirective',
          subject: input.restoreId,
        });
      }
    } catch {
      this.#deps.logger.refusal({
        ctx: input.ctx,
        operation,
        event: 'publication.state_refused',
        refusal: 'internal_error',
        field: 'restoreDirective',
        subject: input.restoreId,
        level: 'error',
      });
      return refuseOutcome('internal_error', {
        field: 'restoreDirective',
        subject: input.restoreId,
      });
    }
    this.#deps.logger.audit({
      ctx: input.ctx,
      operation,
      event: 'publication.restore_gates_closed',
      subject: input.restoreId,
      detail: { complete },
    });
    return okOutcome(directive);
  }

  async release(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly restoreId: string;
    readonly wikiId: string;
  }): Promise<Outcome<ReleaseRestorePublicGateResult>> {
    const operation = 'releaseRestorePublicGate';
    const now = nowIso(this.#deps.clock);
    const auth = await this.#deps.authorityGate.requireAction({
      ctx: input.ctx,
      authority: input.authority,
      wikiId: input.wikiId,
      action: 'wiki.write',
      operation,
      now,
    });
    if (!auth.ok) {
      return this.#deps.logger.refusal({
        ctx: input.ctx,
        operation,
        event: 'publication.gate_refused',
        refusal: auth.refusal,
        ...(auth.field !== undefined ? { field: auth.field } : {}),
        subject: auth.subject ?? input.wikiId,
      });
    }
    const run = async (): Promise<Outcome<ReleaseRestorePublicGateResult>> => {
      let record: PublicationRecord | null;
      try {
        record = await this.#deps.store.load(input.wikiId);
      } catch {
        return this.#deps.logger.refusal({
          ctx: input.ctx,
          operation,
          event: 'publication.gate_refused',
          refusal: 'internal_error',
          field: 'store',
          subject: input.wikiId,
        });
      }
      if (
        record !== null &&
        record.tenantId !== input.authority.tenantId &&
        record.tenantId !== 'unassigned'
      ) {
        return this.#deps.logger.refusal({
          ctx: input.ctx,
          operation,
          event: 'publication.gate_refused',
          refusal: 'wiki_not_found',
          field: 'wikiId',
          subject: input.wikiId,
        });
      }
      let restoreClosed = false;
      try {
        restoreClosed = await this.#deps.store.isRestoreClosed(
          input.restoreId,
          input.wikiId,
        );
      } catch {
        return this.#deps.logger.refusal({
          ctx: input.ctx,
          operation,
          event: 'publication.gate_refused',
          refusal: 'internal_error',
          field: 'store',
          subject: input.wikiId,
        });
      }
      if (!restoreClosed) {
        return this.#deps.logger.refusal({
          ctx: input.ctx,
          operation,
          event: 'publication.gate_refused',
          refusal: 'validation_error',
          field: 'restoreId',
          subject: input.wikiId,
        });
      }
      if (this.#deps.timeout.expired(operation)) {
        return this.#deps.logger.refusal({
          ctx: input.ctx,
          operation,
          event: 'publication.gate_refused',
          refusal: 'upstream_unavailable',
          field: 'catalog',
          subject: input.wikiId,
        });
      }
      let catalogState;
      try {
        const result = await this.#deps.catalog.getCatalogState({
          ctx: input.ctx,
          authority: input.authority,
          wikiId: input.wikiId,
        });
        if (!result.ok) {
          return this.#deps.logger.refusal({
            ctx: input.ctx,
            operation,
            event: 'publication.gate_refused',
            refusal: sanitizeRefusal(result.refusal, 'upstream_unavailable'),
            field: 'catalog',
            subject: input.wikiId,
          });
        }
        catalogState = result.value;
      } catch {
        return this.#deps.logger.refusal({
          ctx: input.ctx,
          operation,
          event: 'publication.gate_refused',
          refusal: 'upstream_unavailable',
          field: 'catalog',
          subject: input.wikiId,
        });
      }
      if (catalogState.quarantine.state === 'quarantined') {
        return this.#deps.logger.refusal({
          ctx: input.ctx,
          operation,
          event: 'publication.gate_refused',
          refusal: 'quarantined',
          field: 'catalog',
          subject: input.wikiId,
        });
      }
      if (record === null) {
        const result: ReleaseRestorePublicGateResult = {
          restoreId: input.restoreId,
          wikiId: input.wikiId,
          closureState: 'closed',
          released: false,
        };
        this.#deps.logger.audit({
          ctx: input.ctx,
          operation,
          event: 'publication.restore_gate_released',
          subject: input.wikiId,
          detail: { released: false, gateState: 'closed' },
        });
        return okOutcome(result);
      }
      const before = record.closure.state;
      let updated: PublicationRecord;
      try {
        const released = await this.#deps.store.releaseWikiRestoreClosure({
          wikiId: input.wikiId,
          restoreId: input.restoreId,
          updatedAt: now,
        });
        if (!released.ok) {
          return this.#deps.logger.refusal({
            ctx: input.ctx,
            operation,
            event: 'publication.gate_refused',
            refusal: sanitizeRefusal(released.refusal, 'internal_error'),
            ...(released.field !== undefined ? { field: released.field } : {}),
            subject: released.subject ?? input.wikiId,
          });
        }
        updated = released.value;
      } catch {
        return this.#deps.logger.refusal({
          ctx: input.ctx,
          operation,
          event: 'publication.gate_refused',
          refusal: 'internal_error',
          field: 'store',
          subject: input.wikiId,
        });
      }
      const closureState = updated.closure.state;
      const releasedFlag = before === 'closed' && closureState === 'open';
      const result: ReleaseRestorePublicGateResult = {
        restoreId: input.restoreId,
        wikiId: input.wikiId,
        closureState,
        released: releasedFlag,
      };
      this.#deps.logger.audit({
        ctx: input.ctx,
        operation,
        event: 'publication.restore_gate_released',
        subject: input.wikiId,
        detail: { released: releasedFlag, gateState: closureState },
      });
      return okOutcome(result);
    };
    try {
      return await this.#deps.fence.run(input.wikiId, run);
    } catch {
      return this.#deps.logger.refusal({
        ctx: input.ctx,
        operation,
        event: 'publication.gate_refused',
        refusal: 'internal_error',
        field: 'store',
        subject: input.wikiId,
      });
    }
  }
}
