# L2 — `interlink` detailed plan

**Component:** `interlink` (prefix `ILK`, wave 5)
**Boundary:** see `interface.md`; this plan is implementation-facing and does
not widen the interface boundary. Canonical facts live in
`strata/canonical/*.json`; D-17–D-30 are accepted (2026-12-23).

## 1. Implementation shape

Interlink is a tenant-scoped reference and delivery service layered on declared
ports plus its outbound `CrossInstanceTransportPort`:

```text
InterlinkPort / CrossInstanceTransportPort
  ├─ authority/access-gate           IdentityPort.authorizeAction + wiki binding
  ├─ eligibility/encryption-gate     D-25 encryption_lift_required enforcement
  ├─ publication/publication-gate    checkPublicationGate + authority-free public path gates
  ├─ publication/durable-tombstone   checkPublicAvailability on every resolve/list/pull
  ├─ publication/sweep-status-adapter truthful tombstonePropagation/completionBlockedBy read
  ├─ catalog/copy-snapshot           local CatalogPort.queryCatalogPublic (public, no vectors)
  ├─ transport/cross-instance-transport  outbound published-wiki catalog/change/authority seam
  ├─ references/*                    live link, copy, revalidation/store
  ├─ links/*                         per-end cursors, pull, partial delivery, notification policy, event-log bounds
  ├─ capabilities/*                  source-owned grant projection + identity-owned cross-tenant binding lookup
  ├─ audit/list-service              paginated audit; durable-tombstone aware; no totals/tokens
  ├─ deletion/tombstone-gate         tombstone transitions, retention 30d default, purge timing
  ├─ errors/refusal-mapping          canonical refusals incl. encryption_lift_required/cursor_invalid
  ├─ logging/redacted-events         canonical schema, redaction, log_detail_bytes_max
  ├─ storage/tenant-store            tenant-scoped transactional store
  └─ bounds/limits-adapter           canonical limit reads only
```

`service-api` enumerates external HTTP/MCP routes (D-24 accepted); interlink
exposes internal ports only and never links Gnosis or sibling internals.

## 2. State model

All records are tenant-scoped; `tenantId`/`sourceWikiId` derive from
`ResolvedAuthority` or verified capability, never caller input.

### 2.1 Reference record

`ReferenceRecord` aggregate root: `referenceId`, `tenantId`, `sourceWikiId`,
`targetWikiId`, `kind` (`live_link`/`copy`), `direction` (`local_to_remote`),
`state` (`active`/`revoked`/`tombstoned`), creator/timestamps, leak disclosure,
`liveLink`/`copy`, and `tombstone`. State transitions:

```text
(none) --createLiveLink/createCopy ok--> active
active --revokeLiveLink ok-------------> revoked (terminal for access)
active --gate/tombstone closed---------> tombstoned (terminal)
tombstoned --revalidate purgeAfter<=now--> purged (record removed; audit item reports 'purged')
```

Gate/tombstone closure tombstone is a lifecycle transition; malformed/invalid
refusals are inert (§4.1).

### 2.2 Live-link subscription, cursor and notification state

`LiveLinkState` has `subscriptionId`, `changeTriggers:'either_end'`, and per-end
`cursor: PublishedCursor|null`, `lastDeliveredSequence`, `delivery:
DeliveryRetryState`. Cursors start null and advance only to the last
acknowledged event. Change events are delivered from publication's real-time
database outbox stream (`change_event_max_delay_seconds = 0`); notifications are
batched with `notification_batch_delay_seconds = 300` default configurable
(`D-19`). Live-link disclosure records both facts; interlink pull remains
outbound/pull-based and never requires an inbound push channel into a NAT'd
local instance. Events are bounded by `publication_event_log_rows_max = 10000`
and `publication_event_log_bytes_max = 67108864`; pruned bound cursor →
`resync_required`, malformed/foreign/unbound cursor → `cursor_invalid`.
`resyncLiveLink` resets cursors/delivery state and base lines (`resyncPublishedFeed`
for local publication feed; transport baseline for remote).

