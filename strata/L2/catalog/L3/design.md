# L3 — `catalog` component design

**Component:** `catalog` (prefix `CAT`, wave 2)
**L2 contract:** `strata/L2/catalog/interface.md`.
**Canonical facts:** `strata/canonical/*.json`; all decisions `D-01`–`D-30`
accepted (2026-12-23 rulings applied).

## 1. Scope, responsibilities and boundaries

### 1.1 Responsibilities

- Implement `CatalogPort` over Postgres + pgvector with two structural tiers:
  forced-RLS private tables and a `public_catalog` table containing only
  externally indexable published `public`-level rows (`D-10`, `D-23`).
- Maintain per-wiki private generations, watermark state, provenance and
  per-item revision; index/upsert derived export items for public-level wikis
  and tolerate unknown item kinds (`D-05`).
- Rebuild derived rows from `GnosisExportPort.pullExportSnapshot` and consume
  `pullChangeBatch` for freshness/resync handling (`D-13`), never assuming a
  point-in-time read or a per-page byte cap (`D-22`).
- Enforce ACL-bound private queries and publication-gated public projection
  through declared ports only, with missing ACL reading private (`D-08`) and
  public queries relying on publication authority-free gates/tombstone through
  the injected `PublicCatalogGateProbe` (`D-26`).
- Refuse client-encrypted wikis with `encryption_lift_required` for indexing/
  rebuild/sync/private query/public projection; store no full-text/vector rows
  for them (`D-25`).
- Return plain tier-local `total` counts; no count floor/evaluator/config:
  private wikis are not externally indexed and external aggregates contain no
  private contribution (`D-23`).
- Implement durable system/operator restore quarantine directives, public
  closure and reconciliation (`D-03`, `D-08`, `D-27`).
- Implement deletion request tombstone/closure, immediate public withdrawal,
  30-day default/configurable retention window and pre-window finalize refusal
  (`D-17`), plus directory tombstone/forget lifecycle (`D-26`).
- Prevent vector egress for non-listable rows (`D-06`); ordinary within-wiki
  stored-vector search stays distinct/bounded; embedding comparison remains
  absent (`D-20`, `EX-05`; tests assert absence only).
- Never compile documents to text; emit no change-event feed (`D-19`);
  emit canonical structured redacted logs bounded by `log_detail_bytes_max`;
  refuse inertly with no uncaught throws.

### 1.2 Boundaries and dependencies

Imported only from dependency interfaces (never redefined):

- `IdentityPort`, `KeyCustodyPort`, `OperationContext`, `ResolvedAuthority`,
  `RestoreAuthorization`, `IdentityRefusalName`, `WikiAction`, `KeyRecord` from
  `strata/L2/identity-tenancy/interface.md`.
- `GnosisExportPort`, `ExportSnapshot`, `ExportProvenance`,
  `NormalizedExportItem`, `Watermark`, `FeedCursor`, `ChangeBatchResult` from
  `strata/L2/gnosis-sync/interface.md`.

Consumers (canonical `registry.json`): `publication`, `interlink`,
`service-api`; `deployment-licence` consumes the catalog deployment contract.
No sibling internals are imported. No `PublicationPort`,
`BackupRepositoryPort`, `DiscoveryPort`, `InterlinkPort` or
`ServiceSurfacePort` call exists. Public gate/tombstone checks use the
composition-injected `PublicCatalogGateProbe` implemented from publication's
authority-free capabilities (no direct dependency cycle). Catalog does not
link or call the Gnosis engine directly (`D-07`).

### 1.3 Planned file/module map

```text
catalog/
  ports/catalog-port.ts               exported CatalogPort and public types
  service/catalog-service.ts          CatalogService implementing CatalogPort
  authority/authority-gate.ts         bindAuthority, authorize, ACL missing-private
  authority/restore-authority-gate.ts RestoreAuthorization validation
  keys/key-metadata-gate.ts           metadata-only key check; no unwrap
  schema/private-tier.ts              private tables + forced-RLS definitions
  schema/public-tier.ts               public_catalog/closure tables and role grants
  schema/directory.ts                 derived routing directory schema/lifecycle
  index/item-validator.ts             item/input/query/limit/watermark validation
  index/generation-store.ts           staging/active/retired generation transactions
  index/upsert.ts                     snapshot/delta upsert path
  index/rebuild.ts                    export-snapshot rebuild path
  index/change-sync.ts                change-batch freshness/resync path
  projection/public-catalog.ts        publication-gated projection transaction
  query/private-query.ts              forced-RLS private query
  query/public-query.ts               public_catalog-only query + gate probe
  query/cursor.ts                     CatalogCursor encode/decode/bind
  lifecycle/quarantine.ts             quarantine/reconcile state machine
  lifecycle/quarantine-directive.ts   durable authority-independent enforcement
  lifecycle/deletion.ts               tombstone/closure, sweep, retention finalize
  storage/tenant-db.ts                tenant transaction + RLS context adapter
  storage/catalog-directory.ts        directory lifecycle adapter
  errors/refusal-mapping.ts           canonical refusal mapping/inert results
  logging/redacted-events.ts          structured log emitter/redaction
```

