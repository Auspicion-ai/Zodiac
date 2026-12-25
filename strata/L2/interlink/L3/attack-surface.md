# L3 — `interlink` attack surface

**Component:** `interlink` (prefix `ILK`, wave 5)
**Cross-references:** `strata/L1/attack-surface-analysis.md`;
`strata/canonical/registry.json` (AV/ATK ownership); `strata/L1/oracle-and-exceptions.md`
(accepted `EX-04`, `EX-05`); `strata/L2/interlink/interface.md`; `L3/unit-tests.md`.
Accepted rulings D-17–D-30 applied.

## 1. Trust boundaries, assets and attacker capabilities

### 1.1 Trust boundaries

| Boundary | Assets | Notes |
| --- | --- | --- |
| Client/shell ↔ service-api → InterlinkPort | Reference records, capability tokens, copy snapshots, cursor/delivery state | Resolved authority only; tokens never logged/stored; canonical refusal/log envelope; `log_detail_bytes_max=4096`; external routes/MCP owned by service-api (D-24) |
| Interlink tenant store ↔ identity/other tenants | Source-owned reference rows/bindings/tombstones, cursors/delivery | Tenant-scoped; target-end/cross-tenant capability bindings owned/resolved by identity-owned lookup (D-26); no local target rows; no cross-tenant mutation/transaction |
| Interlink ↔ PublicationPort | Publication flag, authority-free public gates per path, durable deletion tombstone, outbox feed, sweep fields | Single gate/durable tombstone checked on every resolve/list/pull/resync/revalidation (D-29); citation never for vector_egress; publication owns sweep truthfulness |
| Interlink ↔ CatalogPort | Public catalog pages | Public tier only; `includeVectors:false`; closed `CopyQuerySpec`; no private/vector/write |
| Interlink ↔ IdentityPort | ACL/roles, source grant rows, identity-owned cross-tenant binding lookup, encryption levels/lift | Fresh verification; token shown once; binding stores grantId only; no JWT; encryption lift identity-owned (D-25) |
| Interlink ↔ CrossInstanceTransportPort | Remote published catalog/change pages, public gates, target authority | Outbound/published-only; no push into NAT'd local; `fault.interlink.transport`; no raw host path/URL logged |
| Live-link subscriber ↔ pull surface | Liveness/existence/timing signal | Pull-only; EX-04 disclosed real-time outbox (`0s`); notifications batched (`300s` default); copy no liveness |

### 1.2 Assets

- Reference/publish-gated integrity and tenant isolation; source-owned binding
  projections + identity-owned cross-tenant binding lookup; durable tombstone and
  retention/purge truthfulness; outbound published-only cross-instance transport;
  real-time event vs batched notification separation; encryption_lift_required
  enforcement; no secret/payload/path/token leaks in logs/storage.

### 1.3 Attacker profiles and preconditions

| Attacker | Capability/preconditions | Targets |
| --- | --- | --- |
| Unauthenticated caller | Reaches service-api; malformed/oversized probes | Existence oracle, crash/DoS, refusal leaks |
| Malicious tenant member | Authority in tenant A; may hold source capability | Cross-tenant reference/binding read/write, private/encrypted reference |
| Revoked/stale capability holder | Old/forged/JWT-shaped token | Replay after revocation, target-end pull |
| Malicious published peer | Creates/references published public wikis; observes feed/liveness | Existence/liveness/timing side channels, private/encrypted probing |
| Network/timing observer | Observes pull responses/events/notifications | AV-18 timing side channel |
| Malformed-input attacker | Recursive/oversized/wrong-shape/embedding-query/bad-cursor payloads | Crash, unbounded work, mutation, leak |
| Cross-instance attacker/operator | Observes/forges outbound transport or public gate path | Bypass published-only/public gate/vector_egress, push into NAT'd local |
| Compromised log/storage operator | Reads interlink rows/logs | Token/capability/payload/path exfiltration |

## 2. Local vector table (mapped to canonical AV/ATK)

