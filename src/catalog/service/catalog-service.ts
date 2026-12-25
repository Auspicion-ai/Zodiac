import { isPlainObject } from '../../shared/validation.ts';
import type {
  ApplyRestoreQuarantineDirectiveInput,
  CatalogChangeSyncResult,
  CatalogConfig,
  CatalogDeletionState,
  CatalogIndexState,
  CatalogItemView,
  CatalogPort,
  CatalogQuarantineState,
  CatalogQueryResult,
  CatalogStateView,
  ChangeBatchResult,
  Clock,
  DeleteWikiCatalogInput,
  FaultInjector,
  FeedCursor,
  FinalizeWikiCatalogDeletionInput,
  GetCatalogStateInput,
  GnosisExportPort,
  IdGenerator,
  IdentityPort,
  IndexCatalogItemsInput,
  KeyCustodyPort,
  MarkWikiDeletingInput,
  OperationContext,
  Outcome,
  ProjectPublicCatalogInput,
  PublicCatalogGateProbe,
  PublicProjectionState,
  QueryCatalogPrivateInput,
  QueryCatalogPublicInput,
  QuarantineWikiCatalogInput,
  RateLimiterSeam,
  RebuildCatalogInput,
  ReconcileWikiQuarantineInput,
  ResolvedAuthority,
  RestoreAuthorization,
  RestoreAuthorizationVerifier,
  RestoreQuarantineDirective,
  StructuredLogger,
  SyncCatalogChangesInput,
  TimeoutSeam,
  Watermark,
} from '../ports/catalog-port.ts';
import type { CatalogStorageAdapter, StagedGeneration, StagedItems, TenantDbLocator } from '../storage/tenant-db.ts';
import type { CatalogDirectory, DirectoryEntryFixture } from '../storage/catalog-directory.ts';
import type { RestoreDirectiveStore, StoredCatalogState, StoredQuarantine } from '../storage/tenant-db.ts';
import { CATALOG_SCHEMA_VERSION } from '../schema/directory.ts';
import { isOpaqueLocatorValue } from '../schema/directory.ts';
import {
  CATALOG_LIMITS,
  UNKNOWN_FIELD,
  jsonEnvelopeByteLength,
} from '../bounds/limits.ts';
import {
  mapThrownToRefusal,
  okOutcome,
  refuseOutcome,
  RefusalAbort,
  StoragePermissionError,
} from '../errors/refusal-mapping.ts';
import {
  emitCompleted,
  emitRefusal,
} from '../logging/redacted-events.ts';
import {
  bindAuthority,
  requireAclRow,
  requirePublicLevel,
} from '../authority/authority-gate.ts';
import {
  validateRestoreAuthorization,
  validateRestoreQuarantineDirective,
  verifyRestoreAuthorizationBinding,
} from '../authority/restore-authority-gate.ts';
import { checkKeyMetadata } from '../keys/key-metadata-gate.ts';
import {
  validateAuthorityShape,
  validateConfig,
  validateFeedCursorValue,
  materializeIndexItems,
  validateIndexInput,
  validateIndexInputEnvelope,
  validateLimit,
  validateMonotonicWatermark,
  validateOperationContext,
  validateOptionalOpaqueRestoreRef,
  validateQueryInputPrivate,
  validateQueryInputPublic,
  validateQuerySpec,
  validateSinceCursor,
  validateWikiIdValue,
  type ValidatedIndexInput,
} from '../index/item-validator.ts';
import {
  buildIndexPlan,
} from '../index/upsert.ts';
import {
  createStagedGeneration,
  recordFeedCursorOnly,
  toStagedItemInputs,
} from '../index/generation-store.ts';
import {
  pullChangeBatch,
} from '../index/change-sync.ts';
import {
  pullDirectSnapshot,
  type ValidatedSnapshot,
} from '../index/rebuild.ts';
import {
  buildPrivateQueryPlan,
  runPrivateQuery,
  toPrivateItemView,
} from '../query/private-query.ts';
import {
  buildPublicEmptyResult,
  buildPublicQueryPlan,
  checkPublicGate,
  readPublicQuery,
  toPublicItemView,
} from '../query/public-query.ts';
import {
  DefaultCatalogCursorCodec,
  decodeAndBindCursor,
  fingerprintQuery,
  type CatalogCursorCodec,
} from '../query/cursor.ts';
import {
  buildPublicRowsFromPrivate,
  projectPublicRows,
} from '../projection/public-catalog.ts';
import {
  buildOpenClosure,
  buildQuarantinedStoredState,
  buildQuarantineClosure,
  buildReleasedQuarantine,
  isEffectivelyQuarantined,
  toCatalogQuarantineState,
} from '../lifecycle/quarantine.ts';
import {
  buildDirectiveClosure,
  buildDirectiveQuarantineState,
} from '../lifecycle/quarantine-directive.ts';
import {
  buildDeletionClosure,
  buildDeletionRequestState,
  isFinalizeWindowOpen,
  toCatalogDeletionState,
} from '../lifecycle/deletion.ts';

export interface CatalogServiceDeps {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly gnosisExport: GnosisExportPort;
  readonly publicGate: PublicCatalogGateProbe;
  readonly store: CatalogStorageAdapter;
  readonly directory: CatalogDirectory;
  readonly directiveStore: RestoreDirectiveStore;
  readonly restoreAuthorizationVerifier: RestoreAuthorizationVerifier;
  readonly config?: CatalogConfig;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  readonly faults?: FaultInjector;
  readonly logger?: StructuredLogger;
  readonly cursorCodec?: CatalogCursorCodec;
  readonly rateLimiter?: RateLimiterSeam;
  readonly timeout?: TimeoutSeam;
}

const noopLogger: StructuredLogger = {
  emit: () => {
    // no-op default; composition always injects a capture logger in tests.
  },
};

function createDefaultIds(): IdGenerator {
  const counts = new Map<string, number>();
  return {
    next(prefix: string): string {
      const next = (counts.get(prefix) ?? 0) + 1;
      counts.set(prefix, next);
      return `${prefix}-${String(next).padStart(6, '0')}`;
    },
  };
}

class SlidingWindowRateLimiter implements RateLimiterSeam {
  #windows = new Map<string, number[]>();

  allow(key: string, nowMs: number, limitPerMinute: number): boolean {
    const cutoff = nowMs - 60_000;
    const existing = this.#windows.get(key) ?? [];
    const kept = existing.filter((timestamp) => timestamp > cutoff);
    if (kept.length >= limitPerMinute) {
      this.#windows.set(key, kept);
      return false;
    }
    kept.push(nowMs);
    this.#windows.set(key, kept);
    return true;
  }
}

function normalizePublicQueryOutcome<T>(outcome: Outcome<T>): Outcome<T> {
  if (outcome.ok) return outcome;
  if (outcome.refusal === 'not_published') {
    return refuseOutcome<T>('not_published');
  }
  return refuseOutcome<T>(outcome.refusal, {
    ...(outcome.field !== undefined ? { field: outcome.field } : {}),
    ...(outcome.subject !== undefined ? { subject: outcome.subject } : {}),
  });
}

function inboundEnvelopeBytes(operation: string, rawInput: unknown): number {
  // D-22: export-derived item payload/embedding bytes are a separate dimension
  // with no per-document/page cap. Every other inbound field (including extra
  // keys and directive lists) is bounded by the canonical envelope limit.
  if (operation === 'indexCatalogItems' && isPlainObject(rawInput)) {
    try {
      const strippedItems = Array.isArray(rawInput.items)
        ? rawInput.items.map((item) => {
            if (!isPlainObject(item)) return item;
            const copy: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(item)) {
              if (key === 'payload' || key === 'embedding') continue;
              copy[key] = value;
            }
            return copy;
          })
        : rawInput.items;
      const envelope: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rawInput)) {
        envelope[key] = key === 'items' ? strippedItems : value;
      }
      return jsonEnvelopeByteLength(envelope);
    } catch {
      return 0;
    }
  }
  return jsonEnvelopeByteLength(rawInput);
}

function checkObjectShape(
  raw: unknown,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[],
): Outcome<Record<string, unknown>> {
  if (!isPlainObject(raw)) return refuseOutcome('validation_error', { field: 'input' });
  try {
    for (const key of Object.keys(raw)) {
      if (!allowedKeys.includes(key)) {
        return refuseOutcome('validation_error', { field: UNKNOWN_FIELD });
      }
    }
    for (const key of requiredKeys) {
      if (!Object.hasOwn(raw, key)) {
        return refuseOutcome('validation_error', { field: key });
      }
    }
    return okOutcome(raw);
  } catch {
    return refuseOutcome('validation_error', { field: 'input' });
  }
}

