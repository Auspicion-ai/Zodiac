# L3 — `interlink` implementation design

**Component:** `interlink` (prefix `ILK`, wave 5)
**Provides:** `InterlinkPort`, `CrossInstanceTransportPort`
**Consumes:** `IdentityPort`, `PublicationPort`, `CatalogPort`
**Boundary authority:** `strata/L2/interlink/interface.md`; canonical facts in
`strata/canonical/*.json`; accepted rulings D-17–D-30 in
`strata/L1/decisions.md`.

## 1. Scope, responsibilities and boundaries

`interlink` implements cross-wiki references between published public wikis:
live links, local-to-remote copies, pull-based live updates from publication's
real-time outbox stream with batched notifications, source-owned capability
binding projections plus identity-owned cross-tenant binding lookup, publication
gate/durable-tombstone revalidation with retention/purge, outbound
`CrossInstanceTransportPort`, and leak disclosure fields.

Boundaries:

- **Inside:** validation, authority/encryption checks (`D-25`), publication gate
  and authority-free public gates (`D-26`), durable tombstone check on every
  resolve/list/pull/resync/revalidation (`D-29`), reference/copy/cursor/delivery/
  binding/tombstone state, outbound cross-instance transport, retention 30d
  default/purge (`D-17`), event-log bounds (`D-30`), redacted logging.
- **Outside:** publication flag/transition/feed/sweep (`publication`); catalog
  tiers/queries (`catalog`); ACL, grant rows, cross-tenant binding storage and
  encryption lift (`identity-tenancy`); external HTTP/MCP routes (`service-api`,
  D-24); backup/Gnosis/licence.
- **No sibling internals/back-edge; no cross-tenant mutation.** Only declared
  ports are called; publication has no interlink callback; service-api composes
  cleanup; interlink never assumes cross-tenant transactions.

## 2. File/module map and dependencies

```text
interlink/src/
  ports/interlink-port.ts              InterlinkPort + types
  ports/cross-instance-transport-port.ts CrossInstanceTransportPort + types
  authority/access-gate.ts             IdentityPort authorization + wiki binding
  eligibility/encryption-gate.ts       D-25 encryption_lift_required gate
  publication/publication-gate.ts      checkPublicationGate + authority-free public gates
  publication/durable-tombstone.ts     checkPublicAvailability on every access
  publication/sweep-status-adapter.ts  truthful tombstonePropagation/completionBlockedBy read
  catalog/copy-snapshot.ts             local public catalog page adapter (no vectors)
  transport/cross-instance-transport.ts outbound published-wiki catalog/change/authority adapter
  references/reference-store.ts        tenant-scoped durable store
  references/live-link-service.ts      create/resolve/revoke/resync live link
  references/copy-service.ts           create/continue/resolve copy; no liveness
  references/revalidate-service.ts     bounded revalidation + tombstone/purge
  links/cursor-state.ts                per-end monotonic cursor state
  links/live-update-pull.ts            pull orchestration + TOCTOU/tombstone guard
  links/delivery-retry.ts              idempotent partial delivery + retry bound
  links/notification-policy.ts         real-time outbox (0s) + batched notifications (300s)
  links/event-log-bounds.ts            rows 10000/bytes 67108864 + resync handling
  capabilities/binding-service.ts      source-owned binding projection issue/revoke
  capabilities/verify-service.ts       token verification via IdentityPort
  capabilities/cross-tenant-binding-adapter.ts  identity-owned binding lookup delegate
  audit/list-service.ts                bounded tombstone-aware audit pages
  deletion/tombstone-gate.ts           tombstone transitions/revalidation
  deletion/retention-policy.ts         retention_window_days=30 default; purgeAfter
  errors/refusal-mapping.ts            canonical refusals; inert failures
  logging/redacted-events.ts           canonical schema + never-log filter
  storage/tenant-store.ts              tenant-scoped transactional store
  bounds/limits-adapter.ts             canonical limit reads only
```

## 3. Planned TypeScript-style signatures

`Outcome<T>`, refusal names and publication/identity result types are
imported from declared interfaces (never redefined). Internal services return
`Promise<Outcome<...>>`; port signatures mirror `interface.md` with plain
`Outcome<T>` result types.

