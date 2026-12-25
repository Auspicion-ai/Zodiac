# L2 — `catalog` detailed plan

**Component:** `catalog` (prefix `CAT`, wave 2)
**Boundary authority:** `strata/L2/catalog/interface.md`.
**Canonical facts:** `strata/canonical/*.json`; all decisions `D-01`–`D-30`
accepted (2026-12-23 rulings applied). This document references the canonical
censuses and does not duplicate them.

## 1. Purpose and state ownership

`catalog` stores derived search/query data in Postgres + pgvector, split into a
forced-RLS private tier and a `public_catalog` tier containing only externally
indexable published `public`-level rows (`D-10`, `D-23`). It owns:

- private-tier catalog tables, forced-RLS policies and private query paths;
- the `public_catalog` table, its restricted writer/reader roles and the
  publication-gated projection path;
- catalog item rows with provenance/watermark and per-item revision;
- generation/watermark/rebuild state and the catalog freshness cursor;
- durable restore quarantine directives, public closure and reconciliation
  (`D-08`, `D-27`);
- deletion tombstone/closure, immediate public withdrawal, retention-window
  finalize and private hard-delete (`D-17`);
- a derived wiki-to-database routing directory populated only from
  `IdentityPort`-resolved tenant records (`D-26`).

It does not own Gnosis state, ACL authority, key material, publication state,
encryption lift, backup artifacts or external routes. Every catalog row is
rebuildable from a full export snapshot; catalog is never authority (`D-05`).
Private wikis are not externally indexed and client-encrypted wikis are not
indexed at all (`D-23`, `D-25`).

## 2. Store topology and security boundary

- **One database per tenant (`D-12`, `D-21`).** Private-tier state and the
  tenant's `public_catalog` live in the tenant database.
  `IdentityPort.getTenantRecord` provides the opaque `databaseId` locator;
  catalog derives it only after binding `ResolvedAuthority` to the requested
  wiki/tenant. Caller-supplied locators, host paths and DSNs are rejected as
  malformed input and never logged.
- **Catalog control-plane directory.** A small derived directory maps `wikiId`
  to the opaque `databaseId` recorded from authorized `IdentityPort` writes,
  plus schema version and lifecycle state. It is routing metadata only, never
  authority; no host path/DSN/credential/ACL/publication flag/key material.
  Cross-instance/cross-tenant public gate/routing ownership follows accepted
  `D-26`; catalog keeps its directory internal and never enumerates tenants.
- **Database roles.** `catalog_private_rw` owns/uses private tables and has no
  `BYPASSRLS`; every private table is `ENABLE` + `FORCE ROW LEVEL SECURITY`.
  `catalog_public_writer` may only write `public_catalog` projection/closure
  rows; `catalog_public_reader` may only select `public_catalog` and the
  minimal `public_catalog_closure` table; no private-table privilege.
  `catalog_directory_rw` is a catalog-control-plane internal role with no grant
  to tenant private tables and no tenant/public direct grant on the directory;
  public queries reach it only through the catalog service lookup.
- **Transaction-scoped tenant context.** Each request opens a transaction,
  sets tenant context from `ResolvedAuthority.tenantId` transaction-locally and
  clears it on commit/rollback. RLS binds `tenant_id` to that context and
  `wiki_id` to the resolved wiki where applicable. Absent/empty context matches
  no rows.
- **No point-in-time reads.** Catalog stores one active generation per wiki
  and returns its watermark; never accepts `asOfRevision` and never promises
  point-in-time consistency.
- **Encryption boundary (`D-25`).** For `client_no_escrow` and
  `client_escrow_wrapped`, Zodiac does not index them privately or externally,
  stores/computes no vectors for them, and refuses indexing/query/public
  projection with `encryption_lift_required`; backup is unaffected. Catalog
  never decrypts client-encrypted content and never claims plaintext indexing.
  Identity owns `liftWikiEncryption`; after lift to `public`, normal
  public-level rules apply. `KeyCustodyPort` is metadata-only; public level
  never requires a key (never calls `releaseEscrowKey`, never unwraps).
- **External/public boundary (`D-23`, `D-26`).** `public_catalog` contains only
  externally indexable published `public`-level rows. Private wikis contribute
  nothing to external queries or aggregates; no count floor exists
  (`catalog_count_floor` is `not_applicable`). Public queries rely on
  publication-owned authority-free gates/tombstone through the injected
  `PublicCatalogGateProbe` and local durable closure/tombstone checks inside the
  public read transaction. Cross-wiki fan-out/routing is owned per accepted
  `D-26`; catalog never enumerates tenants.
