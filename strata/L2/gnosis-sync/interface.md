# L2 — `gnosis-sync` interface contract

**Component:** `gnosis-sync` (prefix `SYN`, wave 1)
**Provides:** `GnosisExportPort`
**Consumes:** `IdentityPort`
**Authority:** Canonical facts live in `strata/canonical/contracts.json`,
`refusals.json`, `limits.json`, `registry.json` and `decisions.json`; binding
rulings live in `strata/L1/decisions.md`. This document defines the boundary
surface within those facts and does not restate the censuses.

## 1. Boundary and goals

`gnosis-sync` is the only Zodiac component that speaks the Gnosis sync wire
surface. It sits between the Gnosis engine process and Zodiac's consumers
(`backup`, `catalog`, `publication`, `service-api`):

- **Per-wiki export ingestion with watermark discipline.** Consume
  `GET /wikis/:id/export?limit=<1..=100>&cursor=<opaque>` exactly as required by
  `docs/gnosis-required-contract.md` §2.1. Every accepted snapshot is assembled
  from pages whose `watermark` agrees across the whole page set; a changed
  watermark discards earlier pages and restarts at ordinal 0. The component
  never appends across watermarks and never assumes a point-in-time read.
- **Provenance-bearing snapshot artifacts.** Produce a normalized snapshot for
  `backup` and `catalog` carrying wiki (`wiki_id`/name), `watermark`,
  `format`/`format_version` and per-item revision. Unknown item `kind`s are
  tolerated and ignored, never refused.
- **Change-feed cursor consumption.** Consume `GET /changes?since=<cursor>`
  (SSE) with its retention floor. A cursor below the floor is the canonical
  `resync_required` refusal, never a silent gap; the caller rebuilds from a
  full export. Sync is pull-only (`D-13`); no inbound push channel is required.
- **Opaque settings record consumption.** Read, and where a caller explicitly
  writes or retires, pass through the per-wiki opaque settings record
  (`docs/gnosis-required-contract.md` §2.3) with structure-only validation (no
  interpretation of policy values), the 409 ownership rule, and a strict
  distinction between a settings record `bookmark` and the `/changes` feed
  cursor. Settings operations create no `/changes` row.
- **Additive posture.** For the backup path, upstream unavailability defers
  rather than errors (`D-15`, `EX-02`). Direct callers still receive the
  canonical `upstream_unavailable` refusal.
- **Side-effect-free export reads.** Export and settings reads never write a
  `/changes` row, bump a revision or advance a cursor
  (`docs/gnosis-required-contract.md` §3.3).

Out of scope and never assumed:

- **Import / per-wiki restore.** `D-16` is accepted; import is not designed
  here and no operation invokes it (`EX-06`). `fault.gnosis.import` is reserved
  for the future import path and is not exercised in P1.
- **Point-in-time reads.** A consumer can be caught up to a watermark, never
  consistent as of a separate revision.
- **Per-page byte bound.** By accepted `D-22`, Gnosis pagination handles
  arbitrarily large documents; there is no write-side per-document body cap and
  `gnosis_export_page_bytes_max` is `not_applicable`. A page is bounded by the
  1..=100 item limit, and total staged export work is bounded by
  `gnosis_export_staged_bytes_max` and `gnosis_export_pages_max`; the component
  makes no false per-page byte-bound promise or refusal.
- **Engine visibility, ACL, publication flag or user concept.** Authority is
  resolved only through `IdentityPort`; Gnosis enforces no visibility policy.
- **Engine MCP surface or compilation.** Gnosis is a pure backend and does not
  compile documents (`docs/gnosis-required-contract.md` §3.6, §4).
- **Deletion retention and change-event delivery policy.** By accepted `D-17`,
  tenant deletion uses a configurable 30-day soft-delete window
  (`retention_window_days = 30`) followed by hard-delete and key/repository
  rotation; `gnosis-sync` holds no durable state and cleans ephemeral staging on
  every exit. By accepted `D-19`, publication pushes change events real-time as
  a database outbox stream (`change_event_max_delay_seconds = 0`) and batches
  notifications (`notification_batch_delay_seconds = 300` default); `gnosis-sync`
  keeps its pull-based `/changes` cursor discipline (`D-13`) and adds no
  cadence/notification policy. By accepted `D-30`, the per-wiki publication
  event log is bounded (`publication_event_log_rows_max = 10000`,
  `publication_event_log_bytes_max = 67108864`, configurable) with pruning and
  explicit pruned-cursor resync semantics.