## 2. Planned TypeScript-style signatures

```ts
import type {
  IdentityPort,
  KeyCustodyPort,
  OperationContext,
  ResolvedAuthority,
  RestoreAuthorization,
  IdentityRefusalName,
  KeyRecord,
  WikiAction,
} from '../../identity-tenancy/interface';
import type {
  GnosisExportPort,
  ExportSnapshot,
  FeedCursor,
  Watermark,
} from '../../gnosis-sync/interface';
import type {
  ApplyRestoreQuarantineDirectiveInput,
  CatalogChangeSyncResult,
  CatalogCursor,
  CatalogDeletionState,
  CatalogIndexState,
  CatalogItemInput,
  CatalogPort,
  CatalogQueryResult,
  CatalogQuarantineState,
  CatalogStateView,
  DeleteWikiCatalogInput,
  FinalizeWikiCatalogDeletionInput,
  GetCatalogStateInput,
  IndexCatalogItemsInput,
  MarkWikiDeletingInput,
  ProjectPublicCatalogInput,
  PublicCatalogGatePath,
  PublicCatalogGateProbe,
  PublicProjectionState,
  QueryCatalogPrivateInput,
  QueryCatalogPublicInput,
  QuarantineWikiCatalogInput,
  RebuildCatalogInput,
  ReconcileWikiQuarantineInput,
  RestoreQuarantineDirective,
  SyncCatalogChangesInput,
} from '../interface';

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

export type CatalogRefusalName = CatalogOwnedRefusalName | IdentityRefusalName;

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: CatalogRefusalName;
      readonly field?: string;
      readonly subject?: string;
    };
```

### 2.1 Seams and infrastructure types

```ts
export interface Clock {
  now(): string;
}

export interface IdGenerator {
  next(prefix: 'gen' | 'proj' | 'cursor'): string;
}

export interface FaultInjector {
  check(faultPoint: string): FaultDirective;
}

export type FaultDirective =
  | { readonly kind: 'none' }
  | { readonly kind: 'unavailable' };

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
  readonly retentionWindowDays: number; // canonical retention_window_days default 30, configurable
}
```

No count-floor config/evaluator, encryption-policy seam or restore-policy
seam exists: `D-23` has no count floor, `D-25` is fixed backup-only, and
`D-27` uses the identity-issued `RestoreAuthorization`.

### 2.2 Storage and directory seams