| Local vector | Canonical AV / battery | Attacker capability / preconditions | Impact | Mitigation / canonical refusal | Unit test IDs | Integration anchor / review |
| --- | --- | --- | --- | --- | --- | --- |
| Private/unknown/deleting/deleted/tombstoned wiki oracle | `AV-03` / `ATK-E2E-02` | Peer/tenant probes wiki ids/reference ids | Learns private/deleted existence/content | Publication gate + durable tombstone `not_published`; no counts/items/fact sheets; tenant-scoped lookup | ILK-UT-21, ILK-UT-22, ILK-UT-31, ILK-UT-32, ILK-UT-34, ILK-UT-92 | ILK-IT-10, ILK-IT-11, ILK-IT-37; covered |
| Cross-tenant reference/binding access or tenant confusion | `AV-02` / `ATK-E2E-01` | Tenant A supplies tenant B ids/cursors/locators | Reads/mutates other tenant or discloses existence | Tenant from authority; mismatch `wiki_not_found`; source-owned local bindings; target bindings via identity-owned lookup; no caller locator; no cross-tenant mutation | ILK-UT-25, ILK-UT-32, ILK-UT-74, ILK-UT-79, ILK-UT-84, ILK-UT-97 | ILK-IT-16, ILK-IT-28, ILK-IT-29; covered |
| Capability replay/forgery/JWT/revocation bypass | `AV-05` / `ATK-E2E-05` | Revoked/stale holder presents old/forged/oversized/JWT token | Continued reference/target pull after revocation | Server-side `IdentityPort` verify/cross-tenant lookup every use; token bound/never stored/logged; `capability_invalid`/`capability_revoked`; no JWT; revocation row state | ILK-UT-38–ILK-UT-47, ILK-UT-58, ILK-UT-73, ILK-UT-88, ILK-UT-93 | ILK-IT-05, ILK-IT-13, ILK-IT-14, ILK-IT-20, ILK-IT-29; covered |
| Live-link/feed existence/liveness leak | `AV-09` / `ATK-E2E-05`; accepted `EX-04` | Published peer creates/observes live link or published feed | Learns remote wiki exists/updates | Explicit disclosure exact real-time outbox 0s/batched notifications 300s/EX-04; copy `livenessChannel:'none'`/no EX-04; publication gate | ILK-UT-03, ILK-UT-04, ILK-UT-51, ILK-UT-94 | ILK-IT-01, ILK-IT-03, ILK-IT-08; covered |
| Deletion residual reference/tombstone or premature purge | `AV-07` / `ATK-E2E-03` | Deleting tenant/peer observes old reference/pull or wrong retention | Residual access or false deletion | Durable `checkPublicAvailability` on every resolve/list/pull/resync/revalidation; tombstone `not_published`; bounded revalidation; retention 30d default configurable/purgeAfter; truthful publication sweep fields; no cross-tenant mutation | ILK-UT-10, ILK-UT-37, ILK-UT-44, ILK-UT-54, ILK-UT-65, ILK-UT-67, ILK-UT-96 | ILK-IT-17, ILK-IT-18, ILK-IT-19, ILK-IT-25, ILK-IT-32; covered |
| Malformed/oversized/recursive/embedding-query/invalid-cursor input | `AV-10` / `ATK-E2E-07` | Malformed-input attacker sends bad shapes/keys/types/recursion/embedding query/oversize/bad limits/cursors | Crash, throw, mutation, resource exhaustion, oracle | Closed shape/bounds before deps; closed non-embedding CopyQuerySpec; validation_error/payload_too_large/rate_limited/capability_invalid/cursor_invalid; event-log rows 10000/bytes 67108864/pruned resync; bounded copy continuation; no throw | ILK-UT-16–ILK-UT-91 (invalid/bounds classes), ILK-UT-95, ILK-UT-99 | ILK-IT-09, ILK-IT-12, ILK-IT-15, ILK-IT-21, ILK-IT-22, ILK-IT-23, ILK-IT-27, ILK-IT-30, ILK-IT-31, ILK-IT-33–ILK-IT-36; covered |
| Event-feed/notification cadence side channel | `AV-18` / `ATK-E2E-10` | Timing observer measures events/notifications | Infers editing behavior/existence timing | Real-time outbox events 0s disclosed; notifications batched 300s default; no caller override; event-log bounds D-30 | ILK-UT-49, ILK-UT-94, ILK-UT-95, ILK-UT-99 | ILK-IT-08, ILK-IT-24, ILK-IT-31; covered |
| Secret/token/path exfiltration in logs/errors/storage | `AV-01` / `ATK-E2E-08` (also ATK-E2E-01) | Compromised operator/log reader or malformed error | Theft of tokens/payloads/keys/host paths/URLs | Redacted schema; never-log list; token never stored/logged; detail ≤4096; correlation ≤128; no stack traces | ILK-UT-11, ILK-UT-13, ILK-UT-14, ILK-UT-97 | ILK-IT-13, ILK-IT-15; covered |
| External/MCP bypass or route exposure | `AV-17` / `ATK-E2E-09` | Caller attempts unenumerated route/MCP/security config | Bypass auth/gate or security mutation | Interlink internal ports only; service-api enumerates HTTP/non-security MCP and enforces `mcp_not_available` security carve-out (D-24) | ILK-UT-98 | cross-component service-api; covered |
| Client-encrypted wiki reference/index/vector bypass | `AV-03`, `AV-06` / `ATK-E2E-02` | Peer/tenant attempts reference/copy/resolve/pull against client-encrypted wiki | References/indexes/vectors client-encrypted content | D-25 backup-only; source/target operations refuse `encryption_lift_required`; no content/vector/cursor mutation; client owns vector indexing; identity owns explicit lift | ILK-UT-23, ILK-UT-24, ILK-UT-36, ILK-UT-45, ILK-UT-66 | ILK-IT-26; covered |
| Cross-instance transport/public gate/vector-egress bypass or inbound push | `AV-03`, `AV-05`, `AV-09` / `ATK-E2E-02`, `ATK-E2E-05` | Peer/attacker forces transport or gate path misuse | Unauthorized cross-instance catalog/change access or vector egress | `CrossInstanceTransportPort` outbound/published-only; publication authority-free public gates per path; citation never for vector_egress; identity-owned cross-tenant binding lookup; `fault.interlink.transport` → upstream_unavailable; no inbound push | ILK-UT-07, ILK-UT-26, ILK-UT-43, ILK-UT-47, ILK-UT-73, ILK-UT-87, ILK-UT-91 | ILK-IT-29, ILK-IT-30; covered |
| Public publication gate path misuse (discoverability/citability/citation-for-vector) | `AV-03`, `AV-09` / `ATK-E2E-02`, `ATK-E2E-05` | Caller/transport passes a path authority-free gate rejects or substitutes citation for vector_egress | Bypass visibility/vector-egress gate | `PublicPublicationGatePath` excludes discoverability/citability; citation never for `vector_egress`; transport/public adapters accept only allowed paths | ILK-UT-07, ILK-UT-98 | ILK-IT-30; covered |

