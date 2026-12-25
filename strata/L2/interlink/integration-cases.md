# L2 — `interlink` integration cases (`ILK-IT-nn`)

**Component:** `interlink` (prefix `ILK`, wave 5)
**Scope:** Integration cases for `InterlinkPort` and `CrossInstanceTransportPort`
against declared `IdentityPort`, `PublicationPort` and `CatalogPort` contracts.
Canonical vectors/batteries from `strata/canonical/registry.json`; parity classes
from `strata/L1/e2e-test-plan.md`; accepted rulings D-17–D-30.

## 1. Conventions

- Cases run with integration fixtures: identity (two tenants, ACLs, source-owned
  and identity-owned cross-tenant capability grant-row bindings, encryption
  levels/lift), publication stub (gates, authority-free public gates per path,
  durable `checkPublicAvailability` tombstone, outbox feed batches with event-log
  rows 10000/bytes 67108864 bounds, `resyncPublishedFeed`, deletion sweep fields
  `tombstonePropagation`/`completionBlockedBy`), catalog fixture, and outbound
  `CrossInstanceTransportPort` fixture (no inbound push). Fault seams:
  `fault.interlink.delivery`, `fault.interlink.transport`.
- Parity classes: `P1-PARITY`, `P1-MANAGED-OPS`; all accepted P1 interlink flows
  are `P1-PARITY` unless operational default differs.
- Every negative case asserts exact canonical refusal/field/subject, one
  structured log with `level`, `subsystem:'interlink'`,
  `event:'interlink.refusal'`, `operation`, `refusal`,
  `correlationId`/`requestId`, `subject`/`field`, redacted `detail` bounded by
  `log_detail_bytes_max=4096`, unchanged state and no uncaught throw/unhandled
  rejection. Partial-delivery faults return ok partial acknowledged-prefix only
  with error log `interlink.live_link.delivery_failed`; retry bound
  `interlink_delivery_retry_max=5`.

## 2. Happy-path cases

### ILK-IT-01 — Live link between two published public wikis
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-03`, `AV-09` / `ATK-E2E-02`, `ATK-E2E-05`.
- **Steps:** Provision published public wikis A and B; source A `wiki.write`
  authority, optional targetAccess authority B; call `createLiveLink` A→B
  `local_to_remote`; call `resolveReference` with A authority.
- **Expected:** Creation ok `active`/`live_link`, direction `local_to_remote`,
  null cursors, disclosure `existenceLeak:'disclosed'`,
  `livenessLeak:'disclosed'`, `eventDelivery:'real_time_outbox'`,
  `changeEventMaxDelaySeconds:0`, `notificationDelivery:'batched'`,
  `notificationBatchDelaySeconds:300`, `exceptionRef:'EX-04'`. Resolve returns
  metadata/no content. Source `checkPublicationGate(path:'reference')`, target
  publication authority-free public gate `reference`, and durable tombstone
  `checkPublicAvailability` consulted; citation gate not used.

### ILK-IT-02 — Change propagation on both ends (real-time outbox, batched notifications)
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-09`, `AV-18` / `ATK-E2E-05`, `ATK-E2E-10`.
- **Steps:** Create live link A→B. Script publication outbox source batch seq 1
  (real-time, `change_event_max_delay_seconds=0`) and remote target transport
  batch seq 1. Pull source and target ends. Advance both ends seq 2 and pull.
- **Expected:** Deliveries carry deterministic `deliveryId`, event metadata only;
  per-end cursors advance independently to acknowledged events;
  `changeTriggers:'either_end'`; notification batching default 300s is disclosed
  and does not delay/replace real-time event stream; no inbound push endpoint.

