# interlink (`ILK`) implementation coverage

Target: frozen `strata/L2/interlink/interface.md`, `detailed-plan.md`,
`integration-cases.md`, `L3/design.md`, `L3/unit-tests.md`,
`L3/attack-surface.md`, canonical facts in `strata/canonical/*.json`, and
accepted rulings `D-03`, `D-04`, `D-13`, `D-14`, `D-17`, `D-19`, `D-20`,
`D-24`–`D-30`.

Commands:

```sh
node --test tests/interlink
node --test tests/interlink/index.js
npm run typecheck
node strata/tools/docs-lint.mjs
```

`package.json` was not edited. `tests/interlink/index.js` imports every suite
so both directory and entry-point invocations work.

## Source files produced (only under `src/interlink/`)

- `ports/interlink-port.ts`, `ports/cross-instance-transport-port.ts` — full
  declared public types, `InterlinkPort` (13 operations) and
  `CrossInstanceTransportPort` (5 operations, including declared
  `getRemoteAvailability`); `index.ts` exports declared port types, the
  composition factory, and the HTTP cross-instance adapter/factory/peer
  contract constants/options (updated export note; no longer exports only
  port types + composition factory). Canonical/docs delta note: aligned to updated frozen
  interlink docs for `RemoteAvailabilityDecision` (`targetTenantId`,
  `publiclyAvailable`, `tombstoned`, optional `tombstoneId`), required
  `getRemoteAvailability`/`fetchTargetAuthority` fields, D-22 copy validation
  (no per-item request-body payload cap; canonical
  `interlink_copy_max_pages`/`interlink_copy_max_bytes` only), and optional
  `targetReference` on capability-mode `fetchPublishedChanges` so direct port
  calls can verify exact identity bindings (pull service supplies the literal
  `referenceId`).
- `composition.ts`, `index.ts`, `service/interlink-service.ts` — composition
  factory with required explicit cursor signing key (>=32 bytes, no fallback),
  deterministic clock/id/token/rate-limit/timeout/fault seams, logging sink and
  public exports.
- `bounds/limits-adapter.ts`, `bounds/runtime.ts` — canonical limit reads via
  `src/shared/canonical.ts` including `interlink_copy_max_pages` and
  `interlink_copy_max_bytes`; configurable D-17 retention and D-19 notification
  batching; deterministic clock/id/token/rate-limit/timeout/fault seams with
  race/abort support; HMAC keyset cursor codec.
- `authority/access-gate.ts`, `eligibility/encryption-gate.ts` — fresh
  `IdentityPort.authorizeAction` binding and D-25 `encryption_lift_required`.
- `publication/publication-gate.ts`, `publication/durable-tombstone.ts`,
  `publication/sweep-status-adapter.ts` — authority gate
  (`checkPublicationGate(path:'reference')`), authority-free public gates
  (`checkPublicPublicationGate` / `CrossInstanceTransportPort.checkPublicGate`
  accepting only `searchability`/`reference`/`citation`/`vector_egress`),
  durable `checkPublicAvailability` + `getPublicationTombstone` on every local
  resolve/list/pull/resync/revalidation, remote `getRemoteAvailability` for
  remote targets, and truthful publication sweep-field read/record delegation.
- `catalog/copy-snapshot.ts` — local public catalog page adapter with
  `includeVectors:false`, closed non-embedding `CopyQuerySpec`, page validation
  (`wikiId`, item limit, item payload bytes, dedup), canonical copy progress
  bounds (`interlink_copy_max_pages=1000`, `interlink_copy_max_bytes=67108864`).
- `transport/cross-instance-transport.ts`,
  `transport/in-memory-transport-adapter.ts` — outbound published-only
  transport core/port wrapper + deterministic in-memory remote-node reference
  adapter with scripted catalog/change/gate/availability/authority pages, call
  log, race hooks (`beforeCall`/`afterCall`), `fault.interlink.transport`,
  timeout, exact change-event sanitization, published-only/capability-verified
  `fetchTargetAuthority`, and remote availability/tombstone checks. The public
  port wrapper exposes only declared operations, including optional public
  `resetPublishedBaseline` delegating to the core internal baseline reset
  (no `resetTargetBaseline` alias). No inbound push operation exists.