## 3. Happy-path control assertions

- **Control 1 (live link/copy public gates):** published public A/B with valid
  authority; create/resolve live link and copy; source `checkPublicationGate`
  and target authority-free public `reference` gate + durable tombstone checked;
  live disclosure exact real-time outbox 0s/batched notifications 300s/EX-04;
  copy no liveness/no EX-04; citation gate never called for `reference`/`vector_egress`.
- **Control 2 (copy continuation/no vectors):** createCopy/continueCopy bounded
  public pages with opaque catalog cursor, no embeddings, `includeVectors:false`;
  embedding query refused.
- **Control 3 (live pull/outbox/partial):** source outbox and remote transport
  deliveries deterministic; cursor last acknowledged; partial fault ok partial
  retrying; retry bound 5; duplicate idempotent; real-time events vs batched
  notifications separated.
- **Control 4 (capability stateful):** source binding projection and
  identity-owned target binding lookup resolve tokens once; revoke yields
  `capability_revoked`.
- **Control 5 (durable tombstone/retention):** closed/tombstoned end yields
  `not_published` on every resolve/list/pull; tombstone retained 30d default
  configurable then purged; publication sweep fields truthful; no cross-tenant mutation.
- **Control 6 (client-encrypted/D-25):** source/target client-encrypted
  operations refuse `encryption_lift_required`; after identity lift to `public`
  and gate allow, normal flow succeeds.