### ILK-IT-03 — Local→remote copy with bounded continuation
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-03`, `AV-09` / `ATK-E2E-02`, `ATK-E2E-05`.
- **Steps:** Create copy A→B with `CopyQuerySpec {text:'note'}`, `limit:1`; local
  catalog returns item1 + `nextCursor:'cat-cur-2'`; call `continueCopy` `limit:1`
  → item2 + null; resolve copy.
- **Expected:** Creation ok copy, `livenessChannel:'none'`,
  `notificationDelivery:'not_applicable'`, `items:[item1]`, `hasMore:true`,
  `nextSourceCursor:'cat-cur-2'`, `complete:false`; `continueCopy` ok items
  `[item1,item2]`, `hasMore:false`, `complete:true`; resolved disclosure
  `livenessLeak:'none'`, no `EX-04`; no embeddings; catalog `includeVectors:false`;
  no change subscription/cursor; one bounded page per call.

### ILK-IT-04 — Live pull stays live over successive updates
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-09`, `AV-18` / `ATK-E2E-05`, `ATK-E2E-10`.
- **Steps:** Create live link A→B and copy A→B. Deliver source outbox batches 1
  and 2 via two `pullLiveUpdate` calls; verify copy unchanged.
- **Expected:** Link active; source cursor progresses only to last delivered event;
  no duplicate events; copy snapshot and `nextSourceCursor` unchanged; no copy
  subscription/liveness.

### ILK-IT-05 — Source-owned capability binding, resolution and revocation
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-05` / `ATK-E2E-05`.
- **Steps:** Create link A→B. A `wiki.manage_capabilities` calls
  `issueCapabilityLinkGrant` for source wiki A; resolve with token/shared A; revoke;
  resolve again.
- **Expected:** Issue ok `ownership:'source_owned'` binding active scope `read`,
  `grantId` equal `CapabilityGrantIssued.grant.grantId`, token equal `.token`
  shown once; persisted rows/logs contain no token substring. First resolve ok
  `ownership:'source_owned'` with grant/role/scope/disclosure. Revoke with
  bindingId/GrantId calls identity revoke and marks binding revoked; second resolve
  `capability_revoked`, no content.
- **Log assertion (second resolve):** `warn`, `event:'interlink.refusal'`,
  `operation:'resolveCapabilityLink'`, `refusal:'capability_revoked'`,
  `subject:'referenceId'`, request id, redacted detail; no throw.

### ILK-IT-06 — List/audit references and bindings with durable tombstone check
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-05`, `AV-07` / `ATK-E2E-05`, `ATK-E2E-03`.
- **Steps:** Create three references (active, copy, gate-closed/tombstoned) and two
  source-owned bindings for wiki A; list references with `limit:2` + cursor; list
  bindings `limit:1` + cursor.
- **Expected:** Deterministic pages, tombstoned state visible while retained,
  durable tombstone checked on list; no aggregate totals/counts, no tokens, no
  payloads; read-only except tombstone lifecycle; no cross-tenant mutation.

### ILK-IT-07 — Revoke live link and revalidate references
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-05`, `AV-07` / `ATK-E2E-05`, `ATK-E2E-03`.
- **Steps:** Create link A→B with one source-owned binding; revoke live link;
  resolve/pull revoked; create link A→C, close C gate/tombstone, call
  `revalidateReferences` for A.
- **Expected:** Revoke marks link revoked, clears cursors/delivery, revokes bound
  grant; resolve/pull return `forbidden`. Revalidation returns C item tombstoned
  reason `publication_gate_closed`, `retentionWindowDays:30`, `purgeAfter` set;
  no other ref mutated; publication sweep fields remain publication-owned.
- **Log assertion (revoked):** `warn` logs, `event:'interlink.refusal'`,
  operation `resolveReference`/`pullLiveUpdate`, `refusal:'forbidden'`,
  `subject:'referenceId'`, request id, redacted detail; no throw.

### ILK-IT-08 — Leak disclosure, real-time events and batched notifications; no caller override
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-09`, `AV-18` / `ATK-E2E-05`, `ATK-E2E-10`.
- **Steps:** Create/resolve live link and copy with published public A/B. Attempt
  `createLiveLink` and `pullLiveUpdate` with extra `cadenceSeconds: 1` and
  `notificationBatchDelaySeconds: 1`.
