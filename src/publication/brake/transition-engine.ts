import type {
  Outcome,
  PublicationRecord,
  PublicationState,
  PublicationTransitionStep,
} from '../ports/publication-port.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';
import { addSecondsIso, isAtOrAfter } from '../bounds/clock.ts';
import { factSheetRefFor } from '../fact-sheets/fact-sheet-gate.ts';
import { isClientEncrypted } from '../one-way-publication/record.ts';

export type TransitionAction =
  | 'request'
  | 'confirm'
  | 'cancel'
  | 'complete'
  | 'idempotent_complete';

export interface TransitionPlan {
  readonly action: TransitionAction;
  readonly record: PublicationRecord;
  readonly infoEvent?: string;
  readonly needsCatalogPrecheck: boolean;
  readonly needsProjection: boolean;
}

export class TransitionEngine {
  plan(input: {
    readonly record: PublicationRecord;
    readonly to: PublicationState;
    readonly step: PublicationTransitionStep;
    readonly transitionId?: string;
    readonly requestedByAccountId: string;
    readonly newTransitionId: string;
    readonly now: string;
    readonly confirmDelaySeconds: number;
  }): Outcome<TransitionPlan> {
    const { record, to, step, now } = input;
    if (record.deletion !== null) {
      return refuseOutcome('validation_error', { field: 'state', subject: record.wikiId });
    }
    if (to === 'private') {
      if (record.state === 'published') {
        return refuseOutcome('publication_irreversible', {
          field: 'to',
          subject: record.wikiId,
        });
      }
      return refuseOutcome('validation_error', { field: 'to', subject: record.wikiId });
    }
    if (
      step !== 'cancel' &&
      isClientEncrypted(record.encryptionLevel)
    ) {
      return refuseOutcome('encryption_lift_required', {
        field: 'encryptionLevel',
        subject: record.wikiId,
      });
    }
    if (record.state === 'published') {
      if (step === 'complete') {
        return okOutcome({
          action: 'idempotent_complete',
          record,
          needsCatalogPrecheck: false,
          needsProjection: false,
        });
      }
      return refuseOutcome('validation_error', {
        field: 'state',
        subject: record.wikiId,
      });
    }
    if (step === 'request') {
      if (record.pendingTransition !== null) {
        return refuseOutcome('validation_error', {
          field: 'transition',
          subject: record.wikiId,
        });
      }
      const next: PublicationRecord = {
        ...record,
        revision: record.revision + 1,
        pendingTransition: {
          transitionId: input.newTransitionId,
          phase: 'awaiting_confirmation',
          requestedAt: now,
          requestedByAccountId: input.requestedByAccountId,
        },
        updatedAt: now,
      };
      return okOutcome({
        action: 'request',
        record: next,
        infoEvent: 'publication.transition_requested',
        needsCatalogPrecheck: true,
        needsProjection: false,
      });
    }
    const pending = record.pendingTransition;
    if (
      pending === null ||
      input.transitionId === undefined ||
      pending.transitionId !== input.transitionId
    ) {
      return refuseOutcome('validation_error', {
        field: 'transition',
        subject: record.wikiId,
      });
    }
    if (step === 'confirm') {
      if (pending.phase !== 'awaiting_confirmation') {
        return refuseOutcome('validation_error', {
          field: 'transition',
          subject: record.wikiId,
        });
      }
      const publishAfter = addSecondsIso(now, input.confirmDelaySeconds);
      const next: PublicationRecord = {
        ...record,
        revision: record.revision + 1,
        pendingTransition: {
          ...pending,
          phase: 'cancellation_window',
          confirmedAt: now,
          publishAfter,
        },
        updatedAt: now,
      };
      return okOutcome({
        action: 'confirm',
        record: next,
        infoEvent: 'publication.transition_confirmed',
        needsCatalogPrecheck: false,
        needsProjection: false,
      });
    }
    if (step === 'cancel') {
      if (
        pending.publishAfter !== undefined &&
        isAtOrAfter(now, pending.publishAfter)
      ) {
        return refuseOutcome('publication_irreversible', {
          subject: 'publication.confirm_delay',
        });
      }
      const next: PublicationRecord = {
        ...record,
        revision: record.revision + 1,
        pendingTransition: null,
        updatedAt: now,
      };
      return okOutcome({
        action: 'cancel',
        record: next,
        infoEvent: 'publication.transition_cancelled',
        needsCatalogPrecheck: false,
        needsProjection: false,
      });
    }
    // step === 'complete'
    if (pending.phase !== 'cancellation_window' || pending.publishAfter === undefined) {
      return refuseOutcome('validation_error', {
        field: 'transition',
        subject: record.wikiId,
      });
    }
    if (!isAtOrAfter(now, pending.publishAfter)) {
      return refuseOutcome('validation_error', {
        field: 'publishAfter',
        subject: record.wikiId,
      });
    }
    const revision = record.revision + 1;
    const ref = factSheetRefFor(record);
    const next: PublicationRecord = {
      ...record,
      revision,
      state: 'published',
      publishedAt: now,
      publishedByAccountId: input.requestedByAccountId,
      pendingTransition: null,
      closure: {
        state: 'open',
        tombstoned: false,
        publicationRevision: revision,
      },
      publicProjection: { state: 'pending' },
      factSheet: { state: 'pending', factSheetRef: ref },
      updatedAt: now,
    };
    return okOutcome({
      action: 'complete',
      record: next,
      infoEvent: 'publication.transition_committed',
      needsCatalogPrecheck: true,
      needsProjection: true,
    });
  }
}