- **AGPL/process seam.** Gnosis is a separate unmodified process reached over
  HTTP only, never a linked library (`D-07`, `docs/gnosis-required-contract.md`
  §5).

## 2. Use cases

| Use case | Flow | Boundary |
| --- | --- | --- |
| UC-1 Full export snapshot | `pullExportSnapshot` with `posture: 'direct'`; validate authority via `IdentityPort`, page through export, discard/restart on watermark drift, return provenance-bearing `ExportSnapshot` | Watermark discipline, provenance, side-effect-free reads; `D-05` |
| UC-2 Backup snapshot with deferral | `pullExportSnapshot` with `posture: 'additive'`; on upstream unavailability return `deferred` instead of an error | `D-15`, `EX-02` |
| UC-3 Change-feed incremental pull | `pullChangeBatch` from a `FeedCursor`; return bounded events and monotonic next cursor; below retention floor or on a pruned event-log cursor return `resync_required` | `D-13`, `D-19`, `D-30`; no silent gap; pull-based `/changes` cursor |
| UC-4 Resync after retention floor | Caller receives `resync_required`, discards incremental state and rebuilds from `pullExportSnapshot` | `resync_required`; no duplicate/splice |
| UC-5 Read opaque settings record | `readWikiSettings`; structure-only validation, return record with settings `bookmark` distinct from feed cursor | §2.3; never interprets policy |
| UC-6 Write/replace opaque setting | `replaceSettingRecord`; same `schemaId` is atomic replace, different `schemaId` under a live key is the 409 ownership conflict returning `settings_ownership_conflict` | §2.3; 409 rule; no `/changes` row |
| UC-7 Retire a setting key | `retireSettingKey`; ownership transfers only after retire + declare | §2.3; bookmark is not a feed cursor |
| UC-8 Malformed input refusal | Any invalid port input, malformed cursor, invalid page/item shape or oversized record returns its canonical refusal, emits a redacted structured log and mutates no state | Canonical refusals; `AV-10`, `AV-11` |
| UC-9 Unknown item kind tolerance | Export page contains a `kind` outside `document`/`fact`; page is valid, unknown items are counted as ignored and omitted from normalized items | `D-05`; forward-compatible stream |
| UC-10 Concurrent export pulls | Independent snapshot sessions for the same or different wikis never share in-flight pages, watermarks or cursor bindings | No splice; tenant isolation |

## 3. Provided and consumed surfaces

**Provided port** (canonical ID from `contracts.json` `providerPorts`):

- `GnosisExportPort` — pull per-wiki export snapshots with watermark discipline
  and provenance, pull `/changes` batches with `resync_required`, and consume
  per-wiki settings records. Consumed by `backup`, `catalog`, `publication` and
  `service-api` (canonical `registry.json` dependency edges).

**Consumed port:**

- `IdentityPort` (owner `identity-tenancy`) — only the declared interface in
  `strata/L2/identity-tenancy/interface.md`: `OperationContext`,
  `ResolvedAuthority`, `IdentityRefusalName`, `WikiAction` and
  `IdentityPort.authorizeAction`. `gnosis-sync` does not redefine these types
  and calls `authorizeAction` for `wiki.read` on reads and `wiki.write` on
  settings writes. It receives resolved authority only; it never accepts raw
  session refs, device tokens, capability tokens or request bodies.

**Not consumed:** `KeyCustodyPort`, `BackupRepositoryPort`, `CatalogPort`,
`PublicationPort`, `DiscoveryPort`, `InterlinkPort`, `ServiceSurfacePort`.
`gnosis-sync` owns no publication truth, catalog row, backup repository or key.

## 4. Owned paths and planned modules

Design-phase owned directory: `strata/L2/gnosis-sync/` and its `L3/`.
Planned implementation module layout (design only; no code is authored here):

