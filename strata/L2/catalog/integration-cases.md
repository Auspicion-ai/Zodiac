# L2 — `catalog` integration cases

**Component:** `catalog` (prefix `CAT`, wave 2)
**Contract:** `strata/L2/catalog/interface.md`; design details in
`detailed-plan.md` and `strata/L2/catalog/L3/design.md`.
**Canonical facts:** refusal names, limits, fault points, attack vectors,
batteries and decisions are single-sourced in `strata/canonical/*.json`; all
decisions `D-01`–`D-30` are accepted (2026-12-23 rulings applied).

## 1. Conventions

- Every case has a unique `CAT-IT` ID, concrete steps and explicit expected
  outcome. No wildcard expectation or ambiguous alternative expectation.
- **Parity class:** `P1-PARITY`, `P1-MANAGED-OPS`, or `P1-EXTERNAL`.
- **Invalid/refusal log assertion convention:** every refusal produces exactly
  one structured log with `subsystem: 'catalog'`, `event: 'catalog.refusal'`,
  `operation`, `refusal`, `correlationId`, `requestId`, `field`/`subject` where
  applicable and redacted `detail` bounded by `log_detail_bytes_max`.
  Severity is `warn` for validation/authority/conflict refusals and `error` for
  `upstream_unavailable`/`internal_error`. Log assertions assert absence of
  payloads, embeddings, tokens, keys, raw host paths/DSNs and stack traces, and
  no uncaught throw/unhandled rejection and unchanged state. Each invalid case
  names its canonical refusal and log subject; shared fields are asserted in
  every one.
- **Accepted rulings applied:** `D-17` retention window (30-day default,
  configurable; pre-window `forbidden` `subject:'deletion.retention_window'`),
  `D-19` real-time publication outbox/batched notifications (catalog emits
  none), `D-20` embedding comparison absent (`EX-05`), `D-22` pagination/no
  per-page byte cap (`gnosis_export_page_bytes_max` `not_applicable`),
  `D-23` private wikis not externally indexed/no count floor, `D-25`
  client-encrypted backup-only (`encryption_lift_required`), `D-26`
  authority-free public gates/tombstone/routing, `D-27` system/operator restore
  authority + durable quarantine closure.
- Attack references use only canonical `AV-xx` and `ATK-E2E-nn` IDs from
  `strata/canonical/registry.json`.

## 2. Happy paths

### CAT-IT-01 — Index a private snapshot at a watermark
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-02` control.
- **Steps:** Provision a public-level wiki (publication state private) with
  owner ACL and key metadata. Call `indexCatalogItems` snapshot at watermark
  `1001`, format `provident-graph/1`, formatVersion `1`, one `document` and one
  `fact` item.
- **Expected:** state has `wikiId`, `tenantId`, watermark `1001`, format/
  version, generation advanced, `indexedDocuments:1`, `indexedFacts:1`,
  `ignoredUnknown:0`, quarantine `active`; private tables contain two items
  under tenant context; `public_catalog` zero rows (private wiki not externally
  indexed, `D-23`); directory locator remembered; no throw.

### CAT-IT-02 — Delta upsert at the same watermark is idempotent
- **Parity:** `P1-PARITY`; **Tier:** private.
- **Steps:** After CAT-IT-01, call `indexCatalogItems` delta at watermark `1001`
  with updated revision/payload for the document and same fact.
- **Expected:** both items updated in place; watermark remains `1001`; no
  duplicate `(kind,itemId)` rows; two private rows; `public_catalog` zero rows.

### CAT-IT-03 — Unknown item kind is tolerated and counted
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-11` control.
- **Steps:** Call `indexCatalogItems` snapshot at watermark `1002` with known
  document and valid item `kind:'ontology_instance'` (string, valid itemId/
  revision/object payload).
- **Expected:** success state `indexedDocuments:1`, `indexedFacts:0`,
  `ignoredUnknown:1`; unknown item absent from private and public tables; no
  refusal log; no throw.

### CAT-IT-04 — Private query happy path with ACL and pagination
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-03`/`AV-04` control.
- **Steps:** After CAT-IT-01, authorize owner with ACL. Call
  `queryCatalogPrivate` with `query:{text:<indexed structured term>}`, omitted
  limit, then `limit:1` with returned `nextCursor`.
- **Expected:** first call uses `api_page_size_default`; items are known-kind
  `CatalogItemView`s with watermark `1001`, no `embedding`; `total` is plain
  integer count of authorized tenant-scope matches (no floor/suppression);
  second call returns one item with bound `CatalogCursor`; no refusal.

### CAT-IT-05 — Rebuild from export snapshot replaces generation atomically
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-11` control.
- **Steps:** Script `GnosisExportPort.pullExportSnapshot` ready snapshot
  watermark `2001`, format/version, per-item revisions, one document/fact. Call
  `rebuildCatalog`.
- **Expected:** state watermark `2001`, generation advanced, old retired, items
  reflect snapshot only, stored change-feed cursor cleared, directory locator
  refreshed; no public rows; pull called direct with authority; no
  point-in-time revision request; no refusal.

### CAT-IT-06 — Change sync with no events records cursor only
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-11` control.
- **Steps:** After CAT-IT-01, script `pullChangeBatch` `nextCursor:'feed-2'`,
  `events:[]`, `hasMore:false`; call `syncCatalogChanges` with `since:'feed-1'`.
- **Expected:** success `changed:false`, `feedCursor:'feed-2'`, watermark `1001`;
  rows unchanged; feed cursor persisted; no refusal.

### CAT-IT-07 — Change sync with events refreshes from export snapshot
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-11` control.
- **Steps:** Script `pullChangeBatch` one event/`nextCursor:'feed-3'`; script
  `pullExportSnapshot` snapshot watermark `2002` with changed item; call
  `syncCatalogChanges`.