### 2.3 Copy record

`CopySnapshot` has `copiedWikiId`, `query: CopyQuerySpec` (closed non-embedding:
`text`, `kinds`, `itemId`), `items` (public catalog views, no embeddings),
`capturedAt`, `hasMore`, `nextSourceCursor`, `complete`, `livenessChannel:'none'`,
`notificationDelivery:'not_applicable'`. Creation fetches one bounded public
catalog page (local `queryCatalogPublic` or
`CrossInstanceTransportPort.fetchPublishedCatalogPage` for remote targets) with
`includeVectors:false`; `continueCopy` appends one bounded page via stored opaque
cursor. `embedding` query refuses `validation_error field=query.embedding`.
Catalog/transport `cursor_invalid`/`upstream_unavailable` propagate unchanged.

### 2.4 Capability-link binding and identity-owned cross-tenant lookup

`CapabilityLinkBinding` is the source-owned projection of an `IdentityPort`
grant row: `ownership:'source_owned'`, `bindingId`, `referenceId`,
`sharedWikiId` (source), `grantId` (`CapabilityGrantIssued.grant.grantId`),
`scope:'read'`, `state`, issuer/expiry/revocation. Target-owned/cross-tenant
bindings use imported `CrossTenantCapabilityBindingRecord`/`Issued`/`Resolved`
through `IdentityPort.issueCrossTenantCapabilityBinding`,
`verifyCrossTenantCapabilityBinding`, `revokeCrossTenantCapabilityBinding` with
exact `targetTenantId`, `targetWikiId`, `targetReference` (literal referenceId,
no wildcard), `scope: CapabilityBindingScope` (`interlink.reference` |
`interlink.live_pull`) and `bindingId`. Interlink stores only a local projection
index (`CrossTenantCapabilityLinkProjection` bindingId/reference/target fields/
scope), never target grant rows or tokens; no local cross-tenant lookup.
Tokens are shown once, never stored/logged; source verification uses
`verifyCapabilityGrant`, target verification uses
`verifyCrossTenantCapabilityBinding`; no stateless JWT.

### 2.5 Tombstone, durable deletion gate and retention

`TombstoneRecord` holds `reason:'publication_gate_closed'`, `at`, optional
failed `end`, `retentionWindowDays` default 30 (configurable
`retention_window_days`), and `purgeAfter = at + retentionWindowDays`.
Publication owns the durable deletion tombstone/closure; interlink consults
`PublicationPort.checkPublicAvailability` on every resolve/list/pull/resync/
revalidation, and target public gates/transport for remote ends. Closed/
tombstoned/unknown returns `not_published`; references are tombstoned/dropped
with no content/cursor. Tombstones stay auditable until `purgeAfter`; then
bounded revalidation hard-purges the tombstone/reference (`state:'purged'`).
Publication owns truthful `tombstonePropagation` (`pending`/`propagated`/
`recorded_lazy`) and `completionBlockedBy`; interlink reports only its tenant's
bounded revalidation/purge and assumes no cross-tenant mutation/transaction.

### 2.6 Delivery retry state

Per reference per end: `state` `idle`/`pending`/`retrying`/`failed`, `attempts`
bounded by `interlink_delivery_retry_max` (5), `lastAttemptAt`, optional
`nextAttemptAt`, `lastRefusal` canonical name. Delivery ids are deterministic
from `(referenceId, end, sequence)`; duplicate ids are suppressed idempotently.

## 3. Operations

### 3.1 Common validation pipeline

1. **Closed-shape/bounds validation** — missing/extra/wrong-type/enum/recursive
   shapes → `validation_error` with exact `field`; body >
   `json_request_body_bytes_max` → `payload_too_large field=body`; over
   `rate_limit_requests_per_minute` → `rate_limited`; `correlationId` >
   `correlation_id_bytes_max` → `validation_error field=ctx.correlationId`;
   copy `embedding` → `validation_error field=query.embedding`; direction/
   self-reference checked before dependencies; mutate nothing.
