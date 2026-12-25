# L2 — `publication` detailed plan

**Component:** `publication` (prefix `PUB`, wave 4)
**Contract:** `strata/L2/publication/interface.md`
**Authority:** Canonical facts are in `strata/canonical/*.json`; rulings
`D-01`–`D-30` are accepted (`strata/L1/decisions.md`, 2026-12-23 rulings applied).

## 1. Implementation shape

1. **Publication aggregate** — durable per-wiki record (state, encryption level,
   pending transition, closure/tombstone, projection/fact-sheet, deletion sweep),
   two-step transition engine, per-wiki fence, gates, public gate/tombstone,
   real-time outbox feed and notification batching.
2. **Deletion sweep orchestrator** — fenced idempotent step runner with 30-day
   soft-delete window, explicit finalize, tombstone propagation/audit state.
3. **Discovery adapter** — Solomon advertise/withdraw/read with compensation.
4. **Restore public-gate closure** — durable closure directives for all affected
   wikis of a whole-store restore.

All remote calls cross only `IdentityPort`, `KeyCustodyPort`, `CatalogPort`,
`GnosisExportPort`, `BackupRepositoryPort`. No interlink callback; interlink and
`CrossInstanceTransportPort` consult `PublicationPort` public gate/tombstone.

## 2. State model

### 2.1 Publication record and per-wiki fence

One durable `PublicationRecord` per `(tenantId, wikiId)`. Default: `private`,
`encryptionLevel` from authority, `revision: 1`, `pendingTransition: null`,
`closure: {state:'closed', tombstoned:false, publicationRevision:1}`,
`publicProjection.state:'none'`, `factSheet.state:'none'`, `deletion: null`.

Fields:

- `state`: canonical `private` | `published`. `published` only after the D-18
  brake completes; no `published` → `private` write.
- `encryptionLevel`: `public` is publishable; `client_no_escrow`/
  `client_escrow_wrapped` are backup-only and publish-ineligible
  (`encryption_lift_required`) until the identity-owned lift to `public`.
  Updated from `ResolvedAuthority` on authority-scoped operations; public
  lookups use the persisted record.
- `pendingTransition`: `null` or
  `{transitionId, phase:'awaiting_confirmation'|'cancellation_window',
  requestedAt, requestedByAccountId, confirmedAt?, publishAfter?}`.
  `publishAfter = confirmedAt + publication_confirm_delay_seconds` (default
  86400, configurable/documented). Pending transition never sets `published`, never
  projects public rows, and gates refuse `not_published`.
- `revision`: monotonic fencing counter incremented on accepted mutations.
- `publishedAt`/`publishedByAccountId`: set once on `step:'complete'`.
- `closure`: durable public closure/tombstone (`state`, `tombstoned`, `reason:
  'deletion'|'restore_quarantine'`, `publicationRevision`, `closedAt?`,
  `tombstoneId?`). Publish opens; deletion request closes+tombstones; restore
  closure closes with reason `restore_quarantine`.
- `publicProjection`/`factSheet`: derived operational state; `projected`/`ready`
  only after successful `projectPublicCatalog` and post-call check.
- `deletion`: `null` or `DeletionSweepStatus` (deletion fence).

**Per-wiki fence** (`withWikiFence`) serializes transition steps, projection,
reprojection, advertise, withdraw, deletion request, sweep/finalize and restore
gate close/release for one wiki. Conditional `revision`/step-attempt updates back
it up; bounded by `request_timeout_seconds`.

**Deletion gate single source:** `derivePublicationDeletionGate(status)` maps
`wikiId`/`tenantId` from status; well-formed status (`gateClosed` &&
`sweepInitialized` && steps non-empty) -> `publicationState:'deletion_pending'`,
`sweepId = status.sweepId`, `source:'publication_deletion_sweep'`; malformed/
partial -> fail-closed `publicationState:'private'` with observed booleans.
Deployment-licence/service-api consume this helper only.

### 2.2 Two-step publication brake (D-18)

`transitionPublication` (`wiki.publish`):