```ts
import type {
  IdentityPort, OperationContext, ResolvedAuthority, IdentityRefusalName,
  CapabilityScope, CapabilityBindingScope, CapabilityGrantIssued,
  CapabilityGrantResolved, CrossTenantCapabilityBindingRecord,
  CrossTenantCapabilityBindingIssued, CrossTenantCapabilityBindingResolved,
  EncryptionLevel,
} from '../../identity-tenancy/interface';
import type {
  PublicationPort, PublicationRefusalName, PublicationGatePath,
  PublicPublicationGatePath, PublicationGateDecision, PublishedChangeEvent,
  PublishedChangeBatch, FeedBaseline, PublicAvailabilityDecision,
  PublicationTombstoneRecord, DeletionSweepStatus,
} from '../../publication/interface';
import type {
  CatalogPort, CatalogRefusalName, CatalogQuerySpec, CatalogQueryResult,
  CatalogItemView, CatalogCursor,
} from '../../catalog/interface';

export interface EncryptionGate {
  // D-25: client-encrypted wikis are backup-only; source authority level must be
  // 'public'; target gate refusal encryption_lift_required propagates unchanged.
  requirePublicLevel(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    wikiId: string,
  ): Promise<Outcome<ResolvedAuthority>>;
}

export interface PublicationGate {
  checkAuthorityGate(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    wikiId: string,
    path: PublicationGatePath,
  ): Promise<Outcome<PublicationGateDecision>>;
  checkTargetPublicGate(
    ctx: OperationContext,
    targetWikiId: string,
    path: PublicPublicationGatePath, // searchability/reference/citation/vector_egress only
  ): Promise<Outcome<PublicationGateDecision>>; // checkPublicPublicationGate; never citation for vector_egress
  checkDurableTombstone(
    ctx: OperationContext,
    wikiId: string,
  ): Promise<Outcome<PublicAvailabilityDecision>>; // checkPublicAvailability every resolve/list/pull
  getTombstone(
    ctx: OperationContext,
    wikiId: string,
  ): Promise<Outcome<PublicationTombstoneRecord>>; // getPublicationTombstone every resolve/list/pull
  pullPublishedChanges(
    ctx: OperationContext, authority: ResolvedAuthority, wikiId: string,
    since: PublishedCursor | null, limit: number,
  ): Promise<Outcome<PublishedChangeBatch>>;
  resetPublishedFeed(
    ctx: OperationContext, authority: ResolvedAuthority, wikiId: string,
  ): Promise<Outcome<FeedBaseline>>; // resyncPublishedFeed
}

export interface CrossInstanceTransport {
  fetchPublishedCatalogPage(input: {
    ctx: OperationContext; targetWikiId: string; query: CopyQuerySpec;
    limit: number; cursor?: CatalogCursor;
  }): Promise<Outcome<CrossInstanceCatalogPage>>;
  fetchPublishedChanges(input: {
    ctx: OperationContext; targetWikiId: string; since?: PublishedCursor;
    limit: number; targetAccess?: TargetEndAccess; targetTenantId?: string;
    targetReference?: string; // required iff targetAccess.mode === 'capability'
    bindingScope?: CapabilityBindingScope;
  }): Promise<Outcome<CrossInstanceChangePage>>;
  checkPublicGate(input: {
    ctx: OperationContext; targetWikiId: string; path: PublicPublicationGatePath;
  }): Promise<Outcome<PublicationGateDecision>>;
  getRemoteAvailability(input: {
    ctx: OperationContext; targetTenantId: string; targetWikiId: string;
  }): Promise<Outcome<RemoteAvailabilityDecision>>;
  fetchTargetAuthority(input: {
    ctx: OperationContext; targetWikiId: string; targetTenantId: string;
    targetReference: string; capabilityToken: string;
    bindingScope: CapabilityBindingScope;
  }): Promise<Outcome<ResolvedAuthority>>;
}

export interface CrossTenantBindingAdapter {
  // Delegates to IdentityPort's declared cross-tenant capability binding
  // operations with exact target fields; never redefines or stores target rows.
  issue(input: {
    ctx: OperationContext; authority: ResolvedAuthority; sourceWikiId: string;
    targetTenantId: string; targetWikiId: string; targetReference: string;
    scope: CapabilityBindingScope; expiresAt?: string;
  }): Promise<Outcome<CrossTenantCapabilityBindingIssued>>;
  verify(input: {
    ctx: OperationContext; token: string; targetTenantId: string;
    targetWikiId: string; targetReference: string; scope: CapabilityBindingScope;
  }): Promise<Outcome<CrossTenantCapabilityBindingResolved>>;
  revoke(input: {
    ctx: OperationContext; authority: ResolvedAuthority; sourceWikiId: string;
    bindingId: string;
  }): Promise<Outcome<CrossTenantCapabilityBindingRecord>>;
}

export interface RetentionPolicy {
  // D-17: retention_window_days=30 default, configurable; purgeAfter = at + days
  windowDays(): number; // default 30 from canonical limits
  purgeAfter(at: string): string;
}

export interface NotificationPolicy {
  // D-19: real-time outbox events (0s), batched notifications (300s default)
  eventDelivery(): 'real_time_outbox';
  changeEventMaxDelaySeconds(): 0;
  notificationDelivery(): 'batched';
  notificationBatchDelaySeconds(): number; // default 300, configurable
}

export interface EventLogBounds {
  // D-30
  rowsMax(): 10000;
  bytesMax(): 67108864;
  classifyCursorRefusal(cursor: PublishedCursor | null): 'resync_required' | 'cursor_invalid' | null;
}
```