2. **Authority binding** — derive tenant/source; exact `wikiId`/`sourceWikiId`
   binding; mismatch/invisible → `wiki_not_found`.
3. **Encryption gate (D-25)** — source `authority.encryptionLevel !== 'public'`
   → `encryption_lift_required` (subject sourceWikiId) with no mutation. Target
   gate refusal `encryption_lift_required` propagates unchanged; client-encrypted
   wikis are backup-only and client-owned for vectors.
4. **Authorization** — `IdentityPort.authorizeAction`; propagate identity
   refusals unchanged; never persist/reuse authority.
5. **State lookup** — tenant-scoped store/identity-owned lookup; unknown/foreign
   reference/binding → `wiki_not_found`; malformed/foreign local cursor →
   `cursor_invalid field=cursor`; revoke/tombstone mapping per §7.
6. **Publication gate + durable tombstone** — source/matching-authority end via
   `checkPublicationGate(path:'reference')` returning `PublicationGateDecision`;
   target via `checkPublicPublicationGate({ctx,wikiId,path})` with
   `PublicPublicationGatePath` (`searchability`/`reference`/`citation`/
   `vector_egress` only; discoverability/citability rejected, citation never for
   `vector_egress`) or `CrossInstanceTransportPort.checkPublicGate`; consume
   `PublicationGateDecision`. `checkPublicAvailability` + `getPublicationTombstone`
   checked on every resolve/list/pull/resync/revalidation.
7. **Capability verification** — token shape/size (`capability_token_bytes_max`
   → `capability_invalid`); source-owned via `IdentityPort.verifyCapabilityGrant`;
   target-owned via `IdentityPort.verifyCrossTenantCapabilityBinding` with exact
   `targetTenantId`/`targetWikiId`/`targetReference`/`scope` (imported
   `CrossTenantCapabilityBindingResolved`); map `capability_invalid`/
   `capability_revoked` unchanged; missing/foreign → `forbidden`; never accept
   JWT.
8. **Dependency/transport execution** — catalog/publication/identity/transport
   within `request_timeout_seconds` (timeout → `upstream_unavailable`); propagate
   `cursor_invalid`/`resync_required`/`encryption_lift_required`/other refusals
   unchanged; no mutation except documented gate tombstone/partial-delivery
   retry state.
9. **Persist atomically** — tenant transaction after checks/acknowledged
   deliveries; rollback staging on refusal.

### 3.2 Reference creation/resolution

- **`createLiveLink`**: direction/self checks → source `wiki.write`/encryption/
  gate → target public `reference` gate (authority-free or transport) →
  `checkPublicAvailability` target/source → store active live link with null
  cursors and exact `LiveLinkLeakDisclosure` (`eventDelivery:'real_time_outbox'`,
  `changeEventMaxDelaySeconds:0`, `notificationDelivery:'batched'`,
  `notificationBatchDelaySeconds:300` default, `EX-04`); no record on refusal.
- **`createCopy` / `continueCopy`**: same gates/encryption; closed non-embedding
  query; targetAccess capability (if supplied) resolved/verified through the
  identity-owned cross-tenant binding operation using exact targetTenantId/
  targetWikiId/targetReference/scope; fetch one public page locally or via
  transport;
  store/append `CopySnapshot` with opaque `nextSourceCursor`/`hasMore`/
  `complete`; no `EX-04`/vectors; no unbounded loop.
- **`resolveReference`**: source `wiki.read`; revoked `forbidden`, tombstoned
  `not_published`; active revalidates source gate, target public gate, durable
  tombstone; closure tombstones `publication_gate_closed` and returns
  `not_published`; copy returns snapshot, live returns metadata + disclosure.