| Input | Behaviour |
| --- | --- |
| `to:'private'` on `published` | `publication_irreversible` (409), no mutation |
| `to:'private'` on `private` | `validation_error` (`field:'to'`), no mutation |
| `to:'published', step:'request'` | public level only else `encryption_lift_required`; catalog precheck (`quarantined`/`upstream_unavailable` propagated); creates `pendingTransition` phase `awaiting_confirmation`; state stays `private` |
| `step:'confirm'` | requires matching `transitionId` in `awaiting_confirmation`; sets `cancellation_window`, `confirmedAt`, `publishAfter = confirmedAt + publication_confirm_delay_seconds` |
| `step:'cancel'` | before `publishAfter`: cancels, `pendingTransition:null`, state `private`; at/after `publishAfter`: `publication_irreversible` `subject:'publication.confirm_delay'` |
| `step:'complete'` | requires `cancellation_window` and `now >= publishAfter`; before -> `validation_error` `field:'publishAfter'`; commits `state:'published'`, closure open, clears pending transition, coordinates projection (catalog failure leaves `pending`, returns record `ok`); idempotent if already published |

Client-encrypted level at request/confirm/complete -> `encryption_lift_required`
with no mutation. Concurrent requests/delete serialize on per-wiki fence.
Deleting/deleted -> `validation_error` `field:'state'`. Discovery advertise is
not auto-triggered.

### 2.3 Public projection, external indexing and citation

- Publish complete pre-checks `CatalogPort.getCatalogState`; commits publication
  then calls `CatalogPort.projectPublicCatalog(decision:'published')` under the
  per-wiki fence. Success updates projection/factSheet and revision; failure
  leaves `publicProjection.state:'pending'`, emits `publication.projection_deferred`
  error log and returns record `ok` (no post-mutation refusal). Public rows are
  absent until success.
- `reprojectPublishedWiki` (`wiki.publish`): published public-level non-deleting
  only; fenced `projectPublicCatalog`; post-call rechecks revision/deletion; on
  deletion race calls compensating `deleteWikiCatalog` and returns `not_published`
  without saving projected state. Catalog refusals propagate unchanged.
- D-23: private wikis are not externally indexed; `public_catalog` contains only
  externally indexable published `public`-level rows; external aggregates contain
  no private contribution; no count-floor suppression exists
  (`catalog_count_floor` is `not_applicable`). Publication surfaces carry no
  aggregate counts.
- Citation/fact sheet: `gateCitation`/`getPublicFactSheet` return
  `factSheetState`/`state` and `citable` true only when ready; published pending
  fact sheet -> `citable:false` (consumers require true before citation);
  private/unknown/deleting/deleted -> identical `not_published`; client-encrypted
  -> `encryption_lift_required`.
- Durable closure: `checkPublicAvailability` (public) returns ok only for
  published + open closure + non-deleting; `checkPublicPublicationGate` serves
  authority-free `searchability`/`reference`/`citation`/`vector_egress`;
  `citation` requires citable, `vector_egress` never consults citation/fact-sheet
  (no substitution); client-encrypted -> `encryption_lift_required`.

### 2.4 Real-time outbox stream, cursor validation, baseline reset, D-30 bounds

State per wiki: `headCursor`, `sequence`, bounded `eventLog` rows keyed by
`FeedCursor` with `enqueuedAt`/`releasedAt`, `cursorBindings`, notification
batch records.

- **Outbox (D-19):** change events are written to a transactional outbox in the
  same transaction as the event sequence. `change_event_max_delay_seconds = 0`:
  events are released immediately and `releasedAt` is present on every
  `PublishedChangeEvent`. Pull delivery streams the outbox immediately; no push
  channel into NAT'd instances (`D-13`). Notifications are batched separately
  with `notification_batch_delay_seconds = 300` default (configurable):
  batch `deliverAfter = createdAt + notification_batch_delay_seconds`;
  `pullNotificationBatches` returns batches whose delay elapsed; notification
  batching never delays `pullPublishedChanges` or event `releasedAt`.
- **Cursor validation before ingestion:** `pullPublishedChanges` validates caller
  `since` against durable bindings/floor before any upstream pull, outbox read
  or commit: malformed/foreign/unbound -> `cursor_invalid`; bound cursor evicted
  by pruning/compaction below event-log floor -> `resync_required`; no mutation.
- **Ingestion:** `pullChangeBatch` with `headCursor` (or omitted if null);
  upstream `cursor_invalid`/`resync_required`/`upstream_unavailable` propagated
  with no mutation. Success appends atomically, dedupes by cursor, updates
  `headCursor`/`sequence`; `fault.publication.event_emit` rolls back and returns
  `internal_error`.