Reference services keep the port signatures: create/resolve/revoke/resync live
link; create/continue/resolve copy; pull live update; revalidate references;
issue/revoke/resolve capability link; list references/list bindings.
`DeliveryRetryService.deliver` returns `Outcome<DeliveryCommit>` and never
throws; partial fault returns ok partial with acknowledged prefix only and retry
state bounded by `interlink_delivery_retry_max=5`.

## 4. State transitions and invariants

### 4.1 State transitions

```text
none --createLiveLink/createCopy ok--> active
active --revokeLiveLink ok----------> revoked
active --gate/tombstone closed------> tombstoned (no content/delivery/cursor)
tombstoned --purgeAfter<=now---------> purged (record removed; item state 'purged')
```

- Gate/tombstone closure is lifecycle transition; all invalid/malformed refusals
  are inert.
- Cursors per end start null; advance only to last acknowledged event; duplicate
  delivery id idempotent; publication refusals (`resync_required`, `cursor_invalid`,
  `not_published`, `upstream_unavailable`, `encryption_lift_required`) never
  advance cursor.
- Partial delivery fault: ok partial with acknowledged prefix; cursor at last
  acknowledged (or unchanged if first fails); retry state `retrying`/`failed`
  bounded at 5; failed state further pull refuses `internal_error` with no cursor
  advance until resync; no prefix dropped/unacknowledged event marked delivered.
- Durable tombstone checked on every resolve/list/pull/resync/revalidation;
  closed end tombstones/drops with `not_published`.
- Tombstone retained `retention_window_days` (30 default configurable), purged
  after `purgeAfter`.

### 4.2 Invariants

1. Published public wikis only; client-encrypted source/target operations →
   `encryption_lift_required`; private/deleting/deleted/tombstoned → gate/tombstone
   `not_published`.
2. Local→remote only; remote→local → `validation_error field=direction`.
3. Live link: per-end cursors/delivery, real-time outbox events (`0s`), batched
   notifications (`300s` default), `EX-04`; copy: public-only snapshot, no
   liveness/change cursor/subscription, no `EX-04`, closed non-embedding query
   (embedding refused `validation_error field=query.embedding`).
4. Pull-only monotonic cursors; no inbound push; `resync_required`/`cursor_invalid`
   propagated unchanged; pruned bound cursor → resync/rebuild; event-log bounds
   10000 rows/67108864 bytes.
5. Durable tombstone on every access; invalid refusals inert; partial delivery
   ok-partial acknowledged-prefix semantics; retry bound 5; no cross-tenant
   mutation assumption.