- **`resolveCapabilityLink`**: validate token; source-owned verify via
  `IdentityPort.verifyCapabilityGrant`; target sharedWikiId verify via
  `IdentityPort.verifyCrossTenantCapabilityBinding` with exact targetTenantId/
  targetWikiId/targetReference===referenceId/scope (no local target rows);
  missing/foreign `forbidden`; revoked/expired `capability_revoked`; revalidate
  gates/durable tombstone; closure tombstones.

### 3.3 Live update pull, resync, transport

- **`pullLiveUpdate`**: validate end/limit/targetAccess shape; source
  `wiki.read`; live only (copy `validation_error field=kind`, revoked
  `forbidden`, tombstoned `not_published`). Source end calls
  `PublicationPort.pullPublishedChanges`; target end calls
  `CrossInstanceTransportPort.fetchPublishedChanges` (outbound; published-only;
  no inbound push). Target capability mode verifies via
  `IdentityPort.verifyCrossTenantCapabilityBinding` with exact targetTenantId/
  targetWikiId/targetReference/scope; authority mode reauthorized pre/post.
  Revalidate
  gates (source gate + target public gate) and durable tombstone before and
  after batch retrieval. Propagate `not_published` (tombstack), `resync_required`
  (pruned bound cursor), `cursor_invalid` (malformed/foreign/unbound),
  `encryption_lift_required`, `upstream_unavailable` unchanged with no cursor
  advance. Deliver releases real-time outbox events (`change_event_max_delay_seconds=0`);
  notifications are batched (`notification_batch_delay_seconds=300` default) and
  do not alter event timing. Deterministic `deliveryId`; `fault.interlink.delivery`
  returns ok partial acknowledged-prefix only, cursor last acknowledged, retry
  state `retrying` (<5) / `failed` (=5); failed state further pull refuses
  `internal_error` with no cursor advance until `resyncLiveLink`.
- **`fault.interlink.transport`**: transport failure maps to canonical
  `upstream_unavailable` with no delivery/cursor/mutation; transport enforces
  `request_timeout_seconds` and canonical page limits; never logs raw path/
  target URL/token.
- **`resyncLiveLink`**: active live link, source `wiki.write`, gates/tombstone/
  target access validated; resets cursors/last sequence/delivery state including
  failed; local end requests `PublicationPort.resyncPublishedFeed`; remote end
  resets transport baseline; caller rebuilds from fresh position; no fabricated
  events; copy/revoked/tombstoned mappings as in interface.
- **`revokeLiveLink`**: source `wiki.write` (+ `wiki.manage_capabilities` with
  active local binding if needed); revoke bound identity grant rows; mark
  bindings `revoked`, reference `revoked`, clear cursors/delivery; idempotent;
  tombstoned `not_published`; token never logged/stored.

### 3.4 Revalidation/retention and capability bindings

- **`revalidateReferences`**: source `wiki.write`, bind wiki; page owned
  references bounded by canonical limits; each active reference checks source
  gate, durable tombstone, target public gate/transport tombstone; closed/
  tombstoned → tombstone with `retentionWindowDays` default 30 and `purgeAfter`;
  `purgeAfter <= now` → hard purge and report `purged`; `upstream_unavailable`/
  `encryption_lift_required` propagate with no mutation. Reports only tenant
  results; publication owns `tombstonePropagation`/`completionBlockedBy`;
  no cross-tenant mutation/transaction.
- **`issueCapabilityLinkGrant`**: source authority `wiki.manage_capabilities` on
  source `wikiId`; active reference; validate `expiresAt`. Source-owned case
  calls `IdentityPort.issueCapabilityGrant(scope:'read')`, stores source-owned
  projection with `issued.grant.grantId`, returns source-owned token once.
  Cross-tenant case requires exact `targetTenantId`/`targetWikiId`/
  `targetReference`/`bindingScope`, calls
  `IdentityPort.issueCrossTenantCapabilityBinding` with source authority/
  sourceWikiId, stores only local `CrossTenantCapabilityLinkProjection` index
  (bindingId/target fields/scope), returns `ownership:'cross_tenant'` with
  imported `CrossTenantCapabilityBindingRecord` + token once; identity owns row.