```text
gnosis-sync/
  ports/gnosis-export-port.ts       public GnosisExportPort contract and types
  authority/authority-gate.ts       IdentityPort.authorizeAction adapter, wiki binding
  wire/gnosis-http-client.ts        process-seam HTTP client (no engine library link)
  wire/wire-shapes.ts               wire-contract shape guards and structural validation
  export/export-validator.ts        page/item/cursor/limit/watermark validation
  export/watermark-session.ts       in-flight page set, drift discard/restart, restart budget
  export/snapshot-assembler.ts      normalized items, unknown-kind tolerance, provenance
  export/staging.ts                 tenant-scoped ephemeral staging and cleanup
  changes/change-feed-client.ts     GET /changes?since= SSE consumption, retention floor
  changes/feed-cursor.ts            opaque FeedCursor binding and monotonicity checks
  settings/settings-record.ts       structure-only validation, bookmark vs feed cursor
  settings/settings-client.ts       GET/POST/retire pass-through, 409 ownership rule
  errors/refusal-mapping.ts         canonical refusal mapping and inert refusal results
  logging/redacted-events.ts        canonical structured log emission and redaction
```

No sibling may read these internal modules; integration crosses only the port
surface below.

## 5. Public types and port operations

All operations return `Outcome<T>` (resolved promises on the port surface:
`Promise<Outcome<T>>`). A refusal carries exactly one canonical refusal name.
HTTP status mapping is owned by `strata/canonical/refusals.json` and applied by
`service-api`.

```ts
// Imported from the declared identity-tenancy interface; NOT redefined here:
// IdentityPort, OperationContext, ResolvedAuthority, IdentityRefusalName, WikiAction
import type {
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
} from '../identity-tenancy/interface';

// Canonical refusals owned by gnosis-sync (see strata/canonical/refusals.json).
export type SyncOwnedRefusalName =
  | 'validation_error'
  | 'wiki_not_found'
  | 'resync_required'
  | 'cursor_invalid'
  | 'upstream_unavailable'
  | 'payload_too_large'
  | 'settings_ownership_conflict'
  | 'internal_error';

// IdentityPort refusals are propagated unchanged; never originated by gnosis-sync.
export type SyncRefusalName = SyncOwnedRefusalName | IdentityRefusalName;

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: SyncRefusalName;
      readonly field?: string;
      readonly subject?: string;
    };

// Opaque tokens bound to the requested wiki/resource by gnosis-sync.
// A SettingsBookmark is never accepted where a FeedCursor is required.
export type ExportCursor = string & { readonly __brand: 'ExportCursor' };
export type FeedCursor = string & { readonly __brand: 'FeedCursor' };
export type SettingsBookmark = string & { readonly __brand: 'SettingsBookmark' };
export type Watermark = string & { readonly __brand: 'Watermark' };

export type SyncPosture = 'direct' | 'additive';
```

### 5.1 Export snapshot types

```ts
export type KnownItemKind = 'document' | 'fact';

export interface ExportPullInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority; // wikiId/tenantId derived from authority
  readonly wikiId: string;               // must equal authority.wikiId
  readonly limit?: number;               // integer in [gnosis_export_page_limit_min, gnosis_export_page_limit_max]
  readonly posture?: SyncPosture;        // default 'direct'
}

export interface NormalizedExportItem {
  readonly kind: KnownItemKind;
  readonly itemId: string;
  readonly revision: string;             // per-item revision from the wire item
  readonly payload: Readonly<Record<string, unknown>>; // opaque wire item member
}

export interface ItemRevisionRef {
  readonly kind: KnownItemKind;
  readonly itemId: string;
  readonly revision: string;
}

export interface ExportProvenance {
  readonly wikiId: string;
  readonly wikiName: string;
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly perItemRevisions: readonly ItemRevisionRef[];
  readonly counts: {
    readonly documents: number;
    readonly facts: number;
    readonly ignoredUnknown: number;
  };
  readonly capturedAt: string;           // deterministic clock
}

export interface OntologySummary {
  // Store-scoped summary outside the watermark claim; may change while the
  // watermark stands and is never part of provenance equality.
  readonly version: string;
  readonly registrySchemaVersion: string;
  readonly counts: Readonly<Record<string, number>>;
}

export interface ExportSnapshot {
  readonly provenance: ExportProvenance;
  readonly items: readonly NormalizedExportItem[];
  readonly ontology?: OntologySummary;
}

export type ExportPullResult =
  | { readonly status: 'ready'; readonly snapshot: ExportSnapshot }
  | {
      readonly status: 'deferred';
      readonly refusal: 'upstream_unavailable';
      readonly retryAfterMs?: number;
    };
```

