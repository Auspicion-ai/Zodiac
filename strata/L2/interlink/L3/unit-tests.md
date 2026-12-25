# L3 — `interlink` unit tests (`ILK-UT-nn`)

**Component:** `interlink` (prefix `ILK`, wave 5)
**Contract under test:** `strata/L2/interlink/interface.md` and planned
signatures in `strata/L2/interlink/L3/design.md`. Canonical refusals, limits,
fault points and vectors come from `strata/canonical/*.json`.

## 1. Harness and fixtures

- **Unit harness:** in-process TypeScript test runner with fake port adapters; no
  network/engine/real DB. Every operation awaited in rejection trap asserting no
  uncaught throw/unhandled rejection.
- **Deterministic clock/ids:** fixed `2026-12-23T00:00:00.000Z` clock with advance
  hook; ids `reference-0001`, `binding-0001`, `subscription-0001`,
  deterministic `deliveryId`; cursors `cur-1`, `cur-2`, catalog cursors
  `cat-cur-1`, `cat-cur-2`; `requestId`/`correlationId` `req-0001`/`corr-0001`.
- **Fixed bytes:** tokens `tok-valid-0001`, `tok-oversize` =
  `'a'.repeat(capability_token_bytes_max+1)`, malformed `''`, tampered
  `tok-tampered-9999`, JWT-shaped `eyJhbGciOiJub25lIn0.e30.sig`; public catalog
  items `item-1`,`item-2` payload `{title:'Public note'}`; oversize body
  `'x'.repeat(json_request_body_bytes_max+1)`; event-log bounds fixtures rows
  10000/bytes 67108864.
- **Fake `IdentityPort`:** two tenants; ACLs; source-owned grant rows; identity-
  owned cross-tenant capability grant-row binding lookup/issue fixtures; token
  hashes; encryption levels (`public`, `client_no_escrow`,
  `client_escrow_wrapped`) and lift hook; `issueCapabilityGrant` returns
  `{grant:{grantId:'grant-0001',...}, token:'tok-valid-0001'}`; call counters.
- **Fake `PublicationPort`:** publication/closure state; durable tombstone
  `checkPublicAvailability`; authority-free public gates per path
  (`searchability`/`reference`/`citation`/`vector_egress`) recording calls;
  `checkPublicationGate` authority gate returning `PublicationGateDecision`;
  `checkPublicPublicationGate` accepting `PublicPublicationGatePath`
  (`searchability`/`reference`/`citation`/`vector_egress`, rejecting
  discoverability/citability); outbox `pullPublishedChanges` batches (real-time,
  `0s` delay), `resync_required`, `cursor_invalid`, `upstream_unavailable`,
  `encryption_lift_required`; `resyncPublishedFeed` returning `FeedBaseline`;
  `getPublicationTombstone`/`recordTombstonePropagation`; deletion sweep
  `tombstonePropagation`/`completionBlockedBy`/`interlink_resolution_fence`.
- **Fake `CatalogPort`:** `queryCatalogPublic` public pages/`nextCursor`/refusals;
  asserts `includeVectors:false`, no embedding query, no private query/write.
- **Fake `CrossInstanceTransportPort`:** outbound published catalog/change pages,
  public gates, authority fetch; no inbound push; `fault.interlink.transport`
  injectable; asserts citation gate never called for `vector_egress`.
- **Fault seam:** `fault.interlink.delivery` injectable at event index; retry
  bound `interlink_delivery_retry_max=5`; store transaction rollback; redaction
  scanner checks no token/payload/path/URL/stack trace and detail ≤
  `log_detail_bytes_max=4096`.

### Shared log assertion contract

Every invalid/refusal case asserts one structured record with
`subsystem:'interlink'`, `event:'interlink.refusal'`, listed `level`,
`operation`, canonical `refusal`, `field`/`subject`, non-empty
`requestId`/`correlationId`, redacted `detail` bounded by
`log_detail_bytes_max`, unchanged persisted state, no uncaught throw/unhandled
rejection. Partial-delivery faults return ok partial and emit
`interlink.live_link.delivery_failed` with `refusal:'internal_error'`.

## 2. Happy-path unit cases