- **Expected:** Live disclosure exact: existence/liveness disclosed,
  `eventDelivery:'real_time_outbox'`, `changeEventMaxDelaySeconds:0`,
  `notificationDelivery:'batched'`, `notificationBatchDelaySeconds:300`
  default (configurable), `exceptionRef:'EX-04'`. Copy disclosure
  `livenessLeak:'none'`, `livenessChannel:'none'`, `eventDelivery:'none'`,
  `notificationDelivery:'not_applicable'`, no `EX-04`. Caller overrides refused
  `validation_error field=cadenceSeconds`/`notificationBatchDelaySeconds`; no
  override stored.
- **Log assertion:** `warn` logs per overrides, `event:'interlink.refusal'`,
  `refusal:'validation_error'`, exact field, request id, redacted detail; no throw.

## 3. Malformed and invalid input cases

### ILK-IT-09 — Missing target id
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10` / `ATK-E2E-07`.
- **Steps:** Call `createLiveLink` omitting `targetWikiId`.
- **Expected:** `validation_error field=targetWikiId`; no ref/cursor; no gate call.
- **Log assertion:** `warn`, `event:'interlink.refusal'`, `operation:'createLiveLink'`,
  `refusal:'validation_error'`, `field:'targetWikiId'`, request id, redacted detail; no throw.

### ILK-IT-10 — Private/unknown/deleting/deleted/tombstoned target never referenced
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-03`, `AV-04` / `ATK-E2E-02`.
- **Steps:** With published public source A and target authority B, attempt
  `createLiveLink` when target publication gate/tombstone returns `not_published`
  for private, unknown, deleting, deleted, tombstoned targets.
- **Expected:** Identical canonical `not_published` (`subject:'targetWikiId'`), no
  fact sheet/item/count/oracle, no insert/catalog read; citation gate not called.
- **Log assertion:** `warn` logs, `event:'interlink.refusal'`,
  `refusal:'not_published'`, `operation:'createLiveLink'`,
  `subject:'targetWikiId'`, request id, redacted detail; no throw.

### ILK-IT-11 — Private citation/fact-sheet attempt after closure
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-03`, `AV-04` / `ATK-E2E-02`.
- **Steps:** Create link while published public; close publication gate/tombstone;
  attempt resolve and `getPublicFactSheet`.
- **Expected:** Resolve returns `not_published` (`subject:'referenceId'`),
  tombstones reference end target, no content/fact sheet/citation; fact-sheet
  lookup returns `not_published` no oracle.
- **Log assertion:** `warn`, `event:'interlink.refusal'`,
  `operation:'resolveReference'`, `refusal:'not_published'`,
  `subject:'referenceId'`, request id, redacted detail; no throw.

### ILK-IT-12 — Remote→local request refused
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10` / `ATK-E2E-07`.
- **Steps:** Call `createLiveLink` and `createCopy` with `direction:'remote_to_local'`.
- **Expected:** Both `validation_error field=direction`; no dependency call/mutation.
- **Log assertion:** `warn` logs, operations matching calls, `refusal:'validation_error'`,
  `field:'direction'`, request id, redacted detail; no throw.

### ILK-IT-13 — Malformed and JWT-shaped capability token
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-05`, `AV-01` / `ATK-E2E-05`, `ATK-E2E-08`.
- **Steps:** `resolveCapabilityLink` with `''`, `capability_token_bytes_max+1` bytes,
  and JWT-shaped `eyJhbGciOiJub25lIn0.e30.sig`.
- **Expected:** All `capability_invalid field=capabilityToken`; empty/oversize
  refused before identity lookup; JWT rejected via identity; no content/mutation.
- **Log assertion:** `warn`, `event:'interlink.refusal'`,
  `operation:'resolveCapabilityLink'`, `refusal:'capability_invalid'`,
  `field:'capabilityToken'`, request id, redacted detail no token; no throw.

### ILK-IT-14 — Revoked and expired capability tokens
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-05` / `ATK-E2E-05`.
- **Steps:** Issue source binding/token; revoke identity row; resolve; separately
  expire row and resolve.
- **Expected:** Both `capability_revoked subject=referenceId`; no content/cursor;
  revocation/expiry authoritative; no binding/row mutation from replay.
