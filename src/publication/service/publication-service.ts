import type {
  BackupRepositoryPort,
  CatalogPort,
  CheckPublicAvailabilityInput,
  CheckPublicPublicationGateInput,
  CheckPublicationGateInput,
  CitationGateDecision,
  ClosePublicGatesForRestoreInput,
  DeletionSweepStatus,
  FeedBaseline,
  FeedCursor,
  FinalizeWikiDeletionInput,
  GateCitationInput,
  GetDeletionSweepStatusInput,
  GetPublicFactSheetInput,
  GetPublicPublishedFeedBaselineInput,
  GetPublicationStateInput,
  GetPublicationTombstoneInput,
  GnosisExportPort,
  IdentityPort,
  KeyCustodyPort,
  NotificationBatchPage,
  OperationContext,
  Outcome,
  PublicAvailabilityDecision,
  PublicFactSheet,
  PublicPublicationGatePath,
  PublicPublishedFeedBaseline,
  PublicationGateDecision,
  PublicationGatePath,
  PublicationRecord,
  PublicationRefusalName,
  PublicationTombstoneRecord,
  PublishedChangeBatch,
  PublishedChangeEvent,
  PullNotificationBatchesInput,
  PullPublicPublishedChangesInput,
  PullPublishedChangesInput,
  RecordTombstonePropagationInput,
  ReleaseRestorePublicGateInput,
  ReleaseRestorePublicGateResult,
  ReprojectPublishedWikiInput,
  RequestWikiDeletionInput,
  ResolvedAuthority,
  RestoreGateClosureDirective,
  ResyncPublishedFeedInput,
  RunDeletionSweepInput,
  TransitionPublicationInput,
} from '../ports/publication-port.ts';
import type { PublicationPort } from '../ports/publication-port.ts';
import type { PublicationStoreAdapter } from '../ports/publication-store-adapter.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { PublicationClock, PublicationIdSource } from '../bounds/clock.ts';
import { nowIso } from '../bounds/clock.ts';
import type { PublicationFaultInjector } from '../bounds/faults.ts';
import type { TimeoutSeam } from '../bounds/timeout.ts';
import type { RateLimiter } from '../bounds/rate-limiter.ts';
import type { PerWikiFence } from '../bounds/fence.ts';
import type { RedactedLogger } from '../logging/redacted-events.ts';
import type { AuthorityGate } from '../authority/authority-gate.ts';
import type { SolomonClient } from '../discovery/solomon-client.ts';
import {
  candidateSubject,
  validateAffectedWikiIds,
  validateAuthorityShape,
  validateBooleanInput,
  validateEnumInput,
  validateEnvelope,
  validateLimit,
  validateRestoreAuthorizationShape,
  validateSafeRef,
  validateWikiId,
} from './input-validation.ts';
import { enforceRateLimit } from './common.ts';
import {
  defaultClosedClosure,
  defaultPublicationRecord,
  isActivePublished,
  isClientEncrypted,
  withAuthorityEncryptionLevel,
} from '../one-way-publication/record.ts';
import { TransitionEngine } from '../brake/transition-engine.ts';
import { ProjectionCoordinator } from '../public-projection/projection-coordinator.ts';
import { evaluateAuthorityGate, evaluateAvailability, evaluatePublicGate, evaluateTombstone } from '../gates/public-closure.ts';
import { citationDecision, factSheetRefFor, publicFactSheet } from '../fact-sheets/fact-sheet-gate.ts';
import { validateChangeBatch } from '../outbox/outbox.ts';
import { CursorValidator } from '../outbox/cursor-bindings.ts';
import { NotificationBatcher } from '../notifications/notification-batcher.ts';
import { DeletionSweepOrchestrator } from '../deletion-sweep/orchestrator.ts';
import { RestoreGateClosure } from '../restore/restore-gate-closure.ts';
import { okOutcome, refuseOutcome, refusalSeverity, sanitizeRefusal } from '../errors/refusal-mapping.ts';
import type { CursorBinding, StoredFeedState } from '../ports/publication-store-adapter.ts';

export interface PublicationServiceDeps {
  readonly store: PublicationStoreAdapter;
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly catalog: CatalogPort;
  readonly gnosisExport: GnosisExportPort;
  readonly backup: BackupRepositoryPort;
  readonly solomonClient: SolomonClient;
  readonly logger: RedactedLogger;
  readonly clock: PublicationClock;
  readonly limits: LimitsAdapter;
  readonly ids: PublicationIdSource;
  readonly rateLimiter: RateLimiter;
  readonly fence: PerWikiFence;
  readonly faults: PublicationFaultInjector;
  readonly timeout: TimeoutSeam;
  readonly authorityGate: AuthorityGate;
}

type AuthorityParsed = {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly obj: Record<string, unknown>;
};

type ParseResult =
  | { readonly ok: true; readonly value: AuthorityParsed }
  | { readonly ok: false; readonly outcome: Outcome<never> };

type PublicParsed = {
  readonly ctx: OperationContext;
  readonly wikiId: string;
  readonly obj: Record<string, unknown>;
};

type PublicParseResult =
  | { readonly ok: true; readonly value: PublicParsed }
  | { readonly ok: false; readonly outcome: Outcome<never> };

export class PublicationService implements PublicationPort {
  readonly #deps: PublicationServiceDeps;
  readonly #transition = new TransitionEngine();
  readonly #projection: ProjectionCoordinator;
  readonly #cursorValidator = new CursorValidator();
  readonly #notifications: NotificationBatcher;
  readonly #deletion: DeletionSweepOrchestrator;
  readonly #restore: RestoreGateClosure;