| ID | Operation / scenario | Concrete steps and assertions | AV |
| --- | --- | --- | --- |
| ILK-UT-01 | `createLiveLink` happy | Published public A/B; A `wiki.write`; createLiveLink A→B; assert active/live_link, null cursors, disclosure exact `eventDelivery:'real_time_outbox'`, `changeEventMaxDelaySeconds:0`, `notificationDelivery:'batched'`, `notificationBatchDelaySeconds:300`, `exceptionRef:'EX-04'`; source gate + target public `reference` gate + durable tombstone checked; no citation call; no insert on failure. | `AV-09` |
| ILK-UT-02 | `createCopy` happy | createCopy A→B `CopyQuerySpec{text:'note'}`, limit 2; catalog returns 2 public items/no embeddings/`nextCursor:null`; assert copy `livenessChannel:'none'`, `notificationDelivery:'not_applicable'`, `hasMore:false`, `nextSourceCursor:null`, `complete:true`, no subscription; `includeVectors:false`; no `EX-04`. | `AV-03`, `AV-09` |
| ILK-UT-03 | `resolveReference` live happy | Active live link; resolve A; assert disclosure exact real-time/batched/EX-04, no content; source gate, target public gate, durable `checkPublicAvailability` called. | `AV-09`, `AV-18` |
| ILK-UT-04 | `resolveReference` copy happy | Active copy; resolve A; snapshot public items/no embedding, `livenessLeak:'none'`, `eventDelivery:'none'`, `notificationDelivery:'not_applicable'`, no `EX-04`; gates/durable tombstone revalidated. | `AV-03`, `AV-09` |
| ILK-UT-05 | `resolveCapabilityLink` source-owned happy | Active source-owned binding `(ref, wiki-A, grant-0001)`; resolve token shared A; ok `ownership:'source_owned'` grant/role/scope/disclosure; identity called once; no token returned. | `AV-05` |
| ILK-UT-06 | `pullLiveUpdate` source happy | Live link null source cursor; publication outbox batch events 1,2 `nextCursor:'cur-2'`; pull source; 2 deliveries deterministic ids, cursor `cur-2`, last seq 2, delivery idle; source gate/durable tombstone pre/post; real-time event timing no artificial delay. | `AV-09`, `AV-18` |
| ILK-UT-07 | `pullLiveUpdate` target happy via transport | Target published public B; pull target uses `CrossInstanceTransportPort.fetchPublishedChanges` (outbound, no inbound push); authority/capability access resolved/revalidated pre/post (target capability exact targetTenantId/targetWikiId/targetReference/scope via identity); returns deliveries deterministic ids, target cursor advances, source untouched; authority-free gate paths only `PublicPublicationGatePath` (discoverability/citability rejected; no citation for vector_egress). | `AV-05`, `AV-09` |
| ILK-UT-08 | `resyncLiveLink` happy | Live link with cursors + retrying state; resyncLiveLink A `wiki.write`; resets both cursors, last sequence 0, delivery idle, active; calls `resyncPublishedFeed` local / transport baseline remote; no events fabricated; gates/tombstone revalidated. | `AV-10` |
| ILK-UT-09 | `revokeLiveLink` happy | Live link with source-owned binding; authority wiki.write+manage_capabilities; revoke marks reference revoked, clears cursors/delivery, revokes identity grant; idempotent second revoke; no token stored/logged. | `AV-05` |
| ILK-UT-10 | `revalidateReferences` happy | Tenant A refs active/tombstoned/expired-tombstone; revalidate limit 10: active remains, closed source -> tombstoned reason publication_gate_closed retentionWindowDays 30 purgeAfter set, tombstone with purgeAfter<=now -> state purged removed; no counts; no cross-tenant mutation; durable tombstone consulted. | `AV-07`, `AV-09` |
| ILK-UT-11 | `issueCapabilityLinkGrant` source happy | A manage authority; active source-owned link; issue on source A; ok `ownership:'source_owned'` binding active scope read, grantId=`issued.grant.grantId`, token=`issued.token`; persisted/log contain no token; token returned once. | `AV-05`, `AV-01` |
| ILK-UT-12 | `revokeCapabilityLinkGrant` happy | Active source-owned binding; revoke with A manage authority; identity revoke called with grantId; binding revoked; second revoke idempotent; no token logged. | `AV-05` |
| ILK-UT-13 | `listReferences` happy | Three refs active/revoked/tombstoned; list limit 2 + cursor; deterministic pages, tombstoned visible while retained, purged excluded; durable tombstone checked and closed refs tombstoned/dropped; no totals/tokens/payloads; no cross-tenant mutation. | `AV-05`, `AV-07` |
| ILK-UT-14 | `listCapabilityLinkGrants` happy | Two source-owned bindings; list limit 1 + cursor; binding fields only, no token/totals; read-only; no target-owned rows stored. | `AV-05` |
| ILK-UT-15 | `continueCopy` happy | Copy limit 1 returns item1 + `nextCursor:'cat-cur-2'`; assert `hasMore:true`, `nextSourceCursor:'cat-cur-2'`, `complete:false`; continueCopy limit 1 via local/transport returns item2 + null; items [item1,item2], `complete:true`; stored non-embedding query reused; no unbounded loop. | `AV-03`, `AV-09` |
| ILK-UT-16 | Copy no-liveness/EX-04/disclosure control | Resolve copy; assert `livenessLeak:'none'`, `livenessChannel:'none'`, `eventDelivery:'none'`, `notificationDelivery:'not_applicable'`, no `EX-04`; live link separate disclosure exact realtime/batched/EX-04; audit info `interlink.reference.resolved`, no refusal, requestId/correlationId present. | `AV-09` |

## 3. Malformed and invalid unit cases (deterministic, one scenario each)