- **Log assertion:** `warn`, `event:'interlink.refusal'`,
  `operation:'resolveCapabilityLink'`, `refusal:'capability_revoked'`,
  `subject:'referenceId'`, request id, redacted detail; no throw.

### ILK-IT-15 — Embedding query on createCopy refused
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10` / `ATK-E2E-07`.
- **Steps:** `createCopy` with `{text:'note', embedding:[0.1,0.2]}`.
- **Expected:** `validation_error field=query.embedding`; no catalog/transport
  call, no copy record/embedding; EX-05 absence kept.
- **Log assertion:** `warn`, `operation:'createCopy'`, `refusal:'validation_error'`,
  `field:'query.embedding'`, request id, redacted detail; no throw.

### ILK-IT-16 — Wrong tenant / wiki mismatch
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-02`, `AV-03` / `ATK-E2E-01`, `ATK-E2E-02`.
- **Steps:** Tenant A authority calls resolve/revoke/revalidate/list/listBindings
  with tenant B reference id or `wikiId:'wiki-B'`.
- **Expected:** `wiki_not_found` without B existence disclosure; B records/cursors
  unchanged; A list only A records.
- **Log assertion:** `warn` logs, `event:'interlink.refusal'`,
  `refusal:'wiki_not_found'`, request id, redacted detail; subject `referenceId`
  for reference-id calls, `wikiId` for wiki-scoped calls; no throw.

## 4. Boundary, race and failure cases

### ILK-IT-17 — Concurrent update and deletion (TOCTOU + durable tombstone)
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-07`, `AV-09` / `ATK-E2E-03`, `ATK-E2E-05`.
- **Steps:** Create link A→B; script outbox batch seq 5 for source; before
  post-pull check invoke `requestWikiDeletion` A so durable closure/tombstone closes;
  complete pull.
- **Expected:** Post-pull gate/tombstone check returns `not_published`
  (`subject:'referenceId'`); link tombstoned; no delivery/cursor advance; later
  resolve `not_published`; no event after deletion.
- **Log assertion:** `warn`, `operation:'pullLiveUpdate'`, `refusal:'not_published'`,
  `subject:'referenceId'`, request id, redacted detail; no throw.

### ILK-IT-18 — Target gate/durable tombstone closes after link/copy creation
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-03`, `AV-07` / `ATK-E2E-02`, `ATK-E2E-03`.
- **Steps:** Create live link and copy A→B while B published public; close B
  publication gate/tombstone; resolve each, pull target, revalidate A.
- **Expected:** Both resolve `not_published` and tombstone end target; target pull
  `not_published` no cursor advance; listReferences drops/tombstones closed refs;
  revalidation sees durable tombstone; no cross-tenant mutation; publication sweep
  fields truthful.
- **Log assertion:** `warn` refusal logs `not_published` for resolve/pull with
  `subject:'referenceId'`, request id, redacted detail; no throw.

### ILK-IT-19 — Publication closure/tombstone, retention and sweep-field truthfulness
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-07`, `AV-09` / `ATK-E2E-03`, `ATK-E2E-05`.
- **Steps:** Create link A→B; `requestWikiDeletion` B commits durable closure/tombstone;
  run sweep; inspect publication `tombstonePropagation`/`completionBlockedBy`/
  `interlink_resolution_fence`; A resolve/list/pull with targetAccess B; A
  `revalidateReferences`; advance clock past `retention_window_days` 30.
- **Expected:** A access sees `not_published` and tombstones/drops within A tenant
  only; tombstone `retentionWindowDays:30`, `purgeAfter` at +30d; retained/auditable
  until window, hard-purged after window (`state:'purged'`) via bounded
  revalidation; publication sweep reports truthful `tombstonePropagation`/
  `completionBlockedBy`; interlink never mutates B/A cross-tenant records and never
  claims global sweep completion.
- **Log assertion:** `warn` gate/tombstone refusal `not_published`, operation
  `resolveReference`/`revalidateReferences`, `subject:'referenceId'`, request id,
  redacted detail; no throw.

### ILK-IT-20 — Target authority revoked mid-flight
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-05` / `ATK-E2E-05`.
- **Steps:** Create link A→B; pull target with targetAccess authority B; after
  batch returns before post-check, revoke B ACL/authority in identity fixture.
