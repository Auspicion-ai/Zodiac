# L1 — Post-freeze implementation contract deltas (2026-12-23)

These narrow deltas were introduced during implementation review/fix passes after
the G4 freeze. They are additive seams/evidence fields or security hardening
required to satisfy the frozen rulings; no accepted decision was reopened.
They require the normal generator + lint gate and delta-only review.

## Canonical changes

- Added baseline limits `interlink_copy_max_pages` (1000) and
  `interlink_copy_max_bytes` (67108864) to bound a single local-to-remote copy
  reference (D-26/D-30 bounded work).
- Existing canonical limits unchanged: `retention_window_days=30`,
  `publication_confirm_delay_seconds=86400`, `change_event_max_delay_seconds=0`,
  `notification_batch_delay_seconds=300`, `publication_event_log_rows_max=10000`,
  `publication_event_log_bytes_max=67108864`.
- `gnosis_export_page_bytes_max` and `catalog_count_floor` remain
  `not_applicable` per D-22/D-23.

## Component deltas

- **publication**: derived `PublicationDeletionGate` is frozen and
  runtime-provenance-bound (module-private WeakSet/WeakMap + immutable field
  snapshot); exported validators `isPublicationDeletionGate` /
  `verifyPublicationDeletionGate`; authority-free public probes collapse
  private/unknown/deleting/deleted/client-encrypted records identically to
  `not_published` (`encryption_lift_required` reserved for authority-bearing
  operations, D-25/AV-03 no-oracle interpretation); internal
  `markNotificationDeliveries` atomic seam, `AppendOutboxInput.since`,
  `releaseWikiRestoreClosure` without tenant rebinding, and effective
  `log_detail_bytes_max` trimming; durable `withdraw_pending` compensation
  record.
- **deployment-licence**: publication integration remains type-only with a
  required injected `PublicationDeletionGateVerifier` seam (wired by service-api
  from publication's runtime validator); no runtime publication import; strict
  verifier result parsing (literal `true` or strict `{ok:true}` only);
  operation-wide deadline with injected clock; frozen posture arrays; real
  filesystem/process evidence adapter remains a tracked release gate.
- **interlink**: `CrossInstanceTransportPort` adds
  `getRemoteAvailability` (`RemoteAvailabilityDecision`) for D-29 remote target
  tombstone/availability; `fetchPublishedChanges` requires `targetReference` iff
  `targetAccess.mode === 'capability'`; `fetchTargetAuthority` requires exact
  `targetTenantId`/`targetReference`/`capabilityToken`/`bindingScope`;
  capability-mode `targetAccess` is rejected at create time until a reference
  exists; `interlink_copy_max_pages`/`interlink_copy_max_bytes` bound copy
  continuation; no per-item `json_request_body_bytes_max` payload cap (D-22);
  operation-wide deadline extended across transport steps; strict change-event
  sanitization/monotonic cursors; signed keyset pagination; explicit partial
  reconciliation outcomes for external identity mutations.
- **identity-tenancy**: authority revalidation compares `encryptionLevel`
  against the authoritative key/wiki record (forged/mismatched level refused
  `forbidden`, no mutation); `liftWikiEncryption` flow returns authoritative
  public level for fresh authority.
- **gnosis-sync**: required deployment cursor signing key >=32 UTF-8 bytes with
  rotation→`cursor_invalid`/resync semantics; wire refusal/maxResponseBytes
  memory guard semantics; truthful settings log detail fields.
- **backup**: operation-wide `OperationDeadline`/`AbortSignal`, ambiguous
  mutation/recovery evidence (`ambiguousMutation`, `recoveryRequired`,
  `fencingRetained`, `activationPending`, `reconciled`), optional non-mutating
  metadata second-factor proof verifier seam, explicit `fence-<digits>` token
  grammar, durable sweep evidence and idempotent retry counters; real
  `rustic_core`/stock-restic adapter remains a tracked release gate.
- **catalog**: required injected `RestoreAuthorizationVerifier` seam
  (identity/service-api wiring tracked), directory forget signal at retention
  completion/tenant drop, durable directive keyed per directive/restore,
  locator-bound public reader without tenant scanning.
- **shared**: canonical facts loader, redacted structured logging bounds,
  deterministic clock/id/validation helpers.

- **service-api**: cross-instance composition inputs accept explicit local caller
  binding `localWikiId` (never remote targetWikiId) and `targetReference` (required
  in capability mode); `ComposeFetchTargetAuthorityInput` exact target fields
  required matching interlink; `composeFetchTargetAuthority` has no local wiki
  action; non-path routes accept documented explicit `localWikiId` for local
  authority resolution and path-derived wiki binding takes precedence (conflicts
  rejected); internal-only `composeVerifyTenantProvisioning` (no external route/
  MCP; owner-only `wiki.manage_acl` -> deployment verifyTenantProvisioning);
  `TenantRecord.databaseId` emitted only on the defined one-time path and omitted
  on subsequent reads/coordination; restore gate/apply refusal returns ok partial
  barrier state with `restore.quarantine_pending`; timeout of mutating
  orchestration returns ambiguous/partial status; anonymous rate-limit key is a
  bounded transport-provided caller-class key (never requestId/token); startup
  validates deployment profile/process seam/licence lint.

- **service-api / backup / identity (re-review deltas)**:
  - `TenantRecord.databaseId` becomes optional and one-time-disclosed by
    identity's durable tenant registry (returned on the first owner observation
    and omitted on subsequent reads); service-api holds no ledger/cache.
  - `backup` mutating inputs accept an explicit declared `signal?: AbortSignal`
    (operation deadline) and honor it before commit; service-api may classify an
    additive timeout as deferred only when the port proves cancellation/no
    commit, otherwise returns explicit ambiguous/partial evidence.
  - Publication owns D-17/D-18/D-19/D-30 retention/confirm/cadence/event-log
    configuration; service-api does not accept overrides it cannot propagate.
  - `composeQuarantineWiki` retry uses only durable restore status evidence
    (including durable validated restore authorization/result/provenance) with
    no caller-supplied restore evidence and no fabricated authority; durable
    backup status carries those fields.
  - `VerifyTenantProvisioning` internal composition requires
    `ctx.surface:'internal'` and full placement/profile validation.