| ID | Operation / exact scenario | Concrete assertion | Log assertion (exact) | AV |
| --- | --- | --- | --- | --- |
| ILK-UT-17 | `createLiveLink` missing `targetWikiId` | `validation_error field:'targetWikiId'`; no dependency call/insert. | `warn`, `event:'interlink.refusal'`, `refusal:'validation_error'`, `field:'targetWikiId'` | `AV-10` |
| ILK-UT-18 | `createLiveLink` extra key `extra` | `validation_error field:'extra'`; no dependency call/insert. | `warn`, `refusal:'validation_error'`, `field:'extra'` | `AV-10` |
| ILK-UT-19 | `createLiveLink` `direction:'remote_to_local'` | `validation_error field:'direction'`; no dependency call/insert. | `warn`, `refusal:'validation_error'`, `field:'direction'` | `AV-10` |
| ILK-UT-20 | `createLiveLink` self-reference | `validation_error field:'targetWikiId'`; no gate call/insert. | `warn`, `refusal:'validation_error'`, `field:'targetWikiId'` | `AV-10` |
| ILK-UT-21 | `createLiveLink` source gate closed | `not_published subject:'sourceWikiId'`; no insert. | `warn`, `refusal:'not_published'`, `subject:'sourceWikiId'` | `AV-03` |
| ILK-UT-22 | `createLiveLink` target gate closed | `not_published subject:'targetWikiId'`; no insert. | `warn`, `refusal:'not_published'`, `subject:'targetWikiId'` | `AV-03` |
| ILK-UT-23 | `createLiveLink` client-encrypted source (D-25) | Source `client_no_escrow`/`client_escrow_wrapped` authority -> `encryption_lift_required subject:'sourceWikiId'`; no record/content/vector/cursor/tombstone mutation. | `warn`, `event:'interlink.refusal'`, `refusal:'encryption_lift_required'`, `subject:'sourceWikiId'` | `AV-03`, `AV-06` |
| ILK-UT-24 | `createLiveLink` client-encrypted target (D-25) | Publication public reference gate returns `encryption_lift_required` -> propagates `encryption_lift_required subject:'targetWikiId'`; no record/content/vector/cursor mutation; not converted to `not_published`. | `warn`, `refusal:'encryption_lift_required'`, `subject:'targetWikiId'` | `AV-03`, `AV-06` |
| ILK-UT-25 | `createLiveLink` targetAccess authority wrong wiki | `wiki_not_found subject:'targetWikiId'`; no insert. | `warn`, `refusal:'wiki_not_found'`, `subject:'targetWikiId'` | `AV-02` |
| ILK-UT-26 | `createCopy` missing `query` | `validation_error field:'query'`; no catalog/transport call/insert. | `warn`, `refusal:'validation_error'`, `field:'query'` | `AV-10` |
| ILK-UT-27 | `createCopy` `query.embedding` supplied | `validation_error field:'query.embedding'`; no catalog/transport call/insert; EX-05 absence kept. | `warn`, `refusal:'validation_error'`, `field:'query.embedding'` | `AV-10` |
| ILK-UT-28 | `createCopy` recursive `query` | `validation_error field:'query'`; bounded work, no insert. | `warn`, `refusal:'validation_error'`, `field:'query'` | `AV-10` |
| ILK-UT-29 | `createCopy` `limit:0` | `validation_error field:'limit'`; no catalog/transport call. | `warn`, `refusal:'validation_error'`, `field:'limit'` | `AV-10` |
| ILK-UT-30 | `createCopy` catalog returns `payload_too_large` | Propagated `payload_too_large subject:'targetWikiId'`; no record. | `warn`, `refusal:'payload_too_large'`, `subject:'targetWikiId'` | `AV-10` |
| ILK-UT-31 | `createCopy` target gate closed | `not_published subject:'targetWikiId'`; no record. | `warn`, `refusal:'not_published'`, `subject:'targetWikiId'` | `AV-03` |
| ILK-UT-32 | `resolveReference` unknown reference id | `wiki_not_found subject:'referenceId'`; no leak. | `warn`, `refusal:'wiki_not_found'`, `subject:'referenceId'` | `AV-03` |
| ILK-UT-33 | `resolveReference` revoked reference | `forbidden subject:'referenceId'`; no content/state change. | `warn`, `refusal:'forbidden'`, `subject:'referenceId'` | `AV-05` |
| ILK-UT-34 | `resolveReference` tombstoned reference | `not_published subject:'referenceId'`; no content/state change. | `warn`, `refusal:'not_published'`, `subject:'referenceId'` | `AV-03` |
| ILK-UT-35 | `resolveReference` publication `upstream_unavailable` | Propagated `upstream_unavailable subject:'referenceId'`; no tombstone, active. | `error`, `refusal:'upstream_unavailable'`, `subject:'referenceId'` | `AV-10` |
| ILK-UT-36 | `resolveReference` client-encrypted target gate (D-25) | Target public reference gate returns `encryption_lift_required` -> propagates subject referenceId/targetWikiId; no content/tombstone/cursor. | `warn`, `refusal:'encryption_lift_required'`, `subject:'referenceId'` | `AV-03`, `AV-06` |
| ILK-UT-37 | `resolveReference` target gate/durable tombstone closes | `not_published subject:'referenceId'`; tombstone reason publication_gate_closed end target, retentionWindowDays 30, purgeAfter set; no content. | `warn`, `refusal:'not_published'`, `subject:'referenceId'` | `AV-07` |
| ILK-UT-38 | `resolveCapabilityLink` empty token | `capability_invalid field:'capabilityToken'`; identity call count 0; no content. | `warn`, `refusal:'capability_invalid'`, `field:'capabilityToken'` | `AV-05` |
| ILK-UT-39 | `resolveCapabilityLink` oversize token | `capability_invalid field:'capabilityToken'`; identity call count 0. | `warn`, `refusal:'capability_invalid'`, `field:'capabilityToken'` | `AV-10` |
| ILK-UT-40 | `resolveCapabilityLink` revoked token row | Propagated `capability_revoked subject:'referenceId'`; no content/cursor. | `warn`, `refusal:'capability_revoked'`, `subject:'referenceId'` | `AV-05` |
| ILK-UT-41 | `resolveCapabilityLink` expired token row | Propagated `capability_revoked subject:'referenceId'`; no content. | `warn`, `refusal:'capability_revoked'`, `subject:'referenceId'` | `AV-05` |
| ILK-UT-42 | `resolveCapabilityLink` source binding missing/foreign | Valid token no active source binding -> `forbidden subject:'referenceId'`. | `warn`, `refusal:'forbidden'`, `subject:'referenceId'` | `AV-05` |
| ILK-UT-43 | `resolveCapabilityLink` target cross-tenant verify missing (D-26) | Calls `verifyCrossTenantCapabilityBinding` with token, exact `targetTenantId`/`targetWikiId`/`targetReference`/`scope`; identity returns no active binding -> `forbidden subject:'referenceId'`; no local target binding store/lookup. | `warn`, `refusal:'forbidden'`, `subject:'referenceId'` | `AV-05` |
| ILK-UT-44 | `resolveCapabilityLink` source gate closes | `not_published subject:'referenceId'`; tombstone publication_gate_closed source. | `warn`, `refusal:'not_published'`, `subject:'referenceId'` | `AV-07` |
| ILK-UT-45 | `pullLiveUpdate` target client-encrypted gate (D-25) | Target public gate returns `encryption_lift_required` -> propagates subject targetWikiId/referenceId; no delivery/cursor mutation. | `warn`, `refusal:'encryption_lift_required'`, `subject:'targetWikiId'` | `AV-03`, `AV-06` |
| ILK-UT-46 | `pullLiveUpdate` `targetAccess` wrong shape | `{mode:'other'}` -> `validation_error field:'targetAccess'`; no pull. | `warn`, `refusal:'validation_error'`, `field:'targetAccess'` | `AV-10` |
| ILK-UT-47 | `pullLiveUpdate` target capability cross-tenant verify missing (D-26) | Calls `verifyCrossTenantCapabilityBinding` with token, exact `targetTenantId`/`targetWikiId`/`targetReference`/`scope`; identity returns no active binding -> `forbidden subject:'referenceId'`; no delivery/cursor; no local target binding rows. | `warn`, `refusal:'forbidden'`, `subject:'referenceId'` | `AV-05` |
| ILK-UT-48 | `pullLiveUpdate` `limit:0` | `validation_error field:'limit'`; no pull. | `warn`, `refusal:'validation_error'`, `field:'limit'` | `AV-10` |
| ILK-UT-49 | `pullLiveUpdate` extra key `cadenceSeconds` | `validation_error field:'cadenceSeconds'`; no cadence override. | `warn`, `refusal:'validation_error'`, `field:'cadenceSeconds'` | `AV-18` |
| ILK-UT-50 | `pullLiveUpdate` `end:'both'` | `validation_error field:'end'`; no pull. | `warn`, `refusal:'validation_error'`, `field:'end'` | `AV-10` |
| ILK-UT-51 | `pullLiveUpdate` on copy reference | `validation_error field:'kind'`; copy unchanged, no publication/transport pull. | `warn`, `refusal:'validation_error'`, `field:'kind'` | `AV-09` |
| ILK-UT-52 | `pullLiveUpdate` on revoked reference | `forbidden subject:'referenceId'`; no pull/cursor. | `warn`, `refusal:'forbidden'`, `subject:'referenceId'` | `AV-05` |
| ILK-UT-53 | `pullLiveUpdate` on tombstoned reference | `not_published subject:'referenceId'`; no pull/cursor. | `warn`, `refusal:'not_published'`, `subject:'referenceId'` | `AV-07` |
| ILK-UT-54 | `pullLiveUpdate` gate/durable tombstone closes mid-flight | Post-pull `not_published subject:'referenceId'`; tombstone; zero deliveries; cursor unchanged. | `warn`, `refusal:'not_published'`, `subject:'referenceId'` | `AV-07` |
| ILK-UT-55 | `pullLiveUpdate` publication `resync_required` (pruned bound cursor) | Propagated `resync_required subject:'referenceId'`; zero deliveries/cursor unchanged/active. | `warn`, `refusal:'resync_required'`, `subject:'referenceId'` | `AV-10` |
| ILK-UT-56 | `pullLiveUpdate` publication `cursor_invalid` (malformed/foreign/unbound) | Propagated `cursor_invalid subject:'referenceId'`; zero deliveries/cursor unchanged. | `warn`, `refusal:'cursor_invalid'`, `subject:'referenceId'` | `AV-10` |
| ILK-UT-57 | `pullLiveUpdate` publication `upstream_unavailable` | Propagated `upstream_unavailable subject:'referenceId'`; no cursor/tombstone. | `error`, `refusal:'upstream_unavailable'`, `subject:'referenceId'` | `AV-10` |
| ILK-UT-58 | `pullLiveUpdate` target authority revoked mid-flight | Post-pull target reauthorize `forbidden subject:'targetWikiId'`; no delivery/cursor; active. | `warn`, `refusal:'forbidden'`, `subject:'targetWikiId'` | `AV-05` |
| ILK-UT-59 | `pullLiveUpdate` delivery fault first event | Fault event 0 -> ok partial deliveries `[]`, cursor unchanged, state retrying, attempts 1, lastRefusal `internal_error`; no throw. | `error`, `event:'interlink.live_link.delivery_failed'`, `refusal:'internal_error'`, `subject:'referenceId'` | `AV-10` |
| ILK-UT-60 | `pullLiveUpdate` partial delivery + duplicate retry | Batch 3, fault event 2 -> ok partial [event1], cursor event1, retrying attempts1; retry delivers 2,3; replay event2 same deliveryId suppressed; no double advance. | `error`, `event:'interlink.live_link.delivery_failed'`, `refusal:'internal_error'`, subject referenceId (fault only) | `AV-10` |
| ILK-UT-61 | `pullLiveUpdate` retry bound exhaustion | Repeat fault to `interlink_delivery_retry_max=5`; final ok partial state failed attempts 5 lastRefusal internal_error; no cursor beyond acknowledged. | `error`, `event:'interlink.live_link.delivery_failed'`, `refusal:'internal_error'`, `subject:'referenceId'` | `AV-10` |
| ILK-UT-62 | `pullLiveUpdate` in failed delivery state | Further pull refusal `internal_error subject:'referenceId'`; cursor unchanged until resyncLiveLink. | `error`, `event:'interlink.refusal'`, `refusal:'internal_error'`, `subject:'referenceId'` | `AV-10` |
| ILK-UT-63 | `resyncLiveLink` on copy | `validation_error field:'kind'`; no cursor change. | `warn`, `refusal:'validation_error'`, `field:'kind'` | `AV-10` |
| ILK-UT-64 | `resyncLiveLink` on revoked reference | `validation_error field:'state'`; no reset. | `warn`, `refusal:'validation_error'`, `field:'state'` | `AV-10` |
| ILK-UT-65 | `resyncLiveLink` on tombstoned reference | `not_published subject:'referenceId'`; no reset. | `warn`, `refusal:'not_published'`, `subject:'referenceId'` | `AV-07` |
| ILK-UT-66 | `resyncLiveLink` target client-encrypted gate (D-25) | Target public gate `encryption_lift_required` -> propagates `encryption_lift_required subject:'targetWikiId'`; no reset/mutation. | `warn`, `refusal:'encryption_lift_required'`, `subject:'targetWikiId'` | `AV-03`, `AV-06` |
| ILK-UT-67 | `resyncLiveLink` gate/durable tombstone closes active | `not_published subject:'referenceId'`; tombstone; no cursor reset. | `warn`, `refusal:'not_published'`, `subject:'referenceId'` | `AV-07` |
| ILK-UT-68 | `revokeLiveLink` lacks `wiki.manage_capabilities` with active binding | `forbidden subject:'referenceId'`; no mutation. | `warn`, `refusal:'forbidden'`, `subject:'referenceId'` | `AV-05` |
| ILK-UT-69 | `revokeLiveLink` tombstoned reference | `not_published subject:'referenceId'`; no mutation. | `warn`, `refusal:'not_published'`, `subject:'referenceId'` | `AV-07` |
| ILK-UT-70 | `revokeLiveLink` identity revoke `upstream_unavailable` | Propagated `upstream_unavailable subject:'referenceId'`; link/binding unchanged. | `error`, `refusal:'upstream_unavailable'`, `subject:'referenceId'` | `AV-10` |
| ILK-UT-71 | `issueCapabilityLinkGrant` lacks manage authority | `forbidden subject:'wikiId'`; no identity issue/binding. | `warn`, `refusal:'forbidden'`, `subject:'wikiId'` | `AV-05` |
| ILK-UT-72 | `issueCapabilityLinkGrant` invalid `expiresAt` | `validation_error field:'expiresAt'`; no issue/binding. | `warn`, `refusal:'validation_error'`, `field:'expiresAt'` | `AV-10` |
| ILK-UT-73 | `issueCapabilityLinkGrant` target cross-tenant binding (D-26) | Calls `issueCrossTenantCapabilityBinding` with source authority/sourceWikiId, exact targetTenantId/targetWikiId/targetReference literal referenceId/scope; ok `CrossTenantCapabilityBindingIssued` (bindingId) + local `CrossTenantCapabilityLinkProjection` + token shown once; interlink stores no target-owned grant row; no local cross-tenant lookup. | No refusal; audit info `interlink.capability_link.issued`, requestId/correlationId present, redacted detail no token | `AV-05` |
| ILK-UT-74 | `revokeCapabilityLinkGrant` unknown/foreign bindingId | `bindingId` not in source-owned/cross-tenant projection -> `wiki_not_found subject:'bindingId'`; no identity revoke. | `warn`, `refusal:'wiki_not_found'`, `subject:'bindingId'` | `AV-02` |
| ILK-UT-75 | `revokeCapabilityLinkGrant` cross-tenant identity revoke unavailable | Cross-tenant projection bindingId -> calls `revokeCrossTenantCapabilityBinding` with source authority/sourceWikiId/bindingId; identity `upstream_unavailable` propagates `upstream_unavailable subject:'bindingId'`; binding not revoked. | `error`, `refusal:'upstream_unavailable'`, `subject:'bindingId'` | `AV-10` |
| ILK-UT-76 | `listReferences` malformed local cursor | `cursor_invalid field:'cursor'`; no rows. | `warn`, `refusal:'cursor_invalid'`, `field:'cursor'` | `AV-10` |
| ILK-UT-77 | `listReferences` foreign local cursor | `cursor_invalid field:'cursor'`; no rows. | `warn`, `refusal:'cursor_invalid'`, `field:'cursor'` | `AV-10` |
| ILK-UT-78 | `listReferences` invalid `kind` | `kind:'other'` -> `validation_error field:'kind'`; no rows. | `warn`, `refusal:'validation_error'`, `field:'kind'` | `AV-10` |
| ILK-UT-79 | `listReferences` wrong tenant `wikiId` | `wiki_not_found subject:'wikiId'`; no B items. | `warn`, `refusal:'wiki_not_found'`, `subject:'wikiId'` | `AV-02` |
| ILK-UT-80 | `listCapabilityLinkGrants` wrong type `referenceId:5` | `validation_error field:'referenceId'`; no rows. | `warn`, `refusal:'validation_error'`, `field:'referenceId'` | `AV-10` |
| ILK-UT-81 | `listCapabilityLinkGrants` `limit:api_page_size_max+1` | `validation_error field:'limit'`; no rows. | `warn`, `refusal:'validation_error'`, `field:'limit'` | `AV-10` |
| ILK-UT-82 | `listCapabilityLinkGrants` extra key `token` | `validation_error field:'token'`; no rows/token logged. | `warn`, `refusal:'validation_error'`, `field:'token'` | `AV-10` |
| ILK-UT-83 | `revalidateReferences` malformed cursor | `cursor_invalid field:'cursor'`; no mutation. | `warn`, `refusal:'cursor_invalid'`, `field:'cursor'` | `AV-10` |
| ILK-UT-84 | `revalidateReferences` foreign `wikiId` | `wiki_not_found subject:'wikiId'`; no cross-tenant read/mutation. | `warn`, `refusal:'wiki_not_found'`, `subject:'wikiId'` | `AV-02` |
| ILK-UT-85 | `continueCopy` with `hasMore:false` | `validation_error field:'state'`; no catalog/transport call. | `warn`, `refusal:'validation_error'`, `field:'state'` | `AV-10` |
| ILK-UT-86 | `continueCopy` catalog `cursor_invalid` | Propagated `cursor_invalid subject:'referenceId'`; copy unchanged. | `warn`, `refusal:'cursor_invalid'`, `subject:'referenceId'` | `AV-10` |
| ILK-UT-87 | `continueCopy` transport fault `fault.interlink.transport` | Transport fault maps `upstream_unavailable subject:'targetWikiId'`; copy unchanged, no cursor mutation, no raw path/URL logged. | `error`, `refusal:'upstream_unavailable'`, `subject:'targetWikiId'` | `AV-10` |
| ILK-UT-88 | `resolveCapabilityLink` binding marked revoked (identity row active) | `capability_revoked subject:'referenceId'`; no content/mutation. | `warn`, `refusal:'capability_revoked'`, `subject:'referenceId'` | `AV-05` |
| ILK-UT-89 | `createLiveLink` over `rate_limit_requests_per_minute` | `rate_limited subject:'sourceWikiId'`; no mutation. | `warn`, `refusal:'rate_limited'`, `subject:'sourceWikiId'` | `AV-10` |
| ILK-UT-90 | `createLiveLink` `correlationId` over `correlation_id_bytes_max` | `validation_error field:'ctx.correlationId'`; no mutation. | `warn`, `refusal:'validation_error'`, `field:'ctx.correlationId'` | `AV-10` |
| ILK-UT-91 | `pullLiveUpdate` dependency/transport timeout at `request_timeout_seconds` | `upstream_unavailable subject:'referenceId'`; no cursor/tombstone. | `error`, `refusal:'upstream_unavailable'`, `subject:'referenceId'` | `AV-10` |
| ILK-UT-92 | Private/unknown/deleting/deleted/tombstoned target oracle on `createLiveLink` | Each refusal identical `not_published subject:'targetWikiId'`; no item/count/fact-sheet; no insert; no citation call. | `warn`, `event:'interlink.refusal'`, `refusal:'not_published'`, `subject:'targetWikiId'`, redacted bounded detail | `AV-03` / `ATK-E2E-02` |
| ILK-UT-93 | JWT-shaped capability token on `resolveCapabilityLink` | Identity verifies -> `capability_invalid field:'capabilityToken'`; no local JWT acceptance; no content. | `warn`, `event:'interlink.refusal'`, `refusal:'capability_invalid'`, `field:'capabilityToken'`, no token | `AV-05` / `ATK-E2E-05` |
| ILK-UT-94 | Live-link disclosure/copy no-liveness control (`EX-04`) | Live disclosure exact real-time outbox 0s/batched notifications 300s/EX-04; copy `livenessLeak:'none'`, `livenessChannel:'none'`, `eventDelivery:'none'`, `notificationDelivery:'not_applicable'`, no EX-04; copy never polls publication; no refusal log; info audit `interlink.reference.resolved` redacted. | No refusal; info audit `interlink.reference.resolved`, requestId/correlationId present, redacted detail | `AV-09`, `AV-18` / `ATK-E2E-05` |
| ILK-UT-95 | Notification batching/real-time outbox disclosure (D-19) | Live disclosure `eventDelivery:'real_time_outbox'`, `changeEventMaxDelaySeconds:0`, `notificationDelivery:'batched'`, `notificationBatchDelaySeconds:300` default configurable; pull returns real-time outbox events without added delay; notifications separate/batched; no override. | No refusal; info audit `interlink.live_link.delivered`, requestId/correlationId present, redacted detail | `AV-18` / `ATK-E2E-10` |
| ILK-UT-96 | Durable tombstone + retention 30d default/purge control (D-17/D-29) | Resolve/list/pull consult `checkPublicAvailability`; closed -> `not_published`, tombstone retained/auditable; `retentionWindowDays:30`, `purgeAfter` at +30d configurable; before window inaccessible; at/after window bounded revalidate hard-purges report `purged`; publication sweep `tombstonePropagation`/`completionBlockedBy` truthful; no cross-tenant mutation. | `warn` tombstone refusal `not_published`, operation/subject referenceId, requestId, redacted detail | `AV-07` / `ATK-E2E-03` |
| ILK-UT-97 | Redaction/log-detail bound/tenant isolation | Malformed token path logs `capability_invalid`; detail ≤ `log_detail_bytes_max=4096`; no token/cookie/body/raw-path/URL/DSN/stack trace; tenant B records unchanged after A calls. | `warn`, `event:'interlink.refusal'`, `refusal:'capability_invalid'`, `field:'capabilityToken'`, redacted bounded detail | `AV-01`, `AV-02` / `ATK-E2E-08`, `ATK-E2E-01` |
| ILK-UT-98 | External surface absence (D-24 accepted) | `InterlinkPort`/`CrossInstanceTransportPort` are internal ports only, no external route/MCP/security-configuration operation; service-api enumerates HTTP/non-security MCP with security carve-out `mcp_not_available`; interlink exposes no route. | Not applicable (positive absence assertion) | `AV-17` / `ATK-E2E-09` |
| ILK-UT-99 | Event-log bounds and pruned cursor (D-30) | Publication bounds `publication_event_log_rows_max=10000`, `publication_event_log_bytes_max=67108864`; valid batch bounded by `api_page_size_max` delivered/cursor advances; pruned bound cursor `resync_required`; malformed/foreign/unbound `cursor_invalid`; interlink propagates unchanged no cursor advance; resyncLiveLink resets baseline; no invented cap/unbounded storage. | `warn` logs exact `resync_required`/`cursor_invalid`, operation `pullLiveUpdate`, subject referenceId, requestId, redacted detail | `AV-10`, `AV-18` / `ATK-E2E-07`, `ATK-E2E-10` |