- **Large export payloads (`D-22`).** `gnosis_export_page_bytes_max` is
  `not_applicable`: pagination handles arbitrarily large documents, no
  per-document/page byte cap is imposed on export-derived payloads. Inbound
  request-envelope/query fields remain bounded by `json_request_body_bytes_max`;
  upstream staging bounds (`gnosis_export_staged_bytes_max`,
  `gnosis_export_pages_max`) stay enforced by `GnosisExportPort`.

## 3. State model

### 3.1 Private-tier tables (forced RLS)

All tables carry `tenant_id` and `wiki_id`; every table has forced RLS with a
policy requiring transaction tenant context to equal `tenant_id` (and the
resolved wiki where applicable). No table is readable by
`catalog_public_reader`.

| Table | Purpose | Key fields (design level) |
| --- | --- | --- |
| `catalog_generations` | Generation lifecycle per wiki | `tenant_id`, `wiki_id`, `generation`, `watermark`, `format`, `format_version`, `state` (`staging`/`active`/`retired`), `source` (`snapshot`/`rebuild`/`change_sync`), `created_at`, `activated_at` |
| `catalog_items_private` | Derived known-kind items | `tenant_id`, `wiki_id`, `generation`, `kind` (`document`/`fact`), `item_id`, `revision`, `watermark`, `payload` (JSON object as supplied), `created_at`, `updated_at` |
| `catalog_embeddings_private` | Derived vectors, nullable | `tenant_id`, `wiki_id`, `generation`, `kind`, `item_id`, `embedding` (pgvector `vector`, nullable), `created_at` |
| `catalog_watermark_state` | Active watermark and freshness cursor | `tenant_id`, `wiki_id`, `active_generation`, `last_watermark`, `format`, `format_version`, `feed_cursor` (opaque `FeedCursor`, nullable), `updated_at` |
| `catalog_public_projection_state` | Public projection provenance | `tenant_id`, `wiki_id`, `watermark`, `projected` (boolean), `projected_at`, `updated_at` |
| `catalog_quarantine_state` | Restore quarantine | `tenant_id`, `wiki_id`, `state` (`active`/`quarantined`), `directive_id` (nullable), `restore_id`, `since`, `source_watermark`, `restore_ref` (opaque, redacted), `released_at` |
| `catalog_deletion_state` | Deletion lifecycle/retention | `tenant_id`, `wiki_id`, `deletion_requested_at`, `withdrawn_at`, `earliest_finalize_at`, `tombstone_active`, `private_rows_purged_at` |
| `catalog_closure_state` | In-transaction fail-closed closure | `tenant_id`, `wiki_id`, `closed` (boolean), `reason` (`deleting`/`tombstoned`/`quarantined`), `reference` (opaque), `updated_at` |

Indexes: `catalog_items_private` by `(tenant_id, wiki_id, generation, kind,
item_id)`, text search index over already-indexed structured fields, pgvector
index over `catalog_embeddings_private` (nullable; no vectors computed by
catalog). Item payloads are never compiled; no document-to-text compilation
exists. No rows are created for client-encrypted wikis (`D-25`).
`catalog_closure_state` is the local fail-closed check point for durable
quarantine directives and deletion tombstones.

### 3.2 Public-tier table (`public_catalog`)

Separate table/schema and role boundary with only externally indexable
published `public`-level listable fields: `wiki_id`, `generation`, `watermark`,
`kind`, `item_id`, `revision`, `payload`, `embedding` (nullable pgvector
`vector`), `projected_at`. There is no private/public flag column: presence is
listability. Rows are inserted only by `projectPublicCatalog` after
`published` decision, ACL-present check, public-level eligibility and
open-closure/tombstone checks; quarantine/deletion remove them in the same
transaction. `public_catalog_closure` `(wiki_id, closed, reason, updated_at)`
is readable by `catalog_public_reader` and is checked first in every public
read transaction; when closed or missing/ambiguous it fails closed
`not_published`. Public aggregates count only `public_catalog` rows; no private
contribution and no count floor.

### 3.3 Catalog control-plane directory

`catalog_directory` holds `(wiki_id primary key, tenant_id, database_id opaque
locator, schema_version, state ('active'|'tombstoned'|'forgotten'),
tombstoned_at, updated_at)`. It is catalog-owned control-plane routing state,
not tenant authority. Only internal `catalog_directory_rw`/catalog service
lookup reads or writes; no tenant/public role has direct access. It contains
no host path/DSN/credential/ACL/publication/key material.