- **D-30 bounds:** before append, enforce `publication_event_log_rows_max`
  (10000) and `publication_event_log_bytes_max` (67108864), baseline/configurable.
  On breach, compact/prune oldest rows and their cursor bindings until within
  both caps; evicted cursors yield `resync_required`. No unbounded store.
- **Serve:** released events strictly after `since` up to `limit`
  (`api_page_size_default`/`max`); `nextCursor` last returned else `since` else
  `headCursor` else null; `hasMore` accurate; reading is side-effect free.
- **Baseline reset:** `resyncPublishedFeed` calls `pullChangeBatch` with
  `since` omitted (never stale `headCursor`), and on success atomically replaces
  `headCursor`, bindings and bounded log; refusal leaves stale state unchanged.
  Caller resyncs public state from full export first.

### 2.5 Deletion, retention window (D-17), tombstone propagation (D-29)

`requestWikiDeletion` (`wiki.delete`, per-wiki fence, idempotent) atomically:
- sets `closure = {state:'closed', tombstoned:true, reason:'deletion',
  tombstoneId, closedAt, publicationRevision: revision+1}`, `revision++`;
- allocates `sweepId`, computes `retentionWindowDays = retention_window_days`
  (30 default, configurable), `earliestFinalizeAt = requestedAt + days`,
  `gateClosed:true`, `sweepInitialized:true`;
- initialises steps in order: `discovery_withdrawal`,
  `interlink_resolution_fence`, `catalog_delete`, `backup_generations`,
  `tenant_deletion_request`, `tenant_deletion_finalize`;
- published/advertised wiki -> discovery record `withdraw_pending`, discovery
  step pending; private-never-published -> discovery step done local no-op with
  zero Solomon calls;
- `interlink_resolution_fence` pending `blockedBy:'tombstone_propagation'`;
  `backup_generations` and `tenant_deletion_finalize` pending
  `blockedBy:'retention_window'`;
- `publicProjection`/`factSheet` withdrawn.

`runDeletionSweep` (`wiki.delete`, fresh authority, per-wiki fence, conditional
revision/attempt fencing) executes pending/failed steps:
1. `discovery_withdrawal`: published/advertised calls Solomon withdraw bounded by
   `request_timeout_seconds`; failure records `upstream_unavailable`, keeps
   `withdraw_pending`; success `withdrawn`, `discoveryWithdrawn:true`; private
   never published local done zero calls.
2. `interlink_resolution_fence`: completes only when tombstone propagation is
   recorded (`propagated` or `recorded_lazy`); durable tombstone is consulted by
   interlink on every resolve/list/pull; publication has no interlink callback.
3. `catalog_delete`: `CatalogPort.deleteWikiCatalog`; mirrors
   `catalogPublicRowsWithdrawn`/`privateRowsPurged`; refusal propagates as step
   failure.
4. `backup_generations`: only when `now >= earliestFinalizeAt`; calls
   `BackupRepositoryPort.pruneSnapshots(mode:'deleted_wiki_generations')`; only
   successful purge marks done; before window stays pending
   `blockedBy:'retention_window'` with zero prune calls and generations remain.
5. `tenant_deletion_request`: `IdentityPort.requestTenantDeletion` immediate.
6. `tenant_deletion_finalize`: only when `now >= earliestFinalizeAt`; reads
   `KeyCustodyPort.getKeyRecord` metadata only then calls
   `IdentityPort.finalizeTenantDeletion` (identity owns hard-delete/key/repo
   rotation); before window pending zero calls.

`finalizeWikiDeletion` (`wiki.delete`, fresh authority):
- before `earliestFinalizeAt`: refuses `forbidden`
  `subject:'deletion.retention_window'` with no mutation;
- at/after window: executes `backup_generations` and `tenant_deletion_finalize`
  (and any other pending non-fence steps), returns updated status.

`recordTombstonePropagation` (`wiki.delete`, deletion record): sets
`tombstonePropagation` to `'propagated'` or `'recorded_lazy'` (lazy requires
validated `auditRef`), marks `interlink_resolution_fence` done, updates
`completionBlockedBy`; returns status. Sweep `state:'complete'` only when all
steps done (gate closed, local fence, tombstone propagated/audited, retention
window elapsed/hard-delete steps done). `completionBlockedBy` truthfully lists
`'retention_window'`, `'tombstone_propagation'`, `'step_pending'`, `'step_failed'`.
`getDeletionSweepStatus` returns status; `derivePublicationDeletionGate` maps as
above.