```ts
export interface TenantDbLocator {
  readonly tenantId: string;
  readonly databaseId: string; // opaque locator; never host path or DSN
}

export type DirectoryLookup =
  | { readonly status: 'active'; readonly locator: TenantDbLocator }
  | {
      readonly status: 'missing' | 'drifted' | 'stale' | 'tombstoned' | 'forgotten';
    };

export interface CatalogDirectory {
  remember(locator: TenantDbLocator, expectedSchemaVersion: string): Promise<void>;
  tombstone(wikiId: string): Promise<void>;
  forget(wikiId: string): Promise<void>;
  resolveForPublic(wikiId: string): Promise<DirectoryLookup>;
}

export interface TenantTransaction {
  readonly tenantId: string;
  readonly wikiId: string;
  query<T>(operation: (tx: TenantQuery) => Promise<T>): Promise<T>;
}

export interface StoredClosure {
  readonly closed: boolean;
  readonly reason: 'deleting' | 'tombstoned' | 'quarantined';
  readonly reference?: string;
  readonly updatedAt: string;
}

export interface StoredDeletion {
  readonly tombstoneActive: boolean;
  readonly deletionRequestedAt?: string;
  readonly earliestFinalizeAt?: string;
  readonly withdrawnAt?: string;
  readonly privateRowsPurgedAt?: string;
}

export interface TenantQuery {
  loadState(wikiId: string): Promise<StoredCatalogState>;
  stageGeneration(input: StagedGeneration): Promise<void>;
  swapGeneration(wikiId: string, generation: number): Promise<void>;
  upsertItems(input: StagedItems): Promise<void>;
  selectPrivateItems(input: PrivateQueryPlan): Promise<QueryRows>;
  selectPublicItems(wikiId: string, plan: PublicQueryPlan): Promise<QueryRows>;
  replacePublicRows(wikiId: string, rows: readonly PublicRow[]): Promise<void>;
  deletePublicRows(wikiId: string): Promise<void>;
  purgedPrivateRows(wikiId: string): Promise<void>;
  setQuarantine(wikiId: string, state: StoredQuarantine): Promise<void>;
  setClosure(wikiId: string, state: StoredClosure): Promise<void>;
  checkClosure(wikiId: string): Promise<StoredClosure | null>;
  setDeletion(wikiId: string, state: StoredDeletion): Promise<void>;
  recordFeedCursor(wikiId: string, cursor: FeedCursor | null): Promise<void>;
  loadDirectory(wikiId: string): Promise<TenantDbLocator | null>;
}

export interface TenantStore {
  withTenant<T>(
    authority: ResolvedAuthority,
    operation: (tx: TenantTransaction) => Promise<T>,
  ): Promise<T>;
  withPublicReader<T>(
    wikiId: string,
    operation: (tx: TenantTransaction) => Promise<T>,
  ): Promise<T>;
}

export interface RestoreDirectiveStore {
  persist(directive: RestoreQuarantineDirective): Promise<void>;
  isQuarantined(wikiId: string): Promise<boolean>;
}
```

### 2.3 `CatalogService` and internal functions