- **Expected:** export snapshot re-pulled, private generation atomically
  replaced at `2002`, directory remembered, then `feedCursor:'feed-3'`
  recorded; event payload not interpreted as item; public unchanged; no throw.

### CAT-IT-08 — Private query before any index returns an empty result
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-03` control.
- **Steps:** Freshly provisioned public-level active wiki with owner ACL and no
  indexed generation; call `queryCatalogPrivate` with valid query.
- **Expected:** success `items:[]`, no `watermark`, `total:0`; no mutation; no
  `wiki_not_found`; no fabricated generation; no refusal.

### CAT-IT-09 — Project public catalog and query public tier
- **Parity:** `P1-PARITY`; **Tier:** public; **AV:** `AV-03`/`AV-04` control.
- **Steps:** After CAT-IT-01 with public-level wiki, owner ACL and gate-probe
  `allowed`/non-tombstoned fixture, call `projectPublicCatalog` with
  `decision:'published'`; then call `queryCatalogPublic` (with and without
  `includeVectors`).
- **Expected:** projection returns `projected:true`, watermark `1001`;
  `public_catalog` contains only the two known-kind listable rows; public query
  returns only public rows, no private fields, `total` plain integer of public
  rows only, no private contribution, no count floor; includeVectors false
  omits embedding, true consults `vector_egress` gate and returns only public
  embeddings; private query remains independently RLS/ACL bound.

### CAT-IT-10 — Public query empty/refusal shape is uniform and gate-driven
- **Parity:** `P1-PARITY`; **Tier:** public; **AV:** `AV-03`.
- **Steps:** Call `queryCatalogPublic` (with and without `includeVectors`) in
  separate fixture sub-runs: (a) gate probe returns `not_published` for unknown
  wiki; (b) same `not_published` for non-listable private wiki; (c) same for
  deleting/tombstoned wiki; (d) same for quarantined wiki; (e) gate allows,
  directory active, published public-level wiki with zero matches; (f) gate
  allows but directory missing/drifted/stale/tombstoned/forgotten.
- **Expected:** (a)-(d) and (f) return canonical `not_published` with log;
  (e) returns success deep-equal `{wikiId, tier:'public', items:[],
  total:0}` with `watermark`/`nextCursor` omitted; no private table opened; no
  private contribution/count floor; `includeVectors` false/true identical
  refusal shapes for refusal sub-runs.

### CAT-IT-11 — Quarantine then reconcile and release
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-12` control.
- **Steps:** After CAT-IT-09 (public rows present), call
  `quarantineWikiCatalog` with owner authority and opaque `restoreRef`. Assert
  gate-probe/closure public query refuses `not_published`, private query
  refuses `quarantined`. Script ACL present and export snapshot watermark
  `3001`; call `reconcileWikiQuarantine`.
- **Expected:** quarantine state `quarantined`, public rows removed, closure
  closed; reconcile returns `active`, watermark `3001`, private rows replaced
  from export, closure open; `public_catalog` remains empty (release does not
  auto-publish); subsequent private query succeeds; no refusal on reconcile.

### CAT-IT-12 — Read catalog state without payloads
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-04` control.
- **Steps:** After CAT-IT-09 call `getCatalogState` as owner; call again while
  quarantined.
- **Expected:** returns `wikiId`, `tenantId`, watermark `1001`, generation,
  format/version, quarantine and public projection state; no payloads,
  embeddings, counts or directory locator; readable while quarantined; no
  refusal.

### CAT-IT-13 — Deletion sweep withdraws public rows immediately
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-07` control.
- **Steps:** After CAT-IT-09, call `deleteWikiCatalog` as owner with
  `wiki.delete`.
- **Expected:** success `publicRowsWithdrawn:true`, `tombstoneActive:true`,
  `privateRowsPurged:false`, `earliestFinalizeAt` set to request time + 30-day
  default/configurable window; public rows removed in same transaction; public
  query (with/without vectors) refuses `not_published`; private query refuses
  `wiki_not_found`; directory tombstoned; private rows retained hidden during
  window; no residual search result; no refusal log on sweep.

### CAT-IT-14 — Public projection with no active generation pulls export
- **Parity:** `P1-PARITY`; **Tier:** public; **AV:** `AV-03` control.
- **Steps:** Fresh public-level wiki with owner ACL and no indexed generation;
  gate probe allows; script `pullExportSnapshot` ready snapshot watermark
  `4001`; call `projectPublicCatalog` with `decision:'published'`.
- **Expected:** catalog pulls snapshot, stages private generation, projects only
  eligible public-level rows into `public_catalog` at `4001`, and activates
  generation/watermark/projection atomically as one unit; returns
  `projected:true`; no compilation/embedding computation; no refusal. Fault
  rollback is covered by CAT-IT-44.

## 3. Malformed and invalid input

### CAT-IT-15 — Malformed item shape refuses whole index
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-10`.
- **Steps:** With active state `1001`, call `indexCatalogItems` snapshot `1002`
  in separate sub-runs: missing `itemId`; non-string `kind`; non-object
  `payload`.
- **Expected:** each returns `validation_error` with `field:'itemId'` /
  `'kind'` / `'payload'` respectively; no staging active; active
  generation/watermark remain `1001`; no partial item.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'validation_error'`,
  `operation:'indexCatalogItems'`, exact sub-run `field`, correlation/request
  ids, redacted detail, no throw.