- **service-api (third pass)**: public `RestoreStatusView` projection for
  `composeGetRestoreStatus` (no durable restoreAuthorization/restoreResult/
  provenance/repositoryId/operator authority); dual rate-limit buckets (stable
  caller-class bucket + credential bucket, no refund); startup completion gate
  covering all exposed entries (raw orchestrator internals replaced by gated
  method view; failed startup unusable); mutating auth/session/escrow operations
  timeout as ambiguous/partial rather than read-only refusal; quarantine retry
  refusal split: wrong kind/state/expiry/restoreId/coverage -> `forbidden`
  `restore.authority`, malformed/gap -> `validation_error` `restore.quarantine`,
  barrier retained.
- **backup/identity re-review deltas**: `WriteSnapshotInput`/mutating inputs
  accept explicit `signal?: AbortSignal`; `RestoreStatus` carries durable
  validated `restoreAuthorization`/`restoreResult`; `TenantRecord.databaseId`
  optional durable one-time disclosure; service-api holds no locator ledger.

- **service-api TLS/mTLS + MCP stdio transport**: `ServiceHttpServerOptions.tls`
  (validated key/cert/ca/requestCert/rejectUnauthorized/minVersion/passphrase;
  `node:https` server; non-loopback TLS allowed, plain non-loopback still needs
  explicit opt-in; TLS secret-safe config/logging) and `createMcpStdioServer`
  newline-delimited JSON-RPC 2.0 over injected streams (default stdin/stdout;
  shared JSON-RPC dispatch with HTTP, exact 49 tools, bounded line/args/depth,
  canonical errors/carve-out, notifications silent, stdout protocol-only,
  permanent stream error guards, output backpressure, bounded shutdown grace,
  linear deferred buffer, stop queued dispatch on close/error/EOF). No SSE/
  streamable session affinity/Mcp-Session-Id yet.
- **service-api Node HTTP/MCP server adapters**: public options
  `allowedHosts`, `allowedOrigins`, `allowInsecureNonLoopback`, `shutdownGraceMs`,
  `mcpPath` collision rules; JSON content-type required for HTTP/MCP bodies;
  ambient Cookie auth stripped; caller-class rate bucket charged once at
  transport boundary; early oversize rejection + bounded drain/timeouts/abort
  logging; origin-form request targets only; single-shot stateless MCP HTTP
  JSON-RPC profile `2025-06-18` documented in service-api COVERAGE (standard
  JSON-RPC error codes, batch rejected, notifications 202, tools/call
  content/structuredContent, closed input schemas); no SSE/session affinity yet
  (stdio implemented separately above; streaming/session affinity tracked Low residual).
- **deployment-licence production licence evidence adapter**: sealed
  `FilesystemProcessLicenceEvidenceSource` options (`noticeRoot`,
  `sourceOfferRoot`, engine executable path/digest identity, allowed
  maps/libraries, `maxFdsPerProcess`); actual manifest/lock/installed SPDX
  enumeration, tokenizer-based source module graph, /proc process/env/maps/fds
  inspection, LICENSE/NOTICE/source-offer content verification; production
  guard single-snapshot validation; default repo lacks NOTICE/SOURCE_OFFER so
  production checks fail closed until supplied.

- **publication Solomon HTTP client**: production `HttpSolomonClient`
  (`kind:'solomon_http'`) with documented HTTP JSON advertise/withdraw contract
  (`src/publication/discovery/solomon-http-contract.md`), configurable base URL
  (operator-trusted, no SSRF promise), reserved header denylist, bounded
  response/timeout/cancellation, production composition requires explicit
  `solomon_http` kind, public exports of SolomonClient/input types.