- **Expected:** Post-pull revalidation returns `forbidden subject=targetWikiId`;
  no delivery/cursor; link remains active; no token logged.
- **Log assertion:** `warn`, `operation:'pullLiveUpdate'`, `refusal:'forbidden'`,
  `subject:'targetWikiId'`, request id, redacted detail; no throw.

### ILK-IT-21 — Publication/catalog/transport unavailable or timeout
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10` / `ATK-E2E-07`.
- **Steps:** Inject `upstream_unavailable`/timeout at `request_timeout_seconds` from
  publication gate, feed pull, catalog query, and transport in createLiveLink,
  createCopy, resolveReference, pullLiveUpdate, revalidateReferences.
- **Expected:** Propagates `upstream_unavailable` unchanged with exact subject:
  createLiveLink source gate `sourceWikiId`; createCopy catalog/transport
  `targetWikiId`; resolveReference/pullLiveUpdate `referenceId`; revalidate
  `wikiId`; no record/tombstone/cursor advance/catalog write; active refs remain.
- **Log assertion:** `error`, `event:'interlink.refusal'`,
  `refusal:'upstream_unavailable'`, operation matching call, exact subject above,
  request id, redacted detail no upstream payload; no throw.

### ILK-IT-22 — Pruned/gap cursor resync or cursor_invalid
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10`, `AV-09` / `ATK-E2E-07`, `ATK-E2E-05`.
- **Steps:** Create live link A→B; publication feed returns `resync_required` for
  pruned bound cursor and separately `cursor_invalid` for malformed/foreign/unbound
  cursor; call `pullLiveUpdate`; call `resyncLiveLink` (targetAccess B) which resets
  cursors and requests `resyncPublishedFeed`/transport baseline reset; fresh event
  then pulled.
- **Expected:** Pull returns exact `resync_required`/`cursor_invalid` with no
  deliveries/cursor advance/mutation; `resyncLiveLink` resets cursors/last
  sequence/delivery and baseline without fabricated events; fresh pull delivers only
  new event; event-log bounds 10000 rows/67108864 bytes enforced by publication; no
  append across gap.
- **Log assertion:** `warn` logs exact `resync_required`/`cursor_invalid`/`subject:
  'referenceId'`, request id, redacted detail; no throw.

### ILK-IT-23 — Partial delivery, retry bound and duplicate idempotency
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10` / `ATK-E2E-07`.
- **Steps:** Create link A→B; publication outbox batch events 1,2,3; inject
  `fault.interlink.delivery` at event 2; pull source; retry; replay event 3; separately
  repeat first-event fault to `interlink_delivery_retry_max=5` and pull again.
- **Expected:** First pull ok partial deliveries `[event1]`, cursor event1,
  `delivery.state:'retrying'`, attempts 1, lastRefusal `internal_error`; retry
  delivers 2,3/cursor event3; duplicate event3 same `deliveryId` suppressed/no double
  advance; at attempt 5 state `failed`; next pull `internal_error` refusal no cursor
  advance until `resyncLiveLink`. No uncaught throw.
- **Log assertion:** Fault pulls log `error`, `event:'interlink.live_link.delivery_failed'`,
  `operation:'pullLiveUpdate'`, `refusal:'internal_error'`, `subject:'referenceId'`;
  failed-state pull logs `event:'interlink.refusal'`, `refusal:'internal_error'`,
  subject referenceId; request id, redacted detail.

### ILK-IT-24 — Real-time outbox events and batched notifications (D-19)
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-18` / `ATK-E2E-10`.
- **Steps:** Resolve live link and copy; inspect disclosure.
- Attempt caller overrides `cadenceSeconds`/`notificationBatchDelaySeconds`.
  Script publication outbox events with real-time release and notification batching
  default; pull source.