- **`revokeCapabilityLinkGrant`**: authority `wiki.manage_capabilities`; resolve
  bindingId from source-owned projection (`grantId` -> revokeCapabilityGrant) or
  cross-tenant projection (`bindingId`, sourceWikiId ->
  revokeCrossTenantCapabilityBinding); mark projection/binding revoked;
  idempotent; unknown/foreign `wiki_not_found`.
- **`listReferences` / `listCapabilityLinkGrants`**: source `wiki.read`, bind
  wiki, closed filters/limits, malformed/foreign local cursor `cursor_invalid
  field=cursor`; listReferences consults durable tombstone for active refs,
  tombstones/drops closed ones, excludes purged, returns audit summaries with no
  tokens/totals/payloads; listing bounded/read-only otherwise.

## 4. Failure handling

### 4.1 Invalid/authority/capability refusals

Every malformed/extra/wrong-type/out-of-bounds/oversize/over-rate/encryption/
wrong-tenant/unauthorized/capability/wrong-state refusal returns one canonical
refusal, one structured redacted log, leaves state unchanged, never throws.
`encryption_lift_required` applies to client-encrypted source/target operations
(D-25) with no content/vector/cursor mutation.

### 4.2 Gate closure, durable tombstone and deletion

Publication's durable closure/tombstone is consulted on every access; closed/
tombstoned/unknown returns `not_published`, tombstones/drops reference, no
content/cursor. Publication's deletion sweep commits closure first and owns
truthful `tombstonePropagation`/`completionBlockedBy`; `interlink_resolution_fence`
is publication-owned; service-api composes bounded `revalidateReferences` pages.
Interlink never mutates another tenant's references and assumes no cross-tenant
transaction; lazy revalidation/tombstone on the owner's next access or bounded
propagation yields truthful state per publication fields.

### 4.3 Revoked/expired capability and identity cross-tenant lookup

`capability_invalid`/`capability_revoked` propagate unchanged with no content/
cursor and no local cache. Source-owned local projections and identity-owned
cross-tenant binding lookup both require a valid server-side row; revocation is
immediate on next verification; identity lookup failures propagate as declared
(`capability_invalid`/`capability_revoked`/`upstream_unavailable`).

### 4.4 Publication/catalog/transport unavailable

`upstream_unavailable` from publication/catalog/identity/transport propagates
unchanged; no tombstone on outage (outage ≠ deletion), no cursor advance, no
mutation, redacted error log, idempotent retry. Timeouts at
`request_timeout_seconds` map to `upstream_unavailable`;
`fault.interlink.transport` and `fault.interlink.delivery` are interlink fault
points; upstream faults propagate their canonical refusals.

### 4.5 Feed gap, pruned cursor and event-log bounds

`PublicationPort.pullPublishedChanges`/transport change pull returns
`resync_required` (bound cursor below/pruned retention floor) or `cursor_invalid`
(malformed/foreign/unbound cursor); propagate unchanged, no cursor advance, no
append across gap. `resyncLiveLink` resets baseline/cursors (`resyncPublishedFeed`
for local); copy unaffected/recreated/continued. Event log bounded by
`publication_event_log_rows_max=10000` and
`publication_event_log_bytes_max=67108864`; no invented cap; no silent gap.

### 4.6 Partial/duplicate delivery and notifications

Deterministic `deliveryId`; duplicates suppressed idempotently. Partial delivery
returns ok with acknowledged prefix only and cursor at last acknowledged event
(or unchanged if first fails); retry state `retrying`/`failed` bounded by
`interlink_delivery_retry_max=5`; failed state further pull refuses
`internal_error` with no cursor advance until resync; no prefix dropped and no
unacknowledged event marked delivered. Change events are real-time outbox events
(`0s`); notifications are batched (`300s` default) and must not be confused with
the real-time stream.