### 2.6 Discovery advertisement (D-14)

`advertiseWiki` (`wiki.publish`, per-wiki fence, explicit `advertiseVectors`):
client-encrypted -> `encryption_lift_required`; private/pending/deleting/deleted
-> `not_published`; published public-level consults discoverability gate and for
vectors vector-egress gate; idempotent same flags/revision; calls Solomon bounded
by `request_timeout_seconds`; post-call revalidates state/deletion/revision and
conditionally saves `expectedPublicationRevision`/no-deletion; conflict
compensates Solomon withdraw, saves no advertisement, returns `not_published`
(deletion) or `internal_error` (unexpected revision); adapter failure
`upstream_unavailable` no mutation.
`withdrawWiki` (`wiki.delete`, deletion record required): live published non-
deleting -> `validation_error` `field:'state'`; private-never-published no-op
zero Solomon calls; failure `upstream_unavailable` keeps `withdraw_pending`;
success `withdrawn`. `getDiscoveryRecord` returns default `not_advertised`.

### 2.7 Restore public-gate closure (D-27)

`closePublicGatesForRestore` takes identity's `RestoreAuthorization` (imported
from identity; produced only by `IdentityPort.authorizeSystemRestore`) for the
matching `restoreId` and exact `affectedWikiIds`. Validation before any write:
shape/required keys (`validation_error` field `restoreAuthorization`);
`authorityKind:'system_operator'`, `state:'active'`, matching `restoreId`,
`now <= expiresAt`, and non-empty unique `affectedWikiIds` exactly equal to
`restoreAuthorization.affectedWikiIds`; any mismatch/expired/wrong-kind/
incomplete coverage refuses `forbidden` `subject:'restore.authority'` with no
mutation. No per-wiki `ResolvedAuthority` or caller boolean is accepted. On
valid authorization it allocates a `directiveId`, and for each affected wiki
under its per-wiki fence persists a
durable closure (`reason:'restore_quarantine'`, `state:'closed'`,
`tombstoned:false`, `closedAt`) and records closed/pending ids in one durable
`RestoreGateClosureDirective`. No cross-tenant transaction atomicity claimed: if
one wiki write fails, previously closed closures stay closed (fail-closed),
directive returns `ok` with `complete:false`, `closedWikiIds`, `pendingWikiIds`;
retry is idempotent by `restoreId`/wiki and completes remaining. Publication
does not claim backup/catalog transaction atomicity; service-api coordinates
backup restore record/quarantine directive and
`CatalogPort.applyRestoreQuarantineDirective`; restored data must not become
visible before all public gates closed and catalog quarantine directive applied.
`releaseRestorePublicGate` (`wiki.write`): checks
`CatalogPort.getCatalogState`; active quarantine -> `quarantined` propagated, no
mutation; reconciled -> closure opened only if `state==='published'` and no
deletion, else remains closed; returns result.

## 3. Operations and validation order

Shared order:
1. Context bounds (`correlation_id_bytes_max` -> `validation_error` field
   `correlationId`/`requestId`; body `json_request_body_bytes_max` ->
   `payload_too_large` field `body`).
2. Closed-shape/type/enum/field bounds -> `validation_error` exact field.
3. Rate limit baseline `rate_limit_requests_per_minute` (never disabled) ->
   `rate_limited`.
4. Authority (authority-scoped): wiki binding, `authorizeAction` action
   (`wiki.read`/`wiki.publish`/`wiki.delete`); invisible/missing ACL ->
   `wiki_not_found`; role -> `forbidden`; identity refusals propagated.
   Restore gate closure validates identity's `RestoreAuthorization` fields,
   active state, expiry, matching restoreId and exact affected-wiki coverage
   (no local per-wiki authority); malformed -> `validation_error` field
   `restoreAuthorization`, scope/kind/state mismatch -> `forbidden` subject
   `restore.authority`.