- **Expected:** Live disclosure `eventDelivery:'real_time_outbox'`,
  `changeEventMaxDelaySeconds:0`, `notificationDelivery:'batched'`,
  `notificationBatchDelaySeconds:300` default configurable, `EX-04`; copy
  `eventDelivery:'none'`, `notificationDelivery:'not_applicable'`. Overrides refused
  `validation_error` exact field; real-time events returned without added delay;
  notifications batched separately at 300s default; real-time outbox and batching
  are separate concrete behaviors.
- **Log assertion:** `warn` override logs `validation_error` exact field, request id,
  redacted detail; no throw.

### ILK-IT-25 — Retention 30 days default, configurable; truthful tombstone/purge (D-17/D-29)
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-07` / `ATK-E2E-03`.
- **Steps:** Close target gate/tombstone; trigger tombstone via resolve/list/revalidate;
  assert tombstone fields; advance clock to 29d (still retained) and 30d
  (`purgeAfter`) then revalidate.
- **Expected:** Tombstone `retentionWindowDays:30`, `purgeAfter` at +30d (configurable
  deployment value honored); before window inaccessible `not_published` and audit
  list shows tombstone; after window bounded revalidation hard-purges and reports
  `state:'purged'`; no early purge; publication sweep `tombstonePropagation`/
  `completionBlockedBy` truthful; no cross-tenant mutation assumption.
- **Log assertion:** `warn` gate/tombstone refusal `not_published`, operation,
  subject referenceId, request id, redacted detail; no throw.

### ILK-IT-26 — Client-encrypted wikis backup-only; encryption_lift_required (D-25)
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-03`, `AV-06` / `ATK-E2E-02`.
- **Steps:** Configure `client_no_escrow` and `client_escrow_wrapped` wikis. Attempt
  source operation with client-encrypted authority and target operation where
  publication gate returns `encryption_lift_required`; attempt createLiveLink,
  createCopy, resolve, list, pull. Then simulate identity encryption lift to `public`
  and publication gate allowed; create link/copy.
- **Expected:** Every client-encrypted source/target attempt returns canonical
  `encryption_lift_required` (`subject: sourceWikiId` for source, `targetWikiId` for
  target) with no record/content/vector/cursor/tombstone mutation; client-encrypted
  wikis are backup-only, not indexed/referenced/cited/discovered; client owns vector
  indexing; after lift, normal public published flow succeeds. No `not_published`
  conversion.
- **Log assertion:** `warn`, `event:'interlink.refusal'`,
  `refusal:'encryption_lift_required'`, operation matching call, subject
  source/target wikiId, request id, redacted detail; no throw.

### ILK-IT-27 — Delivery fault on first event (ok partial retrying)
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10` / `ATK-E2E-07`.
- **Steps:** Batch 3 events, fault `fault.interlink.delivery` at event 0; pull; retry
  cleared.
- **Expected:** Faulted pull ok partial `deliveries:[]`, cursor unchanged, state
  `retrying`, attempts 1, lastRefusal `internal_error`; retry delivers all 3 with
  deterministic ids and advances cursor; no duplicates/uncaught throw.
- **Log assertion:** `error`, `event:'interlink.live_link.delivery_failed'`,
  `operation:'pullLiveUpdate'`, `refusal:'internal_error'`, `subject:'referenceId'`,
  request id, redacted detail; no throw.

### ILK-IT-28 — Cross-tenant isolation during durable tombstone
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-02`, `AV-07` / `ATK-E2E-01`, `ATK-E2E-03`.
- **Steps:** A owns ref to B; close B gate/tombstone; A resolve/list/pull/revalidate;
  B operations; cross-tenant resolve with B authority.
- **Expected:** A only mutates A tenant refs (tombstones/drops/sets purge), B only B;
  durable tombstone from publication consulted every access; cross-tenant resolve
  `wiki_not_found subject=referenceId`; no cross-tenant mutation/transaction assumed;
  publication owns truthful sweep fields.
- **Log assertion:** `warn` cross-tenant resolve `refusal:'wiki_not_found'`,
  `operation:'resolveReference'`, `subject:'referenceId'`; no throw.