Lifecycle: `remember`/refresh from `IdentityPort.getTenantRecord` on every
authorized index/rebuild/sync/projection/quarantine/delete operation; replace
locator on tenant DB reprovision; `tombstone` on `markWikiDeleting` and
`deleteWikiCatalog`; `forget` on tenant DB drop or retention completion (a
tombstoned entry is retained until drop/retention completion). Public read
verifies directory row `active`, schema version matches, and local public
closure open inside the public read transaction. Missing, drifted, stale,
tombstoned or forgotten entries fail closed `not_published` (identical uniform
refusal; no locator/host disclosure; no private-table open). RLS posture:
cross-tenant routing directory has no per-tenant RLS context (public reads have
no private authority); deny-by-default role grants restrict access to internal
catalog directory role/service lookup only. Public gate/tombstone and
cross-wiki fan-out follow accepted `D-26`.

### 3.4 Configuration

```ts
export interface CatalogConfig {
  readonly retentionWindowDays: number; // canonical retention_window_days default 30, configurable
}
```

`retentionWindowDays` defaults to canonical `retention_window_days` (30 days,
`D-17`) and is configurable/documented; invalid/non-positive/non-integer config
returns canonical `validation_error` (`field: 'config.retention_window_days'`,
never `internal_error`). There is no count-floor config/evaluator (`D-23`), no
encryption eligibility policy (`D-25` fixed), and no restore-policy
seam (`D-27` fixed system/operator authority).

## 4. Operation design

### 4.1 `indexCatalogItems`

1. Validate `OperationContext` (`correlation_id_bytes_max`),
   `request_timeout_seconds`, structural shape (known keys only; missing/extra/
   wrong-type/out-of-bounds -> `validation_error`), and serialized inbound
   request-envelope/control fields against `json_request_body_bytes_max`
   (`payload_too_large` before mutation). Export-derived item `payload`/
   `embedding` bytes are a separate dimension with no per-document/page cap
   (`D-22` `not_applicable`).
2. Bind `authority.wikiId === input.wikiId`, derive tenantId from authority,
   authorize `wiki.write`; missing ACL reads private (`wiki_not_found`/
   `forbidden`), never public.
3. **Encryption gate (`D-25`):** if `authority.encryptionLevel` is
   `client_no_escrow` or `client_escrow_wrapped`, refuse
   `encryption_lift_required` (`field: 'encryptionLevel'`) with no staging,
   no rows and no vectors. This precedes key/export work.
4. For `public` level, check `KeyCustodyPort.getKeyRecord` metadata only if
   needed; public never requires a key; propagate `key_unavailable`; never
   unwrap.
5. Load catalog state: durable quarantine/closure must be open (else
   `quarantined`, no mutation); deletion-tombstoned/withdrawn wiki is
   `wiki_not_found` with no mutation.
6. Validate format/watermark/mode: format `provident-graph/1`,
   formatVersion `1`; snapshot replaces active generation atomically only at a
   monotonically non-decreasing watermark (lower/regressing is `validation_error`
   `field:'watermark'`, no mutation; equal is idempotent); delta requires stored
   active watermark equal to input watermark else `validation_error` `field:
   'watermark'` with no partial append.
7. Validate items: string `kind`, non-empty string `itemId`, string `revision`,
   JSON-object `payload`; optional `embedding` non-empty finite-number array.
   Unknown valid string kinds ignored/counted (`ignoredUnknown`). Malformed
   item refuses whole call (`validation_error` field/subject) leaving active
   generation unchanged.
8. Stage new generation in one transaction; on fault rollback/drop staging
   (`fault.catalog.write` -> `upstream_unavailable`). Update active
   state/watermark and remember directory locator only on success. Never write
   `public_catalog`.

### 4.2 `rebuildCatalog`

1. Validate/authorize as §4.1 steps 1–5 (`wiki.write`, encryption gate,
   key metadata, quarantine/closure/deletion checks).
2. Call `GnosisExportPort.pullExportSnapshot` posture `direct` with authority
   and `wikiId`; no caller cursor; no point-in-time assumption; propagate
   refusals/upstream_unavailable with no mutation.
3. Enforce monotonic watermark vs stored active (lower/regressing snapshot ->
   `validation_error` `field:'watermark'`, no mutation; equal idempotent; higher
   accepted). Map provenance (`wikiId`, `watermark`, `format`, `formatVersion`,
   per-item revisions) and known `document`/`fact` items to staging; payload as
   supplied (for public level only); no compilation, no embedding computation.
   Large item payloads are accepted without an invented cap (`D-22`).