- **Control 7 (cross-instance/D-26):** outbound `CrossInstanceTransportPort`
  fetches published catalog/change/public gates/authority under timeout/page
  bounds; no inbound push; transport fault `upstream_unavailable`; vector_egress
  path uses vector_egress gate, never citation.

## 4. Malformed/invalid negative and error-log verification

Every invalid/malformed/malicious case in `L3/unit-tests.md` §3 and
`integration-cases.md` §3/§4 asserts:

1. one canonical refusal from `InterlinkOwnedRefusalName`
   (`validation_error`, `forbidden`, `wiki_not_found`, `not_published`,
   `encryption_lift_required`, `capability_invalid`, `capability_revoked`,
   `resync_required`, `cursor_invalid`, `upstream_unavailable`,
   `payload_too_large`, `rate_limited`, `internal_error`) or propagated sibling
   refusal; never invented name; never uncaught throw/unhandled rejection;
2. one structured host log with `level`, `subsystem:'interlink'`, `event:
   'interlink.refusal'` (or `interlink.live_link.delivery_failed` for ok-partial
   delivery fault), `operation`, `refusal`, `correlationId`/`requestId`,
   `subject`/`field`, redacted `detail` bounded by `log_detail_bytes_max=4096`;
3. no secret/token/cookie/capability material/key/escrow/body/raw path/URL/DSN/
   upstream payload/stack trace in logs or client details;
4. no persistent state mutation for invalid/authority/encryption/capability
   refusals; lifecycle exceptions: gate/tombstone closure, ok-partial delivery
   acknowledged-prefix retry state, and post-window purge.

Severity mapping: `warn` for validation_error, forbidden, wiki_not_found,
not_published, encryption_lift_required, capability_invalid, capability_revoked,
resync_required, cursor_invalid, payload_too_large, rate_limited; `error` for
upstream_unavailable, internal_error (and delivery_failed ok-partial log with
refusal internal_error). `ILK-UT-97`, `ILK-IT-13`, `ILK-IT-15` scan logs/rows for
leakage and detail bound.

## 5. Accepted exception

### EX-04 — Live links and published-wiki change feeds leak existence and liveness
- **Exact reference:** `strata/L1/oracle-and-exceptions.md` §2 `EX-04`; owners
  `interlink` + `publication`; accepted hazard: live link or observed published-
  wiki feed leaks existence and update timing; real-time outbox change events
  (`change_event_max_delay_seconds=0`) make timing disclosure explicit; batched
  notifications (`notification_batch_delay_seconds=300` default) are separate; a
  copy has no liveness channel.
- **Narrow match rule:** only live-link consumption and published-wiki change-feed
  observation between published peers cite `EX-04` (live record/resolve/pull/list
  and ILK-UT-03/ILK-UT-94/ILK-IT-01/ILK-IT-08). Copy surfaces assert
  `livenessChannel:'none'` and never cite it; private/encrypted/unrelated
  surfaces never cite it.
- **Recheck trigger:** any change to the reference model or D-19 delivery policy.

Other exceptions: `EX-05` absence only (no embedding comparison/vector egress;
embedding query refused); `EX-03` publication-owned, not cited by interlink
(interlink uses `not_published` for closure and `encryption_lift_required` for
client-encrypted); `EX-01/02/06/07` outside boundary.

## 6. Accepted implementation notes

- D-25 client-encrypted backup-only, `encryption_lift_required`, identity lift,
  client-owned vector indexing.
- D-26 `CrossInstanceTransportPort` outbound/published-only, identity-owned
  cross-tenant binding lookup, publication authority-free public gates for
  searchability/reference/citation/vector_egress, never citation for vector_egress.
- D-29 durable deletion tombstone every resolve/list/pull/resync/revalidation,
  bounded revalidation/tombstone propagation, truthful publication sweep fields,
  no cross-tenant mutation assumption.
- D-19 real-time outbox events 0s + batched notifications 300s default.
- D-30 event-log rows 10000/bytes 67108864; pruned bound cursor resync_required,
  cursor_invalid malformed/foreign/unbound.
- D-17 retention 30 days default configurable; purge after window.
- D-24 service-api enumerates HTTP/non-security MCP; security configuration has no
  MCP form (`mcp_not_available`); interlink internal ports only.
- Fault points: `fault.interlink.delivery`, `fault.interlink.transport`.