```ts
export class CatalogService implements CatalogPort {
  constructor(deps: {
    readonly identity: IdentityPort;
    readonly keyCustody: KeyCustodyPort;
    readonly gnosisExport: GnosisExportPort;
    readonly publicGate: PublicCatalogGateProbe;
    readonly store: TenantStore;
    readonly directory: CatalogDirectory;
    readonly directiveStore: RestoreDirectiveStore;
    readonly config: CatalogConfig;
    readonly clock: Clock;
    readonly ids: IdGenerator;
    readonly faults: FaultInjector;
    readonly logger: StructuredLogger;
    readonly cursorCodec: CatalogCursorCodec;
  });

  indexCatalogItems(input: IndexCatalogItemsInput): Promise<Outcome<CatalogIndexState>>;
  rebuildCatalog(input: RebuildCatalogInput): Promise<Outcome<CatalogIndexState>>;
  syncCatalogChanges(input: SyncCatalogChangesInput): Promise<Outcome<CatalogChangeSyncResult>>;
  projectPublicCatalog(input: ProjectPublicCatalogInput): Promise<Outcome<PublicProjectionState>>;
  queryCatalogPrivate(input: QueryCatalogPrivateInput): Promise<Outcome<CatalogQueryResult>>;
  queryCatalogPublic(input: QueryCatalogPublicInput): Promise<Outcome<CatalogQueryResult>>;
  quarantineWikiCatalog(input: QuarantineWikiCatalogInput): Promise<Outcome<CatalogQuarantineState>>;
  applyRestoreQuarantineDirective(
    input: ApplyRestoreQuarantineDirectiveInput,
  ): Promise<Outcome<readonly CatalogQuarantineState[]>>;
  reconcileWikiQuarantine(input: ReconcileWikiQuarantineInput): Promise<Outcome<CatalogQuarantineState>>;
  markWikiDeleting(input: MarkWikiDeletingInput): Promise<Outcome<CatalogDeletionState>>;
  deleteWikiCatalog(input: DeleteWikiCatalogInput): Promise<Outcome<CatalogDeletionState>>;
  finalizeWikiCatalogDeletion(
    input: FinalizeWikiCatalogDeletionInput,
  ): Promise<Outcome<CatalogDeletionState>>;
  getCatalogState(input: GetCatalogStateInput): Promise<Outcome<CatalogStateView>>;
}

export interface CatalogCursorCodec {
  encode(binding: CursorBinding): CatalogCursor;
  decode(cursor: string): Outcome<CursorBinding>;
}

export interface CursorBinding {
  readonly wikiId: string;
  readonly tier: 'private' | 'public';
  readonly queryFingerprint: string;
  readonly position: string;
}

export function bindAuthority(input: {
  identity: IdentityPort;
  ctx: OperationContext;
  authority: ResolvedAuthority;
  wikiId: string;
  action: WikiAction;
}): Promise<Outcome<ResolvedAuthority>>;

export function requirePublicLevel(
  authority: ResolvedAuthority,
): Outcome<ResolvedAuthority>; // client-encrypted -> encryption_lift_required

export function validateRestoreAuthorization(input: {
  authorization: RestoreAuthorization;
  directive: RestoreQuarantineDirective;
  now: string;
}): Outcome<RestoreAuthorization>; // coverage/restoreId/state/expiry -> forbidden restore.authority

export function checkKeyMetadata(input: {
  keyCustody: KeyCustodyPort;
  ctx: OperationContext;
  authority: ResolvedAuthority;
}): Promise<Outcome<KeyRecord | null>>;

export function validateConfig(config: CatalogConfig): Outcome<CatalogConfig>;

export function validateIndexInput(input: IndexCatalogItemsInput): Outcome<ValidatedIndexInput>;
export function validateQueryInput(
  input: QueryCatalogPrivateInput | QueryCatalogPublicInput,
): Outcome<ValidatedQueryInput>;
export function validateQuerySpec(spec: unknown): Outcome<CatalogQuerySpec>;
export function validateLimit(limit: unknown): Outcome<number>;
export function validateMonotonicWatermark(input: {
  stored: Watermark | null;
  incoming: Watermark;
  mode: 'snapshot' | 'delta';
}): Outcome<void>;
export function validateSinceCursor(input: {
  stored: FeedCursor | null;
  supplied: FeedCursor | undefined;
}): Outcome<FeedCursor | null>;

export function buildPublicEmptyResult(wikiId: string): CatalogQueryResult;
// { wikiId, tier:'public', items:[], total:0 } with watermark/nextCursor omitted.

export function checkPublicGate(input: {
  gate: PublicCatalogGateProbe;
  ctx: OperationContext;
  wikiId: string;
  includeVectors: boolean;
}): Promise<Outcome<{ readonly tombstoned: false }>>; // propagates not_published/encryption_lift_required

export function stageAndSwap(
  tx: TenantTransaction,
  input: StagedGeneration,
): Promise<Outcome<CatalogIndexState>>;

export function projectPublicRows(input: {
  tx: TenantTransaction;
  state: StoredCatalogState;
  wikiId: string;
  watermark: Watermark;
  projectedAt: string;
  stagedGeneration: number;
}): Promise<Outcome<PublicProjectionState>>;

export function emitRefusal(input: {
  logger: StructuredLogger;
  ctx: OperationContext;
  operation: string;
  refusal: CatalogRefusalName;
  field?: string;
  subject?: string;
  redactedDetail?: Readonly<Record<string, string | number | boolean>>;
}): void;

export function toInertRefusal<T>(
  refusal: CatalogRefusalName,
  field?: string,
  subject?: string,
): Outcome<T>;
```

## 3. State transitions and invariants

### 3.1 Generation and watermark state

- `absent` -> `staging` -> `active` on successful snapshot/rebuild/refresh;
  `active` -> `retired` only in same transaction activating a new generation;
  `staging` -> discarded on refusal/fault; no partial swap.
- Snapshot/rebuild/change-sync enforce monotonically non-decreasing watermark:
  stale/regressing -> `validation_error` `field:'watermark'` no mutation; equal
  idempotent; delta requires exact stored watermark else `validation_error`.
- `syncCatalogChanges`: supplied `since` must equal stored `feed_cursor`, or be
  omitted when none stored, else `cursor_invalid` `field:'since'` no mutation;
  no events updates only cursor; events trigger full export refresh under
  monotonic rule; `resync_required` leaves rows/cursor unchanged and requires
  rebuild.
- Invariant: one active generation/watermark per wiki; no row from retired/
  abandoned generation visible; no point-in-time revision selector; no rows
  created for client-encrypted wikis (`D-25`).

### 3.2 Client-encrypted refusal state (`D-25`)

- Every authority-scoped indexing/rebuild/sync/private-query/public-projection
  call checks `authority.encryptionLevel`; `client_no_escrow`/
  `client_escrow_wrapped` return `encryption_lift_required`
  (`field:'encryptionLevel'`) before any staging/row/vector/public mutation.