### CAT-IT-16 — Missing or extra top-level key is refused
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-10`.
- **Steps:** Call `indexCatalogItems` omitting `watermark`; call again with
  extra `asOfRevision`; call `queryCatalogPrivate` with extra `asOfRevision`.
- **Expected:** omitted watermark -> `validation_error` `field:'watermark'`;
  extra key sub-runs -> `validation_error` `field:'asOfRevision'`; no state
  mutation; no point-in-time read attempted.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'validation_error'`,
  exact sub-run `field`, correlation/request ids, redacted detail, no throw.

### CAT-IT-17 — Wrong tenant/wiki binding refuses without cross-tenant oracle
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-02`.
- **Steps:** As tenant A owner authority, call `indexCatalogItems`,
  `queryCatalogPrivate`, `rebuildCatalog`, `projectPublicCatalog` with tenant B
  `wikiId` or mismatched authority `wikiId`.
- **Expected:** every call returns `wiki_not_found`; tenant B rows/public rows
  unchanged; no tenant B locator accepted/logged.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'wiki_not_found'`,
  operation per call, `subject` requested wiki redacted, correlation/request
  ids, redacted detail, no throw.

### CAT-IT-18 — Missing ACL row reads private on private query
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-12`, `AV-03`.
- **Steps:** `getAclRow` returns `row:null, defaultVisibility:'private'` and
  `authorizeAction` refuses `wiki_not_found`; call `queryCatalogPrivate`.
- **Expected:** `wiki_not_found`; private rows not returned; public tier not
  consulted; no mutation; missing ACL never defaults public.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'wiki_not_found'`,
  `operation:'queryCatalogPrivate'`, correlation/request ids, redacted detail,
  no throw.

### CAT-IT-19 — Missing ACL row refuses public projection
- **Parity:** `P1-PARITY`; **Tier:** public; **AV:** `AV-12`, `AV-03`.
- **Steps:** Call `projectPublicCatalog` `decision:'published'` on private rows
  in two sub-runs: (a) authorize allows `wiki.publish` but `getAclRow` returns
  `row:null`; (b) `authorizeAction` refuses `wiki_not_found`.
- **Expected:** (a) `not_published`; (b) propagated `wiki_not_found`; both
  insert zero `public_catalog` rows, leave private rows untouched, infer no
  publication.
- **Log assertion:** (a) `warn` `catalog.refusal` `refusal:'not_published'`,
  (b) `warn` `catalog.refusal` `refusal:'wiki_not_found'`; both
  `operation:'projectPublicCatalog'`, correlation/request ids, redacted detail,
  no throw.

### CAT-IT-20 — Malformed, foreign or tier-mismatched cursor is refused
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-10`, `AV-11`.
- **Steps:** Call private query with non-string/empty cursor, malformed opaque
  cursor, public-tier cursor, another-wiki cursor.
- **Expected:** each returns `cursor_invalid`; no mutation; no silent
  restart/first-page fallback.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'cursor_invalid'`,
  `operation:'queryCatalogPrivate'`, `field:'cursor'`, correlation/request ids,
  cursor value not in detail, no throw.

### CAT-IT-21 — Invalid pagination limit is refused
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-10`.
- **Steps:** Call `queryCatalogPrivate` and `queryCatalogPublic` with `limit:0`,
  `-1`, `api_page_size_max+1`, `1.5`, `'10'`.
- **Expected:** each returns `validation_error` `field:'limit'`; no query
  executed/mutation; omitted limit control defaults to `api_page_size_default`.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'validation_error'`,
  `field:'limit'`, operation per call, correlation/request ids, redacted
  detail, no throw.

### CAT-IT-22 — Oversized inbound request-envelope/query refuses before mutation
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-10`.
- **Steps:** Construct inbound catalog query/index request whose serialized
  request-envelope/control/query fields are `json_request_body_bytes_max + 1`
  bytes (excluding export-derived item payload/embedding bytes); submit to
  `queryCatalogPrivate`, `queryCatalogPublic`, `indexCatalogItems`.
- **Expected:** each returns `payload_too_large`; no staging/query mutation; no
  body logged. Export-derived payload bytes are separate with no per-document/
  page cap (`D-22` `not_applicable`; CAT-IT-38/53).
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'payload_too_large'`,
  operation per call, correlation/request ids, redacted detail no body bytes,
  no throw.

### CAT-IT-23 — Invalid query spec and non-finite embedding are refused
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-10`.
- **Steps:** Call queries with empty text, non-string text, empty embedding,
  `embedding:[NaN]`, `embedding:['1']`, invalid `kinds:['page']`, empty itemId,
  `query:null`.
- **Expected:** each returns `validation_error` naming offending query member
  (`query.text`, `query.embedding`, `query.kinds`, `query.itemId`, `query`);
  no query executed/mutation.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'validation_error'`,
  matching `field`, operation per call, correlation/request ids, redacted
  detail no embedding values, no throw.

### CAT-IT-24 — Delta watermark mismatch refuses without partial append
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-11`.
- **Steps:** With active watermark `1001`, call `indexCatalogItems` delta at
  `1002` carrying one changed item.
- **Expected:** `validation_error` `field:'watermark'`; no appended item;
  active generation/watermark remain `1001`; caller must snapshot/rebuild.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'validation_error'`,
  `operation:'indexCatalogItems'`, `field:'watermark'`, correlation/request ids,
  redacted detail, no throw.