### 4.7 Client-encrypted wikis and encryption lift

Client-encrypted wikis are backup-only; interlink refuses source/target
operations with `encryption_lift_required` and stores/reads no content/vectors
for them. Encryption lift to `public` is an explicit identity-owned operation
with hazard confirmation; after lift (authority level `public` and publication
gate allows) normal cross-wiki rules apply. Interlink never computes vectors;
client owns local vector indexing (`D-25`).

### 4.8 Cross-instance transport and public gates

`CrossInstanceTransportPort` is outbound only, published-only, bounded by
`request_timeout_seconds`/canonical page limits; no push into NAT'd local; no
raw host path/URL logged. Uses publication authority-free public gates for
`searchability`/`reference`/`citation`/`vector_egress`; citation never substitutes
for `vector_egress`; target-end capability bindings resolved via identity-owned
cross-tenant lookup. Fault `fault.interlink.transport` → `upstream_unavailable`
with no mutation/cursor/delivery.

## 5. Persistence and security boundaries

- **Tenant isolation:** all local records tenant/source-scoped; no caller
  locator/DSN; cross-tenant binding rows owned by identity and reached only
  through declared identity operations; no cross-tenant mutation assumption.
- **Authority/encryption:** fresh `authorizeAction` every call; encryption level
  checked from authority/publication gate; lift only identity-owned.
- **Secret redaction:** never log/store tokens, cookies, capability material,
  keys/escrow, bodies, raw payloads, raw host paths/URLs/DSNs, upstream payloads
  or stack traces; detail bounded by `log_detail_bytes_max=4096`; correlation ids
  `correlation_id_bytes_max=128`; copy snapshots public-only no embeddings.
- **Atomic storage:** tenant transactions for reference/copy/cursor/binding
  state; failed pre-persist checks roll back staging; purge only after
  `purgeAfter`.
- **No duplicate publication truth:** publication durable closure/tombstone and
  gates are authority; stored active records never override closed gates.

## 6. Bounds, limits and fault points

- **Limits:** `api_page_size_default`/`api_page_size_max` (list/revalidate/pull/
  copy pages), `json_request_body_bytes_max` (`payload_too_large`),
  `capability_token_bytes_max` (`capability_invalid`),
  `interlink_delivery_retry_max=5`, `log_detail_bytes_max=4096`,
  `request_timeout_seconds=30`, `correlation_id_bytes_max=128`,
  `rate_limit_requests_per_minute=600`, `retention_window_days=30` default,
  `change_event_max_delay_seconds=0`, `notification_batch_delay_seconds=300`
  default, `publication_event_log_rows_max=10000`,
  `publication_event_log_bytes_max=67108864`. All single-sourced in
  `strata/canonical/limits.json`; no invented limits/defaults.
- **Fault points:** `fault.interlink.delivery` (delivery boundary) and
  `fault.interlink.transport` (cross-instance transport boundary); failure modes
  §4.6/§4.8; other faults propagate canonical refusals.
- **Bounded copy continuation:** one page per call with `limit` in canonical
  range and stored opaque catalog cursor; no unbounded loop.
- **Event-log bounds:** publication caps rows/bytes; pruned cursor requires
  resync/rebuild; interlink propagates refusals unchanged.

## 7. Test seams

- Deterministic clock/id/cursor generator; fixed bytes as in unit tests.
- Fake `IdentityPort`: ACLs, source-owned grant rows, identity-owned
  cross-tenant binding rows with exact `targetTenantId`/`targetWikiId`/
  `targetReference`/`scope`/`bindingId`, encryption levels, authorization
  outcomes, token hashes, cross-tenant issue/verify/revoke ops.