- `transport/http-transport-adapter.ts`, `transport/http-peer-contract.md` —
  production outbound HTTP JSON `CrossInstanceTransportAdapter`
  (`HttpCrossInstanceTransportAdapter` / `createHttpCrossInstanceTransportAdapter`)
  implementing the standalone Zodiac peer contract v1 documented in
  `http-peer-contract.md` (distinct peer namespace
  `/v1/peer/published/{targetWikiId}/` for catalog-page, changes, gate,
  authority, availability, and baseline-reset (baseline-reset is a target-only
  public read body `{ targetWikiId }`; core-provided targetAccess/tenant/scope/
  capability fields are ignored and never sent); target-only POST JSON bodies,
  `x-zodiac-peer-contract-version` explicit/default validated v1, peer auth
  header config; NOT `service-api` user routes). Configurable base URL
  (https required for non-loopback unless explicit `allowInsecureNonLoopback`),
  timeout/max-bytes capped by canonical `request_timeout_seconds` /
  `interlink_copy_max_bytes`, validated `fetchImpl`, path overrides with
  encoded dot/separator/malformed-percent/non-ASCII rejection, reserved header
  denial and byte/control validation, auth/authorization-style static header
  secret scrubbing, bounded linear-time block accumulation, `redirect:'manual'`,
  AbortSignal timeout combined with core operation-wide remaining
  deadline/signal, strict UTF-8/JSON depth (64)/size guards, closed input
  validation before network, exact forwarding of
  `targetTenantId`/`targetWikiId`/`targetReference`/`bindingScope`/
  `capabilityToken` (capability material only in JSON body, whitespace/control
  rejected), canonical refusal propagation with
  `method_not_allowed`/`route_not_found` mapped to `upstream_unavailable`,
  unknown/malformed mapped to `internal_error`/`upstream_unavailable`,
  late-response body cancellation and no-throw/no-leak handling. Exported from
  `interlink/index.ts` and `composition.ts`; composition accepts `httpTransport`
  and `environment`, and fails closed for omitted transport in production.
- `storage/tenant-store.ts`, `references/reference-store.ts` — tenant-scoped
  store seam and deterministic in-memory reference adapter with transactional
  snapshot rollback, per-tenant isolation, write fault/race hooks and snapshot
  export.
- `references/live-link-service.ts`, `references/copy-service.ts`,
  `references/revalidate-service.ts`, `references/reference-checks.ts`,
  `references/create-support.ts` — create/resolve/revoke/resync live links;
  create/continue/resolve copies; bounded revalidation/retention purge;
  tombstone lifecycle; durable tombstone checks; no cross-tenant mutation.
- `links/cursor-state.ts`, `links/live-update-pull.ts`,
  `links/delivery-retry.ts`, `links/notification-policy.ts`,
  `links/event-log-bounds.ts` — per-end monotonic cursors, deterministic
  delivery ids, partial acknowledged-prefix delivery, retry bound
  `interlink_delivery_retry_max=5`, failed-state refusal until resync,
  real-time outbox disclosure (`change_event_max_delay_seconds=0`) + batched
  notifications (`notification_batch_delay_seconds=300` default/configurable),
  D-30 canonical log row + byte bounds on returned event batches, exact
  `PublishedChangeEvent` shape/ordering/foreign-wiki validation, keyset signed
  cursors, and no misleading EventLogBounds classification helper.