- Public query propagates gate `encryption_lift_required` (published-record
  attempt); no private-tier rows/vectors exist for client-encrypted wikis.
- Identity `liftWikiEncryption` converts to `public`; subsequent operations
  follow normal public-level rules; catalog never performs the lift.

### 3.3 Quarantine, restore authority and reconciliation (`D-27`)

- `active` -> `quarantined` on `quarantineWikiCatalog` or
  `applyRestoreQuarantineDirective`: durable directive/closure persisted,
  public rows deleted/closure mirrored, private rows retained but unreachable,
  `source_watermark`/`directive_id`/`restore_id`/`since` recorded.
- `applyRestoreQuarantineDirective`: validates system/operator
  `RestoreAuthorization` (`authorityKind:'system_operator'`, `state:'active'`,
  unexpired, non-empty unique affected set, `restoreId` matches, covers all
  `directive.affectedWikiIds`) else `forbidden` `subject:'restore.authority'`
  with no mutation. Authorized directive persists durable quarantine/closure
  for every affected wiki before visibility; no cross-tenant database
  transaction atomicity claim; per-wiki durable fail-closed closure and partial
  failure returns `upstream_unavailable` keeping already-closed wikis closed;
  idempotent retry.
- `quarantined` -> `active` on reconcile: ACL present (missing ACL reads
  private, never release), fresh export refresh for public-level, release
  quarantine/open closure same transaction; client-encrypted release skips
  indexing; never auto-publishes.
- Invariant: authority-independent quarantine enforcement once persisted;
  missing ACL never releases quarantine; private/public reads fail closed.

### 3.4 Public projection and public gate (`D-23`, `D-25`, `D-26`)

- `unprojected` -> `projected` only via `projectPublicCatalog` with
  `decision:'published'`, `wiki.publish` authority, present ACL, public-level
  encryption, open closure, absent tombstone and active generation (auto-rebuild
  atomic if absent).
- Auto-rebuild+projection one atomic unit: staged generation activated only
  after public rows written; fault rolls back/discards staging; fresh wiki
  leaves no active generation/watermark/public rows; existing wiki prior state
  intact.
- Only externally indexable published `public`-level rows enter
  `public_catalog`; private wikis/client-encrypted contribute zero; public read
  relies on `PublicCatalogGateProbe` availability/searchability/vector_egress
  and tombstone plus local closure; gate refusals propagate (`not_published`
  uniform / `encryption_lift_required`); missing/drifted/stale/tombstoned/
  forgotten directory fails closed `not_published`.
- `decision:'private'` never transitions state and never withdraws existing
  public rows; returns `not_published`.
- Public zero-match published result is deep-equal `{wikiId,tier:'public',
  items:[],total:0}` with watermark/nextCursor omitted; no count floor.

### 3.5 Deletion, tombstone and retention (`D-17`, `D-26`)

- `active`/`quarantined` -> `deleting` on `markWikiDeleting`: durable local
  tombstone/closure + directory tombstone; public rows deleted; private rows
  hidden; `deletionRequestedAt` and `earliestFinalizeAt = deletionRequestedAt +
  retentionWindowDays`; idempotent.
- `deleteWikiCatalog` sweep: ensures tombstone/closure, immediate public
  withdrawal, hides private rows, retains private rows during window, no
  private purge; tombstone active; directory tombstoned.
- `finalizeWikiCatalogDeletion`: before `earliestFinalizeAt` ->
  `forbidden` `subject:'deletion.retention_window'` no mutation; at/after window
  hard-deletes private rows/vectors, clears active generation state, preserves
  tombstone/closure and returns `privateRowsPurged:true`.
- Invariant: public path never serves deleting/deleted wiki; direct public query
  with/without vectors fails closed; retention default 30 configurable; no
  residual public rows.

### 3.6 Routing directory lifecycle

- Remember/refresh on every authorized write/projection/rebuild/sync/
  quarantine/delete; tombstone on deletion request/sweep; forget on tenant DB
  drop/retention completion (tombstone retained only until drop/retention).
- Directory internal control-plane role only; no tenant/public direct grant;
  missing/drifted/stale/tombstoned/forgotten -> `not_published` uniform, no
  private-table open/locator disclosure. Cross-wiki fan-out/routing follows
  accepted `D-26`.