5. State/deletion fence/encryption level: client-encrypted -> 
   `encryption_lift_required` on publication/egress/gate/feed/feed-advertise;
   private/pending/deleting/deleted -> `not_published` on egress;
   `published`->`private` `publication_irreversible`; private->private
   `validation_error` field `to`; invalid transition steps
   `validation_error` fields `transition`/`publishAfter`; missing deletion record
   `validation_error` field `state`; early finalize `forbidden`
   `subject:'deletion.retention_window'`.
6. Domain checks: catalog precheck/quarantine; cursor pre-validation
   (`cursor_invalid`/`resync_required`); D-30 caps; retention window/tombstone
   propagation; restore authority/affected wikis.
7. Mutate remote call under fence with `request_timeout_seconds`; dependency
   refusals leave publication state unchanged; post-commit projection failure
   returns ok record with `pending`.

## 4. Failure handling

| Failure | Behaviour | Canonical surface |
| --- | --- | --- |
| Publish request/confirm client-encrypted | Refuse before pending transition/commit | `encryption_lift_required`, error log, no mutation |
| Publish complete before `publishAfter` | Refuse before commit | `validation_error` field `publishAfter`, no mutation |
| Cancel at/after `publishAfter` | Refuse, transition pending remains irreversible | `publication_irreversible` subject `publication.confirm_delay` |
| Catalog unavailable/quarantined pre-publish | Refuse before pending/commit | `upstream_unavailable`/`quarantined` propagated |
| Catalog unavailable/quarantined after commit | Return ok record `publicProjection:'pending'`; no public rows; retry reproject | Error log `publication.projection_deferred`, retry refusal propagated |
| Reproject deletion race | Fence/post-call recheck; compensating `deleteWikiCatalog`; no projected save | `not_published` refusal log, no public rows |
| Event emit fault | Outbox transaction rollback; no head/sequence/bindings/log change; retry safe | `internal_error` (`fault.publication.event_emit`) |
| Cursor malformed/foreign | Validate before ingestion; no upstream/commit | `cursor_invalid` |
| Cursor pruned/below floor | Validate before ingestion; no mutation; caller resyncs | `resync_required` |
| Event log rows/bytes cap breach | Prune/compact oldest rows/bindings within caps; evicted cursor -> `resync_required` | Success append within caps; refusal on evicted cursor |
| Upstream resync_required on head | Propagate, no mutation; caller resyncs + `resyncPublishedFeed` | `resync_required` |
| Discovery advertise fault | No advertisement mutation | `upstream_unavailable` (`fault.discovery.advertise`) |
| Advertise-vs-delete race | Fence + post-call revalidation; compensation withdraw; no ad saved | `not_published` (or `internal_error` unexpected revision) |
| Discovery withdrawal failure | Keep `withdraw_pending`, step failed, retry | `upstream_unavailable` |
| Partial/concurrent sweep | Fenced; expected revision/attempt; retry skips done; no duplicate calls | ok status with step refusals; stale conditional `validation_error` field `attempt` |
| Backup generation prune failure | Step failed `upstream_unavailable`, generations remain, retry after window | Step refusal, error log |
| Finalize before retention window | Refuse before mutation | `forbidden` `subject:'deletion.retention_window'` |
| Tombstone propagation not recorded | `interlink_resolution_fence` pending blockedBy `tombstone_propagation`; completion blocked | Pending step status (not a refusal) |
| Restore closure partial failure | Already-closed closures retained; directive `complete:false`, pending ids; retry idempotent | ok partial directive; error log |
| Release restore gate while quarantine active | Propagate catalog quarantine, no mutation | `quarantined` |
| Delete sweep fault | Active step failed `internal_error`, sweep retryable | `internal_error` (`fault.publication.delete_sweep`) |
| Restore quarantine on reproject | Propagate, no projection | `quarantined` |

## 5. Persistence and security boundaries

- Publication owns tenant-scoped durable tables for records, pending
  transitions, closure/tombstones, cursor bindings, bounded outbox/event log,
  notification batches, sweep progress, deletion gate source fields, discovery
  records and restore closure directives. Siblings never read them.
- Authority: no raw sessions/tokens/request bodies stored; `ResolvedAuthority`
  revalidated per operation; never persisted past expiry; restore
  `RestoreAuthorization` validated for system_operator kind, active state,
  expiry, restoreId and exact affectedWikiIds coverage before closure writes;
  encryption level from identity authority/key metadata only.