### CAT-IT-25 — Public projection with private decision is refused
- **Parity:** `P1-PARITY`; **Tier:** public; **AV:** `AV-03`, `AV-06` control.
- **Steps:** With indexed private rows, call `projectPublicCatalog` with
  `decision:'private'` and authorized owner authority.
- **Expected:** `not_published`; no `public_catalog` rows created/changed;
  private rows unchanged; catalog does not infer publication/unpublish.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'not_published'`,
  `operation:'projectPublicCatalog'`, correlation/request ids, redacted
  detail, no throw.

### CAT-IT-26 — Unavailable key metadata refuses with `key_unavailable`
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-01` control.
- **Steps:** On a public-level wiki, script `KeyCustodyPort.getKeyRecord`
  `key_unavailable` then a `pending_destroy`/`destroyed` key record; call
  `indexCatalogItems` and `queryCatalogPrivate`; verify zero
  `releaseEscrowKey` calls. Separately confirm a client-encrypted wiki refuses
  `encryption_lift_required` before any key check (CAT-IT-41).
- **Expected:** each public-level metadata-refusal call returns
  `key_unavailable`; no mutation; no key material fetched/logged; client-
  encrypted path never reaches key check; `EX-01` remains narrow identity/backup
  no-escrow surface and catalog does not widen it.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'key_unavailable'`,
  operation per call, correlation/request ids, redacted detail no key/escrow
  material, no throw.

### CAT-IT-27 — Quarantined wiki refuses private read, index and rebuild
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-12`.
- **Steps:** Quarantine wiki, then call `queryCatalogPrivate`,
  `indexCatalogItems`, `rebuildCatalog`, `syncCatalogChanges`,
  `projectPublicCatalog` with owner authority.
- **Expected:** each returns `quarantined`; quarantine/private rows unchanged;
  public empty/closed; `getCatalogState` returns `quarantined`;
  `deleteWikiCatalog` remains allowed.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'quarantined'`,
  operation per call, `subject` wiki, correlation/request ids, redacted detail,
  no throw.

### CAT-IT-28 — Reconcile in non-quarantined state is refused
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-12`.
- **Steps:** Call `reconcileWikiQuarantine` on active wiki.
- **Expected:** `validation_error` `field:'quarantine'`; state remains active;
  no export pull/mutation.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'validation_error'`,
  `operation:'reconcileWikiQuarantine'`, `field:'quarantine'`, correlation/
  request ids, redacted detail, no throw.

## 4. Boundary, race and failure behaviour

### CAT-IT-29 — Upstream unavailable during rebuild leaves active generation intact
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-10`, `AV-11`.
- **Steps:** With active watermark `1001`, inject `fault.gnosis.export` then
  separately `fault.catalog.rebuild`; call `rebuildCatalog`.
- **Expected:** each returns `upstream_unavailable`; staging discarded; active
  generation/watermark/quarantine/directory unchanged; public unchanged; no
  partial rows.
- **Log assertion:** `catalog.refusal` (`error`), `refusal:'upstream_unavailable'`,
  `operation:'rebuildCatalog'`, correlation/request ids, redacted detail, no
  throw.

### CAT-IT-30 — Write fault rolls back staging
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-10`.
- **Steps:** Inject `fault.catalog.write` during `indexCatalogItems` snapshot
  and during `quarantineWikiCatalog`.
- **Expected:** `upstream_unavailable`; index active generation unchanged/no
  visible staging; quarantine prior state atomically rolled back; no data loss/
  uncaught throw.
- **Log assertion:** `catalog.refusal` (`error`), `refusal:'upstream_unavailable'`,
  operation per call, correlation/request ids, redacted detail, no throw.

### CAT-IT-31 — Query fault refuses without mutation
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-10`.
- **Steps:** Inject `fault.catalog.query`; call `queryCatalogPrivate` and
  `queryCatalogPublic`.
- **Expected:** each returns `upstream_unavailable`; read transactions rollback;
  no mutation/partial page/cursor.
- **Log assertion:** `catalog.refusal` (`error`), `refusal:'upstream_unavailable'`,
  operation per call, correlation/request ids, redacted detail, no throw.

### CAT-IT-32 — Forced RLS blocks cross-tenant private access
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-02`.
- **Steps:** Under tenant A context attempt direct `catalog_private_rw` select
  of tenant B private rows and RLS bypass; separately call
  `queryCatalogPrivate` with tenant A authority and tenant B `wikiId`. Assert
  `catalog_private_rw` lacks `BYPASSRLS`, policies `FORCE`d.
- **Expected:** direct select returns zero tenant B rows; bypass fails/remains
  constrained; port call returns `wiki_not_found`; tenant B data/public rows
  untouched; locator/host not exposed.
- **Log assertion:** port refusal `catalog.refusal` (`warn`),
  `refusal:'wiki_not_found'`, `operation:'queryCatalogPrivate'`, correlation/
  request ids, redacted detail, no throw (direct DB probe no host log).

### CAT-IT-33 — Change-feed below retention floor requires rebuild
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-11`.
- **Steps:** Script `pullChangeBatch` `resync_required`; call
  `syncCatalogChanges`; verify rows/cursor; then `rebuildCatalog` ready
  snapshot.