6. Stateful capability links; source-owned local `CapabilityLinkBinding`
   projection (`grantId`) vs target-owned/cross-tenant imported
   `CrossTenantCapabilityBindingRecord` projection (`bindingId`, exact
   `targetTenantId`/`targetWikiId`/`targetReference`/`scope`); identity-owned
   `issueCrossTenantCapabilityBinding`/`verifyCrossTenantCapabilityBinding`/
   `revokeCrossTenantCapabilityBinding`; tokens shown once, never stored/logged;
   no JWT; revocation provable.
7. Leak disclosure exact: live `eventDelivery:'real_time_outbox'`,
   `changeEventMaxDelaySeconds:0`, `notificationDelivery:'batched'`,
   `notificationBatchDelaySeconds` default 300, `EX-04`; copy
   `eventDelivery:'none'`, `notificationDelivery:'not_applicable'`, no `EX-04`.
8. Tenant isolation; fresh authority/encryption checks/revalidation each call;
   no caller locator/DSN.
9. No sibling internals/back-edge; publication owns truthful
   `tombstonePropagation`/`completionBlockedBy`; no cross-tenant transaction.
10. Copy public-only; no private/vector access; local catalog or outbound
    transport only.
11. Retention 30d default configurable; tombstone purge follows `purgeAfter`;
    audit truthful until purge.
12. CrossInstanceTransportPort outbound/published-only; publication authority-free
    public gates for `searchability`/`reference`/`citation`/`vector_egress`;
    citation never for `vector_egress`; fault.interlink.transport →
    upstream_unavailable; no protocol invention beyond declared port.
13. No secrets in logs/storage; bounded logging and canonical refusal envelope.

## 5. Validation order

1. Closed-shape/bounds: missing/extra/wrong-type/enum/recursive →
   `validation_error` with field; body > `json_request_body_bytes_max` →
   `payload_too_large field=body`; rate breach → `rate_limited`; correlationId >
   128 → `validation_error field=ctx.correlationId`; embedding query →
   `validation_error field=query.embedding`; direction/self-reference before
   dependencies.
2. Authority/wiki binding: tenant/source from authority; mismatch/invisible →
   `wiki_not_found`.
3. Encryption (D-25): source authority `encryptionLevel !== 'public'` →
   `encryption_lift_required`; target gate refusal propagates; no mutation.
4. Authorization: `IdentityPort.authorizeAction`; identity refusals propagate.
5. State lookup: tenant-scoped/identity-owned lookup; malformed/foreign local
   cursor → `cursor_invalid field=cursor`; revoked/tombstoned mappings.
6. Publication gate + durable tombstone: `PublicationGateDecision` from
   `checkPublicationGate` / `checkPublicPublicationGate` (paths
   `searchability`/`reference`/`citation`/`vector_egress` only; never
   discoverability/citability; citation never for `vector_egress`) and
   `CrossInstanceTransportPort.checkPublicGate`; `checkPublicAvailability` and
   `getPublicationTombstone` durable tombstone on every resolve/list/pull.
7. Capability verification: token size/shape (`capability_token_bytes_max` →
   `capability_invalid`); source-owned via `verifyCapabilityGrant`; target-owned
   via `verifyCrossTenantCapabilityBinding` with exact targetTenantId/
   targetWikiId/targetReference/scope; `capability_invalid`/
   `capability_revoked` unchanged; missing/foreign forbidden.
8. Dependency/transport execution within `request_timeout_seconds`; propagate
   refusals unchanged; documented tombstone/partial retry only.
9. Atomic persist; rollback staging on refusal.

## 6. Canonical refusals, log contract and redaction

### 6.1 Refusal names

Only interlink-owned canonical names from `refusals.json`: `validation_error`,
`forbidden`, `wiki_not_found`, `not_published`, `encryption_lift_required`,
`capability_invalid`, `capability_revoked`, `resync_required`, `cursor_invalid`,
`upstream_unavailable`, `payload_too_large`, `rate_limited`, `internal_error`.
Dependency refusals propagate unchanged; interlink never originates
`quarantined`, `key_unavailable`, `unauthenticated`, `publication_irreversible`,
`settings_ownership_conflict`, `mcp_not_available` or P3 refusals.

### 6.2 Structured log record