function validateRebuildInput(raw: unknown): Outcome<{
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}> {
  const shape = checkObjectShape(raw, ['ctx', 'authority', 'wikiId'], ['ctx', 'authority', 'wikiId']);
  if (!shape.ok) return shape;
  const authority = validateAuthorityShape(shape.value.authority);
  if (!authority.ok) return authority;
  const wikiId = validateWikiIdValue(shape.value.wikiId);
  if (!wikiId.ok) return wikiId;
  return okOutcome({ authority: authority.value, wikiId: wikiId.value });
}

function validateSyncInput(raw: unknown): Outcome<{
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly since: FeedCursor | undefined;
}> {
  const shape = checkObjectShape(
    raw,
    ['ctx', 'authority', 'wikiId', 'since'],
    ['ctx', 'authority', 'wikiId'],
  );
  if (!shape.ok) return shape;
  const authority = validateAuthorityShape(shape.value.authority);
  if (!authority.ok) return authority;
  const wikiId = validateWikiIdValue(shape.value.wikiId);
  if (!wikiId.ok) return wikiId;
  let since: FeedCursor | undefined;
  if (Object.hasOwn(shape.value, 'since') && shape.value.since !== undefined) {
    const parsed = validateFeedCursorValue(shape.value.since, 'since');
    if (!parsed.ok) return parsed;
    since = parsed.value;
  }
  return okOutcome({ authority: authority.value, wikiId: wikiId.value, since });
}

function validateProjectInput(raw: unknown): Outcome<{
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly decision: 'private' | 'published';
}> {
  const shape = checkObjectShape(
    raw,
    ['ctx', 'authority', 'wikiId', 'decision'],
    ['ctx', 'authority', 'wikiId', 'decision'],
  );
  if (!shape.ok) return shape;
  const authority = validateAuthorityShape(shape.value.authority);
  if (!authority.ok) return authority;
  const wikiId = validateWikiIdValue(shape.value.wikiId);
  if (!wikiId.ok) return wikiId;
  if (shape.value.decision !== 'private' && shape.value.decision !== 'published') {
    return refuseOutcome('validation_error', { field: 'decision' });
  }
  return okOutcome({ authority: authority.value, wikiId: wikiId.value, decision: shape.value.decision });
}

function validateBasicAuthorityInput(raw: unknown, allowRestoreRef: boolean): Outcome<{
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly restoreRef?: string;
}> {
  const allowed = allowRestoreRef
    ? ['ctx', 'authority', 'wikiId', 'restoreRef']
    : ['ctx', 'authority', 'wikiId'];
  const shape = checkObjectShape(raw, allowed, ['ctx', 'authority', 'wikiId']);
  if (!shape.ok) return shape;
  const authority = validateAuthorityShape(shape.value.authority);
  if (!authority.ok) return authority;
  const wikiId = validateWikiIdValue(shape.value.wikiId);
  if (!wikiId.ok) return wikiId;
  let restoreRef: string | undefined;
  if (Object.hasOwn(shape.value, 'restoreRef')) {
    const parsed = validateOptionalOpaqueRestoreRef(shape.value.restoreRef);
    if (!parsed.ok) return parsed;
    restoreRef = parsed.value;
  }
  return okOutcome({
    authority: authority.value,
    wikiId: wikiId.value,
    ...(restoreRef !== undefined ? { restoreRef } : {}),
  });
}

function validateApplyRestoreInput(raw: unknown): Outcome<{
  readonly authorization: RestoreAuthorization;
  readonly directive: RestoreQuarantineDirective;
}> {
  const shape = checkObjectShape(
    raw,
    ['ctx', 'authorization', 'directive'],
    ['ctx', 'directive'],
  );
  if (!shape.ok) return shape;
  const directive = validateRestoreQuarantineDirective(shape.value.directive);
  if (!directive.ok) return directive;
  return okOutcome({
    // Missing/invalid authorization is classified by the restore gate as
    // canonical forbidden subject restore.authority.
    authorization: shape.value.authorization as RestoreAuthorization,
    directive: directive.value,
  });
}

function buildStagedSnapshot(input: {
  readonly wikiId: string;
  readonly generation: number;
  readonly source: 'snapshot' | 'rebuild' | 'change_sync';
  readonly snapshot: ValidatedSnapshot;
  readonly now: string;
  readonly stageId: string;
}): { readonly stagedGeneration: StagedGeneration; readonly stagedItems: StagedItems } {
  const items = toStagedItemInputs({
    items: input.snapshot.items,
    watermark: input.snapshot.watermark,
    createdAt: input.now,
    updatedAt: input.now,
  });
  const stagedGeneration = createStagedGeneration({
    wikiId: input.wikiId,
    stageId: input.stageId,
    generation: input.generation,
    watermark: input.snapshot.watermark,
    source: input.source,
    createdAt: input.now,
    indexedDocuments: input.snapshot.indexedDocuments,
    indexedFacts: input.snapshot.indexedFacts,
    ignoredUnknown: input.snapshot.ignoredUnknown,
  });
  const stagedItems: StagedItems = {
    generation: input.generation,
    items,
    mode: 'replace',
    indexedDocuments: input.snapshot.indexedDocuments,
    indexedFacts: input.snapshot.indexedFacts,
    ignoredUnknown: input.snapshot.ignoredUnknown,
  };
  return { stagedGeneration, stagedItems };
}

function buildPublicRowsFromSnapshot(input: {
  readonly wikiId: string;
  readonly generation: number;
  readonly snapshot: ValidatedSnapshot;
  readonly projectedAt: string;
}): readonly {
  readonly wikiId: string;
  readonly generation: number;
  readonly watermark: Watermark;
  readonly kind: 'document' | 'fact';
  readonly itemId: string;
  readonly revision: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly embedding?: readonly number[];
  readonly projectedAt: string;
}[] {
  return input.snapshot.items.map((item) => ({
    wikiId: input.wikiId,
    generation: input.generation,
    watermark: input.snapshot.watermark,
    kind: item.kind,
    itemId: item.itemId,
    revision: item.revision,
    payload: item.payload,
    ...(item.embedding !== undefined ? { embedding: item.embedding } : {}),
    projectedAt: input.projectedAt,
  }));
}

export class CatalogService implements CatalogPort {
  readonly #identity: IdentityPort;
  readonly #keyCustody: KeyCustodyPort;
  readonly #gnosisExport: GnosisExportPort;
  readonly #publicGate: PublicCatalogGateProbe;
  readonly #store: CatalogStorageAdapter;
  readonly #directory: CatalogDirectory;
  readonly #directiveStore: RestoreDirectiveStore;
  readonly #restoreVerifier: RestoreAuthorizationVerifier | undefined;
  readonly #rawConfig: unknown;
  readonly #clock: Clock;
  readonly #ids: IdGenerator;
  readonly #faults: FaultInjector;
  readonly #logger: StructuredLogger;
  readonly #cursorCodec: CatalogCursorCodec;
  readonly #rateLimiter: RateLimiterSeam;
  readonly #timeout: TimeoutSeam;

  constructor(deps: CatalogServiceDeps) {
    this.#identity = deps.identity;
    this.#keyCustody = deps.keyCustody;
    this.#gnosisExport = deps.gnosisExport;
    this.#publicGate = deps.publicGate;
    this.#store = deps.store;
    this.#directory = deps.directory;
    this.#directiveStore = deps.directiveStore;
    this.#restoreVerifier = deps.restoreAuthorizationVerifier as
      | RestoreAuthorizationVerifier
      | undefined;
    this.#rawConfig =
      deps.config === undefined
        ? { retentionWindowDays: CATALOG_LIMITS.retentionWindowDays }
        : deps.config;
    this.#clock = deps.clock ?? { now: () => new Date().toISOString() };
    this.#ids = deps.ids ?? createDefaultIds();
    this.#faults = deps.faults ?? { check: () => ({ kind: 'none' }) };
    this.#logger = deps.logger ?? noopLogger;
    this.#cursorCodec = deps.cursorCodec ?? new DefaultCatalogCursorCodec();
    this.#rateLimiter = deps.rateLimiter ?? new SlidingWindowRateLimiter();
    this.#timeout = deps.timeout ?? { expired: () => false };
  }