- `capabilities/binding-service.ts`, `capabilities/verify-service.ts`,
  `capabilities/cross-tenant-binding-adapter.ts` — source-owned binding
  projections (`grantId`) and identity-owned cross-tenant binding lookup/issue/
  verify/revoke with exact `targetTenantId`/`targetWikiId`/`targetReference`/
  `scope`/`bindingId`; tokens shown once, never stored/logged; no stateless JWT;
  no target-owned grant rows stored locally.
- `audit/list-service.ts` — bounded tombstone-aware reference audit and
  capability grant listing with stable keyset signed per-tenant/filter-bound
  cursors, publication gate/durable tombstone checks for grants, no
  tokens/totals/payloads.
- `deletion/tombstone-gate.ts`, `deletion/retention-policy.ts` — D-17
  `retention_window_days=30` default/configurable, `purgeAfter`, hard purge
  after window with truthful audit; purge removes copy progress sidecars.
- `errors/refusal-mapping.ts`, `errors/input-validation.ts`,
  `errors/operation-inputs.ts`, `errors/operation-support.ts` — canonical
  refusal allow-set restricted to declared interlink/identity/publication/
  catalog unions, closed-shape/getter/Proxy/cycle-safe validation, safe body
  byte measurement, canonical limit validation, operation-wide deadline/race
  mutation helpers with compensation/partial-failure status support. Only
  canonical refusal/limit/fault names are used.
- `capabilities/token-validation.ts` — single consolidated capability-token
  shape/length validator used by capability verification and transport.
- `logging/redacted-events.ts` — canonical structured log envelope
  (`subsystem:'interlink'`), refusal severity mapping, redacted/bounded detail
  via shared `redactDetail`, safe correlation-id fallbacks, never-log fields
  (tokens/keys/paths/bodies/stack traces).

## Operations implemented (18)

`InterlinkPort`: `createLiveLink`, `createCopy`, `continueCopy`,
`resolveReference`, `resolveCapabilityLink`, `pullLiveUpdate`, `resyncLiveLink`,
`revokeLiveLink`, `revalidateReferences`, `issueCapabilityLinkGrant`,
`revokeCapabilityLinkGrant`, `listReferences`, `listCapabilityLinkGrants`.

`CrossInstanceTransportPort`: `fetchPublishedCatalogPage`,
`fetchPublishedChanges`, `checkPublicGate`, `fetchTargetAuthority`,
`getRemoteAvailability`.

## Test suites (94 tests)