### 5.2 Change-feed types

```ts
export interface PullChangeBatchInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly since?: FeedCursor; // omitted means the feed's own initial request
}

export interface ChangeEvent {
  readonly cursor: FeedCursor;
  readonly kind: string;       // event kind is carried; only known kinds are interpreted
  readonly revision?: string;  // per-event revision when supplied by the feed
  readonly payload: Readonly<Record<string, unknown>>; // opaque event body
}

export interface ChangeBatchResult {
  readonly wikiId: string;
  readonly nextCursor: FeedCursor;
  readonly events: readonly ChangeEvent[];
  readonly hasMore: boolean;
}
```

### 5.3 Settings types

```ts
export interface ReadWikiSettingsInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface SettingsRecord {
  readonly wikiId: string;
  readonly settingKey: string;
  readonly schemaId: string;
  readonly version: number; // integer
  readonly bookmark: SettingsBookmark;
  readonly value: Readonly<Record<string, unknown>>; // opaque; never interpreted
}

export interface WikiSettingsView {
  readonly wikiId: string;
  readonly bookmark: SettingsBookmark;
  readonly liveKeyCount: number; // <= settings_live_keys_max
  readonly records: readonly SettingsRecord[];
}

export interface ReplaceSettingInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly settingKey: string;
  readonly schemaId: string;
  readonly version: number;
  readonly value: Readonly<Record<string, unknown>>;
}

export interface RetireSettingInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly settingKey: string;
  readonly schemaId: string;
}

export interface RetiredSetting {
  readonly wikiId: string;
  readonly settingKey: string;
  readonly bookmark: SettingsBookmark;
}
```

### 5.4 `GnosisExportPort` operations

```ts
export interface GnosisExportPort {
  pullExportSnapshot(
    input: ExportPullInput,
  ): Promise<Outcome<ExportPullResult>>;

  pullChangeBatch(
    input: PullChangeBatchInput,
  ): Promise<Outcome<ChangeBatchResult>>;

  readWikiSettings(
    input: ReadWikiSettingsInput,
  ): Promise<Outcome<WikiSettingsView>>;

  replaceSettingRecord(
    input: ReplaceSettingInput,
  ): Promise<Outcome<SettingsRecord>>;

  retireSettingKey(
    input: RetireSettingInput,
  ): Promise<Outcome<RetiredSetting>>;
}
```

Notes on operations:

- `pullExportSnapshot` starts at ordinal 0 for every call; no caller-supplied
  cursor is accepted. In-flight cursor/page state is internal to the call. On
  watermark drift the component discards the staged page set and re-requests
  ordinal 0 without exposing the partial set. Unknown item kinds are counted in
  `provenance.counts.ignoredUnknown` and omitted from `items`.
- `pullChangeBatch` returns `resync_required` when the supplied cursor is below
  the retention floor; no cursor advances and the caller must rebuild from
  `pullExportSnapshot`. A malformed/foreign `since` is `cursor_invalid`.
- `replaceSettingRecord` and `retireSettingKey` are explicit pass-through
  operations; `readWikiSettings` is read-only. All three validate structure and
  the canonical byte/key-count bounds and never interpret setting values. A
  different `schemaId` under a live key is refused with canonical
  `settings_ownership_conflict`, no overwrite and no ownership transfer.

## 6. Invariants

1. **One snapshot per page; cross-page agreement.** The engine reports a page
   watermark only when its before/after readings agree. `gnosis-sync` accepts a
   snapshot only when every page in the page set carries the same watermark. A
   changed watermark discards all earlier pages and restarts at ordinal 0; no
   page set ever mixes two watermarks.