4. Atomic swap generation/watermark, retire old, clear stored change-feed
   cursor, remember/refresh directory locator; fault -> `upstream_unavailable`
   with active state/directory/cursor unchanged. Never releases quarantine,
   never writes public.

### 4.3 `syncCatalogChanges`

1. Validate/authorize as above (`wiki.write`), encryption gate
   (`encryption_lift_required` for client-encrypted), quarantine/closure/
   deletion checks.
2. Validate supplied `since` against stored `feed_cursor`: stored exists ->
   supplied must equal it; none stored -> `since` must be omitted; else
   `cursor_invalid` `field:'since'` no fetch/mutation.
3. Call `pullChangeBatch`; propagate refusals unchanged. `resync_required` ->
   return `resync_required`, no row/cursor mutation; caller invokes
   `rebuildCatalog`.
4. No events: record next cursor only, return `changed:false`, no item mutation.
5. Events present: `pullExportSnapshot` direct, enforce monotonic watermark,
   stage/atomically replace generation like rebuild, remember directory; record
   next cursor only after success. Event payloads opaque, never interpreted as
   items. Failure leaves rows/directory/cursor unchanged.

### 4.4 `projectPublicCatalog`

1. Validate/authorize `wiki.publish` and `wikiId===authority.wikiId`; missing
   ACL -> `not_published` when authorize allows but `getAclRow` null; Identity
   refusal propagates (`wiki_not_found`/`forbidden`); no public mutation.
2. `decision:'private'` -> `not_published`, no mutation, existing public rows
   untouched. `decision:'published'` -> continue.
3. **Encryption gate (`D-25`):** client-encrypted wikis refuse
   `encryption_lift_required` (`field:'encryptionLevel'`) with no mutation and
   no public rows; publication is refused until identity lifts encryption to
   `public`.
4. Quarantine/closure must be open and deletion tombstone absent (else
   `quarantined`/`not_published`/`wiki_not_found`, no mutation).
5. Require active derived generation; if none, perform rebuild pull/staging
   first. Auto-rebuild+projection are one atomic unit: stage generation, write
   all eligible public rows, then activate generation/watermark/projection
   state; any fault rolls back/discards staging leaving no active generation/
   watermark/public rows (fresh wiki) or prior state intact (existing wiki),
   refusal `upstream_unavailable`.
6. In one transaction: delete prior `public_catalog` rows for wiki, insert only
   eligible known-kind rows (public-level content/payload/embedding as supplied;
   only public-level rows), update projection state and public closure open,
   preserve watermark, remember directory. Fault rollback preserves prior
   public state; later private index/rebuild/sync never auto-update
   `public_catalog`; owning caller re-invokes projection.

### 4.5 `queryCatalogPrivate`

1. Validate `OperationContext`/timeout/shape/limit/cursor/query spec and
   inbound query envelope bound (`payload_too_large`); authorize `wiki.read`;
   missing ACL -> `wiki_not_found`.
2. **Encryption gate (`D-25`):** client-encrypted wiki ->
   `encryption_lift_required` with no rows/query/no decryption.
3. Durable quarantine/closure -> `quarantined`; deletion tombstone/withdrawn ->
   `wiki_not_found`.
4. Key metadata check where applicable (`key_unavailable`; public level skips
   key requirement).
5. Bind cursor to `(wikiId, tier:'private', query fingerprint)`; invalid ->
   `cursor_invalid`; limit integer `1..api_page_size_max`, default
   `api_page_size_default`; unknown spec key/asOfRevision invalid; query
   embedding finite/non-empty; text string non-empty.
6. Execute forced-RLS transaction with tenant context from authority; query
   only active generation private items/embeddings; text matches indexed
   structured fields; ordinary within-wiki stored-vector search allowed
   (bounded; no embedding comparison). `total` is plain number of authorized
   matches in that tier (no floor); items never carry `embedding`. Query fault
   -> `upstream_unavailable` no mutation.

### 4.6 `queryCatalogPublic`

1. Validate `OperationContext`/timeout/shape/limit/cursor/query/
   `includeVectors`; unknown/missing-key invalid -> canonical refusal; no
   private `ResolvedAuthority` required.