- **interlink HTTP cross-instance transport adapter**: production
  `HttpCrossInstanceTransportAdapter` implementing documented standalone peer
  HTTP JSON contract (`src/interlink/transport/http-peer-contract.md`) under
  `/v1/peer/published/{targetWikiId}/...` for catalog/changes/gate/authority/
  availability/baseline-reset with peer contract version/target-only POST
  bodies; core propagates operation deadline/AbortSignal into adapter;
  production environment requires explicit transport; canonical response/timeout/
  copy-byte caps; path/header/token validation; non-loopback plain http refused
  unless explicit opt-in. Inbound peer routes are implemented in
  `service-api` under
  `/v1/peer/published/{targetWikiId}/...` (separate additive transport surface,
  not part of 78 user routes/49 tools) with optional constant-time peer auth
  (`peerAuthToken`/`peerAuthHeader`/`peerAuthScheme`; fail-closed unless
  explicit `allowUnauthenticatedPeer`), public no-oracle normalization, peer
  availability/revision fences, closed catalog item reconstruction, strict
  viewer/public target authority validation, and target-only baseline-reset.
- **publication durable Postgres store**: production `PostgresPublicationStore`
  (`kind:'postgres'`) implementing `PublicationStoreAdapter` over `pg` (MIT
  runtime dependency) with validated schema/table prefix, idempotent
  schema-scoped DDL lock, parameterized SQL, READ COMMITTED pooled transactions
  with bounded lock/statement timeouts, and per-wiki/per-restore advisory
  locks; transactional feed/outbox bounds, bounded cursor bindings (current head
  + safe previous head, bounded pruned cap with linear byte budget), notifications,
  discovery gating and self-enforcing restore closure/markers (matching marker
  required; overlapping restores remain quarantined until last marker released).
  `exportSnapshot`/`importSnapshot` are now optional synchronous test-only seams
  on the adapter interface (in-memory reference retains them); additive exports
  of store/factory/options, adapter types and sealed production validators
  (`isProductionPublicationStore`/`isProductionSolomonClient`); production
  composition guard requires sealed exact-instance store/Solomon adapters and
  rejects kind-only spoofs. Live Postgres 17 tests are gated by
  `ZODIAC_TEST_POSTGRES_URL` (`npm run test:postgres`); remaining production gaps
  are non-publication durable stores, shared rate-limiter/backing, notification
  retention/compaction ruling, and deployment DB roles/RLS/TLS policy.
- **publication JSON-safe store contract + CI**: both in-memory and Postgres
  `PublicationStoreAdapter` implementations share a canonical JSON-safe
  validation/clone contract (`store/json-safe.ts`) rejecting undefined, NaN/
  Infinity, bigint, cyclic, non-plain/array-subclass, accessor, symbol-key,
  non-enumerable/extra-array and NUL-string inputs with canonical
  `validation_error` before mutation; string ids/cursors enforced in mutating
  methods/listEventsAfter (hostile/revoked Proxy batchIds length/index traps
  caught fail-closed); reads sanitized. Live PostgreSQL CI workflow
  (`.github/workflows/ci.yml`) runs the full suite with `ZODIAC_TEST_POSTGRES_URL`
  against pgvector Postgres 17. **Notification batch bounds (architect ruling,
  2026-12-24):** per-wiki notification batches reuse existing D-30 canonical
  caps `publication_event_log_rows_max`/`publication_event_log_bytes_max`; save
  prunes oldest delivered batches first, refuses pending overflow with
  `payload_too_large` field `notificationBatch` without mutation, keeps events
  durable in the outbox, and adds optional `NotificationBatchBounds`
  `saveNotificationBatch(batch, bounds?)` with canonical default bounds.
- **publication public feed ops** for D-26 peer gateway:
  `pullPublicPublishedChanges` and `getPublicPublishedFeedBaseline`
  authority-free published-only, public no-oracle collapse to `not_published`,
  side-effect-free reads with cursor/resync/bounds semantics.
- **identity cross-tenant target authority**:
  `resolveCrossTenantTargetAuthority` verifies exact cross-tenant binding token
  target tenant/wiki/reference/scope and returns purpose-bound read-only viewer
  target authority with authoritative encryption level (never issuer
  impersonation); binding issuance stores auth method; authorizer revalidates
  binding revocation/expiry/read-only scope.
- **authority-free public probes** (publication gate/availability/tombstone/
  citation/fact-sheet and service-api public paths) collapse unknown/private/
  pending/deleting/deleted/client-encrypted identically to `not_published`
  (D-25/AV-03 no-oracle interpretation); `encryption_lift_required` remains for
  authority-bearing operations.

## Review rule

These deltas are reviewed in the implementation review logs; any further
contract change must be added here (or to the owning L2/L3 as a delta) with
regenerate + lint + independent delta review before release.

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