### ILK-IT-29 — Target-end capability binding via identity cross-tenant operations (D-26)
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-05`, `AV-02` / `ATK-E2E-05`, `ATK-E2E-01`.
- **Steps:** Create link A→B with targetTenantId `tenant-B`. Call
  `issueCapabilityLinkGrant` with source A owner authority, `wikiId:'wiki-A'`,
  exact `targetTenantId:'tenant-B'`, `targetWikiId:'wiki-B'`,
  `targetReference: referenceId`, `bindingScope:'interlink.reference'`; identity
  fake returns `CrossTenantCapabilityBindingIssued` with `binding.bindingId`.
  Resolve with `resolveCapabilityLink` `sharedWikiId:'wiki-B'`, token,
  `targetTenantId:'tenant-B'`, `bindingScope:'interlink.reference'`; pull target
  with `TargetEndAccess.mode:'capability'`, exact target fields; revoke with
  `revokeCapabilityLinkGrant` `wikiId:'wiki-A'`, `bindingId`; resolve again.
- **Expected:** Issue ok `ownership:'cross_tenant'` with imported
  `CrossTenantCapabilityBindingRecord` (exact targetTenantId/targetWikiId/
  targetReference/scope/bindingId) + local `CrossTenantCapabilityLinkProjection`
  + token shown once; interlink stores no target-owned grant row/token; identity
  owns row. Resolve calls `verifyCrossTenantCapabilityBinding` with exact token/
  targetTenantId/targetWikiId/targetReference/scope, returns ok
  `ownership:'cross_tenant'` binding/scope/disclosure. Target capability pull
  verifies via identity exact target fields + `CrossInstanceTransportPort`
  succeeds. Revoke calls `revokeCrossTenantCapabilityBinding` with source A
  authority/sourceWikiId/bindingId; resolve again `capability_revoked` no content/
  cursor; no local cross-tenant lookup/mutation; no stateless JWT.
- **Log assertion (after revoke):** `warn`, `event:'interlink.refusal'`,
  `operation:'resolveCapabilityLink'`, `refusal:'capability_revoked'`,
  `subject:'referenceId'`, request id, redacted detail no token; no throw.

### ILK-IT-30 — Cross-instance transport and authority-free public gates (D-26)
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-03`, `AV-05`, `AV-09` / `ATK-E2E-02`, `ATK-E2E-05`.
- **Steps:** Configure remote published public wiki B; use `CrossInstanceTransportPort`
  outbound for public gate checks with `PublicPublicationGatePath`
  (`searchability`/`reference`/`citation`/`vector_egress`), catalog page, change
  page, target authority fetch (exact targetTenantId/targetWikiId/targetReference/
  scope where capability); createLiveLink/createCopy/continueCopy/resolveReference/
  pullLiveUpdate target; attempt `discoverability`/`citability` paths on
  authority-free gate; inject `fault.interlink.transport` on a later call. Probe
  citation gate is never called for `vector_egress`.
- **Expected:** Outbound published-only calls succeed for published public B; catalog
  pages public-only no embeddings; change pages real-time outbox; target access
  resolved via identity cross-tenant verify/authority fetch with exact fields;
  authority-free public gates accept only `PublicPublicationGatePath`
  (discoverability/citability rejected/never accepted; citation never for
  `vector_egress`); no inbound push into NAT'd local; fault
  `fault.interlink.transport` → `upstream_unavailable` no delivery/cursor/mutation;
  `not_published`/`encryption_lift_required` propagate.
- **Log assertion:** Transport fault `error`, `operation` matching call,
  `refusal:'upstream_unavailable'`, subject targetWikiId/referenceId, request id,
  redacted detail no raw path/URL/token; no throw.