2. **Publication authority-free gate (`D-26`):** consult injected
   `PublicCatalogGateProbe`:
   - `getTombstone`: tombstoned -> `not_published` (uniform refusal);
   - `checkAvailability`: `not_published` for unknown/private/awaiting-confirmation/
     deleting/deleted (identical); `encryption_lift_required` for
     client-encrypted published-record attempt; both propagate unchanged;
   - `includeVectors:true`: additionally `checkGate(path:'vector_egress')`;
     refusal propagates (`not_published`/`encryption_lift_required`).
3. Local defense-in-depth: check directory active/schema match and local
   `public_catalog_closure`/tombstone inside read transaction; missing/
   drifted/stale/tombstoned/forgotten/closed -> `not_published` uniform refusal
   (no private open; no locator disclosure). Never open private tables or
   enumerate tenants.
4. Execute query over `public_catalog` only; total plain integer count over
   public rows only (no private contribution, no floor/suppression); cursor
   bound `(wikiId, tier:'public', query fingerprint)`. `includeVectors:true`
   may return embedding only from public_catalog; omitted/false omits it.
   For published, open, gate-allowed wiki with zero matches return deep-equal
   `{ wikiId, tier:'public', items: [], total: 0 }` with `watermark`/
   `nextCursor` omitted. Non-empty may include watermark/nextCursor.
5. Verify gate/tombstone again after selection; post-check refusal discards
   page and propagates refusal (`not_published`/`encryption_lift_required`); no
   mutation.

### 4.7 `quarantineWikiCatalog`, `applyRestoreQuarantineDirective`, `reconcileWikiQuarantine`

- **Quarantine (`quarantineWikiCatalog`):** validate/authorize `wiki.write`
  (missing ACL -> `wiki_not_found`); in one tenant transaction set quarantine
  `quarantined`, record `directive_id`/`since`/`source_watermark`/opaque
  `restore_ref`, set `catalog_closure_state` closed reason `quarantined`, mirror
  `public_catalog_closure`, delete all public rows, update projection false;
  idempotent; applies to client-encrypted backup-only wikis without indexing
  content. Enforcement authority-independent in both tiers; `getCatalogState`
  and deletion remain available.
- **System/operator restore directive (`applyRestoreQuarantineDirective`,
  `D-27`):** validate `RestoreAuthorization` from
  `IdentityPort.authorizeSystemRestore`: `authorityKind:'system_operator'`,
  `state:'active'`, unexpired at deterministic clock, non-empty unique
  `affectedWikiIds`; directive `restoreId` matches and every
  `directive.affectedWikiIds` is covered exactly; otherwise refuse `forbidden`
  (`subject:'restore.authority'`) with no mutation. Authorized directive
  persists durable quarantine directive/closure for every affected wiki before
  restored data becomes visible, removes public rows and closes public gates;
  enforcement is authority-independent until reconcile. No cross-tenant
  database transaction atomicity is claimed: per-wiki durable fail-closed
  closure; if a per-wiki write fails, return `upstream_unavailable`, keep
  already-closed wikis closed and idempotent retry for remaining. No caller
  discipline reliance.
- **Reconcile (`reconcileWikiQuarantine`):** validate/authorize `wiki.write`;
  not quarantined -> `validation_error` `field:'quarantine'` no mutation.
  Identity authorization refusal propagates (missing ACL -> `wiki_not_found`);
  authorized but `getAclRow` null -> `quarantined` no release. For public-level:
  pull fresh export snapshot (`upstream_unavailable` leaves quarantine/rows
  unchanged), stage/atomically replace private generation, release quarantine
  to active, open closure, update directory; no public projection. For
  client-encrypted backup-only: verify ACL and release quarantine/closure
  without importing/indexing rows.

### 4.8 `markWikiDeleting`, `deleteWikiCatalog`, `finalizeWikiCatalogDeletion`

- **Deletion request (`markWikiDeleting`):** validate/authorize `wiki.delete`;
  in one tenant transaction set `catalog_deletion_state` tombstone active,
  `deletion_requested_at=now`, `earliest_finalize_at=now + retentionWindowDays`,
  mirror `catalog_closure_state`/`public_catalog_closure` closed reason
  `deleting`/`tombstoned`, delete all public rows, hide private rows, tombstone
  directory; idempotent. Returns `publicRowsWithdrawn:true`,
  `tombstoneActive:true`, `privateRowsPurged:false`, `earliestFinalizeAt`.
  Direct public query with/without vectors cannot serve deleting wiki (gate
  tombstone + local closure checked in transaction).