- **Expected:** sync returns `resync_required`, rows/cursor unchanged; rebuild
  replaces generation from full export and clears stored cursor; never append
  across a gap.
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'resync_required'`,
  `operation:'syncCatalogChanges'`, correlation/request ids, redacted detail,
  no throw.

### CAT-IT-34 — Restore quarantine with missing ACL stays quarantined and private
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-12`.
- **Steps:** Quarantine wiki; run `reconcileWikiQuarantine` sub-runs: (a)
  authorize refuses `wiki_not_found`; (b) authorize allows `wiki.write` but
  `getAclRow` returns `row:null`; then call `queryCatalogPrivate` with valid
  quarantine-observing authority and `queryCatalogPublic` with gate fixture.
- **Expected:** (a) returns `wiki_not_found`, (b) returns `quarantined`; both
  keep quarantine; private query refuses `quarantined`; public query gate/closure
  returns `not_published`; no public rows; missing ACL reads private.
- **Log assertion:** (a) `warn` `catalog.refusal` `refusal:'wiki_not_found'`
  `operation:'reconcileWikiQuarantine'`; (b) `warn` `refusal:'quarantined'` same
  operation; private query `warn` `refusal:'quarantined'`
  `operation:'queryCatalogPrivate'`; public gate refusal `warn`
  `refusal:'not_published'`; correlation/request ids, redacted detail, no
  throw.

### CAT-IT-35 — Retention window: immediate public withdrawal, pre-window finalize refusal, post-window hard delete
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-07`.
- **Steps:** With public/private rows present, call `deleteWikiCatalog` at clock
  T0 (default retention window 30 days). Observe public/private/state. Call
  `finalizeWikiCatalogDeletion` at T0 + 29 days (pre-window) and at T0 + 30 days
  (at/after window). Repeat with configurable fixture window override to prove
  configurability; also confirm public withdrawal is immediate.
- **Expected:** `deleteWikiCatalog` returns `publicRowsWithdrawn:true`,
  `tombstoneActive:true`, `privateRowsPurged:false`,
  `earliestFinalizeAt=T0+30d`; public query refuses `not_published`; private
  query `wiki_not_found`; private rows retained hidden; pre-window finalize
  refuses `forbidden` `subject:'deletion.retention_window'` with no mutation and
  `privateRowsPurged:false`; at/after-window finalize returns
  `privateRowsPurged:true` and hard-deletes private rows/vectors while keeping
  tombstone/closure/directory tombstone; no public row returns.
- **Log assertion:** pre-window finalize emits `catalog.refusal` (`warn`),
  `refusal:'forbidden'`, `subject:'deletion.retention_window'`,
  `operation:'finalizeWikiCatalogDeletion'`, correlation/request ids, redacted
  detail, no throw; successful withdrawal/finalize emit no refusal log.

### CAT-IT-36 — External aggregates contain no private contribution and no count floor
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-04`.
- **Steps:** Create tenant A private wiki with many private matches and
  published public-level wiki with 2 public matches; call private query in
  tenant A, then public query for public wiki, then public query for private
  wiki via gate fixture.
- **Expected:** private query returns plain `total` over authorized tenant rows
  (no floor/suppression); public query for published public wiki returns plain
  `total:2` counting only public rows, zero private contribution; public query
  for private wiki returns `not_published` (no count/private rows); no
  suppression field/config/evaluator exists (`catalog_count_floor`
  `not_applicable`, `D-23`); no refusal log on successful queries.
- **Log assertion:** private-wiki public refusal emits `catalog.refusal`
  (`warn`), `refusal:'not_published'`, `operation:'queryCatalogPublic'`,
  correlation/request ids, redacted detail, no throw.

### CAT-IT-37 — Vector egress public-only and comparison absent
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-04`,
  `AV-06` control; **Exceptions:** `EX-05`.
- **Steps:** Index public-level private item with supplied embedding; call
  private query (stored-vector similarity) and attempt unsupported
  `includeVectors` field on private query; project published wiki; call public
  query `includeVectors:false` and `true` with gate/vector_egress allowed and
  separately gate refusing vector_egress; assert no embedding-comparison
  operation on `CatalogPort`.
- **Expected:** private query returns items with no embedding and no raw
  vectors; private includeVectors request -> `validation_error`; public query
  omits embedding by default, returns only public_catalog embeddings when gate
  allows vector_egress; gate vector_egress refusal propagates uniformly; no
  compacted-embedding comparison exists (`EX-05`, `D-20` research gate accepted;
  absence-only); ordinary within-wiki stored-vector search remains bounded.
- **Log assertion:** private vector request `warn` `validation_error`
  `field:'includeVectors'`; public vector gate refusal `warn`
  `refusal:'not_published'`; correlation/request ids, redacted detail no vector
  values, no throw.

### CAT-IT-38 — Large export item payloads handled without a per-page byte cap
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-10`.
- **Steps:** Script `pullExportSnapshot` ready snapshot with one item whose
  payload exceeds `json_request_body_bytes_max` (valid object shape) and call
  `rebuildCatalog`; call `indexCatalogItems` directly with same valid
  oversized export-derived item payload while envelope fields stay under bound;
  separately send oversized inbound envelope.
- **Expected:** accepted `D-22` `gnosis_export_page_bytes_max` is
  `not_applicable`; pagination handles large documents and catalog imposes no
  per-document/page byte cap on export-derived payloads; rebuild/direct index
  accept valid oversized payload; query pagination bounded by `api_page_size_*`;
  upstream staging bounds remain; oversized inbound envelope -> `payload_too_large`;
  no false byte-bound promise/refusal.