| Suite | Coverage |
| --- | --- |
| `tests/interlink/live-link-copy.test.ts` | Live link create/resolve disclosure exact real-time outbox/batched notifications/EX-04; local and remote copy create/continue/resolve no EX-04/no embedding/`includeVectors:false`/bounded cursor; resync local baseline; revoke with bound grant and idempotency; source-owned capability issue/resolve/revoke/revoked; list references/grants pagination; D-25 source/target encryption_lift_required + post-lift success; targetAccess wrong wiki. |
| `tests/interlink/pull-delivery.test.ts` | Source and target live pulls deterministic delivery ids/cursors; partial fault acknowledged prefix; duplicate replay suppression; retry bound exhaustion to `failed`; failed-state `internal_error` until resync; mid-flight source closure/tombstone; `resync_required`/`cursor_invalid`/`upstream_unavailable`/timeout; target authority revoked mid-flight; copy/revoked/validation refusals; cross-tenant target capability issue/resolve/pull/revoke with exact identity fields and no token storage/logging. |
| `tests/interlink/tombstone-revalidate-list.test.ts` | Closure tombstones reference with reason/end/retention/purgeAfter; retained audit while retained; purge only at `purgeAfter`; configurable retention; atomic revalidation page; revoked/foreign/unknown resolve refusals; malformed/foreign/filter-mismatched signed cursor refusals. |
| `tests/interlink/validation-security.test.ts` | Missing/extra/wrong-type/enum/self-reference/remote-to-local/embedding/recursive query/limit/body oversize; public gate refusals/encryption/upstream; token empty/oversize/JWT-shaped/orphan/revoked binding; revoke live/issue/revoke grant authority/expiry/exact-target/unavailable failures; list/revalidate/pull/resync state validation; rate limit, correlation length, Proxy/getter/cycle hostile inputs, canary redaction; D-24 internal-port-only absence. |
| `tests/interlink/transport.test.ts` | Outbound published-only catalog (embedding stripped)/change pages; all four public gate paths; discoverability/citability rejection and citation-never-for-vector_egress enforcement; target authority fetch; transport fault/timeout `upstream_unavailable` with no adapter call/raw path leak; published/encrypted refusals; input bounds; D-19 defaults/configurable batching + no caller override; D-30 bounds; remote resync transport baseline reset; DR-05 public `resetPublishedBaseline` delegation/validation and no internal `resetTargetBaseline` alias. |
| `tests/interlink/http-transport.test.ts` | Loopback `node:http` stub/peer tests (no external network): standalone peer contract v1 server end-to-end for all six operations (peer namespace, contract version header, peer auth header, target-only bodies/no `localWikiId`, baseline target-only `{targetWikiId}` body ignoring targetAccess/tenant/scope, protocol refusal mapping, response version mismatch); all adapter operations + optional baseline reset happy; exact target forwarding/token never URL/outcome/log; auth header/static authorization echo scrubbing; path override/encoded dot-separator-percent/non-ASCII rejection; loopback/TLS policy; canonical timeout/max-byte boundaries; fetchImpl null/noncallable; reserved headers/control/byte-length guards; canonical refusal propagation incl. dependency refusals; unknown/malformed refusal mapping; malformed JSON/envelope/UTF-8/depth/oversize (content-length/chunked/many tiny chunks linear stress)/non-stream no-text-fallback/redirect/timeout/hung body/hung reader/late-response cancellation/status getter throw/getReader throw/closed-port/network sync+async/hostile fetch failure mapping with no throw; malformed/target-mismatched success values per operation; closed-shape validation before network incl. ctx.requestId control/internal-whitespace tokens/target-only baseline request; composition `httpTransport`/redacted logs/authority token forwarding; core deadline shorter than adapter timeout cancels peer request; production composition fails closed without explicit transport; ambiguous config rejection. |
| `tests/interlink/races-failures.test.ts` | continueCopy catalog `cursor_invalid`; create/continue transport fault subject mapping; target closure tombstones live/copy and list; durable tombstone list closure; cross-tenant isolation during revalidation/access; upstream outage leaves active refs unchanged; store save fault `internal_error`; transaction rollback on purge fault; target closure mid-flight; local target client-encrypted. |
| `tests/interlink/coverage-extras.test.ts` | List source encryption gate; throwing dependency maps to `upstream_unavailable` no throw; oversized change batch refusal; target capability missing/source gate closure in resolveCapabilityLink; D-29 truthful sweep status read/record through adapter; target authority tenant mismatch + token not logged. |
| `tests/interlink/review-fixes.test.ts` | ILK-R-01..R-16 + DR-05 regression coverage: create-time capability forbidden/target authority verification/resolve capability targetAccess; fetchTargetAuthority published-only/capability exact negatives; event shape/foreign/extra/missing/order sanitization + monotonic cursor; remote truncation/inconsistent hasMore; hanging read/mutation timeouts + slow successful mutation; non-create rate limiting order/key/authority isolation; keyset pagination across tombstone/purge; closed-target grant issue/list; event row+byte bounds and no misleading classification; copy wiki/limit/payload/dedup/max pages/max bytes; identity-success/store-failure compensation and multi-binding revoke partial reconciliation; forged caller encryptionLevel across operations; remote-only tombstone availability; expired token/resync closed/tombstoned/continue complete; exact declared public ops incl. optional public resetPublishedBaseline (no internal resetTargetBaseline alias); hostile dependency refusal sanitization and removed invented caps. |
| `tests/interlink/review-fixes-2.test.ts` | ILK-R-18..R-27 regression coverage: public copy item >64KiB accepted within total byte bound (D-22 no per-item cap); raw oversize payload rejected before structuredClone; source publication outage propagation on list/revoke/grant paths; bounded page reference validation and pagination ordering for listCapabilityLinkGrants; shared transport operation deadline across sequential steps; direct fetchPublishedChanges capability verification exact fields + adapter tenant/scope/targetAccess honoring; remote availability targetTenantId pass-through and response tenant/wiki validation; legacy offset cursor rejection; resolve/continue authority-mode target authorization; direct local binding expiresAt expiry. |
| `tests/interlink/review-fixes-3.test.ts` | ILK-R-28..R-31 regression coverage: D-29 source-gate-closure tombstone lifecycle across resolve/pull/continue/resync/revalidate/issue grant/revoke grant/list references/list grants/revoke live (reason/end/retention/purge fields, content/cursor preserved, no post-closure upstream call/identity mutation); source outage refusal remains non-tombstoning; required `fetchTargetAuthority` field validation and capability-only `fetchPublishedChanges.targetReference`; direct authority-mode transport change pull identity `wiki.read` denial/authorization. |
| `tests/interlink/fixtures.ts`, `helpers.ts` | Deterministic clock/ids/context/authority; Fake Identity/Publication/Catalog doubles with call logs and overrides; in-memory reference/transport adapters; refusal/log/non-mutation/no-throw/canary harness. |
| `tests/interlink/index.js` | Imports all interlink suites. |