### ILK-IT-31 — Event-log bounds and pruned cursor resync (D-30)
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10` / `ATK-E2E-07`.
- **Steps:** Create link A→B; publication feed bounds `publication_event_log_rows_max=10000`,
  `publication_event_log_bytes_max=67108864`; return bounded batch within
  `api_page_size_max`; pull source; then return `resync_required` for pruned bound
  cursor and `cursor_invalid` for malformed/foreign/unbound cursor; call
  `resyncLiveLink` then pull fresh.
- **Expected:** Valid batch delivers within bounded page/cursor advances; pruned
  cursor `resync_required` propagated unchanged; malformed/foreign/unbound
  `cursor_invalid` propagated unchanged; no cursor advance/mutation on refusals;
  `resyncLiveLink` resets baseline/cursors via `resyncPublishedFeed`; no invented
  row/byte cap; no unbounded storage/queue; exact canonical limits used.
- **Log assertion:** `warn` logs exact `resync_required`/`cursor_invalid`, operation
  `pullLiveUpdate`, subject referenceId, request id, redacted detail; no throw.

### ILK-IT-32 — Cross-tenant tombstone propagation and honest sweep completion (D-29)
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-07`, `AV-09` / `ATK-E2E-03`, `ATK-E2E-05`.
- **Steps:** A→B reference; request deletion/run sweep B; inspect B publication
  `tombstonePropagation`/`completionBlockedBy`/`interlink_resolution_fence`; A
  resolve/list/pull/revalidate with publication durable tombstone.
- **Expected:** B sweep fields are truthful publication-owned (`tombstonePropagation`
  propagated/recorded_lazy per publication rules, `completionBlockedBy` reflects
  in_progress/complete state); A sees durable tombstone `not_published` and tombstones/
  drops/drops A refs; A bounded revalidation reports only A tenant results; no
  cross-tenant mutation/transaction assumption; interlink never falsely claims global
  sweep completion.
- **Log assertion:** `warn` tombstone refusal `not_published`, operation
  resolve/list/revalidate, subject referenceId/wikiId, request id, redacted detail;
  no throw.

### ILK-IT-33 — Request body oversize
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10` / `ATK-E2E-07`.
- **Steps:** `createLiveLink` body > `json_request_body_bytes_max`.
- **Expected:** `payload_too_large field=body` before mutation/dependency call.
- **Log assertion:** `warn`, `operation:'createLiveLink'`,
  `refusal:'payload_too_large'`, `field:'body'`, request id, redacted detail; no throw.

### ILK-IT-34 — Malformed/foreign local cursor
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10` / `ATK-E2E-07`.
- **Steps:** `listReferences` with malformed local cursor and foreign-tenant cursor.
- **Expected:** Both `cursor_invalid field=cursor`, no rows returned, no silent restart,
  no mutation.
- **Log assertion:** `warn`, `operation:'listReferences'`, `refusal:'cursor_invalid'`,
  `field:'cursor'`, request id, redacted detail; no throw.

### ILK-IT-35 — Catalog payload_too_large propagated on copy
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10` / `ATK-E2E-07`.
- **Steps:** Catalog returns `payload_too_large` for copy page; `createCopy`.
- **Expected:** Propagates `payload_too_large subject=targetWikiId`; no copy record.
- **Log assertion:** `warn`, `operation:'createCopy'`, `refusal:'payload_too_large'`,
  `subject:'targetWikiId'`, request id, redacted detail; no throw.

### ILK-IT-36 — Limit out of bounds
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-10` / `ATK-E2E-07`.
- **Steps:** `createCopy limit:0`/`api_page_size_max+1`; `listReferences limit:0`.
- **Expected:** `validation_error field=limit`, no dependency/store mutation.
- **Log assertion:** `warn`, operations createCopy/listReferences,
  `refusal:'validation_error'`, `field:'limit'`, request id, redacted detail; no throw.

### ILK-IT-37 — Private source wiki not referenced
- **Parity:** `P1-PARITY`; **Vectors/battery:** `AV-03` / `ATK-E2E-02`.
- **Steps:** `createLiveLink` with private source A (source gate `not_published`).
- **Expected:** `not_published subject=sourceWikiId`; no record/mutation/oracle.
- **Log assertion:** `warn`, `operation:'createLiveLink'`,
  `refusal:'not_published'`, `subject:'sourceWikiId'`, request id, redacted detail; no throw.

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