- **Log assertion:** oversized envelope emits `warn` `catalog.refusal`
  `refusal:'payload_too_large'`, no body bytes; valid oversized export payload
  emits no refusal log; no throw.

### CAT-IT-39 — Fault during deletion sweep leaves public withdrawal atomic
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-07`.
- **Steps:** With public/private rows present, inject `fault.catalog.write`
  during `deleteWikiCatalog`.
- **Expected:** returns `upstream_unavailable`; rollback leaves prior state (no
  half-withdrawn public projection/false success); subsequent non-faulted sweep
  withdraws public rows completely; no residual searchability.
- **Log assertion:** `catalog.refusal` (`error`), `refusal:'upstream_unavailable'`,
  `operation:'deleteWikiCatalog'`, correlation/request ids, redacted detail, no
  throw.

### CAT-IT-40 — No uncaught throw across the catalog refusal matrix
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-10`.
- **Steps:** Run every malformed/invalid/refusal case through the composition
  harness with uncaught-exception/unhandled-rejection sensors and log redaction
  scanner.
- **Expected:** zero uncaught throws/unhandled rejections; every refusal is an
  `Outcome` canonical refusal; every refusal log has required fields/no
  forbidden material; persisted state and `public_catalog` unchanged on each
  refusal except successful deletion public withdrawal/finalize; happy controls
  CAT-IT-01/04/09 still pass.
- **Log assertion:** all refusal logs match §1; redaction scanner finds no
  payloads/embeddings/tokens/keys/host paths/stack traces; no throw.

### CAT-IT-41 — Client-encrypted wikis are backup-only and refuse indexing/query/projection
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-04`, `AV-03`;
  **Exceptions:** `EX-01` narrow no-escrow context.
- **Steps:** Provision `client_no_escrow` and `client_escrow_wrapped` wikis
  with active key metadata. Call `indexCatalogItems`, `rebuildCatalog`,
  `syncCatalogChanges`, `queryCatalogPrivate`, `projectPublicCatalog`
  (`decision:'published'`), and `queryCatalogPublic` (gate fixture returns
  `encryption_lift_required`). Verify no catalog rows/vectors stored and no
  public rows. Then apply identity `liftWikiEncryption` fixture to `public`
  (authority encryptionLevel becomes `public`), and repeat index/query/project
  as control.
- **Expected:** for client-encrypted levels every indexing/rebuild/sync/private
  query/public projection call returns `encryption_lift_required`
  (`field:'encryptionLevel'` on authority-scoped calls), no mutation and zero
  full-text/vector content/index rows; public query propagates gate
  `encryption_lift_required`; never publishes/references/cites/egresses
  vectors; after lift to `public`, normal public-level indexing/private query/
  published public projection works (control); no D-25 option/policy seam.
- **Log assertion:** refusal sub-runs emit `catalog.refusal` (`warn`),
  `refusal:'encryption_lift_required'`, operation per call, correlation/request
  ids, redacted detail no content/vector material, no throw; post-lift control
  emits no refusal log.

### CAT-IT-42 — Deletion request before sweep: public query cannot serve deleting wiki
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-07`, `AV-03`;
  **Accepted:** `D-26` authority-free publication gate/tombstone and local
  closure.
- **Steps:** After CAT-IT-09 with public rows/vectors, call `markWikiDeleting`
  as owner with `wiki.delete`; call `queryCatalogPublic` with
  `includeVectors:false` and `true` using gate/tombstone fixture (tombstoned true
  or local closure closed); inspect private query and directory. In a fixture
  sub-run re-insert a stale `public_catalog` row after tombstone and repeat
  public query. Then `deleteWikiCatalog` sweep and repeat.
- **Expected:** mark returns `publicRowsWithdrawn:true`, `tombstoneActive:true`,
  `privateRowsPurged:false`, `earliestFinalizeAt` set; durable local tombstone/
  closure + directory tombstone written; public query with/without vectors
  (including stale-row sub-run) returns uniform `not_published`; private query
  `wiki_not_found`; sweep keeps tombstone; gate/tombstone checked inside public
  read transaction; deletion exit semantics (published→private unsupported)
  remain publication-owned.
- **Log assertion:** successful mark/sweep no refusal log; private query emits
  `warn` `catalog.refusal` `refusal:'wiki_not_found'`
  `operation:'queryCatalogPrivate'`; public refusal emits `warn`
  `catalog.refusal` `refusal:'not_published'`
  `operation:'queryCatalogPublic'`; correlation/request ids, redacted detail,
  no throw.

### CAT-IT-43 — `getCatalogState` missing ACL / unauthorized principal
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-12`, `AV-02`.
- **Steps:** Call `getCatalogState` (a) with `getAclRow` null and authorization
  refusal, (b) authority lacking `wiki.read` -> `forbidden`, (c) `wikiId`
  mismatch.
- **Expected:** (a)/(c) `wiki_not_found`; (b) `forbidden`; no state/payload/
  locator disclosure; no mutation.
- **Log assertion:** each emits `catalog.refusal` (`warn`) matching refusal,
  `operation:'getCatalogState'`, field/subject wiki, correlation/request ids,
  redacted detail, no throw.

### CAT-IT-44 — Repeated projection replacement, fresh-wiki fault and private-decision preservation
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-03`,
  `AV-07`.