## Coverage classification and gaps

- **Grouped port/fixture coverage:** the suites exercise every public
  operation, every frozen `ILK-UT-*` / `ILK-IT-*` behavior class, all canonical
  refusal classes, all required log/no-mutation/no-throw assertions, and all
  local attack-vector controls (`AV-01`, `AV-02`, `AV-03`, `AV-05`, `AV-06`,
  `AV-07`, `AV-09`, `AV-10`, `AV-17`, `AV-18`; batteries `ATK-E2E-01`,
  `ATK-E2E-02`, `ATK-E2E-03`, `ATK-E2E-05`, `ATK-E2E-07`, `ATK-E2E-08`,
  `ATK-E2E-09`, `ATK-E2E-10`). They are grouped by feature/failure class rather
  than one test per frozen row; every frozen behavior class is represented.
- **Adapter gaps (release gates):**
  - Real durable tenant-scoped reference/copy/cursor/delivery/binding store
    (Postgres/RLS or equivalent) is not implemented; only the deterministic
    in-memory reference adapter with transactional snapshot rollback/hooks is
    provided. Durable restart/recovery and concurrent multi-writer semantics
    remain an adapter integration gate.
  - Real remote HTTP/cross-instance transport is now implemented by
    `HttpCrossInstanceTransportAdapter` (outbound fetch, bounded/timeout/
    redirect-safe JSON envelope mapping, loopback-tested); a Solomon/discovery-
    backed service discovery/TLS/mTLS deployment adapter and live cross-instance
    interop test against a deployed peer remain release gates.
  - **Production guard:** `composition.ts` fails closed when
    `environment: 'production'` and neither `transport`, `transportAdapter`, nor
    `httpTransport` is supplied. For non-production/test compositions it still
    defaults to `InMemoryCrossInstanceTransportAdapter` (deterministic
    reference/fixture adapter only; no network I/O, not for production remote
    transport). Production composition must inject `httpTransport` or another
    declared adapter explicitly.
  - **Peer HTTP contract / service-api peer routes release gate:**
    `http-peer-contract.md` defines the standalone peer namespace/contract
    (`/v1/peer/published/...`, target-only POST JSON, peer auth/version
    headers). `service-api` does not yet implement inbound peer routes; its
    existing user-facing compose cross-instance routes require caller
    `localWikiId`, use GET for changes, and lack availability/baseline. Peer
    route/gateway implementation on `service-api` (or approved coordinator
    translation) remains a cross-component release gate. A
    Solomon/discovery-backed service discovery/TLS/mTLS deployment adapter and
    live interop test also remain release gates; trusted-config/no-SSRF/TLS/
    egress policy is documented in `http-peer-contract.md`.
  - Real composition wiring to production Identity/Publication/Catalog adapters
    and service-api HTTP/MCP surface (D-24) is outside this component.