  constructor(deps: PublicationServiceDeps) {
    this.#deps = deps;
    this.#projection = new ProjectionCoordinator(deps.catalog, deps.timeout);
    this.#notifications = new NotificationBatcher(deps.store, deps.ids, deps.limits);
    this.#deletion = new DeletionSweepOrchestrator({
      store: deps.store,
      catalog: deps.catalog,
      backup: deps.backup,
      identity: deps.identity,
      keyCustody: deps.keyCustody,
      solomonClient: deps.solomonClient,
      faults: deps.faults,
      timeout: deps.timeout,
      limits: deps.limits,
      clock: deps.clock,
      ids: deps.ids,
      logger: deps.logger,
      authorityGate: deps.authorityGate,
      fence: deps.fence,
    });
    this.#restore = new RestoreGateClosure({
      store: deps.store,
      catalog: deps.catalog,
      clock: deps.clock,
      ids: deps.ids,
      logger: deps.logger,
      authorityGate: deps.authorityGate,
      fence: deps.fence,
      timeout: deps.timeout,
    });
  }

  #refuse(input: {
    readonly raw: unknown;
    readonly operation: string;
    readonly event: string;
    readonly refusal: PublicationRefusalName;
    readonly field?: string;
    readonly subject?: string;
    readonly detail?: Readonly<Record<string, unknown>>;
    readonly level?: 'warn' | 'error';
  }): Outcome<never> {
    return this.#deps.logger.refusal({
      input: input.raw,
      operation: input.operation,
      event: input.event,
      refusal: input.refusal,
      ...(input.field !== undefined ? { field: input.field } : {}),
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.level !== undefined ? { level: input.level } : {}),
    });
  }

  async #beginAuthority(
    raw: unknown,
    operation: string,
    event: string,
    allowed: readonly string[],
    required: readonly string[],
  ): Promise<ParseResult> {
    const env = validateEnvelope(raw, { allowed, required }, this.#deps.limits);
    if (!env.ok) {
      return {
        ok: false,
        outcome: this.#refuse({
          raw,
          operation,
          event,
          ...env.failure,
        }),
      };
    }
    let rawAuthority: unknown;
    let rawWikiId: unknown;
    let rawCtx: unknown;
    try {
      rawAuthority = env.obj.authority;
      rawWikiId = env.obj.wikiId;
      rawCtx = env.obj.ctx;
    } catch {
      return {
        ok: false,
        outcome: this.#refuse({
          raw,
          operation,
          event,
          refusal: 'validation_error',
          field: 'body',
          subject: candidateSubject(env.obj),
        }),
      };
    }
    const authShape = validateAuthorityShape(rawAuthority);
    if (!authShape.ok) {
      return {
        ok: false,
        outcome: this.#refuse({
          raw,
          operation,
          event,
          ...authShape.failure,
          subject: candidateSubject(env.obj),
        }),
      };
    }
    const wikiResult = validateWikiId(rawWikiId);
    if (!wikiResult.ok) {
      return {
        ok: false,
        outcome: this.#refuse({
          raw,
          operation,
          event,
          ...wikiResult.failure,
          subject: candidateSubject(env.obj),
        }),
      };
    }
    return {
      ok: true,
      value: {
        ctx: rawCtx as OperationContext,
        authority: authShape.value,
        wikiId: wikiResult.value,
        obj: env.obj,
      },
    };
  }

  async #beginPublic(
    raw: unknown,
    operation: string,
    event: string,
    allowed: readonly string[],
    required: readonly string[],
  ): Promise<PublicParseResult> {
    const env = validateEnvelope(raw, { allowed, required }, this.#deps.limits);
    if (!env.ok) {
      return {
        ok: false,
        outcome: this.#refuse({
          raw,
          operation,
          event,
          ...env.failure,
        }),
      };
    }
    let rawWikiId: unknown;
    let rawCtx: unknown;
    try {
      rawWikiId = env.obj.wikiId;
      rawCtx = env.obj.ctx;
    } catch {
      return {
        ok: false,
        outcome: this.#refuse({
          raw,
          operation,
          event,
          refusal: 'validation_error',
          field: 'body',
          subject: candidateSubject(env.obj),
        }),
      };
    }
    const wikiResult = validateWikiId(rawWikiId);
    if (!wikiResult.ok) {
      return {
        ok: false,
        outcome: this.#refuse({
          raw,
          operation,
          event,
          ...wikiResult.failure,
          subject: candidateSubject(env.obj),
        }),
      };
    }
    return {
      ok: true,
      value: {
        ctx: rawCtx as OperationContext,
        wikiId: wikiResult.value,
        obj: env.obj,
      },
    };
  }

  async #rate(
    raw: unknown,
    operation: string,
    event: string,
    ctx: OperationContext,
    wikiId: string | undefined,
    principalId: string | undefined,
    subject: string,
  ): Promise<Outcome<void>> {
    const rate = await enforceRateLimit({
      rateLimiter: this.#deps.rateLimiter,
      operation,
      ...(wikiId !== undefined ? { wikiId } : {}),
      ctx,
      ...(principalId !== undefined ? { principalId } : {}),
    });
    if (!rate.ok) {
      return this.#refuse({
        raw,
        operation,
        event,
        refusal: 'rate_limited',
        field: 'rateLimit',
        subject,
      });
    }
    return okOutcome(undefined);
  }

  async #requireAuthority(input: {
    readonly raw: unknown;
    readonly operation: string;
    readonly event: string;
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly action: 'wiki.read' | 'wiki.publish' | 'wiki.delete' | 'wiki.write';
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
      return this.#refuse({
        raw: input.raw,
        operation: input.operation,
        event: input.event,
        refusal: result.refusal,
        ...(result.field !== undefined ? { field: result.field } : {}),
        subject: result.subject ?? input.wikiId,
      });
    }
    return okOutcome(undefined);
  }

  async #loadRecord(wikiId: string): Promise<PublicationRecord | null> {
    return await this.#deps.store.load(wikiId);
  }

  async #loadFeedState(input: {
    readonly raw: unknown;
    readonly operation: string;
    readonly event: string;
    readonly wikiId: string;
  }): Promise<
    | { readonly ok: true; readonly feed: StoredFeedState }
    | { readonly ok: false; readonly outcome: Outcome<never> }
  > {
    try {
      return { ok: true, feed: await this.#deps.store.loadFeed(input.wikiId) };
    } catch {
      return {
        ok: false,
        outcome: this.#refuse({
          raw: input.raw,
          operation: input.operation,
          event: input.event,
          refusal: 'internal_error',
          field: 'eventLog',
          subject: input.wikiId,
        }),
      };
    }
  }

  #validateFeedCursor(input: {
    readonly raw: unknown;
    readonly operation: string;
    readonly event: string;
    readonly wikiId: string;
    readonly sinceValue: unknown;
    readonly bindings: readonly CursorBinding[];
  }):
    | { readonly ok: true; readonly since: FeedCursor | undefined }
    | { readonly ok: false; readonly outcome: Outcome<never> } {
    const since = input.sinceValue as FeedCursor | undefined;
    const cursorCheck = this.#cursorValidator.validate({
      wikiId: input.wikiId,
      since: input.sinceValue === undefined ? undefined : since,
      bindings: input.bindings,
    });
    if (!cursorCheck.ok) {
      return {
        ok: false,
        outcome: this.#refuse({
          raw: input.raw,
          operation: input.operation,
          event: input.event,
          refusal: cursorCheck.refusal,
          field: 'cursor',
          subject: input.wikiId,
        }),
      };
    }
    return {
      ok: true,
      since: input.sinceValue === undefined ? undefined : since,
    };
  }

  async #listFeedEvents(input: {
    readonly raw: unknown;
    readonly operation: string;
    readonly event: string;
    readonly wikiId: string;
    readonly since?: FeedCursor;
    readonly limit: number;
  }): Promise<
    | {
        readonly ok: true;
        readonly events: readonly PublishedChangeEvent[];
        readonly hasMore: boolean;
      }
    | { readonly ok: false; readonly outcome: Outcome<never> }
  > {
    let page;
    try {
      page = await this.#deps.store.listEventsAfter({
        wikiId: input.wikiId,
        ...(input.since !== undefined ? { since: input.since } : {}),
        limit: input.limit,
      });
    } catch {
      page = refuseOutcome('internal_error', { field: 'eventLog' });
    }
    if (!page.ok) {
      const refusal = sanitizeRefusal(page.refusal, 'internal_error');
      const field =
        refusal === 'cursor_invalid' || refusal === 'resync_required'
          ? 'cursor'
          : 'eventLog';
      return {
        ok: false,
        outcome: this.#refuse({
          raw: input.raw,
          operation: input.operation,
          event: input.event,
          refusal,
          field,
          subject: input.wikiId,
        }),
      };
    }
    return { ok: true, events: page.value.events, hasMore: page.value.hasMore };
  }

  async #requirePublicPublishedRecord(input: {
    readonly raw: unknown;
    readonly operation: string;
    readonly event: string;
    readonly wikiId: string;
  }): Promise<
    | { readonly ok: true; readonly record: PublicationRecord }
    | { readonly ok: false; readonly outcome: Outcome<never> }
  > {
    let record: PublicationRecord | null;
    try {
      record = await this.#loadRecord(input.wikiId);
    } catch {
      return {
        ok: false,
        outcome: this.#refuse({
          raw: input.raw,
          operation: input.operation,
          event: input.event,
          refusal: 'internal_error',
          field: 'store',
          subject: input.wikiId,
        }),
      };
    }
    const availability = evaluateAvailability(record, input.wikiId);
    if (!availability.ok) {
      return {
        ok: false,
        outcome: this.#refuse({
          raw: input.raw,
          operation: input.operation,
          event: input.event,
          refusal: availability.refusal,
          ...(availability.field !== undefined ? { field: availability.field } : {}),
          subject: availability.subject ?? input.wikiId,
        }),
      };
    }
    if (record === null) {
      return {
        ok: false,
        outcome: this.#refuse({
          raw: input.raw,
          operation: input.operation,
          event: input.event,
          refusal: 'not_published',
          field: 'wikiId',
          subject: input.wikiId,
        }),
      };
    }
    return { ok: true, record };
  }

  async getPublicationState(rawInput: GetPublicationStateInput): Promise<Outcome<PublicationRecord>> {
    const operation = 'getPublicationState';
    const event = 'publication.state_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId'],
        ['ctx', 'authority', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      const now = nowIso(this.#deps.clock);
      const auth = await this.#requireAuthority({
        raw: rawInput,
        operation,
        event,
        ctx,
        authority,
        wikiId,
        action: 'wiki.read',
        now,
      });
      if (!auth.ok) return auth;
      let record: PublicationRecord | null;
      try {
        record = await this.#loadRecord(wikiId);
      } catch {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'internal_error',
          field: 'store',
          subject: wikiId,
        });
      }
      if (record !== null && record.tenantId !== authority.tenantId) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'wiki_not_found',
          field: 'wikiId',
          subject: wikiId,
        });
      }
      const effective = record
        ? withAuthorityEncryptionLevel(record, authority.encryptionLevel)
        : defaultPublicationRecord({
            wikiId,
            tenantId: authority.tenantId,
            encryptionLevel: authority.encryptionLevel,
            now,
          });
      return okOutcome(effective);
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async transitionPublication(
    rawInput: TransitionPublicationInput,
  ): Promise<Outcome<PublicationRecord>> {
    const operation = 'transitionPublication';
    const event = 'publication.transition_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId', 'to', 'step', 'transitionId'],
        ['ctx', 'authority', 'wikiId', 'to', 'step'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId, obj } = parsed.value;
      const toResult = validateEnumInput(obj.to, 'to', ['private', 'published'] as const);
      if (!toResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...toResult.failure,
          subject: wikiId,
        });
      }
      const stepResult = validateEnumInput(obj.step, 'step', [
        'request',
        'confirm',
        'cancel',
        'complete',
      ] as const);
      if (!stepResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...stepResult.failure,
          subject: wikiId,
        });
      }
      let transitionId: string | undefined;
      if (obj.transitionId !== undefined) {
        const tid = validateSafeRef(obj.transitionId, 'transitionId', 128);
        if (!tid.ok) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            ...tid.failure,
            subject: wikiId,
          });
        }
        transitionId = tid.value;
      }
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      const auth = await this.#requireAuthority({
        raw: rawInput,
        operation,
        event,
        ctx,
        authority,
        wikiId,
        action: 'wiki.publish',
        now: nowIso(this.#deps.clock),
      });
      if (!auth.ok) return auth;
      return await this.#deps.fence.run(wikiId, async () => {
        const now = nowIso(this.#deps.clock);
        let existing: PublicationRecord | null;
        try {
          existing = await this.#loadRecord(wikiId);
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (existing !== null && existing.tenantId !== authority.tenantId) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'wiki_not_found',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        const effective = existing
          ? withAuthorityEncryptionLevel(existing, authority.encryptionLevel)
          : defaultPublicationRecord({
              wikiId,
              tenantId: authority.tenantId,
              encryptionLevel: authority.encryptionLevel,
              now,
            });
        const plan = this.#transition.plan({
          record: effective,
          to: toResult.value,
          step: stepResult.value,
          ...(transitionId !== undefined ? { transitionId } : {}),
          requestedByAccountId: authority.principalId,
          newTransitionId: this.#deps.ids.next('transition'),
          now,
          confirmDelaySeconds: this.#deps.limits.publicationConfirmDelaySeconds(),
        });
        if (!plan.ok) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: plan.refusal,
            ...(plan.field !== undefined ? { field: plan.field } : {}),
            subject: plan.subject ?? wikiId,
          });
        }
        if (plan.value.action === 'idempotent_complete') {
          return okOutcome(plan.value.record);
        }
        if (plan.value.needsCatalogPrecheck) {
          const precheck = await this.#projection.precheckCatalog({
            ctx,
            authority,
            wikiId,
            operation,
          });
          if (!precheck.ok) {
            return this.#refuse({
              raw: rawInput,
              operation,
              event,
              refusal: precheck.refusal,
              field: precheck.field ?? 'catalog',
              subject: wikiId,
            });
          }
        }
        let saved: Outcome<PublicationRecord>;
        try {
          saved = await this.#deps.store.saveRecord({
            wikiId,
            expectedRevision: effective.revision,
            record: plan.value.record,
          });
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (!saved.ok) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: saved.refusal,
            ...(saved.field !== undefined ? { field: saved.field } : {}),
            subject: saved.subject ?? wikiId,
          });
        }
        if (plan.value.infoEvent !== undefined) {
          this.#deps.logger.audit({
            ctx,
            operation,
            event: plan.value.infoEvent,
            subject: wikiId,
          });
        }
        if (!plan.value.needsProjection) {
          return okOutcome(saved.value);
        }
        const committed = saved.value;
        const projected = await this.#projection.projectPublished({
          ctx,
          authority,
          wikiId,
          operation,
        });
        if (!projected.ok) {
          this.#deps.logger.refusal({
            ctx,
            operation,
            event: 'publication.projection_deferred',
            refusal: projected.refusal,
            field: projected.field ?? 'catalog',
            subject: wikiId,
            detail: { projection: 'pending' },
            level: 'error',
          });
          return okOutcome(committed);
        }
        let current: PublicationRecord | null;
        try {
          current = await this.#loadRecord(wikiId);
        } catch {
          current = null;
        }
        if (
          current === null ||
          current.tenantId !== authority.tenantId ||
          current.deletion !== null ||
          current.state !== 'published' ||
          current.closure.state !== 'open' ||
          current.revision !== committed.revision
        ) {
          await this.#projection.compensateDelete({ ctx, authority, wikiId, operation });
          return okOutcome(current ?? committed);
        }
        const revision = current.revision + 1;
        const updated: PublicationRecord = {
          ...current,
          revision,
          closure: { ...current.closure, publicationRevision: revision },
          publicProjection: {
            state: 'projected',
            watermark: projected.value.watermark,
            projectedAt: projected.value.projectedAt,
          },
          factSheet: {
            state: 'ready',
            factSheetRef: factSheetRefFor(current),
            watermark: projected.value.watermark,
            projectedAt: projected.value.projectedAt,
          },
          updatedAt: now,
        };
        let projectedSave: Outcome<PublicationRecord>;
        try {
          projectedSave = await this.#deps.store.saveRecord({
            wikiId,
            expectedRevision: current.revision,
            record: updated,
          });
        } catch {
          projectedSave = refuseOutcome('internal_error', { field: 'store' });
        }
        if (!projectedSave.ok) {
          this.#deps.logger.refusal({
            ctx,
            operation,
            event: 'publication.projection_deferred',
            refusal: projectedSave.refusal,
            field: 'revision',
            subject: wikiId,
            detail: { projection: 'pending' },
            level: 'error',
          });
          return okOutcome(committed);
        }
        this.#deps.logger.audit({
          ctx,
          operation,
          event: 'publication.projection_projected',
          subject: wikiId,
        });
        return okOutcome(projectedSave.value);
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async checkPublicationGate(
    rawInput: CheckPublicationGateInput,
  ): Promise<Outcome<PublicationGateDecision>> {
    const operation = 'checkPublicationGate';
    const event = 'publication.gate_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId', 'path'],
        ['ctx', 'authority', 'wikiId', 'path'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId, obj } = parsed.value;
      const pathResult = validateEnumInput<PublicationGatePath>(obj.path, 'path', [
        'searchability',
        'discoverability',
        'citability',
        'citation',
        'vector_egress',
        'reference',
      ]);
      if (!pathResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...pathResult.failure,
          subject: wikiId,
        });
      }
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      const now = nowIso(this.#deps.clock);
      const auth = await this.#requireAuthority({
        raw: rawInput,
        operation,
        event,
        ctx,
        authority,
        wikiId,
        action: 'wiki.read',
        now,
      });
      if (!auth.ok) return auth;
      let record: PublicationRecord | null;
      try {
        record = await this.#loadRecord(wikiId);
      } catch {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'internal_error',
          field: 'store',
          subject: wikiId,
        });
      }
      if (record !== null && record.tenantId !== authority.tenantId) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'wiki_not_found',
          field: 'wikiId',
          subject: wikiId,
        });
      }
      const effective = record
        ? withAuthorityEncryptionLevel(record, authority.encryptionLevel)
        : defaultPublicationRecord({
            wikiId,
            tenantId: authority.tenantId,
            encryptionLevel: authority.encryptionLevel,
            now,
          });
      const decision = evaluateAuthorityGate(effective, pathResult.value);
      if (!decision.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: decision.refusal,
          ...(decision.field !== undefined ? { field: decision.field } : {}),
          subject: decision.subject ?? wikiId,
        });
      }
      return decision;
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async checkPublicPublicationGate(
    rawInput: CheckPublicPublicationGateInput,
  ): Promise<Outcome<PublicationGateDecision>> {
    const operation = 'checkPublicPublicationGate';
    const event = 'publication.gate_refused';
    try {
      const parsed = await this.#beginPublic(
        rawInput,
        operation,
        event,
        ['ctx', 'wikiId', 'path'],
        ['ctx', 'wikiId', 'path'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, wikiId, obj } = parsed.value;
      const pathResult = validateEnumInput<PublicPublicationGatePath>(obj.path, 'path', [
        'searchability',
        'reference',
        'citation',
        'vector_egress',
      ]);
      if (!pathResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...pathResult.failure,
          subject: wikiId,
        });
      }
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, undefined, wikiId);
      if (!rate.ok) return rate;
      let record: PublicationRecord | null;
      try {
        record = await this.#loadRecord(wikiId);
      } catch {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'internal_error',
          field: 'store',
          subject: wikiId,
        });
      }
      const decision = evaluatePublicGate(record, wikiId, pathResult.value);
      if (!decision.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: decision.refusal,
          ...(decision.field !== undefined ? { field: decision.field } : {}),
          subject: decision.subject ?? wikiId,
        });
      }
      return decision;
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async checkPublicAvailability(
    rawInput: CheckPublicAvailabilityInput,
  ): Promise<Outcome<PublicAvailabilityDecision>> {
    const operation = 'checkPublicAvailability';
    const event = 'publication.gate_refused';
    try {
      const parsed = await this.#beginPublic(
        rawInput,
        operation,
        event,
        ['ctx', 'wikiId'],
        ['ctx', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, undefined, wikiId);
      if (!rate.ok) return rate;
      let record: PublicationRecord | null;
      try {
        record = await this.#loadRecord(wikiId);
      } catch {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'internal_error',
          field: 'store',
          subject: wikiId,
        });
      }
      const decision = evaluateAvailability(record, wikiId);
      if (!decision.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: decision.refusal,
          ...(decision.field !== undefined ? { field: decision.field } : {}),
          subject: decision.subject ?? wikiId,
        });
      }
      return decision;
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async getPublicationTombstone(
    rawInput: GetPublicationTombstoneInput,
  ): Promise<Outcome<PublicationTombstoneRecord>> {
    const operation = 'getPublicationTombstone';
    const event = 'publication.gate_refused';
    try {
      const parsed = await this.#beginPublic(
        rawInput,
        operation,
        event,
        ['ctx', 'wikiId'],
        ['ctx', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, undefined, wikiId);
      if (!rate.ok) return rate;
      let record: PublicationRecord | null;
      try {
        record = await this.#loadRecord(wikiId);
      } catch {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'internal_error',
          field: 'store',
          subject: wikiId,
        });
      }
      const result = evaluateTombstone(record, wikiId);
      if (!result.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: result.refusal,
          ...(result.field !== undefined ? { field: result.field } : {}),
          subject: result.subject ?? wikiId,
        });
      }
      return result;
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async recordTombstonePropagation(
    rawInput: RecordTombstonePropagationInput,
  ): Promise<Outcome<DeletionSweepStatus>> {
    const operation = 'recordTombstonePropagation';
    const event = 'publication.deletion_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId', 'propagation', 'auditRef'],
        ['ctx', 'authority', 'wikiId', 'propagation'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId, obj } = parsed.value;
      const propResult = validateEnumInput(obj.propagation, 'propagation', [
        'propagated',
        'recorded_lazy',
      ] as const);
      if (!propResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...propResult.failure,
          subject: wikiId,
        });
      }
      let auditRef: string | undefined;
      if (propResult.value === 'recorded_lazy') {
        const ref = validateSafeRef(obj.auditRef, 'auditRef', 256);
        if (!ref.ok) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            ...ref.failure,
            subject: wikiId,
          });
        }
        auditRef = ref.value;
      } else if (obj.auditRef !== undefined) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'validation_error',
          field: 'auditRef',
          subject: wikiId,
        });
      }
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      return await this.#deletion.recordTombstonePropagation({
        ctx,
        authority,
        wikiId,
        propagation: propResult.value,
        ...(auditRef !== undefined ? { auditRef } : {}),
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async reprojectPublishedWiki(
    rawInput: ReprojectPublishedWikiInput,
  ): Promise<Outcome<PublicationRecord>> {
    const operation = 'reprojectPublishedWiki';
    const event = 'publication.projection_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId'],
        ['ctx', 'authority', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      const auth = await this.#requireAuthority({
        raw: rawInput,
        operation,
        event,
        ctx,
        authority,
        wikiId,
        action: 'wiki.publish',
        now: nowIso(this.#deps.clock),
      });
      if (!auth.ok) return auth;
      return await this.#deps.fence.run(wikiId, async () => {
        const now = nowIso(this.#deps.clock);
        let record: PublicationRecord | null;
        try {
          record = await this.#loadRecord(wikiId);
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (record !== null && record.tenantId !== authority.tenantId) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'wiki_not_found',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        const effective = record
          ? withAuthorityEncryptionLevel(record, authority.encryptionLevel)
          : defaultPublicationRecord({
              wikiId,
              tenantId: authority.tenantId,
              encryptionLevel: authority.encryptionLevel,
              now,
            });
        if (isClientEncrypted(effective.encryptionLevel)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'encryption_lift_required',
            field: 'encryptionLevel',
            subject: wikiId,
          });
        }
        if (!isActivePublished(effective)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'not_published',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        const expectedRevision = effective.revision;
        const projected = await this.#projection.projectPublished({
          ctx,
          authority,
          wikiId,
          operation,
        });
        if (!projected.ok) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: projected.refusal,
            field: projected.field ?? 'catalog',
            subject: wikiId,
          });
        }
        let current: PublicationRecord | null;
        try {
          current = await this.#loadRecord(wikiId);
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (
          current === null ||
          current.tenantId !== authority.tenantId ||
          current.deletion !== null ||
          current.closure.tombstoned ||
          current.state !== 'published' ||
          current.closure.state !== 'open' ||
          current.revision !== expectedRevision
        ) {
          await this.#projection.compensateDelete({ ctx, authority, wikiId, operation });
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'not_published',
            field: 'revision',
            subject: wikiId,
          });
        }
        const revision = current.revision + 1;
        const updated: PublicationRecord = {
          ...current,
          revision,
          closure: { ...current.closure, publicationRevision: revision },
          publicProjection: {
            state: 'projected',
            watermark: projected.value.watermark,
            projectedAt: projected.value.projectedAt,
          },
          factSheet: {
            state: 'ready',
            factSheetRef: factSheetRefFor(current),
            watermark: projected.value.watermark,
            projectedAt: projected.value.projectedAt,
          },
          updatedAt: now,
        };
        let saved: Outcome<PublicationRecord>;
        try {
          saved = await this.#deps.store.saveRecord({
            wikiId,
            expectedRevision: expectedRevision,
            record: updated,
          });
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (!saved.ok) {
          const refusal = sanitizeRefusal(saved.refusal, 'internal_error');
          if (refusal === 'validation_error') {
            await this.#projection.compensateDelete({ ctx, authority, wikiId, operation });
            return this.#refuse({
              raw: rawInput,
              operation,
              event,
              refusal: 'not_published',
              field: 'revision',
              subject: wikiId,
            });
          }
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal,
            field: saved.field ?? 'store',
            subject: wikiId,
          });
        }
        this.#deps.logger.audit({
          ctx,
          operation,
          event: 'publication.projection_projected',
          subject: wikiId,
        });
        return okOutcome(saved.value);
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async gateCitation(rawInput: GateCitationInput): Promise<Outcome<CitationGateDecision>> {
    const operation = 'gateCitation';
    const event = 'publication.citation_refused';
    try {
      const parsed = await this.#beginPublic(
        rawInput,
        operation,
        event,
        ['ctx', 'wikiId'],
        ['ctx', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, undefined, wikiId);
      if (!rate.ok) return rate;
      let record: PublicationRecord | null;
      try {
        record = await this.#loadRecord(wikiId);
      } catch {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'internal_error',
          field: 'store',
          subject: wikiId,
        });
      }
      if (
        record === null ||
        isClientEncrypted(record.encryptionLevel) ||
        !isActivePublished(record)
      ) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'not_published',
          field: 'wikiId',
          subject: wikiId,
        });
      }
      return okOutcome(citationDecision(record));
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async getPublicFactSheet(rawInput: GetPublicFactSheetInput): Promise<Outcome<PublicFactSheet>> {
    const operation = 'getPublicFactSheet';
    const event = 'publication.citation_refused';
    try {
      const parsed = await this.#beginPublic(
        rawInput,
        operation,
        event,
        ['ctx', 'wikiId'],
        ['ctx', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, undefined, wikiId);
      if (!rate.ok) return rate;
      let record: PublicationRecord | null;
      try {
        record = await this.#loadRecord(wikiId);
      } catch {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'internal_error',
          field: 'store',
          subject: wikiId,
        });
      }
      if (
        record === null ||
        isClientEncrypted(record.encryptionLevel) ||
        !isActivePublished(record)
      ) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'not_published',
          field: 'wikiId',
          subject: wikiId,
        });
      }
      return okOutcome(publicFactSheet(record));
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async pullPublishedChanges(
    rawInput: PullPublishedChangesInput,
  ): Promise<Outcome<PublishedChangeBatch>> {
    const operation = 'pullPublishedChanges';
    const event = 'publication.feed_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId', 'since', 'limit'],
        ['ctx', 'authority', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId, obj } = parsed.value;
      const limitResult = validateLimit(obj.limit, this.#deps.limits);
      if (!limitResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...limitResult.failure,
          subject: wikiId,
        });
      }
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      const auth = await this.#requireAuthority({
        raw: rawInput,
        operation,
        event,
        ctx,
        authority,
        wikiId,
        action: 'wiki.read',
        now: nowIso(this.#deps.clock),
      });
      if (!auth.ok) return auth;
      return await this.#deps.fence.run(wikiId, async () => {
        const now = nowIso(this.#deps.clock);
        let record: PublicationRecord | null;
        try {
          record = await this.#loadRecord(wikiId);
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (record !== null && record.tenantId !== authority.tenantId) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'wiki_not_found',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        const effective = record
          ? withAuthorityEncryptionLevel(record, authority.encryptionLevel)
          : defaultPublicationRecord({
              wikiId,
              tenantId: authority.tenantId,
              encryptionLevel: authority.encryptionLevel,
              now,
            });
        if (isClientEncrypted(effective.encryptionLevel)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'encryption_lift_required',
            field: 'encryptionLevel',
            subject: wikiId,
          });
        }
        if (!isActivePublished(effective)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'not_published',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        const feedResult = await this.#loadFeedState({
          raw: rawInput,
          operation,
          event,
          wikiId,
        });
        if (!feedResult.ok) return feedResult.outcome;
        const feed = feedResult.feed;
        const cursorResult = this.#validateFeedCursor({
          raw: rawInput,
          operation,
          event,
          wikiId,
          sinceValue: obj.since,
          bindings: feed.cursorBindings,
        });
        if (!cursorResult.ok) return cursorResult.outcome;
        const since = cursorResult.since;
        if (this.#deps.timeout.expired(operation)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'upstream_unavailable',
            field: 'gnosis',
            subject: wikiId,
          });
        }
        let batchOutcome;
        try {
          batchOutcome = await this.#deps.gnosisExport.pullChangeBatch({
            ctx,
            authority,
            wikiId,
            ...(feed.headCursor !== null ? { since: feed.headCursor } : {}),
          });
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'upstream_unavailable',
            field: 'gnosis',
            subject: wikiId,
          });
        }
        if (!batchOutcome.ok) {
          const refusal = sanitizeRefusal(batchOutcome.refusal, 'upstream_unavailable');
          const field =
            refusal === 'cursor_invalid' || refusal === 'resync_required'
              ? 'cursor'
              : 'gnosis';
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal,
            field,
            subject: wikiId,
          });
        }
        const batchValidation = validateChangeBatch(
          batchOutcome.value,
          wikiId,
          this.#deps.limits,
        );
        if (!batchValidation.ok) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: batchValidation.refusal,
            field: 'gnosis',
            subject: wikiId,
          });
        }
        if (this.#deps.faults.isActive('fault.publication.event_emit')) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'eventLog',
            subject: wikiId,
          });
        }
        let appended;
        try {
          appended = await this.#deps.store.appendOutbox({
            wikiId,
            expectedHead: feed.headCursor,
            batch: batchOutcome.value,
            now,
            rowsMax: this.#deps.limits.publicationEventLogRowsMax(),
            bytesMax: this.#deps.limits.publicationEventLogBytesMax(),
            releaseDelaySeconds: this.#deps.limits.changeEventMaxDelaySeconds(),
            ...(since !== undefined ? { since } : {}),
          });
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'eventLog',
            subject: wikiId,
          });
        }
        if (!appended.ok) {
          const refusal = sanitizeRefusal(appended.refusal, 'internal_error');
          if (refusal === 'resync_required' || refusal === 'cursor_invalid') {
            return this.#refuse({
              raw: rawInput,
              operation,
              event,
              refusal,
              field: 'cursor',
              subject: wikiId,
            });
          }
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'eventLog',
            subject: wikiId,
          });
        }
        if (appended.value.appendedEvents.length > 0) {
          const batch = await this.#notifications.batch({
            wikiId,
            events: appended.value.appendedEvents,
            now,
          });
          if (!batch.ok) {
            this.#deps.logger.refusal({
              ctx,
              operation,
              event,
              refusal: 'internal_error',
              field: 'notificationBatch',
              subject: wikiId,
              level: 'error',
            });
          }
        }
        const pageResult = await this.#listFeedEvents({
          raw: rawInput,
          operation,
          event,
          wikiId,
          ...(since !== undefined ? { since } : {}),
          limit: limitResult.value,
        });
        if (!pageResult.ok) return pageResult.outcome;
        const events = pageResult.events;
        const last = events.length > 0 ? events[events.length - 1] : undefined;
        const nextCursor =
          last !== undefined
            ? last.cursor
            : since !== undefined
              ? since
              : appended.value.headCursor;
        return okOutcome({
          wikiId,
          events,
          nextCursor: nextCursor ?? null,
          hasMore: pageResult.hasMore,
        });
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async pullPublicPublishedChanges(
    rawInput: PullPublicPublishedChangesInput,
  ): Promise<Outcome<PublishedChangeBatch>> {
    const operation = 'pullPublicPublishedChanges';
    const event = 'publication.feed_refused';
    try {
      const parsed = await this.#beginPublic(
        rawInput,
        operation,
        event,
        ['ctx', 'wikiId', 'since', 'limit'],
        ['ctx', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, wikiId, obj } = parsed.value;
      const limitResult = validateLimit(obj.limit, this.#deps.limits);
      if (!limitResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...limitResult.failure,
          subject: wikiId,
        });
      }
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, undefined, wikiId);
      if (!rate.ok) return rate;
      const published = await this.#requirePublicPublishedRecord({
        raw: rawInput,
        operation,
        event,
        wikiId,
      });
      if (!published.ok) return published.outcome;
      const feedResult = await this.#loadFeedState({
        raw: rawInput,
        operation,
        event,
        wikiId,
      });
      if (!feedResult.ok) return feedResult.outcome;
      const cursorResult = this.#validateFeedCursor({
        raw: rawInput,
        operation,
        event,
        wikiId,
        sinceValue: obj.since,
        bindings: feedResult.feed.cursorBindings,
      });
      if (!cursorResult.ok) return cursorResult.outcome;
      const since = cursorResult.since;
      const pageResult = await this.#listFeedEvents({
        raw: rawInput,
        operation,
        event,
        wikiId,
        ...(since !== undefined ? { since } : {}),
        limit: limitResult.value,
      });
      if (!pageResult.ok) return pageResult.outcome;
      const rowsMax = this.#deps.limits.publicationEventLogRowsMax();
      const bytesMax = this.#deps.limits.publicationEventLogBytesMax();
      const boundedEvents: PublishedChangeEvent[] = [];
      for (const eventRow of pageResult.events) {
        if (boundedEvents.length >= rowsMax) break;
        const candidate: PublishedChangeEvent = {
          wikiId: eventRow.wikiId,
          cursor: eventRow.cursor,
          sequence: eventRow.sequence,
          kind: eventRow.kind,
          ...(eventRow.revision !== undefined ? { revision: eventRow.revision } : {}),
          enqueuedAt: eventRow.enqueuedAt,
          releasedAt: eventRow.releasedAt,
        };
        const trial = [...boundedEvents, candidate];
        if (Buffer.byteLength(JSON.stringify(trial), 'utf8') > bytesMax) break;
        boundedEvents.push(candidate);
      }
      const truncated = boundedEvents.length < pageResult.events.length;
      const last =
        boundedEvents.length > 0 ? boundedEvents[boundedEvents.length - 1] : undefined;
      const nextCursor =
        last !== undefined
          ? last.cursor
          : since !== undefined
            ? since
            : feedResult.feed.headCursor;
      return okOutcome({
        wikiId,
        events: boundedEvents,
        nextCursor: nextCursor ?? null,
        hasMore: pageResult.hasMore || truncated,
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async getPublicPublishedFeedBaseline(
    rawInput: GetPublicPublishedFeedBaselineInput,
  ): Promise<Outcome<PublicPublishedFeedBaseline>> {
    const operation = 'getPublicPublishedFeedBaseline';
    const event = 'publication.feed_refused';
    try {
      const parsed = await this.#beginPublic(
        rawInput,
        operation,
        event,
        ['ctx', 'wikiId'],
        ['ctx', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, undefined, wikiId);
      if (!rate.ok) return rate;
      const published = await this.#requirePublicPublishedRecord({
        raw: rawInput,
        operation,
        event,
        wikiId,
      });
      if (!published.ok) return published.outcome;
      const feedResult = await this.#loadFeedState({
        raw: rawInput,
        operation,
        event,
        wikiId,
      });
      if (!feedResult.ok) return feedResult.outcome;
      return okOutcome({
        wikiId,
        headCursor: feedResult.feed.headCursor,
        sequence: feedResult.feed.sequence,
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async resyncPublishedFeed(
    rawInput: ResyncPublishedFeedInput,
  ): Promise<Outcome<FeedBaseline>> {
    const operation = 'resyncPublishedFeed';
    const event = 'publication.feed_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId'],
        ['ctx', 'authority', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      const auth = await this.#requireAuthority({
        raw: rawInput,
        operation,
        event,
        ctx,
        authority,
        wikiId,
        action: 'wiki.read',
        now: nowIso(this.#deps.clock),
      });
      if (!auth.ok) return auth;
      return await this.#deps.fence.run(wikiId, async () => {
        const now = nowIso(this.#deps.clock);
        let record: PublicationRecord | null;
        try {
          record = await this.#loadRecord(wikiId);
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (record !== null && record.tenantId !== authority.tenantId) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'wiki_not_found',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        const effective = record
          ? withAuthorityEncryptionLevel(record, authority.encryptionLevel)
          : defaultPublicationRecord({
              wikiId,
              tenantId: authority.tenantId,
              encryptionLevel: authority.encryptionLevel,
              now,
            });
        if (isClientEncrypted(effective.encryptionLevel)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'encryption_lift_required',
            field: 'encryptionLevel',
            subject: wikiId,
          });
        }
        if (!isActivePublished(effective)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'not_published',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        let feed;
        try {
          feed = await this.#deps.store.loadFeed(wikiId);
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'eventLog',
            subject: wikiId,
          });
        }
        if (this.#deps.timeout.expired(operation)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'upstream_unavailable',
            field: 'gnosis',
            subject: wikiId,
          });
        }
        let batchOutcome;
        try {
          batchOutcome = await this.#deps.gnosisExport.pullChangeBatch({
            ctx,
            authority,
            wikiId,
          });
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'upstream_unavailable',
            field: 'gnosis',
            subject: wikiId,
          });
        }
        if (!batchOutcome.ok) {
          const refusal = sanitizeRefusal(batchOutcome.refusal, 'upstream_unavailable');
          const field =
            refusal === 'cursor_invalid' || refusal === 'resync_required'
              ? 'cursor'
              : 'gnosis';
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal,
            field,
            subject: wikiId,
          });
        }
        const batchValidation = validateChangeBatch(
          batchOutcome.value,
          wikiId,
          this.#deps.limits,
        );
        if (!batchValidation.ok) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: batchValidation.refusal,
            field: 'gnosis',
            subject: wikiId,
          });
        }
        if (this.#deps.faults.isActive('fault.publication.event_emit')) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'eventLog',
            subject: wikiId,
          });
        }
        let replaced;
        try {
          replaced = await this.#deps.store.replaceFeedBaseline({
            wikiId,
            expectedHead: feed.headCursor,
            batch: batchOutcome.value,
            now,
            rowsMax: this.#deps.limits.publicationEventLogRowsMax(),
            bytesMax: this.#deps.limits.publicationEventLogBytesMax(),
            releaseDelaySeconds: this.#deps.limits.changeEventMaxDelaySeconds(),
          });
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'eventLog',
            subject: wikiId,
          });
        }
        if (!replaced.ok) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: sanitizeRefusal(replaced.refusal, 'internal_error'),
            field: replaced.field ?? 'eventLog',
            subject: wikiId,
          });
        }
        this.#deps.logger.audit({
          ctx,
          operation,
          event: 'publication.feed_baseline_reset',
          subject: wikiId,
        });
        return okOutcome(replaced.value.baseline);
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async pullNotificationBatches(
    rawInput: PullNotificationBatchesInput,
  ): Promise<Outcome<NotificationBatchPage>> {
    const operation = 'pullNotificationBatches';
    const event = 'publication.feed_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId', 'limit'],
        ['ctx', 'authority', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId, obj } = parsed.value;
      const limitResult = validateLimit(obj.limit, this.#deps.limits);
      if (!limitResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...limitResult.failure,
          subject: wikiId,
        });
      }
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      const auth = await this.#requireAuthority({
        raw: rawInput,
        operation,
        event,
        ctx,
        authority,
        wikiId,
        action: 'wiki.read',
        now: nowIso(this.#deps.clock),
      });
      if (!auth.ok) return auth;
      return await this.#deps.fence.run(wikiId, async () => {
        const now = nowIso(this.#deps.clock);
        let record: PublicationRecord | null;
        try {
          record = await this.#loadRecord(wikiId);
        } catch {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'internal_error',
            field: 'store',
            subject: wikiId,
          });
        }
        if (record !== null && record.tenantId !== authority.tenantId) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'wiki_not_found',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        const effective = record
          ? withAuthorityEncryptionLevel(record, authority.encryptionLevel)
          : defaultPublicationRecord({
              wikiId,
              tenantId: authority.tenantId,
              encryptionLevel: authority.encryptionLevel,
              now,
            });
        if (isClientEncrypted(effective.encryptionLevel)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'encryption_lift_required',
            field: 'encryptionLevel',
            subject: wikiId,
          });
        }
        if (!isActivePublished(effective)) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: 'not_published',
            field: 'wikiId',
            subject: wikiId,
          });
        }
        const page = await this.#notifications.pull({
          wikiId,
          limit: limitResult.value,
          now,
        });
        if (!page.ok) {
          return this.#refuse({
            raw: rawInput,
            operation,
            event,
            refusal: page.refusal,
            ...(page.field !== undefined ? { field: page.field } : {}),
            subject: wikiId,
          });
        }
        if (page.value.batches.length > 0) {
          this.#deps.logger.audit({
            ctx,
            operation,
            event: 'publication.notification_batch_streamed',
            subject: wikiId,
          });
        }
        return page;
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async requestWikiDeletion(rawInput: RequestWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>> {
    const operation = 'requestWikiDeletion';
    const event = 'publication.deletion_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId'],
        ['ctx', 'authority', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      return await this.#deletion.request({ ctx, authority, wikiId });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async runDeletionSweep(rawInput: RunDeletionSweepInput): Promise<Outcome<DeletionSweepStatus>> {
    const operation = 'runDeletionSweep';
    const event = 'publication.deletion_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId'],
        ['ctx', 'authority', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      return await this.#deletion.run({ ctx, authority, wikiId });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async finalizeWikiDeletion(
    rawInput: FinalizeWikiDeletionInput,
  ): Promise<Outcome<DeletionSweepStatus>> {
    const operation = 'finalizeWikiDeletion';
    const event = 'publication.deletion_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId'],
        ['ctx', 'authority', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      return await this.#deletion.finalize({ ctx, authority, wikiId });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async getDeletionSweepStatus(
    rawInput: GetDeletionSweepStatusInput,
  ): Promise<Outcome<DeletionSweepStatus>> {
    const operation = 'getDeletionSweepStatus';
    const event = 'publication.deletion_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'wikiId'],
        ['ctx', 'authority', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId } = parsed.value;
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      return await this.#deletion.status({ ctx, authority, wikiId });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }

  async closePublicGatesForRestore(
    rawInput: ClosePublicGatesForRestoreInput,
  ): Promise<Outcome<RestoreGateClosureDirective>> {
    const operation = 'closePublicGatesForRestore';
    const event = 'publication.state_refused';
    try {
      const env = validateEnvelope(
        rawInput,
        {
          allowed: ['ctx', 'restoreAuthorization', 'restoreId', 'affectedWikiIds'],
          required: ['ctx', 'restoreAuthorization', 'restoreId', 'affectedWikiIds'],
        },
        this.#deps.limits,
      );
      if (!env.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...env.failure,
          subject: env.failure.subject ?? 'request',
        });
      }
      const ctx = env.obj.ctx as OperationContext;
      const restoreIdResult = validateSafeRef(env.obj.restoreId, 'restoreId', 128);
      if (!restoreIdResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...restoreIdResult.failure,
          subject: 'request',
        });
      }
      const affectedResult = validateAffectedWikiIds(env.obj.affectedWikiIds);
      if (!affectedResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...affectedResult.failure,
          subject: 'request',
        });
      }
      const authShape = validateRestoreAuthorizationShape(env.obj.restoreAuthorization);
      if (!authShape.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...authShape.failure,
          subject: 'request',
        });
      }
      const rate = await enforceRateLimit({
        rateLimiter: this.#deps.rateLimiter,
        operation,
        ctx,
      });
      if (!rate.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          refusal: 'rate_limited',
          field: 'rateLimit',
          subject: 'request',
        });
      }
      return await this.#restore.closeAll({
        ctx,
        restoreAuthorization: authShape.value,
        restoreId: restoreIdResult.value,
        affectedWikiIds: affectedResult.value,
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: 'request',
      });
    }
  }

  async releaseRestorePublicGate(
    rawInput: ReleaseRestorePublicGateInput,
  ): Promise<Outcome<ReleaseRestorePublicGateResult>> {
    const operation = 'releaseRestorePublicGate';
    const event = 'publication.gate_refused';
    try {
      const parsed = await this.#beginAuthority(
        rawInput,
        operation,
        event,
        ['ctx', 'authority', 'restoreId', 'wikiId'],
        ['ctx', 'authority', 'restoreId', 'wikiId'],
      );
      if (!parsed.ok) return parsed.outcome;
      const { ctx, authority, wikiId, obj } = parsed.value;
      const restoreIdResult = validateSafeRef(obj.restoreId, 'restoreId', 128);
      if (!restoreIdResult.ok) {
        return this.#refuse({
          raw: rawInput,
          operation,
          event,
          ...restoreIdResult.failure,
          subject: wikiId,
        });
      }
      const rate = await this.#rate(rawInput, operation, event, ctx, wikiId, authority.principalId, wikiId);
      if (!rate.ok) return rate;
      return await this.#restore.release({
        ctx,
        authority,
        restoreId: restoreIdResult.value,
        wikiId,
      });
    } catch {
      return this.#refuse({
        raw: rawInput,
        operation,
        event,
        refusal: 'internal_error',
        field: 'store',
        subject: candidateSubject(rawInput),
      });
    }
  }
}