- **Steps:** (a) Project at watermark `1001`, index newer snapshot `2001`,
  re-project `published`, assert public rows only `2001`. (b) Fresh wiki no
  active generation; ready export snapshot `4001`; inject `fault.catalog.write`
  during public projection write; call `projectPublicCatalog`. (c) Existing
  projected `1001` wiki; inject fault while projecting `2001`. (d) With existing
  public rows, call `projectPublicCatalog` `decision:'private'`.
- **Expected:** (a) atomic replacement no stale rows, watermark `2001`; (b)
  `upstream_unavailable`, staging discarded/rolled back, no active generation,
  no watermark, no public row mutation; (c) prior `1001` public state/rows
  intact; (d) `not_published`, existing public rows untouched, no unpublish path
  inferred; auto-rebuild+projection one atomic unit.
- **Log assertion:** fault sub-runs `catalog.refusal` (`error`),
  `refusal:'upstream_unavailable'`, `operation:'projectPublicCatalog'`,
  correlation/request ids, redacted detail, no throw; (d) `warn`
  `refusal:'not_published'`; success sub-run no refusal log.

### CAT-IT-45 — Routing directory lifecycle: population, stale/drifted, deletion and tenant drop
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-02`,
  `AV-03`; **Accepted:** `D-26` public gate/tombstone and routing ownership.
- **Steps:** Exercise authorized index/rebuild/sync/projection/quarantine/delete
  and assert directory remember/refresh. Separate fixture sub-runs mutate
  directory to missing row, state tombstoned, state forgotten, schema-version
  drift/stale locator; call `queryCatalogPublic` with gate fixture allowing
  availability and compare with unknown-wiki gate refusal. Call
  `markWikiDeleting`/`deleteWikiCatalog` and assert tombstone; simulate tenant
  DB drop/retention completion; reprovision and assert remember.
- **Expected:** directory stores only opaque locator/schema_version/lifecycle
  (internal `catalog_directory_rw`, no tenant/public direct grant); gate
  allowing but directory missing/drifted/stale/tombstoned/forgotten returns
  uniform `not_published` (no private open/locator disclosure); deletion
  tombstones; tenant DB drop forgets; retention completion forgets; reprovision
  refreshes; cross-wiki fan-out/routing follows accepted `D-26` composition.
- **Log assertion:** each directory-fail sub-run emits `catalog.refusal` (`warn`),
  `refusal:'not_published'`, `operation:'queryCatalogPublic'`, correlation/
  request ids, redacted detail, no locator/host, no throw; success paths no
  refusal log.

### CAT-IT-46 — Change-sync upstream unavailable leaves rows and cursor unchanged
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-11`, `AV-10`.
- **Steps:** After CAT-IT-06 with stored cursor `feed-2`, run sub-runs: (a)
  script `pullChangeBatch` `upstream_unavailable`; (b) event batch followed by
  `pullExportSnapshot` `upstream_unavailable`; call `syncCatalogChanges` with
  `since:'feed-2'`.
- **Expected:** each `upstream_unavailable`; no row/generation/watermark/cursor/
  directory mutation; no cursor advance/append across gap.
- **Log assertion:** `catalog.refusal` (`error`), `refusal:'upstream_unavailable'`,
  `operation:'syncCatalogChanges'`, correlation/request ids, redacted detail no
  cursor value, no throw.

### CAT-IT-47 — Unexpected internal error returns `internal_error` without stack or mutation
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-10`,
  `AV-01`.
- **Steps:** Inject unexpected storage/parser exception into
  `queryCatalogPrivate` and `indexCatalogItems` paths.
- **Expected:** each returns canonical `internal_error`; rollback/no mutation;
  client response no stack trace; exactly one redacted error log; no uncaught
  throw/unhandled rejection.
- **Log assertion:** `catalog.refusal` (`error`), `refusal:'internal_error'`,
  operation per call, correlation/request ids, redacted detail no stack/payload/
  locator, no throw.

### CAT-IT-48 — Reconcile quarantine with upstream export unavailable
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-12`;
  **Accepted:** `D-27` authority-independent quarantine.
- **Steps:** Quarantine public-level wiki; run `reconcileWikiQuarantine` with
  authorized owner authority/present ACL row in sub-runs: (a) inject
  `fault.gnosis.export`; (b) script `pullExportSnapshot` `upstream_unavailable`.
- **Expected:** each returns `upstream_unavailable`; quarantine remains
  `quarantined`, closure closed, public query gate/closure returns
  `not_published`, private query `quarantined`, existing private rows unchanged;
  no release/projection.
- **Log assertion:** `catalog.refusal` (`error`), `refusal:'upstream_unavailable'`,
  `operation:'reconcileWikiQuarantine'`, correlation/request ids, redacted
  detail, no throw.

### CAT-IT-49 — Private projection decision does not withdraw existing public rows
- **Parity:** `P1-PARITY`; **Tier:** public; **AV:** `AV-03`, `AV-07`.
- **Steps:** After CAT-IT-09 with public rows, call `projectPublicCatalog`
  `decision:'private'` with owner authority.
- **Expected:** `not_published`; existing public_catalog rows/closure/projection
  state unchanged; no unpublish/withdraw path inferred through projection
  (deletion remains exit).
- **Log assertion:** `catalog.refusal` (`warn`), `refusal:'not_published'`,
  `operation:'projectPublicCatalog'`, correlation/request ids, redacted detail,
  no throw.