- **Deliberate non-claims:** interlink does not own publication flags, catalog
  rows/vectors, identity grant rows/cross-tenant binding storage, or encryption
  lift. It never claims global sweep completion; publication owns truthful
  `tombstonePropagation`/`completionBlockedBy` and interlink only reads/delegates
  them. No cross-tenant transaction or mutation is assumed.
- **Canonical/frozen-doc/identity deltas and implementation-deltas ref:**
  See `strata/L1/reviews/implementation-deltas.md` for interlink entries
  covering canonical limits (`interlink_copy_max_pages=1000`,
  `interlink_copy_max_bytes=67108864`), frozen interlink doc alignment
  (`RemoteAvailabilityDecision` with `targetTenantId`/`publiclyAvailable`/
  `tombstoned`/optional `tombstoneId`; required `getRemoteAvailability` and
  `fetchTargetAuthority` fields; optional `fetchPublishedChanges.targetReference`
  required iff capability mode), identity authorization/revalidated
  `encryptionLevel` handling, and implementation deltas (copy progress store
  sidecar, internal remote baseline reset, compensation/partial reconciliation
  logs). `index.ts` exports declared port types, the composition factory, and
  the HTTP adapter/factory/peer-contract constants/option types.
- **Implementation notes recorded:** `CrossInstanceTransportPort` declares
  `getRemoteAvailability` with required `targetTenantId`/`targetWikiId` and
  validates response tenant/wiki; DR-05 exposes optional public
  `resetPublishedBaseline` delegating to the core internal `resetTargetBaseline`
  (which remains internal/non-public) and used by remote resync; peer request
  body stays target-only `{ targetWikiId }`. Unused `clearLiveLinkCursors` helper was removed. Source publication
  refusals propagate unchanged through `checkSourceEncryptionGate` except
  source gate closure, which flows through reference lifecycle handling to
  persist `publication_gate_closed` tombstones (end/reason/retention/purge
  fields) without mutating stored content/cursors. Transport core shares one
  operation-wide deadline across sequential transport steps; legacy offset-only
  signed cursors are rejected as `cursor_invalid`; capability-mode direct
  `fetchPublishedChanges` verifies exact identity binding fields and
  authority-mode direct change pull validates through identity
  `authorizeAction('wiki.read')`. Capability-mode `targetAccess` is refused at
  create time (`validation_error` field `targetAccess`) until a reference
  exists and is verified on reference-scoped operations with exact
  `targetTenantId`/`targetWikiId`/`targetReference`/`scope`. External identity
  mutations use timeout-race mutation calls, compensation on local persist
  failure, and explicit partial/reconciliation log detail for multi-binding
  revoke/live-link and revoke-grant partial failures; no durable
  external-mutation outbox is implemented (tracked adapter gap). HTTP transport
  delta note (recorded in `strata/L1/reviews/implementation-deltas.md`): `http-transport-adapter.ts` implements the
  standalone peer contract v1 documented in `transport/http-peer-contract.md`,
  targeting a distinct peer namespace
  `/v1/peer/published/{targetWikiId}/{catalog-page,changes,gate,authority,availability,baseline-reset}`
  with target-only POST JSON bodies (`baseline-reset` body is exactly
  `{ targetWikiId }`, public baseline read ignoring core targetAccess/tenant/
  scope/capability fields), `x-zodiac-peer-contract-version: 1`, and configured
  peer auth header. These defaults do NOT target `service-api`'s
  user-facing `/v1/cross-instance/...` compose routes (which require a caller
  `localWikiId` body, register changes as GET, and lack availability/baseline).
  Implementing inbound peer routes/gateway for this contract in `service-api`
  is a cross-component release gate; `pathOverrides` can point at an equivalent
  peer gateway/deployment route, and no inbound push route exists. Transport
  core now propagates operation-wide remaining deadline/AbortSignal into adapter
  inputs; HTTP adapter enforces trusted-config/no-SSRF/TLS policy, rejects
  non-loopback plain http unless explicitly opted in, uses linear-time bounded
  block accumulation, and validates/caps timeout and response bytes by
  canonical limits. Capability token charset aligned with service-api (internal
  whitespace/control rejected).
  Source D-25
  encryption checks occur only after authorization and use identity's
  revalidated decision level when present or the publication gate; never the
  caller-supplied authority field. Authority-free publication probes may
  collapse client-encrypted targets to `not_published` per publication's
  PUB-REV4-09 interpretation; interlink propagates `encryption_lift_required`
  wherever the authority-bearing gate/authority supplies it.