- **Deletion sweep (`deleteWikiCatalog`):** validate/authorize `wiki.delete`;
  ensure tombstone/closure exists (create request as above if not), remove all
  public rows immediately, hide private rows; retain private rows hidden during
  retention window; keep directory tombstoned; return `publicRowsWithdrawn:
  true`, `tombstoneActive:true`, `privateRowsPurged:false`; allowed while
  quarantined. No private purge before window.
- **Retention finalize (`finalizeWikiCatalogDeletion`, `D-17`):**
  validate/authorize `wiki.delete`; require existing deletion record (else
  `validation_error` `field:'state'` no mutation); if clock is before
  `earliest_finalize_at` refuse canonical `forbidden`
  (`subject:'deletion.retention_window'`) with no mutation; at/after window
  hard-delete private catalog rows/vectors, clear active generation/watermark
  state, preserve tombstone/closure/directory tombstone and return
  `privateRowsPurged:true`. Key/repository rotation and tenant DB drop belong to
  identity/backup; directory entry forgotten when tenant DB drop/retention
  completion is signalled.

### 4.9 `getCatalogState`

Validate/authorize `wiki.read` (missing ACL -> `wiki_not_found`; unauthorized ->
`forbidden`); returns watermark/generation/format/quarantine/projection state
without payloads, embeddings, counts or directory/host/locator data; readable
while quarantined.

## 5. Query totals and external aggregates (`D-23`)

- `CatalogQueryResult.total` is a plain integer count over the queried tier
  only. There is no count-floor config, evaluator, suppression state, floor
  value or aggregate-total wrapper (`catalog_count_floor` is `not_applicable`).
- Public query totals count only externally indexable published `public`-level
  `public_catalog` rows; private wikis contribute zero and the public tier never
  queries/counts private matches.
- Private query totals count only authorized tenant-scope rows under RLS/ACL;
  private results never feed external projections or totals. `suppress`/floor
  behavior and any related config/tests are removed.
- Empty published public success shape is `{ wikiId, tier:'public', items: [],
  total: 0 }` with `watermark`/`nextCursor` omitted. Gate/tombstone/directory
  refusals are canonical `not_published` (or `encryption_lift_required` for
  client-encrypted) and never return private rows/counts.

## 6. Failure handling

| Situation | Behaviour | Refusal | State effect |
| --- | --- | --- | --- |
| Partial index/write failure | Transaction rollback; staging dropped | `upstream_unavailable` (`fault.catalog.write`) | Active generation unchanged; no public change |
| Rebuild pull/stage/swap failure | Rollback/drop staging; never partial swap | `upstream_unavailable` (`fault.catalog.rebuild`/`fault.gnosis.export`) | Active generation/watermark/directory unchanged; quarantine unchanged |
| Change sync upstream unavailable | No cursor advance; no row change | `upstream_unavailable` | Existing cursor/rows/directory unchanged |
| Change-feed below floor | Refuse; discard incremental intent; require rebuild | `resync_required` | No row/cursor mutation |
| Query execution failure | Rollback read transaction | `upstream_unavailable` (`fault.catalog.query`) | Read-only, no mutation |
| Client-encrypted indexing/query/projection | Refuse before work (`D-25`) | `encryption_lift_required` (`field:'encryptionLevel'` or gate refusal) | No rows/vectors/public change |
| Quarantined wiki read/index/rebuild/project | Refuse before work | `quarantined` | Quarantine/rows unchanged |
| Missing ACL row | Treat private; no private read, no public projection, no quarantine release | `wiki_not_found`/`not_published`/`quarantined` per operation | No mutation |
| Key metadata unavailable/destroyed | Refuse before write/read | `key_unavailable` (`EX-01` narrow no-escrow) | No mutation |
| Malformed item/query/cursor/limit/envelope | Validate before transaction; export payload bytes uncapped (`D-22`) | `validation_error`/`cursor_invalid`/`payload_too_large` | No mutation |
| Stale/regressing snapshot or mismatched `since` | Reject before staging | `validation_error` `field:'watermark'` / `cursor_invalid` `field:'since'` | No mutation |
| Projection fault on fresh wiki | Auto-rebuild+projection atomic; staging discarded | `upstream_unavailable` | No active generation/watermark/public rows |
| Deletion request/sweep | Tombstone/closure + public rows withdrawn immediately; private retained hidden during window | Success / `upstream_unavailable` on fault | Public withdrawn; tombstone active; privateRowsPurged false |
| Finalize before retention window | Refuse no mutation (`D-17`) | `forbidden` `subject:'deletion.retention_window'` | No mutation |
| Finalize at/after window | Hard-delete private rows/vectors; preserve tombstone/closure | Success | `privateRowsPurged:true` |
| Unauthorized/invalid restore authorization | Refuse before directive persistence (`D-27`) | `forbidden` `subject:'restore.authority'` | No restore record/directive/closure/quarantine/cross-tenant mutation |
| Partial restore directive closure failure | Already-closed wikis stay closed; retry remaining idempotently | `upstream_unavailable` | Fail-closed partial, no atomicity claim |
| Unexpected internal error | Redacted error response + structured host log | `internal_error` | Rollback/no mutation; no stack trace to client |