2. **Never append across watermarks.** Snapshot items are held in tenant-scoped
   ephemeral staging until `complete: true` with one agreed watermark. No item
   from a discarded attempt is emitted to a consumer or included in provenance.
3. **Exact cursor ordinal progression and page counts reconciliation.** For a
   page at ordinal `k`, a non-complete response cursor must be exactly
   `"<watermark>:<k+1>"` and the next request must send that exact cursor; a
   skipped/mismatched ordinal, repeated ordinal or requested-next mismatch is
   refused with `cursor_invalid` (field `cursor`), staging is discarded and no
   artifact is emitted. Each page's known-kind item counts (`document`/`fact`)
   must equal its `counts.documents`/`counts.facts`; a mismatch (including
   spoofed counts) is refused with `validation_error` (field `counts`), staging
   is discarded and no artifact is emitted.
4. **Malformed cursor is a refusal, never a silent restart.** A malformed or
   foreign cursor at the Zodiac boundary, a malformed/mismatched upstream page
   cursor, or a Gnosis cursor rejection (`400 validation_error`) maps to
   canonical `cursor_invalid` (field `cursor`/`since`); the component never
   restarts at ordinal 0 as a fallback and never advances state on refusal.
5. **Provenance is mandatory.** Every emitted snapshot carries `wikiId`,
   `wikiName`, `watermark`, `format: 'provident-graph/1'`,
   `formatVersion: 1` and per-item revision (and counts including ignored
   unknown kinds). `ontology`, when present, is a store-scoped summary outside
   the watermark claim and is not part of provenance equality.
6. **Unknown item kinds are tolerated.** A valid item whose `kind` is not
   `document` or `fact` never refuses the page and never fails the snapshot; it
   is ignored and counted. A missing or non-string `kind` is malformed.
7. **Retention floor and pruned-event-log cursor are explicit.** A
   `/changes?since=` cursor below the retention floor, or a publication
   event-log cursor that has been pruned/compacted under accepted `D-30`
   (`publication_event_log_rows_max = 10000`,
   `publication_event_log_bytes_max = 67108864`, configurable), yields
   `resync_required`; no event gap is silently skipped and no incremental state
   advances on refusal. The caller discards incremental state and rebuilds from
   a full export.
8. **Cursor/bookmark/feed separation.** `ExportCursor`, `FeedCursor` and
   `SettingsBookmark` are distinct opaque types bound to their wiki/resource.
   A settings bookmark is never accepted as `since`; settings reads/writes
   never write a `/changes` row and never advance the feed cursor.
9. **Side-effect-free reads.** Export reads, change-feed reads and settings
   reads perform GET only and issue no mutation to Gnosis: no `/changes` row
   creation, no revision bump and no cursor advance beyond returned events.
   `pullChangeBatch` GET `/changes` SSE is side-effect-free on happy, aborted
   and retention-floor paths alike; a refusal/abort never advances the cursor.
   Export artifacts are derived copies, never edited in place and never
   authority over Gnosis state.
10. **Settings are opaque; ownership is explicit.** Zodiac validates structure
    only (JSON object, grammar, `settings_record_bytes_max`, integer version,
    `settings_live_keys_max`) and never interprets setting values. Same
    `schemaId` replaces atomically; a different `schemaId` under a live key is
    refused with canonical `settings_ownership_conflict` (field
    `settingKey`) and never overwrites ownership.
11. **Additive backup behaviour.** On the backup path (`posture: 'additive'`),
    upstream unavailability returns a `deferred` outcome with
    `refusal: 'upstream_unavailable'`, never an error outcome and never a
    mutation. Direct callers receive `upstream_unavailable` (`EX-02`).
12. **Refusal is inert.** Every refusal leaves persistent state unchanged,
    emits exactly one structured redacted refusal log with canonical fields,
    uses only a canonical refusal name, and never throws or leaks a stack trace
    to a client. Ephemeral staging/batch buffers for the refused call are
    discarded; no artifact is emitted.