## Attack-vector mapping in tests

| Global AV | Tests / controls |
| --- | --- |
| `AV-01` | Token canaries in `live-link-copy.test.ts` (token never in store/log), `pull-delivery.test.ts` cross-tenant token, `validation-security.test.ts` token/JWT/canary + bounded correlation/detail, `coverage-extras.test.ts` transport token not logged; `assertLogsClean` scans every log for secrets/paths/stack traces. |
| `AV-02` | Cross-tenant resolve/list/revalidate/register isolation in `tombstone-revalidate-list.test.ts`, `races-failures.test.ts`, `validation-security.test.ts`, cross-tenant exact binding in `pull-delivery.test.ts`; `wiki_not_found` uniform. |
| `AV-03` | Private/unknown/deleting/deleted/closed target refusals uniform `not_published` in `validation-security.test.ts`, `races-failures.test.ts`, `tombstone-revalidate-list.test.ts`; no citation/fact-sheet oracle; client-encrypted `encryption_lift_required` in `live-link-copy.test.ts`, `validation-security.test.ts`, `races-failures.test.ts`. |
| `AV-05` | Source and cross-tenant capability issue/verify/revoke/replay in `live-link-copy.test.ts`, `pull-delivery.test.ts`, `validation-security.test.ts`, `coverage-extras.test.ts`; exact identity fields; token bound; no stateless JWT; revocation immediate. |
| `AV-06` | D-25 client-encrypted backup-only refusals and post-lift public flow in `live-link-copy.test.ts`; client-owned vector indexing/no vector reads. |
| `AV-07` | D-29 durable tombstone on resolve/list/pull/resync/revalidate in `tombstone-revalidate-list.test.ts`, `races-failures.test.ts`, `pull-delivery.test.ts`; D-17 retention default/configurable/purge; truthful sweep fields via adapter test; no cross-tenant mutation. |
| `AV-09` | EX-04 disclosure exact real-time outbox/batched notifications in `live-link-copy.test.ts`; copy no liveness/no EX-04; pull cursors/mid-flight closure in `pull-delivery.test.ts`; transport published-only gates in `transport.test.ts`. |
| `AV-10` | Closed-shape/bounds/cycles/embedding/Proxy/getter/body/rate/timeout/cursor/event-log matrices in `validation-security.test.ts`, `pull-delivery.test.ts`, `transport.test.ts`, `tombstone-revalidate-list.test.ts`, `races-failures.test.ts`; no uncaught throw. |
| `AV-17` | D-24 internal-ports-only/absence test in `validation-security.test.ts`; no external route/MCP/security-configuration operation exported. |
| `AV-18` | D-19 real-time outbox 0s/batched notifications 300s default/configurable/no caller override in `transport.test.ts`, `live-link-copy.test.ts`, `pull-delivery.test.ts`; D-30 bounds. |