  async #run<T>(
    operation: string,
    rawInput: unknown,
    body: (ctx: OperationContext, config: CatalogConfig) => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    let rawCtx: unknown;
    try {
      rawCtx = isPlainObject(rawInput) ? rawInput.ctx : undefined;
    } catch {
      rawCtx = undefined;
    }
    const ctxOutcome = validateOperationContext(rawCtx);
    if (!ctxOutcome.ok) {
      const refusal = refuseOutcome<T>(ctxOutcome.refusal, {
        ...(ctxOutcome.field !== undefined ? { field: ctxOutcome.field } : {}),
        ...(ctxOutcome.subject !== undefined ? { subject: ctxOutcome.subject } : {}),
      });
      emitRefusal({
        logger: this.#logger,
        ctx: rawCtx,
        operation,
        refusal: ctxOutcome.refusal,
        ...(ctxOutcome.field !== undefined ? { field: ctxOutcome.field } : {}),
        ...(ctxOutcome.subject !== undefined ? { subject: ctxOutcome.subject } : {}),
      });
      return refusal;
    }
    const ctx = ctxOutcome.value;
    const configOutcome = validateConfig(this.#rawConfig);
    if (!configOutcome.ok) {
      const refusal = refuseOutcome<T>(configOutcome.refusal, {
        ...(configOutcome.field !== undefined ? { field: configOutcome.field } : {}),
        ...(configOutcome.subject !== undefined ? { subject: configOutcome.subject } : {}),
      });
      this.#emitRefusalFor(operation, ctx, refusal);
      return refusal;
    }
    const config = configOutcome.value;
    try {
      const envelopeBytes = inboundEnvelopeBytes(operation, rawInput);
      if (
        Number.isFinite(envelopeBytes) &&
        envelopeBytes > CATALOG_LIMITS.jsonRequestBodyBytesMax
      ) {
        const refusal = refuseOutcome<T>('payload_too_large', { field: 'envelope' });
        this.#emitRefusalFor(operation, ctx, refusal);
        return refusal;
      }
      if (this.#timeout.expired(operation)) {
        const refusal = refuseOutcome<T>('upstream_unavailable');
        this.#emitRefusalFor(operation, ctx, refusal);
        return refusal;
      }
      const result = await body(ctx, config);
      if (!result.ok) this.#emitRefusalFor(operation, ctx, result);
      return result;
    } catch (error) {
      const mapped = mapThrownToRefusal(error);
      const refusal = refuseOutcome<T>(mapped.refusal, {
        ...(mapped.field !== undefined ? { field: mapped.field } : {}),
        ...(mapped.subject !== undefined ? { subject: mapped.subject } : {}),
      });
      this.#emitRefusalFor(operation, ctx, refusal);
      return refusal;
    }
  }