All refusals leave persistent state unchanged (except explicit successful
deletion public withdrawal or finalize purge). Refusal paths never throw or
return raw exceptions.

## 7. Bounds and limits

Canonical keys from `strata/canonical/limits.json`:

- `api_page_size_default` and `api_page_size_max` bound query pagination;
  `limit` outside `1..max` is `validation_error`.
- `json_request_body_bytes_max` bounds inbound request-envelope/query fields
  (`payload_too_large`); export-derived item payload/embedding bytes are
  separate and uncapped (`D-22`).
- `correlation_id_bytes_max` bounds operation ids; `log_detail_bytes_max`
  bounds redacted log detail; `request_timeout_seconds` is operation deadline;
  `rate_limit_requests_per_minute` is shared envelope bound (`rate_limited`).
- `retention_window_days` defaults to 30 (configurable) per accepted `D-17`;
  pre-window finalize refuses `forbidden
  subject:'deletion.retention_window'`.
- `gnosis_export_staged_bytes_max`, `gnosis_export_pages_max`,
  `gnosis_change_batch_events_max`, `gnosis_change_batch_bytes_max` are
  upstream bounds enforced by `GnosisExportPort`, not re-implemented here.
- `gnosis_export_page_bytes_max` and `catalog_count_floor` are `not_applicable`
  (`D-22`, `D-23`). `change_event_max_delay_seconds`,
  `notification_batch_delay_seconds`, `publication_event_log_rows_max`,
  `publication_event_log_bytes_max` belong to publication (`D-19`, `D-30`);
  `interlink_delivery_retry_max` belongs to interlink. Catalog implements none
  of those.

No other numeric bounds (query text length, embedding dimension, item byte
cap) are invented; malformed shapes refuse before mutation.

## 8. Fault points

| Fault point | Injection scope | Expected failure mode |
| --- | --- | --- |
| `fault.catalog.write` | Private-tier staging/generation write, auto-rebuild/projection public write, quarantine/closure/delete write | `upstream_unavailable`; transaction rollback; staging discarded; active/public state unchanged or prior state intact (fresh-wiki projection leaves no active generation/public rows; public withdrawal only on successful mark/delete) |
| `fault.catalog.query` | Private or public query execution | `upstream_unavailable`; read-only rollback; no mutation |
| `fault.catalog.rebuild` | Rebuild/change-sync staging or swap | `upstream_unavailable`; staging discarded; active generation/watermark/quarantine/directory unchanged |
| `fault.gnosis.export` / `fault.gnosis.changes` | Propagated from `GnosisExportPort` during rebuild/refresh/sync | `upstream_unavailable` (or `resync_required` as contract); no catalog mutation |
| Identity faults | Propagated from `IdentityPort`/`KeyCustodyPort` calls | Propagate canonical Identity refusal unchanged; no catalog mutation |

## 9. Test seams

- **Postgres + pgvector fixture:** real Postgres with pgvector; real
  `catalog_directory` control table with active/tombstoned/forgotten/drifted
  states and internal `catalog_directory_rw`; tenant A/B databases; private
  tables forced RLS; `catalog_private_rw` without `BYPASSRLS`;
  `catalog_public_reader` selects only `public_catalog` and
  `public_catalog_closure`; closure/quarantine directive tables. Transactions
  set `SET LOCAL` tenant context and assert clearing.
- **Deterministic clock/id seams:** fixed timestamps (including retention
  window before/at/after `earliest_finalize_at`), fixed ids/watermarks/cursor
  positions, deterministic `IdGenerator`.
- **IdentityPort fixture:** scripted `authorizeAction` (allow/`forbidden`/
  `wiki_not_found`/`key_unavailable`/`encryption_lift_required`), `getAclRow`
  (present or null/default private), `getTenantRecord`, and
  `RestoreAuthorization` fixtures (`system_operator`, active, affected set,
  expiry). Records calls proving catalog never re-implements roles/lift.
