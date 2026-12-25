import type {
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  RestoreAuthorization,
  IdentityRefusalName,
  WikiAction,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  KeyCustodyPort,
  KeyRecord,
} from '../../identity-tenancy/ports/key-custody-port.ts';
import type {
  GnosisExportPort,
  ExportSnapshot,
  ExportProvenance,
  NormalizedExportItem,
  Watermark,
  FeedCursor,
  ChangeBatchResult,
} from '../../gnosis-sync/ports/gnosis-export-port.ts';

export type {
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  RestoreAuthorization,
  IdentityRefusalName,
  WikiAction,
  GnosisExportPort,
  ExportSnapshot,
  ExportProvenance,
  NormalizedExportItem,
  Watermark,
  FeedCursor,
  ChangeBatchResult,
};
export type {
  KeyCustodyPort,
  KeyRecord,
} from '../../identity-tenancy/ports/key-custody-port.ts';

// Canonical refusals owned by catalog (see strata/canonical/refusals.json).
export type CatalogOwnedRefusalName =
  | 'validation_error'
  | 'forbidden'
  | 'wiki_not_found'
  | 'not_published'
  | 'encryption_lift_required'
  | 'key_unavailable'
  | 'quarantined'
  | 'resync_required'
  | 'cursor_invalid'
  | 'upstream_unavailable'
  | 'payload_too_large'
  | 'rate_limited'
  | 'internal_error';

// IdentityPort refusals are propagated unchanged; never originated by catalog.
export type CatalogRefusalName = CatalogOwnedRefusalName | IdentityRefusalName;

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: CatalogRefusalName;
      readonly field?: string;
      readonly subject?: string;
    };

// Catalog-owned opaque cursor bound to wiki/tier/query shape.
export type CatalogCursor = string & { readonly __brand: 'CatalogCursor' };

export type CatalogItemKind = 'document' | 'fact';
export type CatalogTier = 'private' | 'public';
export type CatalogPublicationDecision = 'private' | 'published';
export type CatalogIndexMode = 'snapshot' | 'delta';

// Composition-provided authority-free publication gate/tombstone probe.
export type PublicCatalogGatePath = 'searchability' | 'vector_egress';

export interface PublicCatalogGateProbe {
  checkAvailability(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
  }): Promise<Outcome<{ readonly publiclyAvailable: true }>>;

  checkGate(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
    readonly path: PublicCatalogGatePath;
  }): Promise<Outcome<void>>;

  getTombstone(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
  }): Promise<Outcome<{ readonly tombstoned: boolean }>>;
}

export interface CatalogItemInput {
  readonly kind: string;
  readonly itemId: string;
  readonly revision: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly embedding?: readonly number[];
}

export interface CatalogQuerySpec {
  readonly text?: string;
  readonly embedding?: readonly number[];
  readonly kinds?: readonly CatalogItemKind[];
  readonly itemId?: string;
}

export interface CatalogItemView {
  readonly kind: CatalogItemKind;
  readonly itemId: string;
  readonly revision: string;
  readonly watermark: Watermark;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly embedding?: readonly number[];
}

export interface CatalogQueryResult {
  readonly wikiId: string;
  readonly tier: CatalogTier;
  readonly watermark?: Watermark;
  readonly items: readonly CatalogItemView[];
  readonly total: number;
  readonly nextCursor?: CatalogCursor;
}

export interface CatalogIndexState {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly generation: number;
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
  readonly quarantine: CatalogQuarantineState;
}

export interface IndexCatalogItemsInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly mode: CatalogIndexMode;
  readonly items: readonly CatalogItemInput[];
}

export interface RebuildCatalogInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface SyncCatalogChangesInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly since?: FeedCursor;
}

export interface CatalogChangeSyncResult {
  readonly wikiId: string;
  readonly feedCursor: FeedCursor;
  readonly changed: boolean;
  readonly state: CatalogIndexState;
}

export interface ProjectPublicCatalogInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly decision: CatalogPublicationDecision;
}

export interface PublicProjectionState {
  readonly wikiId: string;
  readonly projected: boolean;
  readonly watermark: Watermark;
  readonly projectedAt: string;
}

export interface QueryCatalogPrivateInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly query: CatalogQuerySpec;
  readonly limit?: number;
  readonly cursor?: CatalogCursor;
}

export interface QueryCatalogPublicInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
  readonly query: CatalogQuerySpec;
  readonly limit?: number;
  readonly cursor?: CatalogCursor;
  readonly includeVectors?: boolean;
}

export interface CatalogQuarantineState {
  readonly wikiId: string;
  readonly state: 'active' | 'quarantined';
  readonly since?: string;
  readonly sourceWatermark?: Watermark;
}

export interface RestoreQuarantineDirective {
  readonly directiveId: string;
  readonly restoreId: string;
  readonly affectedWikiIds: readonly string[];
  readonly restoreRef?: string;
  readonly sourceWatermark?: Watermark;
  readonly issuedBy: string;
  readonly issuedAt: string;
}

export interface QuarantineWikiCatalogInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly restoreRef?: string;
}

export interface ApplyRestoreQuarantineDirectiveInput {
  readonly ctx: OperationContext;
  readonly authorization: RestoreAuthorization;
  readonly directive: RestoreQuarantineDirective;
}

export interface ReconcileWikiQuarantineInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface MarkWikiDeletingInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface DeleteWikiCatalogInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface FinalizeWikiCatalogDeletionInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface CatalogDeletionState {
  readonly wikiId: string;
  readonly publicRowsWithdrawn: boolean;
  readonly privateRowsPurged: boolean;
  readonly tombstoneActive: boolean;
  readonly earliestFinalizeAt?: string;
}

export interface GetCatalogStateInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface CatalogStateView {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly watermark?: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly generation: number;
  readonly quarantine: CatalogQuarantineState;
  readonly publicProjection: {
    readonly projected: boolean;
    readonly watermark?: Watermark;
  };
}

export interface CatalogPort {
  indexCatalogItems(
    input: IndexCatalogItemsInput,
  ): Promise<Outcome<CatalogIndexState>>;

  rebuildCatalog(
    input: RebuildCatalogInput,
  ): Promise<Outcome<CatalogIndexState>>;

  syncCatalogChanges(
    input: SyncCatalogChangesInput,
  ): Promise<Outcome<CatalogChangeSyncResult>>;

  projectPublicCatalog(
    input: ProjectPublicCatalogInput,
  ): Promise<Outcome<PublicProjectionState>>;

  queryCatalogPrivate(
    input: QueryCatalogPrivateInput,
  ): Promise<Outcome<CatalogQueryResult>>;

  queryCatalogPublic(
    input: QueryCatalogPublicInput,
  ): Promise<Outcome<CatalogQueryResult>>;

  quarantineWikiCatalog(
    input: QuarantineWikiCatalogInput,
  ): Promise<Outcome<CatalogQuarantineState>>;

  applyRestoreQuarantineDirective(
    input: ApplyRestoreQuarantineDirectiveInput,
  ): Promise<Outcome<readonly CatalogQuarantineState[]>>;

  reconcileWikiQuarantine(
    input: ReconcileWikiQuarantineInput,
  ): Promise<Outcome<CatalogQuarantineState>>;

  markWikiDeleting(
    input: MarkWikiDeletingInput,
  ): Promise<Outcome<CatalogDeletionState>>;

  deleteWikiCatalog(
    input: DeleteWikiCatalogInput,
  ): Promise<Outcome<CatalogDeletionState>>;

  finalizeWikiCatalogDeletion(
    input: FinalizeWikiCatalogDeletionInput,
  ): Promise<Outcome<CatalogDeletionState>>;

  getCatalogState(
    input: GetCatalogStateInput,
  ): Promise<Outcome<CatalogStateView>>;
}

// ---------------------------------------------------------------------------
// Injected seams (deterministic clock/id/fault/logger/config)
// ---------------------------------------------------------------------------

export interface Clock {
  now(): string;
}

export interface IdGenerator {
  next(prefix: 'gen' | 'proj' | 'cursor'): string;
}

export type FaultDirective =
  | { readonly kind: 'none' }
  | { readonly kind: 'unavailable' };

export interface FaultInjector {
  check(faultPoint: string): FaultDirective;
}

export interface StructuredLogRecord {
  readonly level: 'warn' | 'error' | 'info';
  readonly subsystem: 'catalog';
  readonly event: string;
  readonly operation: string;
  readonly refusal?: CatalogRefusalName;
  readonly correlationId: string;
  readonly requestId: string;
  readonly subject?: string;
  readonly field?: string;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
}

export interface StructuredLogger {
  emit(record: StructuredLogRecord): void;
}

export interface CatalogConfig {
  readonly retentionWindowDays: number;
}

export interface RateLimiterSeam {
  // Returns true when the request is allowed. Callers supply the key derived
  // from authority/caller identity; default window uses canonical limit.
  allow(key: string, nowMs: number, limitPerMinute: number): boolean;
}


// Identity-bound verifier seam for RestoreAuthorization. Structural fields
// alone are forgeable; composition must inject an identity/service-api-owned
// verifier that checks the authorization against identity-issued restore
// authority records/session binding. Missing, rejected, tampered, revoked or
// unavailable verification fails closed as forbidden restore.authority.
export type RestoreAuthorizationVerification =
  | { readonly status: 'verified' }
  | { readonly status: 'rejected'; readonly reason?: string }
  | { readonly status: 'unavailable' };

export interface RestoreAuthorizationVerifier {
  verify(input: {
    readonly ctx: OperationContext;
    readonly authorization: RestoreAuthorization;
    readonly directive: RestoreQuarantineDirective;
  }): Promise<RestoreAuthorizationVerification>;
}

export interface TimeoutSeam {
  // Deterministic deadline check mapped to request_timeout_seconds.
  expired(operation: string): boolean;
}