### 3.7 Key metadata state

`KeyCustodyPort.getKeyRecord` metadata only; client-encrypted operations
refused `encryption_lift_required` before key check; `public` never requires a
key; `key_unavailable` propagated/owned for required metadata; no
`releaseEscrowKey` call; no unwrap; `EX-01` only for no-escrow loss tests.

## 4. Validation order and refusal contract

For every operation, validation is ordered fail-closed before mutation:

1. **Context/shape:** `OperationContext.requestId`/`correlationId` non-empty
   strings within `correlation_id_bytes_max`, valid `surface`,
   `request_timeout_seconds` deadline, structural shape (required/known keys,
   types, non-empty ids, enums, JSON object payloads, limits `1..api_page_size_max`,
   valid cursor, finite embeddings, query spec keys only). Failure:
   `validation_error` (`field` member); malformed/foreign cursor
   `cursor_invalid`; inbound envelope/query fields over
   `json_request_body_bytes_max` -> `payload_too_large`. No mutation.
   Export-derived item payload bytes uncapped (`D-22`).
2. **Authority:** validate `ResolvedAuthority`; require
   `input.wikiId === authority.wikiId`; derive tenantId; never accept locator/
   DSN; call `IdentityPort.authorizeAction({ctx,authority,action})`; missing
   ACL/invisible/mismatched -> propagated refusal (`wiki_not_found`/
   `forbidden`). Public query: no private authority; uses `PublicCatalogGateProbe`
   plus closure/directory checks.
3. **Encryption (`D-25`):** authority-scoped indexing/rebuild/sync/private
   query/public projection on `client_no_escrow`/`client_escrow_wrapped` ->
   `encryption_lift_required` (`field:'encryptionLevel'`) no mutation; public
   query propagates gate `encryption_lift_required`.
4. **Restore directive (`D-27`):** `applyRestoreQuarantineDirective` validates
   `RestoreAuthorization` coverage/restoreId/state/expiry; failure ->
   `forbidden` `subject:'restore.authority'` no mutation.
5. **Key metadata:** metadata-only check where applicable; public level no key
   requirement; `key_unavailable` propagated; no unwrap.
6. **Catalog state/closure:** quarantine blocks private query/index/rebuild/
   sync/project -> `quarantined`; deletion tombstone/withdrawn -> `wiki_not_found`;
   public tier checks gate/tombstone/closure/directory -> `not_published` or
   `encryption_lift_required` uniformly; monotonic watermark rules; projection
   private decision -> `not_published`; reconcile wrong state ->
   `validation_error` `field:'quarantine'`; finalize pre-window ->
   `forbidden` `subject:'deletion.retention_window'`.
7. **Cursor/watermark/count:** `CatalogCursor` binding exact
   `(wikiId,tier,queryFingerprint)`; malformed/foreign -> `cursor_invalid`;
   supplied `since` vs stored cursor mismatch -> `cursor_invalid`; stale/
   regressing snapshot -> `validation_error` `field:'watermark'`; query totals
   plain integer over tier rows only, no floor/suppression.
8. **Execution under RLS:** tenant transaction + transaction-local context;
   stage/swap/query/select atomically; auto-rebuild+projection one atomic unit;
   fault maps `fault.catalog.write`/`query`/`rebuild` to `upstream_unavailable`
   after rollback; every refusal leaves state unchanged; no uncaught throw.
9. **Directory lifecycle:** remember on success; tombstone/forget on deletion/
   drop; missing/drifted/stale -> `not_published` no private open.

Canonical refusal ownership: `CatalogOwnedRefusalName` is exactly the
catalog-owned subset of `strata/canonical/refusals.json`; `IdentityRefusalName`
propagated unchanged. No other name emitted; HTTP status mapping canonical and
applied by `service-api`.

## 5. Structured logging and redaction

Every refusal emits exactly one `StructuredLogRecord`:

- `level`: `warn` for `validation_error`, `cursor_invalid`,
  `payload_too_large`, `rate_limited`, `forbidden`, `wiki_not_found`,
  `not_published`, `encryption_lift_required`, `key_unavailable`, `quarantined`,
  `resync_required`; `error` for `upstream_unavailable`, `internal_error`;
- `subsystem:'catalog'`, `event:'catalog.refusal'`, `operation`, `refusal`,
  `correlationId`, `requestId`, optional `field`/`subject`, optional redacted
  `detail` bounded by `log_detail_bytes_max`; ids fit
  `correlation_id_bytes_max`.