- **PublicCatalogGateProbe fixture:** scripted authority-free publication gate/
  tombstone outcomes (`allowed`, `not_published`, `encryption_lift_required`,
  `tombstoned` true/false) and gate call order (availability/searchability/
  vector_egress/tombstone before/after); no `PublicationPort` import.
- **KeyCustodyPort fixture:** metadata-only `getKeyRecord`; asserts
  `releaseEscrowKey` count zero; `public` level control no key requirement.
- **GnosisExportPort fixture:** ready snapshots/provenance/watermarks/unknown
  kinds/change batches (`resync_required`, `cursor_invalid`,
  `upstream_unavailable`, `deferred`); never links engine.
- **Fault seam:** canonical `fault.catalog.write`/`query`/`rebuild` plus
  upstream `fault.gnosis.export`/`fault.gnosis.changes`.
- **Config fixture:** retention window default/override/invalid config;
  no count-floor/encryption/restore-policy fixtures.
- **Cursor/byte fixtures:** deterministic cursor binding; oversized inbound
  envelope `json_request_body_bytes_max+1`; oversized export-derived item
  payload (no per-doc cap, D-22); mismatched/stale cursor fixtures; retention
  boundary clock fixture.
- **Log capture/sensors:** structured log schema validator, detail/id bounds,
  redaction scanner, uncaught-throw/unhandled-rejection sensors; every
  invalid/attack refusal asserts one refusal log and no throw.

## 10. Observability

Canonical structured log fields: `level`, `subsystem` (`catalog`), `event`,
`operation`, `refusal` (for refusals), `correlationId`, `requestId`,
`subject`/`field`, redacted `detail` bounded by `log_detail_bytes_max`; ids fit
`correlation_id_bytes_max`. Events:
`catalog.index.completed`, `catalog.rebuild.completed`,
`catalog.query.completed`, `catalog.projection.completed`,
`catalog.quarantine.marked`, `catalog.quarantine.released`,
`catalog.delete.withdrawn`, `catalog.delete.finalized`, `catalog.refusal`.

Severity: `warn` for `validation_error`, `cursor_invalid`,
`payload_too_large`, `rate_limited`, `forbidden`, `wiki_not_found`,
`not_published`, `encryption_lift_required`, `key_unavailable`, `quarantined`,
`resync_required`; `error` for `upstream_unavailable`, `internal_error`. No
count-floor event/metric (no count floor). A refusal emits exactly one log
record; no refusal throws. Never log request/response bodies, item payloads,
embedding vectors, tokens/cookies/capability material/session refs, keys/escrow
material/passphrases, raw host paths/DSNs/database locators, counts/aggregates,
or stack traces.

## 11. Cross-component alignment and accepted rulings

- **Publication gate/routing (`D-26`):** `publication` owns authority-free
  public gates and tombstone; `interlink` owns `CrossInstanceTransportPort`;
  composition (`service-api`) supplies `PublicCatalogGateProbe` to catalog and
  owns cross-wiki fan-out. Catalog never imports `PublicationPort` or
  enumerates tenants; local directory/closure checks remain defense-in-depth.
- **Restore (`D-27`):** `identity-tenancy.authorizeSystemRestore` issues
  system/operator `RestoreAuthorization` covering all affected wikis; backup
  persists restore record/directive before activation; publication/catalog
  close public gates/quarantine every affected wiki before visibility;
  authority-independent quarantine until reconcile; no cross-tenant database
  transaction atomicity claim. Missing ACL reads private.
- **Retention (`D-17`):** 30-day default configurable window; publication owns
  deletion sweep/tombstone, catalog withdraws public immediately and hard-deletes
  private rows only at/after window via `finalizeWikiCatalogDeletion`; pre-window
  finalize refuses `forbidden subject:'deletion.retention_window'`; rotation and
  tenant DB drop belong to identity/backup.
- **Client-encrypted (`D-25`):** backup-only, client owns vector indexing,
  catalog refuses `encryption_lift_required`; identity owns irreversible
  `liftWikiEncryption` -> `public`, after which normal public-level rules apply.
- **Large exports (`D-22`):** `gnosis_export_page_bytes_max` `not_applicable`;
  pagination handles large documents; inbound envelope and upstream staging
  bounds stay.
- **Publication feed/D-20 (`D-19`, `D-20`):** publication owns real-time outbox
  stream and batched notifications; catalog emits none. Embedding comparison
  remains absent (`EX-05`); ordinary within-wiki stored-vector search distinct
  and bounded.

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