13. **Authority comes only from `IdentityPort`.** `wikiId`/`tenantId` are
    derived from `ResolvedAuthority` after `IdentityPort.authorizeAction`;
    a mismatched or invisible wiki is `wiki_not_found` (no cross-tenant
    existence oracle). No raw session/token/request data is accepted.
14. **Process seam only.** Gnosis is reached over HTTP per the published wire
    contract; no engine code is linked or imported (`D-07`). `gnosis-sync` has
    no import path and does not invoke `fault.gnosis.import` in P1 (`D-16`).
15. **Bounded internal work.** Watermark restarts, retry pages and page loops
    are bounded; repeated cursor loops or restart-budget exhaustion refuse or
    defer (`cursor_invalid` for malformed/looping cursor, `upstream_unavailable`
    / deferred for exhausted watermark retry). Staged export work is bounded per
    snapshot attempt by `gnosis_export_staged_bytes_max` (bytes) and
    `gnosis_export_pages_max` (pages); change-feed batches are bounded by
    `gnosis_change_batch_events_max` (events) and
    `gnosis_change_batch_bytes_max` (bytes); the publication per-wiki event log
    is bounded by accepted `D-30` (`publication_event_log_rows_max = 10000`,
    `publication_event_log_bytes_max = 67108864`, configurable) with pruning and
    explicit resync on a pruned cursor. Any bound breach discards staging or the
    partial batch and refuses with canonical `payload_too_large`; no unbounded
    loop or queue is permitted (`AV-10`).

## 7. Integration rules

- Sibling components integrate only through `GnosisExportPort`; importing or
  reading `gnosis-sync` internals is a defect.
- Consumers pass a `ResolvedAuthority` obtained from `IdentityPort` (never raw
  session or request data) and the target `wikiId`; `gnosis-sync` revalidates
  with `IdentityPort.authorizeAction` so revocation/expiry takes effect
  immediately. `identity-tenancy` is the only dependency; no back-edge exists.
- `backup` calls `pullExportSnapshot` with `posture: 'additive'` for scheduled
  backup; a `deferred` result is recorded as deferral, never an error. `backup`
  stores the returned provenance with the snapshot and encrypts client-side
  within its own boundary.
- `catalog` consumes `pullExportSnapshot` for rebuild and `pullChangeBatch`
  for incremental updates; it owns catalog rows, watermark tracking and
  quarantine. `gnosis-sync` never writes catalog state.
- `publication` consumes `pullChangeBatch` for per-published-wiki change
  triggers. Per accepted `D-19`, publication pushes events real-time via its
  database outbox stream (`change_event_max_delay_seconds = 0`) and batches
  notifications (`notification_batch_delay_seconds = 300` default); `gnosis-sync`
  keeps pull-based `/changes` cursor discipline, adds no cadence or notification
  policy, and treats a pruned publication event-log cursor (`D-30`) as
  `resync_required`.
- `service-api` wraps these operations with its auth/refusal/log envelope; it
  does not bypass `IdentityPort` or re-implement watermark/cursor discipline.
- Consumers must treat `resync_required` as "discard incremental state and
  rebuild from a full export"; they must never resume appending after the
  refusal. `resync_required` is also consumed by `catalog`, `interlink` and
  `service-api` per canonical refusal ownership.
- Any consumer-visible settings write respects the 409 ownership rule; Zodiac
  never transfers ownership implicitly. The 409 conflict returns canonical
  `settings_ownership_conflict` with `field: 'settingKey'` (as expected by
  `service-api`; no alternative refusal name is used).
- Deletion/retention follows accepted `D-17`: a configurable 30-day
  soft-delete window (`retention_window_days = 30`) followed by hard-delete and
  key/repository rotation. `gnosis-sync` keeps no durable sync state or cached
  cursors; ephemeral staging is cleaned on every exit and any derived artifact
  retention belongs to `backup`/`catalog`. Publication event-log bounds follow
  accepted `D-30` and are enforced/owned by `publication`; `gnosis-sync`
  consumes bounded batches and surfaces a pruned cursor as `resync_required`.

## 8. Canonical refusal, limit, fault and vector references