Non-refusal events: `catalog.index.completed`, `catalog.rebuild.completed`,
`catalog.query.completed`, `catalog.projection.completed`,
`catalog.quarantine.marked`, `catalog.quarantine.released`,
`catalog.delete.withdrawn`, `catalog.delete.finalized`. No count-floor event or
suppressed-count logging exists.

Redaction allowlist for `detail`: bounded classification only (`tier`, `mode`,
`generation`, policy key/state). **Never log:** request/response bodies; item
payloads; embedding vectors; tokens/cookies/capability material/session refs;
keys/escrow material/passphrases; raw host paths/DSNs/database locators;
counts/aggregates; stack traces to clients or logs. Refusal paths never throw;
unexpected internal errors caught, mapped `internal_error` with redacted log
and inert refusal.

## 6. Happy-path and malformed behavior summary

| Operation | Happy path | Malformed/invalid behavior (no mutation) |
| --- | --- | --- |
| `indexCatalogItems` | Validate envelope, authorize `wiki.write`, public-level gate, metadata-only key check, monotonic snapshot/same-watermark delta, unknown kinds counted, atomic swap/update | `encryption_lift_required` (client-encrypted), `validation_error` (`kind`/`itemId`/`revision`/`payload`/`embedding`/`watermark`/`mode`), `wiki_not_found`, `forbidden`, `key_unavailable`, `quarantined`, `payload_too_large` (envelope only), `rate_limited`, `upstream_unavailable` |
| `rebuildCatalog` | Pull ready export snapshot direct, monotonic watermark swap, clear cursor, remember directory | `encryption_lift_required`, `upstream_unavailable`, `quarantined`, authority/key refusals, stale snapshot `validation_error` `field:'watermark'`, malformed shape |
| `syncCatalogChanges` | Validate `since` vs stored cursor; no events cursor-only; events monotonic full snapshot refresh; below floor `resync_required` | `encryption_lift_required`, `resync_required`, `cursor_invalid` `field:'since'`, `upstream_unavailable`, stale snapshot `validation_error`, authority/quarantine refusals |
| `projectPublicCatalog` | Publish decision + ACL + open closure + public-level + atomic rebuild/projection replacement | `encryption_lift_required` (client-encrypted), `not_published` (private decision/missing listability/ACL-null), `wiki_not_found`, `forbidden`, `quarantined`, `upstream_unavailable` (atomic rollback) |
| `queryCatalogPrivate` | ACL + encryption gate + closure check + key metadata + RLS private select + plain total, no embeddings | `encryption_lift_required`, `wiki_not_found`, `forbidden`, `key_unavailable`, `quarantined`, `cursor_invalid`, `validation_error`, `payload_too_large`, `rate_limited`, `upstream_unavailable` |
| `queryCatalogPublic` | Gate/tombstone + directory/closure + public-tier select + plain total + optional public embeddings | `not_published` (uniform gate/directory/closure refusal), `encryption_lift_required` (gate), `validation_error`, `cursor_invalid`, `payload_too_large`, `rate_limited`, `upstream_unavailable`; published zero-match empty total 0 |
| `quarantineWikiCatalog` | Atomic quarantine + closure mirror + public row removal | authority refusals, `payload_too_large`, `rate_limited`, `upstream_unavailable`; idempotent |
| `applyRestoreQuarantineDirective` | Validate system/operator `RestoreAuthorization` coverage; persist durable directive/closure per affected wiki before visibility; authority-independent enforcement | `forbidden` `subject:'restore.authority'` (unauthorized/invalid/coverage/restoreId/expiry) no mutation; `payload_too_large`, `upstream_unavailable` (fail-closed partial retry); no cross-tenant atomicity claim |
| `reconcileWikiQuarantine` | ACL present + export refresh (public-level) / no indexing (client-encrypted) + atomic release/open closure | `wiki_not_found` (authorization refusal/missing ACL), `quarantined` (authorized-but-null ACL/wrong-state quarantine), `validation_error` `field:'quarantine'`, `upstream_unavailable` |
| `markWikiDeleting` | Atomic durable tombstone/closure + immediate public withdrawal + directory tombstone + earliestFinalizeAt | `wiki_not_found`, `forbidden`, `payload_too_large`, `upstream_unavailable`; idempotent |
| `deleteWikiCatalog` | Ensure tombstone, public withdrawal immediate, private retained hidden during window | `wiki_not_found`, `forbidden`, `upstream_unavailable` (fault rollback) |
| `finalizeWikiCatalogDeletion` | At/after retention window hard-delete private rows/vectors, preserve tombstone/closure | `forbidden` `subject:'deletion.retention_window'` pre-window; `validation_error` `field:'state'` missing deletion; authority/upstream refusals |
| `getCatalogState` | Return watermark/generation/quarantine/projection state, no payload/count/locator | `wiki_not_found`, `forbidden`, `validation_error`, `rate_limited`, `upstream_unavailable` |