## 4. Integration-test review

All `ILK-IT-01`–`ILK-IT-37` cases in
`strata/L2/interlink/integration-cases.md` are reviewed below. All are covered
under accepted D-17–D-30; all rulings applied and no unregistered IDs remain.

| IT case | Review status | Unit coverage / exact recommendation |
| --- | --- | --- |
| ILK-IT-01 | Covered | ILK-UT-01, ILK-UT-03, ILK-UT-94; public gate/tombstone/disclosure exact. |
| ILK-IT-02 | Covered | ILK-UT-06, ILK-UT-07, ILK-UT-60, ILK-UT-95; both ends real-time outbox, cursors, notifications. |
| ILK-IT-03 | Covered | ILK-UT-02, ILK-UT-04, ILK-UT-15; public-only snapshot/continuation/no vectors. |
| ILK-IT-04 | Covered | ILK-UT-06, ILK-UT-07, ILK-UT-04; successive pulls leave copy unchanged. |
| ILK-IT-05 | Covered | ILK-UT-05, ILK-UT-11, ILK-UT-12, ILK-UT-40; source-owned projection/issued fields/revocation. |
| ILK-IT-06 | Covered | ILK-UT-13, ILK-UT-14, ILK-UT-96; pagination/tombstone-aware audit/no totals/tokens. |
| ILK-IT-07 | Covered | ILK-UT-09, ILK-UT-10, ILK-UT-33, ILK-UT-68, ILK-UT-96; revoke/revalidation/retention. |
| ILK-IT-08 | Covered | ILK-UT-03, ILK-UT-04, ILK-UT-94, ILK-UT-95; EX-04 exact realtime/batched/no override. |
| ILK-IT-09 | Covered | ILK-UT-16; missing target id validation_error field targetWikiId. |
| ILK-IT-10 | Covered | ILK-UT-21, ILK-UT-22, ILK-UT-92; uniform not_published/no oracle. |
| ILK-IT-11 | Covered | ILK-UT-34, ILK-UT-37, ILK-UT-92; closure/tombstone not_published/no fact sheet. |
| ILK-IT-12 | Covered | ILK-UT-19; remote_to_local refused before dependencies. |
| ILK-IT-13 | Covered | ILK-UT-38, ILK-UT-39, ILK-UT-93, ILK-UT-97; token size/shape/redaction. |
| ILK-IT-14 | Covered | ILK-UT-40, ILK-UT-41, ILK-UT-88; revoked/expired/binding revoked. |
| ILK-IT-15 | Covered | ILK-UT-27; embedding query refused validation_error field query.embedding. |
| ILK-IT-16 | Covered | ILK-UT-32, ILK-UT-79, ILK-UT-84, ILK-UT-97; tenant binding/no oracle. |
| ILK-IT-17 | Covered | ILK-UT-54, ILK-UT-96; post-pull durable tombstone/post-check/tombstone. |
| ILK-IT-18 | Covered | ILK-UT-34, ILK-UT-37, ILK-UT-54, ILK-UT-96; target closure/tombstone both kinds. |
| ILK-IT-19 | Covered | ILK-UT-10, ILK-UT-96; durable tombstone, retention 30d/purge, truthful sweep fields/no cross-tenant mutation. |
| ILK-IT-20 | Covered | ILK-UT-58; target authority revoked mid-flight forbidden no delivery/cursor. |
| ILK-IT-21 | Covered | ILK-UT-35, ILK-UT-57, ILK-UT-70, ILK-UT-75, ILK-UT-87, ILK-UT-91; outage/transport/timeout no tombstone. |
| ILK-IT-22 | Covered | ILK-UT-08, ILK-UT-55, ILK-UT-56, ILK-UT-99; resync_required/cursor_invalid/resync baseline. |
| ILK-IT-23 | Covered | ILK-UT-59, ILK-UT-60, ILK-UT-61, ILK-UT-62; partial/retry bound 5/duplicate idempotent. |
| ILK-IT-24 | Covered | ILK-UT-49, ILK-UT-94, ILK-UT-95; real-time outbox 0s/batched notifications 300s/no override. |
| ILK-IT-25 | Covered | ILK-UT-10, ILK-UT-96; retention 30d default configurable/purge/truthful tombstone fields. |
| ILK-IT-26 | Covered | ILK-UT-23, ILK-UT-24, ILK-UT-36, ILK-UT-45, ILK-UT-66, ILK-UT-92; encryption_lift_required source/target/no mutation/no not_published conversion. |
| ILK-IT-27 | Covered | ILK-UT-59; first-event fault ok partial retrying/no cursor advance. |
| ILK-IT-28 | Covered | ILK-UT-32, ILK-UT-84, ILK-UT-96, ILK-UT-97; tenant isolation/durable tombstone/no cross-tenant mutation. |
| ILK-IT-29 | Covered | ILK-UT-05, ILK-UT-11, ILK-UT-12, ILK-UT-43, ILK-UT-47, ILK-UT-73; source projection + identity-owned cross-tenant binding lookup/issue/revoke. |
| ILK-IT-30 | Covered | ILK-UT-07, ILK-UT-21, ILK-UT-22, ILK-UT-91, ILK-UT-98; outbound transport/public gates/authority fetch/transport fault/no citation-for-vector_egress. |
| ILK-IT-31 | Covered | ILK-UT-06, ILK-UT-55, ILK-UT-56, ILK-UT-99; event-log bounds 10000/67108864/pruned resync/cursor_invalid/rebuild. |
| ILK-IT-32 | Covered | ILK-UT-10, ILK-UT-84, ILK-UT-96, ILK-UT-97; cross-tenant durable tombstone/bounded revalidation/honest publication sweep fields. |
| ILK-IT-33 | Covered | ILK-UT-18; body oversize payload_too_large field body. |
| ILK-IT-34 | Covered | ILK-UT-76, ILK-UT-77; malformed/foreign cursor cursor_invalid field cursor. |
| ILK-IT-35 | Covered | ILK-UT-30; catalog payload_too_large propagated unchanged no record. |
| ILK-IT-36 | Covered | ILK-UT-29, ILK-UT-48, ILK-UT-81; limit validation_error field limit. |
| ILK-IT-37 | Covered | ILK-UT-21; source private not_published subject sourceWikiId. |

**Missing ILK-IT cases:** none. All 37 ILK-IT cases covered; all referenced
ILK-UT IDs registered; accepted rulings applied to all cases.