`InterlinkLogRecord`: `level`, `subsystem:'interlink'`, `event`, `operation`,
`refusal?`, `correlationId`, `requestId`, `subject?`, `field?`, `detail` redacted
bounded by `log_detail_bytes_max=4096`; correlation ids bounded by 128.

- Refusal `event:'interlink.refusal'`; `warn` for validation_error, forbidden,
  wiki_not_found, not_published, encryption_lift_required, capability_invalid,
  capability_revoked, resync_required, cursor_invalid, payload_too_large,
  rate_limited; `error` for upstream_unavailable, internal_error.
- Partial delivery log `error`, `event:'interlink.live_link.delivery_failed'`,
  `refusal:'internal_error'`, subject referenceId, redacted detail while outcome
  ok partial; failed-state pull logs `interlink.refusal`.
- Audit info events: `interlink.reference.created/.resolved/.revoked/.tombstoned/
  .copy_continued/.purged`, `interlink.capability_link.issued/.revoked`,
  `interlink.live_link.delivered/.resynced`, `interlink.transport.called`.
  Detail never includes content, embeddings, tokens, grant material, raw
  payloads, host paths/URLs or counts.

### 6.3 Never-log list

Never log/store: passwords, device tokens, session refs, capability link tokens,
token hashes, cookies, capability material, key/escrow blobs, raw request bodies,
raw catalog payloads, raw upstream payloads/errors, raw host paths/URLs/DSNs,
stack traces to clients. Copy snapshots store public catalog item fields only and
never embeddings.

## 7. Happy-path and malformed/invalid behavior

- **Happy:** valid input → authority/encryption/public gates/durable tombstone
  pass → dependency/transport call succeeds → atomic persist → typed record/
  disclosure/events returned (live disclosure real-time outbox/batched notices;
  copy snapshot public-only with continuation cursor; source binding projection or
  identity-owned target binding; pull deterministic delivery ids and cursor
  advance after acknowledged delivery).
- **Malformed/invalid:** wrong shape/key/type/enum/bounds → `validation_error
  field`; body oversize → `payload_too_large field=body`; over-rate →
  `rate_limited`; embedding query → `validation_error field=query.embedding`;
  wrong tenant/mismatch → `wiki_not_found`; malformed/foreign cursor →
  `cursor_invalid field=cursor`; unauthorized → `forbidden`; private/deleting/
  deleted/tombstoned → `not_published`; client-encrypted source/target →
  `encryption_lift_required`; malformed/oversize token → `capability_invalid
  field=capabilityToken`; revoked/expired → `capability_revoked`; pruned bound
  cursor → `resync_required`; unbound/malformed → `cursor_invalid`; outage/
  transport fault/timeout → `upstream_unavailable`; partial delivery → ok partial
  + delivery_failed log; failed-state pull → `internal_error`. Invalid/authority/
  capability/encryption refusals are inert with one redacted log; lifecycle
  exceptions: gate/tombstone closure, acknowledged-prefix partial retry, and
  post-window purge.
- **Wrong state mapping:** resolve revoked → `forbidden`; tombstoned →
  `not_published`; pull revoked → `forbidden`; tombstoned → `not_published`; pull
  copy → `validation_error field=kind`; resync copy → `validation_error
  field=kind`; resync revoked → `validation_error field=state`; resync tombstoned
  → `not_published`; resync failed delivery state → resets idle; duplicate revoke
  idempotent ok; revoke tombstoned → `not_published`; continueCopy complete →
  `validation_error field=state`.

## 8. Attack-vector mappings