  #emitRefusalFor(operation: string, ctx: OperationContext, outcome: Outcome<unknown>): void {
    if (outcome.ok) return;
    emitRefusal({
      logger: this.#logger,
      ctx,
      operation,
      refusal: outcome.refusal,
      ...(outcome.field !== undefined ? { field: outcome.field } : {}),
      ...(outcome.subject !== undefined ? { subject: outcome.subject } : {}),
    });
  }

  #allowedByRate(key: string): boolean {
    const nowMs = Date.parse(this.#clock.now());
    return this.#rateLimiter.allow(
      key,
      Number.isFinite(nowMs) ? nowMs : 0,
      CATALOG_LIMITS.rateLimitRequestsPerMinute,
    );
  }

  #faultUnavailable(point: string): boolean {
    return this.#faults.check(point).kind === 'unavailable';
  }

  async #withDirectoryCompensation<T>(
    wikiId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const prior: DirectoryEntryFixture | null = await this.#directory.snapshotEntry(wikiId);
    try {
      return await operation();
    } catch (error) {
      try {
        await this.#directory.restoreEntry(wikiId, prior);
      } catch {
        // Compensation failure must not mask the original refusal/error.
      }
      throw error;
    }
  }

  async #authorizeWithAcl(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly action: 'wiki.write' | 'wiki.read' | 'wiki.publish' | 'wiki.delete';
    readonly nullRefusal?: 'wiki_not_found' | 'not_published' | 'quarantined';
  }): Promise<Outcome<ResolvedAuthority>> {
    const bound = await bindAuthority({
      identity: this.#identity,
      ctx: input.ctx,
      authority: input.authority,
      wikiId: input.wikiId,
      action: input.action,
    });
    if (!bound.ok) return bound;
    const acl = await requireAclRow({
      identity: this.#identity,
      ctx: input.ctx,
      authority: bound.value,
      wikiId: input.wikiId,
      ...(input.nullRefusal !== undefined ? { nullRefusal: input.nullRefusal } : {}),
    });
    if (!acl.ok) return acl;
    return bound;
  }

  async #resolveLocator(ctx: OperationContext, authority: ResolvedAuthority): Promise<Outcome<TenantDbLocator>> {
    try {
      const record = await this.#identity.getTenantRecord({
        ctx,
        authority,
        tenantId: authority.tenantId,
      });
      if (!record.ok) {
        return refuseOutcome(record.refusal, {
          ...(record.field !== undefined ? { field: record.field } : {}),
          ...(record.subject !== undefined ? { subject: record.subject } : {}),
        });
      }
      const value = record.value;
      if (
        !value ||
        value.tenantId !== authority.tenantId ||
        value.wikiId !== authority.wikiId ||
        !isOpaqueLocatorValue(value.databaseId) ||
        !isOpaqueLocatorValue(value.tenantId)
      ) {
        return refuseOutcome('wiki_not_found', { subject: authority.wikiId });
      }
      if (value.state === 'deleted') {
        return refuseOutcome('wiki_not_found', { subject: authority.wikiId });
      }
      return okOutcome({ tenantId: value.tenantId, databaseId: value.databaseId });
    } catch {
      return refuseOutcome('internal_error');
    }
  }

  #indexStateFrom(state: StoredCatalogState, directiveQuarantine: StoredQuarantine | null): CatalogIndexState {
    return {
      wikiId: state.wikiId,
      tenantId: state.tenantId,
      watermark: (state.watermark ?? ('' as Watermark)) as Watermark,
      format: 'provident-graph/1',
      formatVersion: 1,
      generation: state.generation,
      indexedDocuments: state.indexedDocuments,
      indexedFacts: state.indexedFacts,
      ignoredUnknown: state.ignoredUnknown,
      quarantine: toCatalogQuarantineState(state.wikiId, state.quarantine, directiveQuarantine),
    };
  }

  #assertOpenState(
    state: StoredCatalogState,
    directiveQuarantine: StoredQuarantine | null,
  ): Outcome<void> {
    if (isEffectivelyQuarantined(state.quarantine, directiveQuarantine)) {
      return refuseOutcome('quarantined', { subject: 'wiki' });
    }
    if (state.deletion.tombstoneActive) {
      return refuseOutcome('wiki_not_found', { subject: state.wikiId });
    }
    if (state.closure.closed) {
      if (state.closure.reason === 'quarantined') {
        return refuseOutcome('quarantined', { subject: 'wiki' });
      }
      return refuseOutcome('wiki_not_found', { subject: state.wikiId });
    }
    return okOutcome(undefined);
  }

  async indexCatalogItems(
    input: IndexCatalogItemsInput,
  ): Promise<Outcome<CatalogIndexState>> {
    return this.#run('indexCatalogItems', input, async (ctx) => {
      const envelopeResult = validateIndexInputEnvelope(input);
      if (!envelopeResult.ok) return envelopeResult;
      const envelope = envelopeResult.value;
      const bound = await this.#authorizeWithAcl({
        ctx,
        authority: envelope.authority,
        wikiId: envelope.wikiId,
        action: 'wiki.write',
        nullRefusal: 'wiki_not_found',
      });
      if (!bound.ok) return bound;
      if (!this.#allowedByRate(bound.value.principalId)) return refuseOutcome('rate_limited');
      const level = requirePublicLevel(bound.value);
      if (!level.ok) return level;
      const locator = await this.#resolveLocator(ctx, bound.value);
      if (!locator.ok) return locator;
      const key = await checkKeyMetadata({
        keyCustody: this.#keyCustody,
        ctx,
        authority: bound.value,
      });
      if (!key.ok) return key;
      const now = this.#clock.now();
      const stageId = this.#ids.next('gen');
      const outcome = await this.#withDirectoryCompensation(envelope.wikiId, () =>
        this.#store.withTenant(bound.value, async (tx) => {
        return tx.query(async (q) => {
          const state = await q.loadState(envelope.wikiId);
          const directiveQ = await this.#directiveStore.getQuarantine(envelope.wikiId);
          const open = this.#assertOpenState(state, directiveQ);
          if (!open.ok) return open;
          const watermarkCheck = validateMonotonicWatermark({
            stored: state.watermark,
            incoming: envelope.watermark,
            mode: envelope.mode,
          });
          if (!watermarkCheck.ok) return watermarkCheck;
          if (envelope.mode === 'delta' && state.activeGeneration === 0) {
            return refuseOutcome('validation_error', { field: 'watermark' });
          }
          const validatedResult = materializeIndexItems(envelope);
          if (!validatedResult.ok) return validatedResult;
          const validated = validatedResult.value;
          const plan = buildIndexPlan({
            validated,
            previousGeneration:
              validated.mode === 'delta' ? state.activeGeneration : state.generation,
            now,
            stageId,
          });
          if (this.#faultUnavailable('fault.catalog.write')) {
            return refuseOutcome('upstream_unavailable');
          }
          if (plan.mode === 'snapshot' && plan.stagedGeneration) {
            await q.stageGeneration(plan.stagedGeneration);
            await q.upsertItems(plan.stagedItems);
            await q.swapGeneration(validated.wikiId, plan.generation);
          } else {
            await q.upsertItems(plan.stagedItems);
          }
          await this.#directory.remember(validated.wikiId, locator.value, CATALOG_SCHEMA_VERSION);
          const newState = await q.loadState(validated.wikiId);
          const newDirectiveQ = await this.#directiveStore.getQuarantine(validated.wikiId);
          return okOutcome(this.#indexStateFrom(newState, newDirectiveQ));
        });
      }));
      if (!outcome.ok) return outcome;
      emitCompleted({
        logger: this.#logger,
        ctx,
        operation: 'indexCatalogItems',
        event: 'catalog.index.completed',
        detail: { mode: envelope.mode, generation: outcome.value.generation },
      });
      return outcome;
    });
  }

  async rebuildCatalog(input: RebuildCatalogInput): Promise<Outcome<CatalogIndexState>> {
    return this.#run('rebuildCatalog', input, async (ctx) => {
      const validated = validateRebuildInput(input);
      if (!validated.ok) return validated;
      const bound = await this.#authorizeWithAcl({
        ctx,
        authority: validated.value.authority,
        wikiId: validated.value.wikiId,
        action: 'wiki.write',
        nullRefusal: 'wiki_not_found',
      });
      if (!bound.ok) return bound;
      if (!this.#allowedByRate(bound.value.principalId)) return refuseOutcome('rate_limited');
      const level = requirePublicLevel(bound.value);
      if (!level.ok) return level;
      const locator = await this.#resolveLocator(ctx, bound.value);
      if (!locator.ok) return locator;
      const key = await checkKeyMetadata({
        keyCustody: this.#keyCustody,
        ctx,
        authority: bound.value,
      });
      if (!key.ok) return key;
      const now = this.#clock.now();
      const stageId = this.#ids.next('gen');
      const outcome = await this.#withDirectoryCompensation(validated.value.wikiId, () =>
        this.#store.withTenant(bound.value, async (tx) => {
        const pre = await tx.query(async (q) => {
          const state = await q.loadState(validated.value.wikiId);
          const directiveQ = await this.#directiveStore.getQuarantine(validated.value.wikiId);
          const open = this.#assertOpenState(state, directiveQ);
          if (!open.ok) return open;
          return okOutcome(state);
        });
        if (!pre.ok) return pre;
        if (this.#faultUnavailable('fault.gnosis.export') || this.#faultUnavailable('fault.catalog.rebuild')) {
          return refuseOutcome('upstream_unavailable');
        }
        const snapshot = await pullDirectSnapshot({
          gnosisExport: this.#gnosisExport,
          ctx,
          authority: bound.value,
          wikiId: validated.value.wikiId,
        });
        if (!snapshot.ok) return snapshot;
        const watermarkCheck = validateMonotonicWatermark({
          stored: pre.value.watermark,
          incoming: snapshot.value.watermark,
          mode: 'snapshot',
        });
        if (!watermarkCheck.ok) return watermarkCheck;
        if (this.#faultUnavailable('fault.catalog.rebuild')) {
          return refuseOutcome('upstream_unavailable');
        }
        const generation = pre.value.generation + 1;
        const staged = buildStagedSnapshot({
          wikiId: validated.value.wikiId,
          generation,
          source: 'rebuild',
          snapshot: snapshot.value,
          now,
          stageId,
        });
        const finalState = await tx.query(async (q) => {
          await q.stageGeneration(staged.stagedGeneration);
          await q.upsertItems(staged.stagedItems);
          await q.swapGeneration(validated.value.wikiId, generation);
          await q.recordFeedCursor(validated.value.wikiId, null);
          return q.loadState(validated.value.wikiId);
        });
        await this.#directory.remember(validated.value.wikiId, locator.value, CATALOG_SCHEMA_VERSION);
        const newDirectiveQ = await this.#directiveStore.getQuarantine(validated.value.wikiId);
        return okOutcome(this.#indexStateFrom(finalState, newDirectiveQ));
      }));
      if (!outcome.ok) return outcome;
      emitCompleted({
        logger: this.#logger,
        ctx,
        operation: 'rebuildCatalog',
        event: 'catalog.rebuild.completed',
        detail: { generation: outcome.value.generation },
      });
      return outcome;
    });
  }

  async syncCatalogChanges(
    input: SyncCatalogChangesInput,
  ): Promise<Outcome<CatalogChangeSyncResult>> {
    return this.#run('syncCatalogChanges', input, async (ctx) => {
      const validated = validateSyncInput(input);
      if (!validated.ok) return validated;
      const bound = await this.#authorizeWithAcl({
        ctx,
        authority: validated.value.authority,
        wikiId: validated.value.wikiId,
        action: 'wiki.write',
        nullRefusal: 'wiki_not_found',
      });
      if (!bound.ok) return bound;
      if (!this.#allowedByRate(bound.value.principalId)) return refuseOutcome('rate_limited');
      const level = requirePublicLevel(bound.value);
      if (!level.ok) return level;
      const locator = await this.#resolveLocator(ctx, bound.value);
      if (!locator.ok) return locator;
      const key = await checkKeyMetadata({
        keyCustody: this.#keyCustody,
        ctx,
        authority: bound.value,
      });
      if (!key.ok) return key;
      const now = this.#clock.now();
      const stageId = this.#ids.next('gen');
      const outcome = await this.#withDirectoryCompensation(validated.value.wikiId, () =>
        this.#store.withTenant(bound.value, async (tx) => {
        const pre = await tx.query(async (q) => {
          const state = await q.loadState(validated.value.wikiId);
          const directiveQ = await this.#directiveStore.getQuarantine(validated.value.wikiId);
          const open = this.#assertOpenState(state, directiveQ);
          if (!open.ok) return open;
          return okOutcome(state);
        });
        if (!pre.ok) return pre;
        const sinceCheck = validateSinceCursor({
          stored: pre.value.feedCursor,
          supplied: validated.value.since,
        });
        if (!sinceCheck.ok) return sinceCheck;
        if (this.#faultUnavailable('fault.gnosis.changes')) {
          return refuseOutcome('upstream_unavailable');
        }
        const batchResult = await pullChangeBatch({
          gnosisExport: this.#gnosisExport,
          ctx,
          authority: bound.value,
          wikiId: validated.value.wikiId,
          since: sinceCheck.value,
        });
        if (!batchResult.ok) return batchResult;
        const batch: ChangeBatchResult = batchResult.value;
        const nextCursor = batch.nextCursor;
        if (batch.events.length === 0) {
          const stateAfter = await tx.query(async (q) => {
            await q.recordFeedCursor(validated.value.wikiId, nextCursor);
            return q.loadState(validated.value.wikiId);
          });
          await this.#directory.remember(validated.value.wikiId, locator.value, CATALOG_SCHEMA_VERSION);
          const directiveQ = await this.#directiveStore.getQuarantine(validated.value.wikiId);
          return okOutcome({
            wikiId: validated.value.wikiId,
            feedCursor: nextCursor,
            changed: false,
            state: this.#indexStateFrom(stateAfter, directiveQ),
          });
        }
        if (this.#faultUnavailable('fault.gnosis.export') || this.#faultUnavailable('fault.catalog.rebuild')) {
          return refuseOutcome('upstream_unavailable');
        }
        const snapshot = await pullDirectSnapshot({
          gnosisExport: this.#gnosisExport,
          ctx,
          authority: bound.value,
          wikiId: validated.value.wikiId,
        });
        if (!snapshot.ok) return snapshot;
        const watermarkCheck = validateMonotonicWatermark({
          stored: pre.value.watermark,
          incoming: snapshot.value.watermark,
          mode: 'snapshot',
        });
        if (!watermarkCheck.ok) return watermarkCheck;
        if (this.#faultUnavailable('fault.catalog.rebuild')) {
          return refuseOutcome('upstream_unavailable');
        }
        const generation = pre.value.generation + 1;
        const staged = buildStagedSnapshot({
          wikiId: validated.value.wikiId,
          generation,
          source: 'change_sync',
          snapshot: snapshot.value,
          now,
          stageId,
        });
        const finalState = await tx.query(async (q) => {
          await q.stageGeneration(staged.stagedGeneration);
          await q.upsertItems(staged.stagedItems);
          await q.swapGeneration(validated.value.wikiId, generation);
          await q.recordFeedCursor(validated.value.wikiId, nextCursor);
          return q.loadState(validated.value.wikiId);
        });
        await this.#directory.remember(validated.value.wikiId, locator.value, CATALOG_SCHEMA_VERSION);
        const directiveQ = await this.#directiveStore.getQuarantine(validated.value.wikiId);
        return okOutcome({
          wikiId: validated.value.wikiId,
          feedCursor: nextCursor,
          changed: true,
          state: this.#indexStateFrom(finalState, directiveQ),
        });
      }));
      if (!outcome.ok) return outcome;
      emitCompleted({
        logger: this.#logger,
        ctx,
        operation: 'syncCatalogChanges',
        event: 'catalog.index.completed',
        detail: { mode: outcome.value.changed ? 'snapshot' : 'delta', generation: outcome.value.state.generation },
      });
      return outcome;
    });
  }

  async projectPublicCatalog(
    input: ProjectPublicCatalogInput,
  ): Promise<Outcome<PublicProjectionState>> {
    return this.#run('projectPublicCatalog', input, async (ctx) => {
      const validated = validateProjectInput(input);
      if (!validated.ok) return validated;
      const bound = await this.#authorizeWithAcl({
        ctx,
        authority: validated.value.authority,
        wikiId: validated.value.wikiId,
        action: 'wiki.publish',
        nullRefusal: 'not_published',
      });
      if (!bound.ok) return bound;
      if (!this.#allowedByRate(bound.value.principalId)) return refuseOutcome('rate_limited');
      if (validated.value.decision === 'private') {
        return refuseOutcome('not_published', { subject: validated.value.wikiId });
      }
      const level = requirePublicLevel(bound.value);
      if (!level.ok) return level;
      const locator = await this.#resolveLocator(ctx, bound.value);
      if (!locator.ok) return locator;
      const key = await checkKeyMetadata({
        keyCustody: this.#keyCustody,
        ctx,
        authority: bound.value,
      });
      if (!key.ok) return key;
      const now = this.#clock.now();
      const stageId = this.#ids.next('gen');
      const outcome = await this.#withDirectoryCompensation(validated.value.wikiId, () =>
        this.#store.withTenant(bound.value, async (tx) => {
        const pre = await tx.query(async (q) => {
          const state = await q.loadState(validated.value.wikiId);
          const directiveQ = await this.#directiveStore.getQuarantine(validated.value.wikiId);
          if (isEffectivelyQuarantined(state.quarantine, directiveQ)) {
            return refuseOutcome<StoredCatalogState>('quarantined', { subject: 'wiki' });
          }
          if (state.closure.closed && state.closure.reason === 'quarantined') {
            return refuseOutcome<StoredCatalogState>('quarantined', { subject: 'wiki' });
          }
          if (state.deletion.tombstoneActive || state.closure.closed) {
            return refuseOutcome<StoredCatalogState>('not_published', { subject: validated.value.wikiId });
          }
          return okOutcome(state);
        });
        if (!pre.ok) return pre;
        const state = pre.value;
        const hasActive = state.activeGeneration !== 0 && state.watermark !== null;
        if (hasActive) {
          if (this.#faultUnavailable('fault.catalog.write')) {
            return refuseOutcome('upstream_unavailable');
          }
          const rowsResult = await tx.query(async (q) => {
            const selected = await q.selectPrivateItems({
              offset: 0,
              limit: Number.MAX_SAFE_INTEGER,
              includeEmbeddings: true,
            });
            const rows = buildPublicRowsFromPrivate({
              wikiId: validated.value.wikiId,
              generation: state.activeGeneration,
              watermark: state.watermark as Watermark,
              items: selected.items,
              projectedAt: now,
            });
            await q.replacePublicRows(validated.value.wikiId, rows);
            await q.setProjection(validated.value.wikiId, {
              projected: true,
              watermark: state.watermark as Watermark,
              projectedAt: now,
            });
            await q.setPublicClosure(validated.value.wikiId, {
              closed: false,
              updatedAt: now,
            });
            return okOutcome({
              wikiId: validated.value.wikiId,
              projected: true,
              watermark: state.watermark as Watermark,
              projectedAt: now,
            });
          });
          if (!rowsResult.ok) return rowsResult;
          await this.#directory.remember(validated.value.wikiId, locator.value, CATALOG_SCHEMA_VERSION);
          return rowsResult;
        }
        if (this.#faultUnavailable('fault.gnosis.export')) {
          return refuseOutcome('upstream_unavailable');
        }
        const snapshot = await pullDirectSnapshot({
          gnosisExport: this.#gnosisExport,
          ctx,
          authority: bound.value,
          wikiId: validated.value.wikiId,
        });
        if (!snapshot.ok) return snapshot;
        const watermarkCheck = validateMonotonicWatermark({
          stored: state.watermark,
          incoming: snapshot.value.watermark,
          mode: 'snapshot',
        });
        if (!watermarkCheck.ok) return watermarkCheck;
        if (
          this.#faultUnavailable('fault.catalog.write') ||
          this.#faultUnavailable('fault.catalog.rebuild')
        ) {
          return refuseOutcome('upstream_unavailable');
        }
        const generation = state.generation + 1;
        const staged = buildStagedSnapshot({
          wikiId: validated.value.wikiId,
          generation,
          source: 'rebuild',
          snapshot: snapshot.value,
          now,
          stageId,
        });
        const publicRows = buildPublicRowsFromSnapshot({
          wikiId: validated.value.wikiId,
          generation,
          snapshot: snapshot.value,
          projectedAt: now,
        });
        const result = await tx.query(async (q) => {
          await q.stageGeneration(staged.stagedGeneration);
          await q.upsertItems(staged.stagedItems);
          await q.replacePublicRows(validated.value.wikiId, publicRows);
          await q.setProjection(validated.value.wikiId, {
            projected: true,
            watermark: snapshot.value.watermark,
            projectedAt: now,
          });
          await q.setPublicClosure(validated.value.wikiId, {
            closed: false,
            updatedAt: now,
          });
          await q.swapGeneration(validated.value.wikiId, generation);
          return okOutcome<PublicProjectionState>({
            wikiId: validated.value.wikiId,
            projected: true,
            watermark: snapshot.value.watermark,
            projectedAt: now,
          });
        });
        if (!result.ok) return result;
        await this.#directory.remember(validated.value.wikiId, locator.value, CATALOG_SCHEMA_VERSION);
        return result;
      }));
      if (!outcome.ok) return outcome;
      emitCompleted({
        logger: this.#logger,
        ctx,
        operation: 'projectPublicCatalog',
        event: 'catalog.projection.completed',
        detail: { mode: 'published' },
      });
      return outcome;
    });
  }

  async queryCatalogPrivate(
    input: QueryCatalogPrivateInput,
  ): Promise<Outcome<CatalogQueryResult>> {
    return this.#run('queryCatalogPrivate', input, async (ctx) => {
      const validated = validateQueryInputPrivate(input);
      if (!validated.ok) return validated;
      const v = validated.value;
      const bound = await this.#authorizeWithAcl({
        ctx,
        authority: v.authority as ResolvedAuthority,
        wikiId: v.wikiId,
        action: 'wiki.read',
        nullRefusal: 'wiki_not_found',
      });
      if (!bound.ok) return bound;
      if (!this.#allowedByRate(bound.value.principalId)) return refuseOutcome('rate_limited');
      const level = requirePublicLevel(bound.value);
      if (!level.ok) return level;
      const locator = await this.#resolveLocator(ctx, bound.value);
      if (!locator.ok) return locator;
      const fingerprint = fingerprintQuery(v.query);
      const cursorResult = decodeAndBindCursor({
        codec: this.#cursorCodec,
        cursor: v.cursor,
        wikiId: v.wikiId,
        tier: 'private',
        queryFingerprint: fingerprint,
      });
      if (!cursorResult.ok) return cursorResult;
      const offset = cursorResult.value?.offset ?? 0;
      const plan = buildPrivateQueryPlan({ query: v.query, limit: v.limit, offset });
      const outcome = await this.#store.withTenant(bound.value, async (tx) => {
        return tx.query(async (q) => {
          const state = await q.loadState(v.wikiId);
          const directiveQ = await this.#directiveStore.getQuarantine(v.wikiId);
          const open = this.#assertOpenState(state, directiveQ);
          if (!open.ok) return open;
          const key = await checkKeyMetadata({
            keyCustody: this.#keyCustody,
            ctx,
            authority: bound.value,
          });
          if (!key.ok) return key;
          if (this.#faultUnavailable('fault.catalog.query')) {
            return refuseOutcome('upstream_unavailable');
          }
          const rows = await q.selectPrivateItems(plan);
          const items = rows.items.map(toPrivateItemView);
          const nextOffset = offset + items.length;
          const nextCursor =
            nextOffset < rows.total
              ? this.#cursorCodec.encode({
                  wikiId: v.wikiId,
                  tier: 'private',
                  queryFingerprint: fingerprint,
                  position: String(nextOffset),
                })
              : undefined;
          return okOutcome<CatalogQueryResult>({
            wikiId: v.wikiId,
            tier: 'private',
            ...(rows.watermark !== null ? { watermark: rows.watermark } : {}),
            items,
            total: rows.total,
            ...(nextCursor !== undefined ? { nextCursor } : {}),
          });
        });
      });
      if (!outcome.ok) return outcome;
      emitCompleted({
        logger: this.#logger,
        ctx,
        operation: 'queryCatalogPrivate',
        event: 'catalog.query.completed',
        detail: { tier: 'private' },
      });
      return outcome;
    });
  }

  async queryCatalogPublic(
    input: QueryCatalogPublicInput,
  ): Promise<Outcome<CatalogQueryResult>> {
    return this.#run('queryCatalogPublic', input, async (ctx) => {
      const validated = validateQueryInputPublic(input);
      if (!validated.ok) return validated;
      const v = validated.value;
      if (!this.#allowedByRate(`public:${v.wikiId}`)) return refuseOutcome('rate_limited');
      const fingerprint = fingerprintQuery(v.query);
      const cursorResult = decodeAndBindCursor({
        codec: this.#cursorCodec,
        cursor: v.cursor,
        wikiId: v.wikiId,
        tier: 'public',
        queryFingerprint: fingerprint,
      });
      if (!cursorResult.ok) return cursorResult;
      const offset = cursorResult.value?.offset ?? 0;
      const gatePre = normalizePublicQueryOutcome(
        await checkPublicGate({
          gate: this.#publicGate,
          ctx,
          wikiId: v.wikiId,
          includeVectors: v.includeVectors,
        }),
      );
      if (!gatePre.ok) return gatePre;
      if (await this.#directiveStore.isQuarantined(v.wikiId)) {
        return refuseOutcome('not_published');
      }
      const directoryLookup = await this.#directory.resolveForPublic(v.wikiId);
      if (directoryLookup.status !== 'active') {
        return refuseOutcome('not_published');
      }
      const verifiedLocator = directoryLookup.locator;
      const plan = buildPublicQueryPlan({
        query: v.query,
        limit: v.limit,
        offset,
        includeVectors: v.includeVectors,
      });
      let readResultRaw: Outcome<import('../storage/tenant-db.ts').PublicQueryRows>;
      try {
        readResultRaw = await this.#store.withPublicReader(
          verifiedLocator,
          v.wikiId,
          async (tx) => {
            if (this.#faultUnavailable('fault.catalog.query')) {
              return refuseOutcome('upstream_unavailable');
            }
            return readPublicQuery({ tx, wikiId: v.wikiId, plan });
          },
        );
      } catch (error) {
        if (error instanceof StoragePermissionError) {
          return refuseOutcome('not_published');
        }
        throw error;
      }
      const readResult = normalizePublicQueryOutcome(readResultRaw);
      if (!readResult.ok) return readResult;
      const gatePost = normalizePublicQueryOutcome(
        await checkPublicGate({
          gate: this.#publicGate,
          ctx,
          wikiId: v.wikiId,
          includeVectors: v.includeVectors,
        }),
      );
      if (!gatePost.ok) return gatePost;
      if (await this.#directiveStore.isQuarantined(v.wikiId)) {
        return refuseOutcome('not_published');
      }
      const directoryPost = await this.#directory.resolveForPublic(v.wikiId);
      if (
        directoryPost.status !== 'active' ||
        directoryPost.locator.tenantId !== verifiedLocator.tenantId ||
        directoryPost.locator.databaseId !== verifiedLocator.databaseId
      ) {
        return refuseOutcome('not_published');
      }
      const rows = readResult.value;
      if (rows.total === 0) {
        return okOutcome(buildPublicEmptyResult(v.wikiId));
      }
      const items: CatalogItemView[] = rows.items.map((row) =>
        toPublicItemView(row, v.includeVectors),
      );
      const nextOffset = offset + items.length;
      const nextCursor =
        nextOffset < rows.total
          ? this.#cursorCodec.encode({
              wikiId: v.wikiId,
              tier: 'public',
              queryFingerprint: fingerprint,
              position: String(nextOffset),
            })
          : undefined;
      const watermark = rows.watermark ?? undefined;
      const result: CatalogQueryResult = {
        wikiId: v.wikiId,
        tier: 'public',
        ...(watermark !== undefined && watermark !== null ? { watermark } : {}),
        items,
        total: rows.total,
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      };
      return okOutcome(result);
    });
  }

  async quarantineWikiCatalog(
    input: QuarantineWikiCatalogInput,
  ): Promise<Outcome<CatalogQuarantineState>> {
    return this.#run('quarantineWikiCatalog', input, async (ctx) => {
      const validated = validateBasicAuthorityInput(input, true);
      if (!validated.ok) return validated;
      const v = validated.value;
      const bound = await this.#authorizeWithAcl({
        ctx,
        authority: v.authority,
        wikiId: v.wikiId,
        action: 'wiki.write',
        nullRefusal: 'wiki_not_found',
      });
      if (!bound.ok) return bound;
      if (!this.#allowedByRate(bound.value.principalId)) return refuseOutcome('rate_limited');
      const locator = await this.#resolveLocator(ctx, bound.value);
      if (!locator.ok) return locator;
      const directoryBefore = await this.#directory.lookup(v.wikiId);
      if (
        directoryBefore.status === 'tombstoned' ||
        directoryBefore.status === 'forgotten'
      ) {
        return refuseOutcome('wiki_not_found', { subject: v.wikiId });
      }
      const now = this.#clock.now();
      const outcome = await this.#withDirectoryCompensation(v.wikiId, () =>
        this.#store.withTenant(bound.value, async (tx) => {
        return tx.query(async (q) => {
          const state = await q.loadState(v.wikiId);
          const directiveQ = await this.#directiveStore.getQuarantine(v.wikiId);
          if (
            state.deletion.tombstoneActive ||
            state.deletion.deletionRequestedAt !== undefined ||
            state.deletion.privateRowsPurgedAt !== undefined ||
            (state.closure.closed && state.closure.reason !== 'quarantined')
          ) {
            return refuseOutcome('wiki_not_found', { subject: v.wikiId });
          }
          const effectiveExisting =
            state.quarantine.state === 'quarantined'
              ? state.quarantine
              : directiveQ && directiveQ.state === 'quarantined'
                ? directiveQ
                : undefined;
          const quarantine = buildQuarantinedStoredState({
            now,
            ...(v.restoreRef !== undefined ? { restoreRef: v.restoreRef } : {}),
            ...(effectiveExisting !== undefined ? { existing: effectiveExisting } : {}),
          });
          if (this.#faultUnavailable('fault.catalog.write')) {
            return refuseOutcome('upstream_unavailable');
          }
          const closure = buildQuarantineClosure({
            now,
            ...(v.restoreRef !== undefined ? { reference: v.restoreRef } : {}),
          });
          await q.setQuarantine(v.wikiId, quarantine);
          await q.setClosure(v.wikiId, closure);
          await q.setPublicClosure(v.wikiId, closure);
          await q.deletePublicRows(v.wikiId);
          await q.setProjection(v.wikiId, {
            projected: false,
            ...(state.projection.watermark !== undefined
              ? { watermark: state.projection.watermark }
              : {}),
          });
          await this.#directory.remember(v.wikiId, locator.value, CATALOG_SCHEMA_VERSION);
          const newState = await q.loadState(v.wikiId);
          return okOutcome(
            toCatalogQuarantineState(v.wikiId, newState.quarantine, directiveQ),
          );
        });
      }));
      if (!outcome.ok) return outcome;
      emitCompleted({
        logger: this.#logger,
        ctx,
        operation: 'quarantineWikiCatalog',
        event: 'catalog.quarantine.marked',
        detail: { state: 'quarantined' },
      });
      return outcome;
    });
  }

  async applyRestoreQuarantineDirective(
    input: ApplyRestoreQuarantineDirectiveInput,
  ): Promise<Outcome<readonly CatalogQuarantineState[]>> {
    return this.#run('applyRestoreQuarantineDirective', input, async (ctx) => {
      const validated = validateApplyRestoreInput(input);
      if (!validated.ok) return validated;
      const v = validated.value;
      if (!this.#allowedByRate('system:applyRestoreQuarantineDirective')) {
        return refuseOutcome('rate_limited');
      }
      const now = this.#clock.now();
      const authCheck = validateRestoreAuthorization({
        authorization: v.authorization,
        directive: v.directive,
        now,
      });
      if (!authCheck.ok) return authCheck;
      const verified = await verifyRestoreAuthorizationBinding({
        verifier: this.#restoreVerifier,
        ctx,
        authorization: authCheck.value,
        directive: v.directive,
      });
      if (!verified.ok) return verified;
      if (this.#faultUnavailable('fault.catalog.write')) {
        return refuseOutcome('upstream_unavailable');
      }
      try {
        await this.#directiveStore.persist(v.directive);
      } catch {
        return refuseOutcome('upstream_unavailable');
      }
      const states: CatalogQuarantineState[] = [];
      for (const wikiId of v.directive.affectedWikiIds) {
        const lookup = await this.#directory.lookup(wikiId);
        if (lookup.status !== 'active') {
          states.push({
            wikiId,
            state: 'quarantined',
            since: now,
            ...(v.directive.sourceWatermark !== undefined
              ? { sourceWatermark: v.directive.sourceWatermark }
              : {}),
          });
          continue;
        }
        try {
          const state = await this.#store.withSystemWiki(lookup.locator, wikiId, async (tx) => {
            return tx.query(async (q) => {
              if (this.#faultUnavailable('fault.catalog.write')) {
                throw new RefusalAbort('upstream_unavailable');
              }
              const existing = await q.loadState(wikiId);
              const quarantine = buildDirectiveQuarantineState({
                directive: v.directive,
                now,
                existing: existing.quarantine,
              });
              const closure = buildDirectiveClosure({ directive: v.directive, now });
              await q.setQuarantine(wikiId, quarantine);
              await q.setClosure(wikiId, closure);
              await q.setPublicClosure(wikiId, closure);
              await q.deletePublicRows(wikiId);
              await q.setProjection(wikiId, {
                projected: false,
                ...(existing.projection.watermark !== undefined
                  ? { watermark: existing.projection.watermark }
                  : {}),
              });
              const newState = await q.loadState(wikiId);
              return okOutcome(
                toCatalogQuarantineState(wikiId, newState.quarantine, quarantine),
              );
            });
          });
          if (!state.ok) {
            return refuseOutcome<readonly CatalogQuarantineState[]>(state.refusal, {
              ...(state.field !== undefined ? { field: state.field } : {}),
              ...(state.subject !== undefined ? { subject: state.subject } : {}),
            });
          }
          states.push(state.value);
        } catch {
          return refuseOutcome('upstream_unavailable');
        }
      }
      emitCompleted({
        logger: this.#logger,
        ctx,
        operation: 'applyRestoreQuarantineDirective',
        event: 'catalog.quarantine.marked',
        detail: { state: 'quarantined' },
      });
      return okOutcome(states);
    });
  }

  async reconcileWikiQuarantine(
    input: ReconcileWikiQuarantineInput,
  ): Promise<Outcome<CatalogQuarantineState>> {
    return this.#run('reconcileWikiQuarantine', input, async (ctx) => {
      const validated = validateBasicAuthorityInput(input, false);
      if (!validated.ok) return validated;
      const v = validated.value;
      const bound = await bindAuthority({
        identity: this.#identity,
        ctx,
        authority: v.authority,
        wikiId: v.wikiId,
        action: 'wiki.write',
      });
      if (!bound.ok) return bound;
      if (!this.#allowedByRate(bound.value.principalId)) return refuseOutcome('rate_limited');
      const directoryLookup = await this.#directory.lookup(v.wikiId);
      if (directoryLookup.status !== 'active') {
        return refuseOutcome('wiki_not_found', { subject: v.wikiId });
      }
      const locator = await this.#resolveLocator(ctx, bound.value);
      if (!locator.ok) return locator;
      const now = this.#clock.now();
      const outcome = await this.#withDirectoryCompensation(v.wikiId, () =>
        this.#store.withTenant(bound.value, async (tx) => {
        const pre = await tx.query(async (q) => {
          const state = await q.loadState(v.wikiId);
          const directiveQ = await this.#directiveStore.getQuarantine(v.wikiId);
          if (
            state.deletion.tombstoneActive ||
            state.deletion.deletionRequestedAt !== undefined ||
            state.deletion.privateRowsPurgedAt !== undefined ||
            (state.closure.closed && state.closure.reason !== 'quarantined')
          ) {
            return refuseOutcome<{ readonly state: StoredCatalogState; readonly directiveQ: StoredQuarantine | null }>(
              'wiki_not_found',
              { subject: v.wikiId },
            );
          }
          if (!isEffectivelyQuarantined(state.quarantine, directiveQ)) {
            return refuseOutcome<{ readonly state: StoredCatalogState; readonly directiveQ: StoredQuarantine | null }>(
              'validation_error',
              { field: 'quarantine' },
            );
          }
          return okOutcome({ state, directiveQ });
        });
        if (!pre.ok) return pre;
        const acl = await requireAclRow({
          identity: this.#identity,
          ctx,
          authority: bound.value,
          wikiId: v.wikiId,
          nullRefusal: 'quarantined',
        });
        if (!acl.ok) return acl;
        const { state, directiveQ } = pre.value;
        if (bound.value.encryptionLevel !== 'public') {
          if (this.#faultUnavailable('fault.catalog.write')) {
            return refuseOutcome('upstream_unavailable');
          }
          const baseQuarantine =
            state.quarantine.state === 'quarantined'
              ? state.quarantine
              : directiveQ && directiveQ.state === 'quarantined'
                ? directiveQ
                : { state: 'quarantined' as const, since: now };
          const txResult = await tx.query(async (q) => {
            await q.setQuarantine(v.wikiId, buildReleasedQuarantine(baseQuarantine, now));
            await q.setClosure(v.wikiId, buildOpenClosure(now));
            return q.loadState(v.wikiId);
          });
          await this.#directory.remember(v.wikiId, locator.value, CATALOG_SCHEMA_VERSION);
          await this.#directiveStore.releaseWiki(v.wikiId, now);
          return okOutcome(toCatalogQuarantineState(v.wikiId, txResult.quarantine, null));
        }
        if (this.#faultUnavailable('fault.gnosis.export')) {
          return refuseOutcome('upstream_unavailable');
        }
        const snapshot = await pullDirectSnapshot({
          gnosisExport: this.#gnosisExport,
          ctx,
          authority: bound.value,
          wikiId: v.wikiId,
        });
        if (!snapshot.ok) return snapshot;
        if (
          this.#faultUnavailable('fault.catalog.write') ||
          this.#faultUnavailable('fault.catalog.rebuild')
        ) {
          return refuseOutcome('upstream_unavailable');
        }
        const generation = state.generation + 1;
        const staged = buildStagedSnapshot({
          wikiId: v.wikiId,
          generation,
          source: 'rebuild',
          snapshot: snapshot.value,
          now,
          stageId: this.#ids.next('gen'),
        });
        const baseQuarantine =
          state.quarantine.state === 'quarantined'
            ? state.quarantine
            : directiveQ && directiveQ.state === 'quarantined'
              ? directiveQ
              : { state: 'quarantined' as const, since: now };
        const txResult = await tx.query(async (q) => {
          await q.stageGeneration(staged.stagedGeneration);
          await q.upsertItems(staged.stagedItems);
          await q.swapGeneration(v.wikiId, generation);
          await q.setQuarantine(v.wikiId, buildReleasedQuarantine(baseQuarantine, now));
          await q.setClosure(v.wikiId, buildOpenClosure(now));
          return q.loadState(v.wikiId);
        });
        await this.#directory.remember(v.wikiId, locator.value, CATALOG_SCHEMA_VERSION);
        await this.#directiveStore.releaseWiki(v.wikiId, now);
        return okOutcome(toCatalogQuarantineState(v.wikiId, txResult.quarantine, null));
      }));
      if (!outcome.ok) return outcome;
      emitCompleted({
        logger: this.#logger,
        ctx,
        operation: 'reconcileWikiQuarantine',
        event: 'catalog.quarantine.released',
        detail: { state: 'active' },
      });
      return outcome;
    });
  }

  async markWikiDeleting(input: MarkWikiDeletingInput): Promise<Outcome<CatalogDeletionState>> {
    return this.#run('markWikiDeleting', input, async (ctx, config) => {
      const validated = validateBasicAuthorityInput(input, false);
      if (!validated.ok) return validated;
      const v = validated.value;
      const bound = await this.#authorizeWithAcl({
        ctx,
        authority: v.authority,
        wikiId: v.wikiId,
        action: 'wiki.delete',
        nullRefusal: 'wiki_not_found',
      });
      if (!bound.ok) return bound;
      if (!this.#allowedByRate(bound.value.principalId)) return refuseOutcome('rate_limited');
      const locator = await this.#resolveLocator(ctx, bound.value);
      if (!locator.ok) return locator;
      const now = this.#clock.now();
      const outcome = await this.#withDirectoryCompensation(v.wikiId, () =>
        this.#store.withTenant(bound.value, async (tx) => {
        return tx.query(async (q) => {
          const state = await q.loadState(v.wikiId);
          const deletion = buildDeletionRequestState({
            now,
            retentionWindowDays: config.retentionWindowDays,
            existing: state.deletion,
          });
          if (this.#faultUnavailable('fault.catalog.write')) {
            return refuseOutcome('upstream_unavailable');
          }
          await q.setDeletion(v.wikiId, deletion);
          await q.setClosure(v.wikiId, buildDeletionClosure(now, 'deleting'));
          await q.setPublicClosure(v.wikiId, buildDeletionClosure(now, 'deleting'));
          await q.deletePublicRows(v.wikiId);
          await q.setProjection(v.wikiId, {
            projected: false,
            ...(state.projection.watermark !== undefined
              ? { watermark: state.projection.watermark }
              : {}),
          });
          const dirNow = await this.#directory.lookup(v.wikiId);
          if (dirNow.status !== 'forgotten') {
            if (dirNow.status !== 'tombstoned') {
              await this.#directory.remember(v.wikiId, locator.value, CATALOG_SCHEMA_VERSION);
            }
            await this.#directory.tombstone(v.wikiId);
          }
          const newState = await q.loadState(v.wikiId);
          return okOutcome(toCatalogDeletionState(v.wikiId, newState.deletion));
        });
      }));
      if (!outcome.ok) return outcome;
      emitCompleted({
        logger: this.#logger,
        ctx,
        operation: 'markWikiDeleting',
        event: 'catalog.delete.withdrawn',
        detail: { state: 'deleting' },
      });
      return outcome;
    });
  }

  async deleteWikiCatalog(input: DeleteWikiCatalogInput): Promise<Outcome<CatalogDeletionState>> {
    return this.#run('deleteWikiCatalog', input, async (ctx, config) => {
      const validated = validateBasicAuthorityInput(input, false);
      if (!validated.ok) return validated;
      const v = validated.value;
      const bound = await this.#authorizeWithAcl({
        ctx,
        authority: v.authority,
        wikiId: v.wikiId,
        action: 'wiki.delete',
        nullRefusal: 'wiki_not_found',
      });
      if (!bound.ok) return bound;
      if (!this.#allowedByRate(bound.value.principalId)) return refuseOutcome('rate_limited');
      const locator = await this.#resolveLocator(ctx, bound.value);
      if (!locator.ok) return locator;
      const now = this.#clock.now();
      const outcome = await this.#withDirectoryCompensation(v.wikiId, () =>
        this.#store.withTenant(bound.value, async (tx) => {
        return tx.query(async (q) => {
          const state = await q.loadState(v.wikiId);
          const deletion = buildDeletionRequestState({
            now,
            retentionWindowDays: config.retentionWindowDays,
            existing: state.deletion,
          });
          if (this.#faultUnavailable('fault.catalog.write')) {
            return refuseOutcome('upstream_unavailable');
          }
          await q.setDeletion(v.wikiId, deletion);
          await q.setClosure(v.wikiId, buildDeletionClosure(now, 'deleting'));
          await q.setPublicClosure(v.wikiId, buildDeletionClosure(now, 'deleting'));
          await q.deletePublicRows(v.wikiId);
          await q.setProjection(v.wikiId, {
            projected: false,
            ...(state.projection.watermark !== undefined
              ? { watermark: state.projection.watermark }
              : {}),
          });
          const dirNow = await this.#directory.lookup(v.wikiId);
          if (dirNow.status !== 'forgotten') {
            if (dirNow.status !== 'tombstoned') {
              await this.#directory.remember(v.wikiId, locator.value, CATALOG_SCHEMA_VERSION);
            }
            await this.#directory.tombstone(v.wikiId);
          }
          const newState = await q.loadState(v.wikiId);
          return okOutcome(toCatalogDeletionState(v.wikiId, newState.deletion));
        });
      }));
      if (!outcome.ok) return outcome;
      emitCompleted({
        logger: this.#logger,
        ctx,
        operation: 'deleteWikiCatalog',
        event: 'catalog.delete.withdrawn',
        detail: { state: 'deleting' },
      });
      return outcome;
    });
  }

  async finalizeWikiCatalogDeletion(
    input: FinalizeWikiCatalogDeletionInput,
  ): Promise<Outcome<CatalogDeletionState>> {
    return this.#run('finalizeWikiCatalogDeletion', input, async (ctx) => {
      const validated = validateBasicAuthorityInput(input, false);
      if (!validated.ok) return validated;
      const v = validated.value;
      const bound = await this.#authorizeWithAcl({
        ctx,
        authority: v.authority,
        wikiId: v.wikiId,
        action: 'wiki.delete',
        nullRefusal: 'wiki_not_found',
      });
      if (!bound.ok) return bound;
      if (!this.#allowedByRate(bound.value.principalId)) return refuseOutcome('rate_limited');
      const now = this.#clock.now();
      const outcome = await this.#withDirectoryCompensation(v.wikiId, () =>
        this.#store.withTenant(bound.value, async (tx) => {
        return tx.query(async (q) => {
          const state = await q.loadState(v.wikiId);
          if (
            !state.deletion.tombstoneActive ||
            state.deletion.earliestFinalizeAt === undefined
          ) {
            return refuseOutcome('validation_error', { field: 'state' });
          }
          if (state.deletion.privateRowsPurgedAt !== undefined) {
            await this.#directory.forget(v.wikiId);
            return okOutcome(toCatalogDeletionState(v.wikiId, state.deletion));
          }
          if (
            !isFinalizeWindowOpen({
              now,
              earliestFinalizeAt: state.deletion.earliestFinalizeAt,
            })
          ) {
            return refuseOutcome('forbidden', { subject: 'deletion.retention_window' });
          }
          if (this.#faultUnavailable('fault.catalog.write')) {
            return refuseOutcome('upstream_unavailable');
          }
          await q.purgePrivateRows(v.wikiId);
          const deletion = {
            ...state.deletion,
            tombstoneActive: true,
            privateRowsPurgedAt: now,
          };
          await q.setDeletion(v.wikiId, deletion);
          await q.setClosure(v.wikiId, buildDeletionClosure(now, 'tombstoned'));
          await q.setPublicClosure(v.wikiId, buildDeletionClosure(now, 'tombstoned'));
          await q.deletePublicRows(v.wikiId);
          await q.setProjection(v.wikiId, { projected: false });
          await this.#directory.forget(v.wikiId);
          const newState = await q.loadState(v.wikiId);
          return okOutcome(toCatalogDeletionState(v.wikiId, newState.deletion));
        });
      }));
      if (!outcome.ok) return outcome;
      emitCompleted({
        logger: this.#logger,
        ctx,
        operation: 'finalizeWikiCatalogDeletion',
        event: 'catalog.delete.finalized',
        detail: { state: 'deleted' },
      });
      return outcome;
    });
  }

  // Composition signal for identity/backup tenant-database drop and
  // retention-completion cleanup. Finalize also forgets the directory entry
  // after hard-delete; this explicit method lets the tenant-drop orchestrator
  // forget an entry for a dropped tenant database without a CatalogPort op.
  async forgetDirectoryOnTenantDrop(wikiId: string): Promise<void> {
    if (typeof wikiId !== 'string' || wikiId.length === 0) return;
    await this.#directory.forget(wikiId);
  }

  async getCatalogState(input: GetCatalogStateInput): Promise<Outcome<CatalogStateView>> {
    return this.#run('getCatalogState', input, async (ctx) => {
      const validated = validateBasicAuthorityInput(input, false);
      if (!validated.ok) return validated;
      const v = validated.value;
      const bound = await this.#authorizeWithAcl({
        ctx,
        authority: v.authority,
        wikiId: v.wikiId,
        action: 'wiki.read',
        nullRefusal: 'wiki_not_found',
      });
      if (!bound.ok) return bound;
      if (!this.#allowedByRate(bound.value.principalId)) return refuseOutcome('rate_limited');
      const locator = await this.#resolveLocator(ctx, bound.value);
      if (!locator.ok) return locator;
      const outcome = await this.#store.withTenant(bound.value, async (tx) => {
        return tx.query(async (q) => {
          const state = await q.loadState(v.wikiId);
          const directiveQ = await this.#directiveStore.getQuarantine(v.wikiId);
          const view: CatalogStateView = {
            wikiId: state.wikiId,
            tenantId: state.tenantId,
            ...(state.watermark !== null ? { watermark: state.watermark } : {}),
            format: 'provident-graph/1',
            formatVersion: 1,
            generation: state.generation,
            quarantine: toCatalogQuarantineState(v.wikiId, state.quarantine, directiveQ),
            publicProjection: {
              projected: state.projection.projected,
              ...(state.projection.watermark !== undefined
                ? { watermark: state.projection.watermark }
                : {}),
            },
          };
          return okOutcome(view);
        });
      });
      return outcome;
    });
  }
}