- Fake `PublicationPort`: publication/closure/tombstone state, authority-free
  public gate results per path (`searchability`/`reference`/`citation`/
  `vector_egress`), durable `checkPublicAvailability`, scripted feed batches,
  `resyncPublishedFeed`, sweep `tombstonePropagation`/`completionBlockedBy`,
  refusals incl. `resync_required`/`cursor_invalid`/`encryption_lift_required`/
  `upstream_unavailable`, `checkPublicPublicationGate` recording paths and
  rejecting discoverability/citability, `getPublicationTombstone`/
  `recordTombstonePropagation`.
- Fake `CatalogPort`: public pages/`nextCursor`, refusals, no private/vector/
  write access probe.
- Fake `CrossInstanceTransportPort`: outbound published catalog/change pages,
  public gates, authority fetch; `fault.interlink.transport` injectable; asserts
  no inbound push and no citation-for-vector_egress substitution.
- Fault harness for `fault.interlink.delivery` at chosen event index; asserts ok
  partial acknowledged prefix, retry bound 5, no uncaught throw/unhandled
  rejection.
- In-memory tenant store with rollback and per-tenant isolation; redaction harness
  asserting never-log list and `log_detail_bytes_max`.

## 8. Observability

Structured logs use canonical schema: `level`, `subsystem:'interlink'`, `event`,
`operation`, `refusal`, `correlationId`/`requestId`, `subject`/`field`, redacted
`detail` bounded by `log_detail_bytes_max`.

- Refusals use `event:'interlink.refusal'`; `warn` for validation_error,
  forbidden, wiki_not_found, not_published, encryption_lift_required,
  capability_invalid, capability_revoked, resync_required, cursor_invalid,
  payload_too_large, rate_limited; `error` for upstream_unavailable,
  internal_error.
- Partial delivery faults log `error`, `event:'interlink.live_link.delivery_failed'`,
  `refusal:'internal_error'`, subject referenceId, redacted detail while
  returning ok partial; failed-state pull logs `interlink.refusal`.
- Audit info events: `interlink.reference.created`, `.resolved`, `.revoked`,
  `.tombstoned`, `.copy_continued`, `.purged`, `interlink.capability_link.issued`,
  `.revoked`, `interlink.live_link.delivered`, `.resynced`,
  `interlink.transport.called`. Detail never includes content/embeddings/tokens/
  grant material/raw payloads/host paths/URLs/counts.
- No aggregate totals/counts; disclosure exact real-time outbox/batched
  notifications; retention 30d default; event-log caps 10000 rows/67108864 bytes.

## 9. Construction order and verification gates (local)

1. Types/ports incl. `CrossInstanceTransportPort`, refusal mapping, logging,
   limits, encryption gate.
2. Tenant store, access gate, redaction/isolation tests.
3. Publication gate/public gates, durable tombstone, tombstone/retention/purge
   state machine, sweep-field truthfulness tests.
4. Reference create/resolve/list for live link/copy; durable tombstone on list/
   resolve; no-vector/no-private catalog probes; D-25 encryption refusals.
5. Pull/cursor/partial-delivery/resync/notification/event-log bounds; transport
   pull + `fault.interlink.transport`; D-19/D-30 tests.
6. Capability binding issue/verify/revoke with source-owned projection and
   identity-owned cross-tenant lookup; revocation races; target-end binding.
7. D-26 cross-instance transport/public gates/authority fetch; no push/inbound
   assertion; never citation for vector_egress.
8. Full ILK-UT/ILK-IT pass; independent adversarial review before freeze.

Verification gates: every ILK-IT happy path covered by UT; every invalid case
asserts canonical refusal + structured redacted log + no mutation/no throw;
partial delivery ok-partial acknowledged-prefix and retry bound 5; D-25
encryption_lift_required; D-26 transport/outbound/public gates/identity lookup;
D-29 durable tombstone on every resolve/list/pull + truthful sweep fields;
D-19 real-time outbox/batched notifications; D-30 event-log bounds/pruned cursor;
D-17 retention 30d default/configurable; accepted rulings applied.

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