| Local concern | Canonical AV | Control | Unit/IT anchor |
| --- | --- | --- | --- |
| Private/deleted/tombstoned existence or content oracle | `AV-03` (owner) | Publication gate/durable tombstone `not_published`; no oracle/counts; encryption_lift_required for client-encrypted | ILK-UT-21, ILK-UT-22, ILK-UT-31, ILK-UT-32, ILK-UT-34, ILK-UT-92; ILK-IT-10, ILK-IT-11, ILK-IT-37 |
| Cross-tenant access/locator confusion | `AV-02` (cross-control) | Tenant from authority; mismatch `wiki_not_found`; target binding via identity-owned lookup; no caller locator/DSN | ILK-UT-25, ILK-UT-32, ILK-UT-74, ILK-UT-79, ILK-UT-84, ILK-UT-97; ILK-IT-16, ILK-IT-28, ILK-IT-29 |
| Capability replay/forgery/revocation bypass | `AV-05` (owner) | Server-side row verification every use; token size bound; no token storage/JWT; source projection + identity cross-tenant lookup | ILK-UT-38–ILK-UT-47, ILK-UT-58, ILK-UT-73, ILK-UT-88, ILK-UT-93; ILK-IT-05, ILK-IT-13, ILK-IT-14, ILK-IT-20, ILK-IT-29 |
| Deletion residual reference/tombstone | `AV-07` (cross-control) | Gate + durable tombstone on every resolve/list/pull; `revalidateReferences` bounded; retention 30d default/purge; truthful publication sweep fields; no cross-tenant mutation | ILK-UT-37, ILK-UT-44, ILK-UT-54, ILK-UT-65, ILK-UT-67, ILK-UT-96; ILK-IT-17, ILK-IT-18, ILK-IT-19, ILK-IT-25, ILK-IT-32 |
| Live-link/feed existence/liveness leak | `AV-09` (owner) | Explicit disclosure exact real-time outbox/batched notifications/EX-04; copy no liveness/no EX-04 | ILK-UT-03, ILK-UT-04, ILK-UT-51, ILK-UT-94; ILK-IT-01, ILK-IT-03, ILK-IT-08 |
| Malformed/oversized/recursive/transport/event-log input | `AV-10` (cross-control) | Closed shape/bounds, cursor_invalid/payload_too_large/rate_limited, event-log 10000/67108864/pruned resync, transport timeout/fault bounded, no throw | ILK-UT-16–ILK-UT-91 (invalid/bounds classes), ILK-UT-95, ILK-UT-99; ILK-IT-09, ILK-IT-12, ILK-IT-15, ILK-IT-21, ILK-IT-22, ILK-IT-23, ILK-IT-27, ILK-IT-30, ILK-IT-31, ILK-IT-33–ILK-IT-36 |
| Event/notification timing side-channel | `AV-18` (owner) | Real-time outbox events (0s) disclosed; batched notifications 300s default; no caller override | ILK-UT-49, ILK-UT-95; ILK-IT-08, ILK-IT-24 |
| Secret/token leakage in logs/storage | `AV-01` (cross-control) | Redacted schema, never-log list, log_detail_bytes_max 4096, token never stored/logged | ILK-UT-11, ILK-UT-97; ILK-IT-13, ILK-IT-15 |
| External/MCP bypass | `AV-17` (cross-control) | Interlink internal ports only; service-api owns enumerated HTTP/MCP surface + security carve-out (D-24) | ILK-UT-98; cross-ref `service-api` |
| Client-encrypted indexing/reference/vector bypass | `AV-03`, `AV-06` (cross-controls) | `encryption_lift_required` on source/target ops; no content/vector/cursor mutation; client owns vectors; identity owns lift | ILK-UT-23, ILK-UT-24, ILK-UT-36, ILK-UT-66; ILK-IT-26 |
| Cross-instance transport/public gate bypass | `AV-03`, `AV-05`, `AV-09` (cross-controls) | CrossInstanceTransportPort outbound/published-only; authority-free public gates per path; never citation for vector_egress; identity-owned binding lookup; fault.interlink.transport | ILK-UT-43, ILK-UT-47, ILK-UT-73, ILK-UT-87; ILK-IT-29, ILK-IT-30 |
| Public publication gate path misuse (discoverability/citability/vector via citation) | `AV-03`, `AV-09` (cross-controls) | `CrossInstanceTransportPort.checkPublicGate` and `checkPublicPublicationGate` accept only `PublicPublicationGatePath`; never discoverability/citability; citation never for vector_egress | ILK-UT-07, ILK-UT-98; ILK-IT-30 |

`EX-04` applies narrowly to live-link consumption and published-wiki feed
observation between published peers (never private wikis/unrelated surfaces);
copy surfaces assert no liveness and never cite it. `EX-05` asserted as absence
(no vectors; embedding query refused). `EX-03` publication-owned; interlink uses
`not_published` for closure, `encryption_lift_required` for client-encrypted.