Unknown valid string item kinds tolerated/counted; missing/non-string kind
malformed. No operation compiles documents or computes embeddings.

## 7. Attack-vector mapping

| Control in this design | Global AV | Unit coverage anchor |
| --- | --- | --- |
| Forced RLS, tenant-context/authority binding, no caller locator, directory lifecycle | `AV-02` | CAT-UT-32, CAT-UT-60, CAT-UT-61, CAT-UT-62, CAT-UT-86 |
| Private rows absent from `public_catalog`; public gate/tombstone/closure/directory fail closed uniform; no private contribution/count floor; no private existence oracle | `AV-03` | CAT-UT-07, CAT-UT-41, CAT-UT-63, CAT-UT-64, CAT-UT-73, CAT-UT-81, CAT-UT-82, CAT-UT-85, CAT-UT-86, CAT-UT-89 |
| Plain tier-local totals; public aggregates no private contribution; no count floor; vector egress public-only through vector_egress gate; D-25 client-encrypted no indexing/vector storage; D-20 comparison absent | `AV-04` | CAT-UT-15, CAT-UT-55, CAT-UT-65, CAT-UT-66, CAT-UT-67, CAT-UT-68, CAT-UT-78, CAT-UT-83, CAT-UT-84, CAT-UT-88, CAT-UT-89 |
| Deletion request/tombstone immediate public withdrawal; direct public query with/without vectors fails closed; retention pre-window finalize refused; fault rollback atomic | `AV-07` | CAT-UT-12, CAT-UT-58, CAT-UT-69, CAT-UT-70, CAT-UT-81, CAT-UT-85, CAT-UT-91 |
| Strict shape/key/limit/cursor/watermark/context validation; envelope bound separate from uncapped export payloads (`D-22`); bounded work; no unbounded loops/queues | `AV-10` | CAT-UT-20..CAT-UT-31, CAT-UT-40, CAT-UT-49, CAT-UT-50, CAT-UT-51, CAT-UT-52, CAT-UT-53, CAT-UT-56, CAT-UT-57, CAT-UT-60, CAT-UT-77, CAT-UT-90, CAT-UT-92, CAT-UT-93 |
| Monotonic watermark; delta/stale mismatch refusal; `since` validated against stored cursor; `resync_required` requires rebuild; opaque event payload ignored | `AV-11` | CAT-UT-30, CAT-UT-31, CAT-UT-39, CAT-UT-47, CAT-UT-48, CAT-UT-49, CAT-UT-71, CAT-UT-72, CAT-UT-73, CAT-UT-80, CAT-UT-90 |
| Durable system/operator restore directive/closure before visibility; authority-independent quarantine; missing ACL private; reconcile ACL+refresh; no cross-tenant atomicity claim | `AV-12` | CAT-UT-33, CAT-UT-34, CAT-UT-35, CAT-UT-42, CAT-UT-43, CAT-UT-44, CAT-UT-45, CAT-UT-46, CAT-UT-74, CAT-UT-75, CAT-UT-85, CAT-UT-87, CAT-UT-94 |
| Redacted structured logs; payloads/embeddings/keys/locators never logged; rate limit | `AV-01` (cross-component) | CAT-UT-37, CAT-UT-38, CAT-UT-53, CAT-UT-76, CAT-UT-77, CAT-UT-93 |
| No catalog change-event feed; publication owns real-time outbox/batched notifications (`D-19`) | `AV-18` (publication-owned; not emitted by catalog) | CAT-UT-79 |

`EX-04` (live-link existence/liveness leak) is not a catalog surface; catalog
does not widen it. `EX-05` (embedding comparison absent) asserted by absence in
CAT-UT-78/CAT-IT-37 (`D-20` accepted research gate).