- **Refusal names:** `SyncOwnedRefusalName` is exactly the `gnosis-sync`-owned
  subset of `strata/canonical/refusals.json`; `IdentityRefusalName` values are
  propagated unchanged from `IdentityPort`. No other refusal name is emitted.
  HTTP status mapping remains canonical and is applied by `service-api`.
- **Limits used:** `gnosis_export_page_limit_min` (1 item),
  `gnosis_export_page_limit_max` (100 items), `settings_record_bytes_max`
  (8192 bytes), `settings_live_keys_max` (16 keys),
  `gnosis_export_staged_bytes_max` (268435456 bytes),
  `gnosis_export_pages_max` (10000 pages),
  `gnosis_change_batch_events_max` (1000 events),
  `gnosis_change_batch_bytes_max` (16777216 bytes),
  `publication_event_log_rows_max` (10000 rows, baseline/configurable),
  `publication_event_log_bytes_max` (67108864 bytes, baseline/configurable) and
  `retention_window_days` (30 days, fixed/configurable). `gnosis_export_page_bytes_max`
  is `not_applicable` by accepted `D-22`: pagination handles large documents and
  no per-page byte bound is assumed, promised or refused; item count and the
  total staged-bytes/pages bounds apply (`payload_too_large` on total bound
  breach). `publication_event_log_rows_max`/`publication_event_log_bytes_max`
  are accepted `D-30` baselines: the publication event log is bounded, pruned
  and compacted, and a pruned cursor yields `resync_required`; `gnosis-sync`
  does not persist or prune the publication event log itself.
- **Fault points:** `fault.gnosis.export` (export page requests),
  `fault.gnosis.changes` (change-feed requests) and `fault.gnosis.import`
  (reserved, not invoked by P1). Failure modes are in `detailed-plan.md`.
- **Vectors owned or co-owned:** `AV-10`, `AV-11`, `AV-15` per
  `strata/canonical/registry.json`; log/error redaction also participates in
  `AV-01` as a cross-component control (`ATK-E2E-08`). Full mapping is in
  `L3/attack-surface.md`.

## 9. Dependencies, consumers and accepted rulings

- **Dependencies:** `identity-tenancy` (`IdentityPort` only). No other
  dependency and no cycle.
- **Consumers:** `backup`, `catalog`, `publication`, `service-api` (all consume
  `GnosisExportPort` per canonical `registry.json`).
- **Accepted boundary rulings:** `D-22` (pagination handles large documents; no
  per-document body cap; `gnosis_export_page_bytes_max` is `not_applicable`),
  `D-17` (30-day configurable soft-delete then hard-delete/rotation),
  `D-19` (real-time outbox stream plus batched notifications; `/changes` cursor
  discipline stays pull-based), `D-30` (event-log row/byte caps and pruned-cursor
  resync), `D-16` (import not designed; whole-store restore only until Gnosis
  import lands), `D-15`/`EX-02` (additive deferral), `EX-06`.

<!-- BEGIN GENERATED canonical-reference -->
_Generated by `strata/tools/docs-generate.mjs` from `strata/canonical/*.json`. Do not hand-edit._

- **Product:** Zodiac — AGPL-3.0-only; managed service with self-instantiated parity.
- **Phases:** P1 (in-design) — Backup + remote search + cross-wiki interlinking for Gnosis-backed wikis; P3 (deferred).
- **Phases / components (8):** `identity-tenancy` (IDT, wave 0); `gnosis-sync` (SYN, wave 1); `backup` (BKP, wave 2); `catalog` (CAT, wave 2); `publication` (PUB, wave 4); `interlink` (ILK, wave 5); `deployment-licence` (DEP, wave 5); `service-api` (API, wave 6).
- **Pending decisions:** none.
- **Canonical censuses:** 30 refusals; 28 limits (pending keys: none).
- **Global attack vectors:** AV-01–AV-18 (18); **batteries:** ATK-E2E-01–ATK-E2E-10 (10).
- **Retired tokens:** 2 (names are not reproduced here; enforced by `docs-lint.mjs`).
<!-- END GENERATED canonical-reference -->