### CAT-IT-50 — Private search never feeds external projections or public aggregates
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-04`,
  `AV-03`.
- **Steps:** Create private wiki with matches and embeddings, index/query
  privately; assert `public_catalog` has zero rows; call
  `projectPublicCatalog` with `decision:'private'` (sub-run a) and
  `queryCatalogPublic` for the private wiki with gate fixture returning
  `not_published` (sub-run b); create published public-level wiki with matches,
  query public `total`; inspect `CatalogQueryResult` has plain `total:number`
  and no floor/suppression fields; verify no count-floor config/evaluator
  exists.
- **Expected:** private search stays inside authorized tenant scope and never
  affects external projections/counts; sub-run (a) returns `not_published`, no
  public rows; sub-run (b) returns `not_published`, no private rows/count; public
  aggregate counts only public-level public rows with zero private contribution;
  plain `total:number` only, no count floor/suppression
  (`catalog_count_floor` `not_applicable`, `D-23`); no refusal log on public
  published success.
- **Log assertion:** sub-run (a) emits `warn` `catalog.refusal`
  `refusal:'not_published'` `operation:'projectPublicCatalog'`; sub-run (b)
  emits `warn` `catalog.refusal` `refusal:'not_published'`
  `operation:'queryCatalogPublic'`; correlation/request ids, redacted detail,
  no suppressed counts/logs, no throw.

### CAT-IT-51 — Monotonic watermark and caller `since` validation
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-11`.
- **Steps:** With active watermark `2001` and stored feed cursor `feed-5`:
  call `indexCatalogItems` snapshot `1001`; `rebuildCatalog` snapshot `1002`;
  `syncCatalogChanges` `since:'feed-4'`; `syncCatalogChanges` with supplied
  `since` when no cursor stored; change events whose refresh snapshot is
  `1001`. Control: equal-watermark snapshot `2001` accepted idempotently.
- **Expected:** stale/regressing snapshot/index/sync returns `validation_error`
  `field:'watermark'` no mutation; mismatched/foreign/non-advancing `since`
  returns `cursor_invalid` `field:'since'` no fetch/cursor mutation; stale
  refresh leaves cursor unchanged; equal watermark idempotent control succeeds;
  no implicit epoch/resync reset in P1.
- **Log assertion:** stale: `warn` `catalog.refusal`
  `refusal:'validation_error'` `field:'watermark'`; `since`: `warn`
  `catalog.refusal` `refusal:'cursor_invalid'` `field:'since'`; correlation/
  request ids, redacted detail no cursor value, no throw.

### CAT-IT-52 — System/operator restore authority persists durable quarantine and public closure
- **Parity:** `P1-PARITY`; **Tier:** private/public; **AV:** `AV-12`;
  **Accepted:** `D-27` system/operator restore authority.
- **Steps:** Run sub-runs with fixture `RestoreAuthorization` from
  `IdentityPort.authorizeSystemRestore`:
  (a) active `system_operator` authorization covering `affectedWikiIds:
  ['wiki-a','wiki-b']`; `RestoreQuarantineDirective` with matching `restoreId`
  and affected set; call `applyRestoreQuarantineDirective`; inspect durable
  directives/closures, public query (with/without vectors), private query for
  each wiki; then reconcile `wiki-a` with ACL+export.
  (b) authorization missing `wiki-b` coverage; call
  `applyRestoreQuarantineDirective`.
  (c) expired/inactive authorization or mismatched restoreId; call
  `applyRestoreQuarantineDirective`.
- **Expected:** (a) validates authorization coverage, persists durable
  quarantine directive and public closure for both wikis before restored data
  visibility; no cross-tenant database transaction atomicity claim; public query
  returns `not_published` (or gate/closure refusal) with/without vectors,
  private query `quarantined`; enforcement authority-independent once persisted;
  reconcile `wiki-a` releases only `wiki-a` with ACL+export, `wiki-b` remains
  quarantined. (b)/(c) refuse canonical `forbidden`
  `subject:'restore.authority'` before any directive/closure/quarantine/public/
  cross-tenant mutation.
- **Log assertion:** (b)/(c) `catalog.refusal` (`warn`),
  `refusal:'forbidden'`, `subject:'restore.authority'`,
  `operation:'applyRestoreQuarantineDirective'`; private quarantine refusal
  `warn` `refusal:'quarantined'`; public refusal `warn`
  `refusal:'not_published'`; correlation/request ids, redacted detail, no
  throw; success paths no refusal log.

### CAT-IT-53 — Direct `indexCatalogItems` large export-derived payload accepted (D-22)
- **Parity:** `P1-PARITY`; **Tier:** private; **AV:** `AV-10`.
- **Steps:** Call `indexCatalogItems` on public-level wiki with envelope/control
  fields under `json_request_body_bytes_max` but one valid item payload/
  embedding bytes exceeding that HTTP bound (fixture bytes, valid shape);
  separately oversized inbound envelope and malformed shape sub-runs.
- **Expected:** valid export-derived payload above HTTP envelope bound accepted
  with no per-document/page cap (`D-22` `not_applicable`; pagination handles
  large docs; upstream staging bounds remain); oversized inbound envelope
  `payload_too_large`; malformed shape `validation_error`; no compilation;
  pagination bounded by `api_page_size_*`.
- **Log assertion:** oversized envelope `warn` `catalog.refusal`
  `refusal:'payload_too_large'` no body bytes; malformed-shape `warn`
  `refusal:'validation_error'` redacted no payload bytes; valid large payload no
  refusal log; no throw.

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