- Keys: `KeyCustodyPort.getKeyRecord` metadata only; never `releaseEscrowKey`/
  unwrap; identity owns encryption lift, key destruction and DB drop.
- Content minimization: no document text, facts payloads, embeddings, raw Gnosis
  payloads; events contain trigger metadata only.
- Single writer: per-wiki fence + conditional revision/attempt updates prevent
  dual-writer publish/delete/advertise/projection/sweep/restore races.
- Logging: canonical fields (`level`, `subsystem:'publication'`, `event`,
  `operation`, `refusal`, `correlationId`/`requestId` within
  `correlation_id_bytes_max`, `subject`/`field`, redacted `detail` within
  `log_detail_bytes_max`); never log secrets, keys/escrow, tokens, cookies,
  capability material, raw host paths/DSNs/endpoints, bodies, raw payloads,
  embeddings/facts, aggregate counts or stack traces.

## 6. Bounds, limits and fault points

- Canonical limits read through `LimitsAdapter`: `api_page_size_default` (50),
  `api_page_size_max` (100), `json_request_body_bytes_max` (65536),
  `log_detail_bytes_max` (4096), `request_timeout_seconds` (30),
  `correlation_id_bytes_max` (128), `rate_limit_requests_per_minute` (600
  baseline), `retention_window_days` (30), `publication_confirm_delay_seconds`
  (86400), `change_event_max_delay_seconds` (0),
  `notification_batch_delay_seconds` (300),
  `publication_event_log_rows_max` (10000),
  `publication_event_log_bytes_max` (67108864). Configurable deployment values
  documented; never unbounded. `catalog_count_floor` is `not_applicable` (no
  count floor, D-23).
- Fault points: `fault.publication.event_emit` (outbox append/stream rollback),
  `fault.publication.delete_sweep` (sweep orchestrator/step failure), and
  `fault.discovery.advertise` (Solomon advertise/withdraw); upstream faults
  propagated; timeouts -> `upstream_unavailable`.
- Bounded work: closed shapes, bounded page, single bounded upstream pull,
  bounded event log rows/bytes, bounded notification batches, one bounded remote
  call per sweep step, no recursion/unbounded queue.

## 7. Test seams

- Deterministic `Clock`, id generator (opaque sweep/directive/tombstone/
  transition/batch ids), fault injector keyed by canonical fault points, port
  doubles (including Solomon stub with race hook and Identity
  `RestoreAuthorization` fixture with kind/state/expiry/restoreId/affectedWikiIds
  validation), per-wiki fence race hooks (publish/delete, advertise/delete,
  projection/delete, gate-vs-catalog, concurrent sweep), limit fixture exercising
  canonical caps and configurable values, log capture sink.
- No unresolved-policy fixtures remain; all seams use accepted policies or
  configurable canonical limits. Deletion gate fixture tests
  `derivePublicationDeletionGate` binding/fail-closed mapping.

## 8. Observability

- `info`: `publication.transition_requested`, `publication.transition_confirmed`,
  `publication.transition_cancelled`, `publication.transition_committed`,
  `publication.projection_projected`, `publication.deletion_requested`,
  `publication.sweep_completed`, `publication.deletion_finalized`,
  `publication.tombstone_propagated`, `publication.feed_baseline_reset`,
  `publication.notification_batch_streamed`, `publication.restore_gates_closed`,
  `publication.restore_gate_released`, `discovery.advertised`,
  `discovery.withdrawn`.
- `warn` refusals: `validation_error`, `not_published`,
  `encryption_lift_required`, `publication_irreversible`, `forbidden`,
  `wiki_not_found`, `payload_too_large`, `rate_limited`, `cursor_invalid`,
  `resync_required`, `quarantined`, `key_unavailable`.
- `error`: `publication.projection_deferred`, `upstream_unavailable`,
  `internal_error`, sweep step failures, discovery failures.
- Event names: `publication.state_refused`, `publication.transition_refused`,
  `publication.gate_refused`, `publication.projection_refused`,
  `publication.citation_refused`, `publication.feed_refused`,
  `publication.deletion_refused`, `publication.sweep_step_failed`,
  `discovery.advertise_refused`, `discovery.withdraw_refused`,
  `discovery.read_refused`, plus `info` events above. No unresolved-policy log/event.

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
