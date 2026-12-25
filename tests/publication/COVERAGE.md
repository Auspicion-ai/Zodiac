# publication (`PUB`) implementation coverage

Target: frozen `strata/L2/publication/interface.md`,
`detailed-plan.md`, `integration-cases.md`, `L3/design.md`,
`L3/unit-tests.md`, `L3/attack-surface.md`, canonical facts in
`strata/canonical/*.json`, accepted rulings `D-03`, `D-04`, `D-13`–`D-19`,
`D-23`–`D-30`, and review fixes `PUB-REV4-01`–`PUB-REV4-17`.

Commands verified:

```sh
node --test tests/publication          # 141 tests, 118 pass, 23 skipped, 0 fail (default)
node --test tests/publication/index.js # 141 tests, 118 pass, 23 skipped, 0 fail (default)
ZODIAC_TEST_POSTGRES_URL=postgres://zodiac:zodiac@127.0.0.1:55432/zodiac \
  node --test tests/publication/index.js # 141 tests, 141 pass, 0 fail (incl. 23 live PG tests)
npm test                               # 783 tests, 760 pass, 23 skipped, 0 fail (default; PG live skipped cleanly)
ZODIAC_TEST_POSTGRES_URL=postgres://zodiac:zodiac@127.0.0.1:55432/zodiac \
  npm test                             # 783 tests, 783 pass, 0 skipped, 0 fail (incl. all live PG cases)
npm run typecheck                      # exit 0 (whole workspace)
node strata/tools/docs-lint.mjs        # 0 errors
```

Live Postgres tests are gated by `ZODIAC_TEST_POSTGRES_URL`; when unset the
23 live cases are reported skipped and the production-guard test plus the
non-network in-memory review-fix tests still run, so default `npm test` stays
green. The PG store review/delta tests comprise 12 non-network tests
(`store-review-fixes.test.ts`) and 1 always-run production-guard test plus
23 gated live cases (`postgres-store.test.ts`), plus 3 always-run PGPUB-F04
tests (`notification-bounds.test.ts`, with shared parity cases in
`notification-bounds-cases.ts`).

`package.json` was updated by the coordinator (not this component) to add the
`pg` runtime dependency and `@types/pg` dev dependency. `pg` is MIT-licensed
and its transitive dependencies (`pg-*`, `postgres-*`, `split2` ISC, `xtend`
MIT) are permissively licensed (MIT/ISC), so no licence concern was found;
this component itself did not edit `package.json`. `tests/publication/index.js`
imports all suites so both directory and entry-point invocations work.

## Source files produced (only under `src/publication/`)

- `ports/publication-port.ts`, `ports/discovery-port.ts`,
  `ports/publication-store-adapter.ts` — full declared public types, 19
  `PublicationPort` operations, 3 `DiscoveryPort` operations, and the durable
  store/outbox/tombstone/sweep/discovery/adapter seam, including additive
  `NotificationBatchBounds` and `saveNotificationBatch(batch, bounds?)`.
- `store/in-memory-publication-store.ts` — deterministic in-memory reference
  adapter with transaction snapshot rollback, per-wiki fence support,
  conditional revision/attempt fencing, bounded outbox/cursor bindings
  (retained bindings are limited to retained event cursors plus current head and,
  when still safe relative to the retained event log with no pruned event after
  its sequence, the immediately previous head — at most 2 head bindings; older/
  orphan head bindings and pruned event cursors are demoted to pruned and
  count/byte capped with a single-pass incremental byte budget),
  atomic notification delivery marking (with PGPUB-F04 bounded notification
  batches sharing `notifications/batch-bounds.ts`), durable discovery/restore/
  closure/tombstone/sweep records, restoreId-keyed restore markers
  (self-enforcing release requires matching marker and waits for overlapping
  restore markers), snapshot export/import, and fault hooks.
- `store/json-safe.ts` — shared PGPUB-F09/JSF JSON-safe input contract helper
  used by both durable stores. Validates/canonicalizes null, boolean, string,
  finite number, arrays (`Array.prototype` or null prototype), and plain
  objects (`Object.prototype`/null prototype), normalizes `-0` to `0`,
  preserves object key order, and returns canonical deep clones; shared
  non-cyclic references are allowed and deep-copied independently. Rejects with
  no mutation and canonical `validation_error` (outer safe top-level field
  token: `record` for `saveRecord`/`saveDiscovery`, `batch` for
  `appendOutbox`/`replaceFeedBaseline`/`saveNotificationBatch`/
  `markNotificationDeliveries`, `directive` for
  `saveRestoreClosureDirective`, `input` for other mutating wrappers and
  `listEventsAfter`; JSF-R04 id/cursor failures use matching safe tokens
  `wikiId`, `restoreId`, `batchId`, `batchIds`, `expectedHead`, `since`, or
  `batch` for nested batch contents): undefined properties/array
  elements/holes, functions, symbols (values or keys), bigints, NaN/Infinity,
  Date/Map/Set/Buffer/typed arrays/class instances/array subclasses/
  proto-mutated arrays and other non-plain objects, cycles, accessor
  getters/setters (never invoked), symbol keys, non-enumerable/extra array
  properties, and strings (keys/values/ids/cursors) containing NUL. Hostile or
  throwing getters/Proxies/revoked Proxies fail closed without raw throws or
  raw-value leakage. Both stores validate at method entry before hooks,
  transactions, or mutations and use the canonical clone for storage and
  mutation returns; store ids/cursors (`wikiId`, `record.wikiId`,
  `restoreId`, `directive.restoreId`, `batchId`, `batchIds`, `expectedHead`,
  `since`, `batch.wikiId`, batch event/next cursors, notification event
  cursors) must be non-NUL strings (with `expectedHead` nullable and `since`
  optional) and invalid values refuse before hooks/transactions. Plain read
  paths (`load`, `loadFeed`, `loadNotificationBatches`, `loadDiscovery`,
  `loadRestoreDirective`, `isRestoreClosed`) reject non-JSON-safe/NUL keys
  (including numeric/null/undefined keys) with the existing neutral sanitized
  errors (`publication store load unavailable` for `load`, `publication store
  unavailable` for the rest) without echoing raw values.
- `store/postgres-publication-store.ts` — production durable Postgres adapter
  (`kind:'postgres'`, exported from `index.ts` with
  `createPostgresPublicationStore` and `PostgresPublicationStoreOptions`).
  Accepts a caller-injectable `pg.Pool` or creates an owned pool from
  `connectionString`; validates schema/table-prefix PostgreSQL identifiers
  (1–63 bytes, safe charset, quoted) and rejects invalid options/identifiers
  synchronously. Idempotent `initialize()`/lazy schema initialization creates
  six tables (`<prefix>_records`, `_feeds`, `_notifications`, `_discoveries`,
  `_restore_directives`, `_restore_markers`) with `CREATE TABLE IF NOT EXISTS`
  under a schema-scoped advisory lock (independent of table prefix, so
  concurrent initializers for different/identical prefixes in one fresh schema
  serialize) with optional `createSchema:false`.
  All values are parameterized (`$n`), identifiers are validated/quoted, and
  transactions/schema init explicitly use `BEGIN ISOLATION LEVEL READ COMMITTED`
  with bounded per-transaction `SET LOCAL lock_timeout`/`statement_timeout`
  derived from canonical `request_timeout_seconds` (options may tighten only);
  mutations use real pooled-client transactions (`COMMIT`/`ROLLBACK`)
  with per-wiki/per-restore `pg_advisory_xact_lock` plus `SELECT ... FOR
  UPDATE` row locks for races; errors/refusal roll back and fail closed to
  canonical `internal_error` field `store` (consistent with reference fault
  hooks). `listEventsAfter` catches schema/query errors as canonical
  `internal_error` field `store`; plain-return read methods (`load`,
  `loadFeed`, `loadNotificationBatches`, `loadDiscovery`,
  `loadRestoreDirective`, `isRestoreClosed`) sanitize raw DB/schema failures to
  neutral `Error('publication store unavailable')` (load keeps its existing
  `publication store load unavailable` message/hook behavior). Store-owned
  `pg.Pool` attaches a silent no-secret `'error'` listener for idle-client
  errors; caller-owned pool lifecycle/listener responsibility is documented on
  options. Exact instances are sealed in a module-private WeakSet for the
  production guard (`isProductionPublicationStore`, subclasses/spoofed plain
  objects rejected). Feed bounds/pruning/cursor-binding ordering,
  revision/step fencing, notification ordering/duplicate/delivered/atomic
  batch marking plus PGPUB-F04 D-30-bounded notification pruning/refusal under
  the per-wiki lock, discovery revision/no-deletion gates, restore
  directive/markers/close/release semantics (self-enforcing matching-marker
  release and overlapping-restore marker gating) match the in-memory reference.
  Sync snapshot seams
  (`exportSnapshot`/`importSnapshot`) are optional test seams on the adapter
  interface and are intentionally not implemented by the durable adapter;
  `mutateRecordForTest` remains optional and unimplemented. No DSN/password/
  query values are logged.
- `one-way-publication/record.ts`, `brake/transition-engine.ts` — one-way
  publication aggregate + D-18 two-step request/confirm/cancel/complete brake
  and configurable confirm delay.
- `gates/public-closure.ts`, `fact-sheets/fact-sheet-gate.ts` — authority and
  authority-free public gates (D-26), availability, tombstone, citation/fact
  sheet descriptors with `citable` only when ready. Authority-free probes
  collapse private/unknown/deleting/deleted/client-encrypted to identical
  `not_published`; authority-bearing operations reserve
  `encryption_lift_required` (D-25).
- `outbox/outbox.ts`, `outbox/cursor-bindings.ts`,
  `notifications/notification-batcher.ts`, `notifications/batch-bounds.ts` —
  D-19 real-time transactional outbox stream (max delay 0) + batched
  notifications (default 300s), D-13 cursor pre-validation, D-30 row/byte caps
  and pruned-cursor `resync_required`, same-pull cursor-prune rollback,
  publication-side canonical change-batch event/byte validation, and atomic
  notification delivery marking. `batch-bounds.ts` is the shared PGPUB-F04
  helper for both stores: canonical D-30 defaults, positive-integer bounds
  validation, duplicate-first idempotent planning, oldest-delivered-only
  pruning by insertion order, linear per-entry JSON-array byte accounting, and
  `payload_too_large`/`notificationBatch` refusal when pending batches or the
  new batch exceed a cap; `NotificationBatcher` passes
  `publicationEventLogRowsMax()`/`publicationEventLogBytesMax()`.
- `public-projection/projection-coordinator.ts` — fenced
  `CatalogPort.projectPublicCatalog(decision:'published')`, pre-check,
  post-check and compensating `deleteWikiCatalog` only on true races.
- `tombstone/tombstone-propagation.ts`,
  `deletion-sweep/retention.ts`, `deletion-sweep/steps.ts`,
  `deletion-sweep/orchestrator.ts` — D-17 retention window (30d default),
  idempotent fenced sweep, finalize guard (`forbidden` subject
  `deletion.retention_window`), D-29 tombstone propagation/lazy audit, truthful
  `completionBlockedBy`, finalize prerequisite gating, and
  `derivePublicationDeletionGate` single source.
- `discovery/solomon-client.ts`, `discovery/advertisement-registry.ts`,
  `discovery/discovery-service.ts` — D-14 Solomon discovery advertise/withdraw
  gated by publication + vector opt-out, revision/deletion race compensation
  returning frozen `not_published` field `wikiId`, durable
  `withdraw_pending` compensation-failure state with retry path, private-never-
  published deletion zero Solomon calls. Also contains the production
  `HttpSolomonClient`/`createHttpSolomonClient` adapter (`kind:'solomon_http'`):
  POST JSON advertise/withdraw, configurable baseUrl/timeout/fetchImpl/path
  overrides/auth header, `redirect:'manual'`, AbortSignal timeout, bounded
  streaming response, no response/status/body/URL/token leaks, pre-network
  closed-shape input validation, no adapter logging. Adversarial-review fixes
  HSC-01..07: raw baseUrl whitespace/control/empty-`?`/`#`/`//` validation and
  URL building from parsed/normalized origin+pathname (base path prefix),
  reserved/hop-by-hop header denylist case-insensitively, RFC 6750-compatible
  ASCII auth token charset and path control/encoded-dot rejection, whitespace-
  only 2xx body rejected as malformed JSON, reader/controller cancellation on
  every failed-read path, callable `fetchImpl` validation, sealed exact-instance
  production recognition (`isProductionSolomonClient`, subclasses and spoofed
  plain objects rejected; exact instances frozen), and index exports for
  `SolomonClient` and input types. Contract/trust assumptions documented in
  `discovery/solomon-http-contract.md` (baseUrl is trusted operator config; no
  SSRF/private-address policy claim).
- `restore/restore-gate-closure.ts` — D-27 `RestoreAuthorization` validation
  (system_operator/active/unexpired/matching restoreId/exact affectedWikiIds
  coverage), restoreId-persisted durable closure markers/directives, current-
  state revalidation on close replay after release, marker verification before
  release, partial fail-closed `complete:false` with idempotent retry, catalog-
  reconciled release, no tenant rebinding of unassigned records.
- `authority/authority-gate.ts`, `keys/key-metadata-gate.ts` — fresh per-call
  identity authorization/wiki binding, restore authority scope validation,
  metadata-only `getKeyRecord` (never `releaseEscrowKey`), canonical refusal
  sanitization for dependency outcomes.
- `bounds/limits-adapter.ts`, `bounds/clock.ts`, `bounds/faults.ts`,
  `bounds/rate-limiter.ts`, `bounds/timeout.ts`, `bounds/fence.ts` —
  canonical limit reads/overrides (`src/shared/canonical.ts`), fixed-limit
  override rejection, stable rate-limit buckets (never correlationId) with
  expired-bucket eviction, deterministic clock/id/fault/rate/timeout/fence
  seams.
- `errors/refusal-mapping.ts`, `logging/redacted-events.ts` — canonical refusal
  mapping/sanitization via `hasCanonicalRefusal` + publication allow-set, inert
  refusal results, structured redacted logs with limit-aware detail trimming,
  safe raw-input extraction, never-log controls, sink failure isolation.
- `service/publication-service.ts`, `service/input-validation.ts`,
  `service/common.ts` — envelope/body/closed-shape/enum/limit validation,
  state/encryption/authority checks, safe getter/Proxy handling, no-throw
  wrappers, operation orchestration.
- `composition.ts`, `index.ts` — reference/production composition factory with
  production guard rejecting the in-memory reference store, requiring a sealed
  exact `PostgresPublicationStore` instance plus a sealed exact
  `HttpSolomonClient` (`kind:'solomon_http'`); spoofed plain objects, unknown
  kinds and subclasses are rejected; public index exports `HttpSolomonClient`,
  `createHttpSolomonClient`, `HttpSolomonClientOptions`, `SolomonClient`,
  `SolomonAdvertiseInput`, `SolomonWithdrawInput`, `SolomonAdvertisement`,
  contract path defaults and `SOLOMON_HTTP_KIND`.

## Operations implemented (24)

`PublicationPort`: `getPublicationState`, `transitionPublication`,
`checkPublicationGate`, `checkPublicPublicationGate`, `checkPublicAvailability`,
`getPublicationTombstone`, `recordTombstonePropagation`,
`reprojectPublishedWiki`, `gateCitation`, `getPublicFactSheet`,
`pullPublishedChanges`, `pullPublicPublishedChanges`,
`getPublicPublishedFeedBaseline`, `resyncPublishedFeed`,
`pullNotificationBatches`, `requestWikiDeletion`, `runDeletionSweep`,
`finalizeWikiDeletion`, `getDeletionSweepStatus`, `closePublicGatesForRestore`,
`releaseRestorePublicGate`.

`DiscoveryPort`: `advertiseWiki`, `withdrawWiki`, `getDiscoveryRecord`.

Plus exported helper `derivePublicationDeletionGate` and runtime-provenance
validator exports `isPublicationDeletionGate` / `verifyPublicationDeletionGate`.
Derived gates are `Object.freeze`d, recorded in a module-private WeakSet, and
bound to an immutable canonical field snapshot in a WeakMap; validators require
provenance plus exact field equality, so plain forged/cloned or tampered objects
fail while mutation attempts on frozen gates throw in strict mode. Validators
are exported from `ports/publication-port.ts`, `index.ts`, and `composition.ts`.

## Test suites

| Suite | Coverage |
| --- | --- |
| `tests/publication/happy-path.test.ts` | get state default/published, two-step publish brake pending/confirm/complete, repeat complete idempotent, all authority/public gate paths, availability/tombstone, reproject, citation/fact-sheet ready + pending, advertise no-vectors/vectors/idempotent/read, withdrawal success/idempotent/private zero-call, tombstone active/deleted, D-23 no private indexing/counts. |
| `tests/publication/brake-gates.test.ts` | illegal transitions (`to`/step/extra/type/archived/private->private/published->private/unauthorized/missing ACL), second request, wrong transitionId, early complete, cancel late irreversible, cancel within delay, D-25 client-encrypted authority operations + collapsed authority-free probes, post-lift flow, private/unknown no-oracle refusals, reproject validation/catalog failures. |
| `tests/publication/feed.test.ts` | real-time outbox events (`releasedAt=enqueuedAt`), notifications delayed 300s + delivered idempotent, pagination/up-to-date no-mutation, empty pull head-only nextCursor remains valid for the next incremental `since` pull (`PGPUB-R01`), cursor malformed/foreign/pruned pre-validation no upstream/no mutation, event_emit fault rollback/retry dedupe, stale-head resync baseline without `since`, old cursor invalid after resync, upstream unavailable resync inert, D-30 row/byte caps + prune + resync rebuild, notification pagination, private/pending/deleting/client refusals, resync/notification authority/state refusals. |
| `tests/publication/public-feed.test.ts` | D-26 authority-free public published feed + baseline: active published happy feed/baseline/pagination, unknown/private/pending/deleting/deleted/client-encrypted collapse to `not_published` (no oracle), malformed/foreign/pruned cursor `cursor_invalid`/`resync_required` no mutation, `api_page_size_*`/body/rate/D-30 row+byte bounds, side-effect-free/no ingestion/no gnosis/no cursor-reset, private and cross-wiki event non-disclosure, canonical redacted refusal logs, hostile cyclic/BigInt/path/ctx/closed-shape inputs. |
| `tests/publication/deletion.test.ts` | request/retention 30d earliestFinalizeAt/tombstone/closure/withdraw_pending/private no-op, request idempotent, sweep immediate steps (discovery/catalog/tenant request) with zero prune/finalize before window, status + deletion gate mapping/fail-closed, D-29 propagated/lazy audit/auditRef validation/truthful blockers/complete after window, D-17 early finalize forbidden subject + no mutation, finalize at/after window prune+key metadata+identity finalize+complete, sweep at/after window, backup failure step failed/retry, delete_sweep fault step failed/retry, partial sweep retry skip done, withdrawWiki failure keeps withdraw_pending/retry, advertise failure inert/retry, concurrent sweep fence + stale conditional attempt `validation_error` field attempt, pending publish cleared by deletion, deletion validation/authority/expired. |
| `tests/publication/restore.test.ts` | D-27 close all affected complete/idempotent/directives/closed public gates, partial w2 persistence failure `complete:false` fail-closed + retry, malformed/missing/extra/wrong-kind/revoked/expired/restoreId-mismatch/coverage-mismatch/empty affected refusals with no persistence, release quarantine active/unavailable refusal, reconciled published reopen vs private remain closed, unauthorized/validation/invisible refusals. |
| `tests/publication/races.test.ts` | advertise-vs-delete delete-first zero Solomon, advertise conflict after Solomon success compensation withdraw/no ad saved, reproject stale save compensation deleteWikiCatalog/not_published field revision, projection-vs-delete fence serialization/no reinsert, availability revision invalidation after deletion, concurrent publish requests serialized, catalog unavailable/quarantined precheck inert, identity unavailable `upstream_unavailable`. |
| `tests/publication/validation-security.test.ts` | getPublicationState missing/extra/ACL/forbidden/correlation/requestId/surface/authority shape/wiki binding/tenant isolation, all 22 operations unexpected-key matrix with one redacted log + no mutation, unknown path/limits/cadenceOverride/advertise flag/withdraw state/advertise forbidden/read ACL, oversize payload matrix with canary redaction, rate-limit matrix, timeout seam, hostile cyclic/BigInt/key canary/wikiId path input + throwing log sink, MCP surface revalidation. |
| `tests/publication/composition-store.test.ts` | canonical limit defaults + configurable overrides (retention/confirm delay/notification delay), store fault hook transactional rollback (saveRecord/appendOutbox/beginDeletion), durable snapshot export/import across new store/composition preserving state/feed/notifications/discovery/directives/tombstone, production composition guard rejecting reference store/Solomon/spoofed plain objects/unknown kinds/subclasses and accepting sealed exact Postgres+HttpSolomon instances, malformed/hostile composition inputs (null/undefined store/client/input, throwing `kind` getters, Proxies) throw `PublicationProductionCompositionError` without raw TypeError/getter leakage (`R04`). |
| `tests/publication/store-review-fixes.test.ts` | PGPUB/JSF review fixes/delta without network: F01 in-memory bounded head-only nextCursor binding churn (retained current + previous head at most 2, event cursor valid-since, bounded retained/pruned/total, guaranteed demoted-head binding returns `resync_required`); R01 previous head remains `since`-valid across head-only/event batches and head-only watermark advances while older or pruned-event-unsafe heads demote to `resync_required`; R02 `normalizeFeedBindings` single-pass byte budget bounds large pruned sets by count and bytes; F05 direct-store matching-marker requirement, wrong-restoreId refusal no mutation, overlapping restores A/C keep closed until last release, private no-op preserves marker; F07 owned-pool silent error listener seam; JSF-R01/R02 helper negative/positive contract (array subclass and proto-mutated array rejected, setter-only accessor never invoked, non-enumerable object prop, extra array prop, revoked Proxy, null-prototype object/array accepted, shared non-cyclic references allowed/deep-copied) plus in-memory positive null-prototype/shared-reference round-trip; F09 (4 tests) JSON-safe contract in-memory: undefined prop/element/hole, NaN/Infinity, BigInt, cyclic, function/symbol, Date/Map/Set/Buffer/typed array/class instance, getter/setter-only accessor (never invoked), non-enumerable/extra array props, revoked/throwing Proxy, array subclass/proto mutation, null-prototype/shared positive parity, NUL value/key, top-level null/array/undefined/primitives, `-0`→`0` canonicalization/key order/canonical clone isolation, normal round-trip, all 12 mutating methods validation-before-mutation with expected field tokens and no state change, NUL keys/cursors/ids across mutation/list paths, and sanitized neutral read-path errors with no raw-value leakage; JSF-R04 in-memory matrix (>100 cases) for numeric/null/undefined/NUL ids/cursors across all mutating methods and `listEventsAfter` with matching safe field tokens, no mutation, and numeric read-path sanitization. |
| `tests/publication/review-fixes.test.ts` | `PUB-REV4-01`–`PUB-REV4-16` regression tests: stable rate-limit keys/eviction, reproject store-fault propagation/no compensation, close-release-close revalidation, wrong restoreId refusal, unassigned tenant preservation/no-op release, same-pull prune rollback, atomic notification delivery, hostile dependency refusal sanitization, authority-free probe collapse, revision-only advertise race, advertise compensation-failure durable withdraw_pending + retry, finalize prerequisite gating (discovery/catalog), logger detail-byte override, throwing getters/Proxies, fixed-limit override rejection, canonical change-batch event/byte bounds; plus PublicationDeletionGate runtime provenance/immutability tests (derived gate frozen, wikiId/tenantId mutation attempts throw, forged/cloned fail, field-bound snapshot validation, port/index/composition exports). |
| `tests/publication/http-solomon-client.test.ts` | Loopback `node:http` stub (ephemeral 127.0.0.1 port, no external network): constructor config validation/redaction (baseUrl `?`/`#`/`?#`/whitespace/newline/control/`//`/backslash/encoded-dot, reserved header names case-insensitive, token/path control/non-ASCII/encoded-segment rejection, callable fetchImpl), `kind:'solomon_http'` exported from index, sealed-instance production guard (unknown/unmarked/spoofed plain objects/{} rejected; real sealed store required), advertise/withdraw happy paths + default/custom paths + base path prefix + auth header + custom header/scheme + 200/204 idempotency, input validation matrix before network (ctx/wikiId/revision/bool/factSheetRef/closed keys/hostile getters & Proxies), 4xx/5xx/network mapping to `upstream_unavailable`, timeout hang + never-resolving fetch, redirect 301/302/307/308 never followed, chunked oversize → `payload_too_large` field `response`, empty/whitespace/exact-bound/content-length bodies, reader/controller cancellation on oversize/error/timeout/malformed reads, malformed JSON/hostile response no throw/leak, composition integration gates private wiki zero Solomon calls + auth/URL/path/body never logged, no console output with token/ctx ids/body. |
| `tests/publication/fixtures.ts` | deterministic clock/ids/fault/rate/timeout/fence, scripted Identity/KeyCustody/Catalog/Gnosis/Backup/Solomon doubles (including hosted dependency-refusal/race hooks), store fault hooks/snapshot helpers, restore/auth fixtures. |
| `tests/publication/helpers.ts` | ok/refusal/log entry assertions, exact-one-log + no-mutation refusal harness, redaction/never-log scanner, publish/delete helpers. |
| `tests/publication/notification-bounds.test.ts` | PGPUB-F04 always-run cases: shared in-memory parity matrix via `notification-bounds-cases.ts` (rows cap oldest-delivered pruning/order, pending refusal `payload_too_large` field `notificationBatch` with no mutation, after mark-delivered save prunes and succeeds, pending never pruned even when older than delivered, bytes cap pruning/refusal/no-delivered-pruning-on-refusal, duplicate idempotent/no-prune even under refusing bounds, direct default canonical bounds, invalid/hostile bounds `validation_error` no mutation, save fault hook applies before work), plus `PublicationService` fixture tests with configurable `publication_event_log_rows_max`/`publication_event_log_bytes_max` verifying bounds forwarding, durable outbox append, non-fatal notification failure, and one redacted `publication.feed_refused` error log field `notificationBatch`. |
| `tests/publication/postgres-store.test.ts` | Live Postgres 17 suite gated by `ZODIAC_TEST_POSTGRES_URL` (1 always-run production-guard test + 23 gated live cases; skipped cleanly when unset). Covers schema init/idempotency + invalid schema/table-prefix/timeout-option rejection + missing schema with `createSchema:false` + PGPUB-F03 8 concurrent initializers sharing a fresh schema across different and identical prefixes; record save/load/revision conflict/persistence across two instances/owned connectionString pool; `beginDeletion` construction/idempotency/conflict and `saveSweepStep` revision/attempt/step fencing/patches/completion; `appendOutbox` dedupe/head conflict/pruning/rows+bytes caps/`since` rollback + PGPUB-F01 250 head-only nextCursor churn bounded bindings (current + previous head retained, older demoted head resync) + PGPUB-R01 previous head valid-since across head-only/event batches, head-only watermark advance/demotion, pruned-event safety and empty `pullPublishedChanges` nextCursor→next `since` pull + `listEventsAfter` pagination/`cursor_invalid`/`resync_required` + `replaceFeedBaseline` replacement/pruned-binding carry-over; notification save duplicate/order/delivered idempotency/batched atomic failure rollback/retry + PGPUB-F04 notification batch bounds parity with in-memory (D-30 rows/bytes pruning/refusal/order/duplicate/default/invalid-bounds/fault-hook atomicity); discovery revision/no-deletion/private/closed/deleting gates; restore close/release markers/directives/idempotent retry/stale marker reclose/closed-wiki no-op/missing wiki refusal + PGPUB-F05 direct wrong restoreId refusal/no mutation, overlapping restore A/C closed until last release, tombstoned no-op marker preservation; production-style `PublicationService`/`DiscoveryService` flow (publish, feed, notifications, advertise, delete/sweep, restore close/release); concurrent record saves and outbox appends with one winner/no corruption; awkward quote/semicolon/unicode IDs verifying parameterization and tables intact; fail-closed broken-pool/fault-hook mappings including PGPUB-F06 sanitized plain reads/`listEventsAfter` canonical `internal_error`; PGPUB-F11 bounded `lock_timeout` live contention refusal instead of hang; PGPUB-F09 (3 live cases) full JSON-safe invalid-value matrix parity with in-memory including JSF-R01/R02 setter-only accessor, non-enumerable object prop, extra array prop, revoked Proxy, array subclass/proto-mutated array, null-prototype object/array and shared non-cyclic reference positive parity (refusal/field/no DB mutation), `-0`/key-order/canonical-clone parity, all 12 mutating methods validation-before-transaction parity, NUL keys/cursors/ids across mutations/list, and identical sanitized plain-read/NUL-read behavior; JSF-R04 live parity (>100 cases, matching field tokens, no DB mutation) for numeric/null/undefined/NUL ids/cursors across all mutating methods and `listEventsAfter` plus numeric read-path sanitization. |
| `tests/publication/index.js` | imports all publication suites. |

## Review fix disposition (`PUB-REV4-01`–`PUB-REV4-17`)

| Finding | Resolution | Regression test(s) |
| --- | --- | --- |
| 01 | Rate limiter key now `operation|wiki|principal/clientKey` (never `correlationId`); expired buckets evicted every check; bounded bucket count observability. | `review-fixes.test.ts` `PUB-REV4-01`. |
| 02 | Reproject distinguishes store load/save faults (`internal_error` field `store`, no compensate) from true stale revision/deletion races (compensating `deleteWikiCatalog`, `not_published` field `revision`). | `PUB-REV4-02`, existing `races.test.ts` stale race. |
| 03 | Restore close replay always revalidates/forces closure per affected wiki via store; release clears marker only when reopening; complete requires every affected wiki closed and current; close→release→close re-closes. | `PUB-REV4-03`, `restore.test.ts` idempotent/partial. |
| 04 | Restore markers are keyed by `restoreId`+`wikiId`; release verifies `isRestoreClosed(restoreId,wikiId)` before catalog/release and refuses wrong restoreId `validation_error` field `restoreId` with no mutation. | `PUB-REV4-04`. |
| 05 | Removed tenant rebinding from release; unassigned restored binding is preserved; `released:false` performs no record/marker mutation. | `PUB-REV4-05`, `restore.test.ts` private release. |
| 06 | `appendOutbox` checks caller `since` binding after pruning inside the transaction and rolls back with `resync_required` field `cursor` before notification creation; `listEventsAfter` cursor refusals map to field `cursor`. | `PUB-REV4-06`. |
| 07 | Added atomic `markNotificationDeliveries` store operation with per-batch hook and snapshot rollback; `pullNotificationBatches` marks atomically or refuses with no partial delivery state. | `PUB-REV4-07`. |
| 08 | `sanitizeRefusal` validates against `hasCanonicalRefusal` and publication refusal allow-set (fallback `upstream_unavailable`/`internal_error`) at authority/catalog/projection/Gnosis/backup/key/store/logger boundaries; no arbitrary string leaks to outcome/log. | `PUB-REV4-08`. |
| 09 | Authority-free public probes collapse private/unknown/deleting/deleted/client-encrypted to identical `not_published`; authority-bearing operations retain `encryption_lift_required`. `getPublicationTombstone` keeps D-26 `tombstoned:true` for deleted/tombstoned cross-tenant consultation while collapsing client-encrypted/private/unknown to `not_published`. | `PUB-REV4-09`, updated D-25 tests in `brake-gates.test.ts`. |
| 10 | Advertise revision-only race (and conditional save conflict) compensates withdraw and returns `not_published` field `wikiId` warn, not `internal_error`. | `PUB-REV4-10`. |
| 11 | Advertise compensation withdraw failure persists durable `withdraw_pending` discovery record (`lastRefusal: upstream_unavailable`) and logs error; deletion/sweep retries withdrawal. | `PUB-REV4-11`. |
| 12 | `tenant_deletion_finalize` requires `discovery_withdrawal`, `catalog_delete`, `backup_generations`, and `tenant_deletion_request` done; otherwise remains pending `blockedBy:'step_pending'` with zero key/finalize calls. | `PUB-REV4-12`. |
| 13 | `RedactedLogger` trims/redacts detail using effective `LimitsAdapter.logDetailBytesMax()` override. | `PUB-REV4-13`. |
| 14 | All raw-input property reads/subject extraction/logger id extraction/detail extraction are guarded by try/catch; throwing getters/Proxies resolve to canonical refusals with safe logs, never rejected promises. | `PUB-REV4-14`. |
| 15 | Canonical fixed limits cannot be overridden except D-17/D-18 documented configurable retention/confirm defaults; `change_event_max_delay_seconds` override (including 0) rejected and streaming delay stays canonical 0. | `PUB-REV4-15`. |
| 16 | Publication-side `validateChangeBatch` enforces canonical `gnosis_change_batch_events_max` / `gnosis_change_batch_bytes_max` before append/resync; oversize maps `payload_too_large` field `gnosis` with no mutation. | `PUB-REV4-16`. |
| 17 | Duplicate/mislabeled test IDs cleaned (e.g. `PUB-UT-142`, `PUB-UT-143`, `PUB-UT-100/17/73`, `PUB-UT-105`, `PUB-UT-21`, `PUB-UT-110..120/122`); COVERAGE claims corrected below; regression tests added. | `tests/publication/*.test.ts` + this file. |

## Coverage classification (honest scope)

- **Grouped port/fixture coverage:** the suites above exercise the principal
  happy, malformed/invalid, race, failure, log/redaction, and ruling behaviors
  for all 24 port operations. They are **grouped by feature/matrix**; this file
  does **not** claim one test per frozen `PUB-UT-nn`/`PUB-IT-nn` row or
  exhaustive one-to-one coverage of every listed row. The suite table is the
  authoritative coverage claim.
- **Known partial/grouped rows:** large validation matrices (all-operation
  extra-key, oversize, rate-limit, cursor/cap) assert many rows per test;
  individual row permutations not separately enumerated are represented by
  the matrices or left to integration. D-25 public-probe expectations changed
  per `PUB-REV4-09` (authority-free probes collapse to `not_published`;
  authority operations still `encryption_lift_required`).
- **No unresolved-policy fixtures:** all canonical refusals/limits/fault points
  come from `src/shared/canonical.ts` / canonical names; no invented refusal or
  limit names.
- **No production code outside `src/publication/` and no design/canonical/tool
  edits.**

## Attack-vector mapping in tests

| Global AV | Tests / controls |
| --- | --- |
| `AV-01` | `validation-security.test.ts` hostile cyclic/BigInt/canary key/wiki path + throwing sink + `assertLogsClean` canary/path/stack checks; `review-fixes.test.ts` hostile dependency refusal sanitization + throwing getter/Proxy + logger detail override; `brake-gates.test.ts` D-25 key metadata only (`releaseEscrowKey` never called); all logs allow-listed detail keys + effective `log_detail_bytes_max`. |
| `AV-03` | `brake-gates.test.ts` private/unknown public gate/availability/tombstone/citation identical `not_published`; `review-fixes.test.ts` `PUB-REV4-09` collapse of private/unknown/deleting/deleted/client-encrypted authority-free probes; authority `wiki_not_found`/`forbidden`; token/tenant tests. |
| `AV-04` | `happy-path.test.ts` D-23 no private projection/no counts/no payload/embeddings; `brake-gates.test.ts` private reproject refused; citation/fact-sheet no facts/counts; client no vectors/advertise. |
| `AV-06` | `brake-gates.test.ts` two-step request/confirm/delay/complete/cancel, unauthorized/ACL, pending duplicate/wrong id/early complete/late cancel/irreversible, client refusal/lift; `races.test.ts` concurrent requests. |
| `AV-07` | `deletion.test.ts` irreversible exit, closure/tombstone before sweep, immediate withdrawal/catalog delete, retention early finalize refusal/no mutation, backup/tenant only after window, finalize prerequisite gating (`PUB-REV4-12`), tombstone propagation/lazy audit/truthful blockers, concurrent sweep/stale attempt; `races.test.ts` projection-vs-delete/stale compensation/availability revision invalidation + reproject store-fault no-compensation (`PUB-REV4-02`); `restore.test.ts` fail-closed restore closure/release + close-release-close revalidation/wrong restoreId/no tenant rebind (`PUB-REV4-03/04/05`). |
| `AV-08` | `happy-path.test.ts` advertise/withdraw/idempotent/private deletion zero calls; `brake-gates.test.ts` private/client advertise deny/ACL; `deletion.test.ts` advertise/withdraw failures + retries; `races.test.ts` advertise-vs-delete and conflict compensation withdraw + revision-only race (`PUB-REV4-10`); `review-fixes.test.ts` compensation-failure durable withdraw_pending/retry (`PUB-REV4-11`). |
| `AV-09` | `feed.test.ts` published-only feed, metadata-only events/no payload, real-time accepted timing, notifications separate delay/pagination + atomic marking (`PUB-REV4-07`), same-pull prune rollback (`PUB-REV4-06`); `brake-gates.test.ts` D-26 authority-free public gate + citation-vs-vector independence; tombstone tests. |
| `AV-10` | `validation-security.test.ts` all-operation extra-key matrix, missing/wrong-type/oversize/correlation/rate/timeout/hostile no-throw; `feed.test.ts` cursor pre-validation, row/byte caps, resync rebuild + canonical change-batch bounds (`PUB-REV4-16`); `composition-store.test.ts` store fault rollback; `deletion.test.ts` stale attempt; `review-fixes.test.ts` rate-limiter key/eviction (`PUB-REV4-01`), throwing getters/Proxies (`PUB-REV4-14`), fixed-limit override rejection (`PUB-REV4-15`). |
| `AV-12` | `restore.test.ts` D-27 all/partial/exact coverage/wrong-kind/expired/revoked/malformed/unauthorized, durable directive fail-closed, release only on catalog reconcile; `review-fixes.test.ts` close-release-close, wrong restoreId marker verification, unassigned tenant preservation. |
| `AV-17` | `validation-security.test.ts` MCP surface insufficient authority refused; publication exposes no route/tool (service-api owned). |
| `AV-18` | `feed.test.ts` real-time outbox timing `releasedAt=enqueuedAt`, notifications 300s default/configurable, no cadence override (`cadenceOverride` refused), monotonic sequence/cursor, deterministic clocks; `brake-gates.test.ts` confirm delay configurable. |

## Delta note (2026-12-24) — D-26 authority-free public published feed

- **Additive port/service operations (no frozen-refusal/limit changes):**
  `pullPublicPublishedChanges({ ctx, wikiId, since?, limit? }) ->
  Promise<Outcome<PublishedChangeBatch>>` and
  `getPublicPublishedFeedBaseline({ ctx, wikiId }) ->
  Promise<Outcome<PublicPublishedFeedBaseline>>` (`{ wikiId; headCursor:
  FeedCursor | null; sequence }`). Both are authority-free, published-only,
  side-effect-free (no Gnosis ingestion, append, notification batching or
  cursor/baseline mutation), reuse the public no-oracle collapse
  (unknown/private/pending/deleting/deleted/client-encrypted -> identical
  `not_published`, field `wikiId`), feed cursor pre-validation
  (`cursor_invalid`/`resync_required`), D-30 row/byte bounds, real-time outbox
  release metadata and canonical `publication.feed_refused` redacted logs.
  Service-api may expose these for the D-26 inbound peer gateway without target
  authority; external HTTP/MCP routing remains service-api-owned.
- **Tests:** `tests/publication/public-feed.test.ts` imported from
  `tests/publication/index.js`.

## Delta note (2026-12-24) — production PostgresPublicationStore

- **Additive interface delta:** `PublicationStoreAdapter.exportSnapshot` and
  `importSnapshot` are now optional (`exportSnapshot?`, `importSnapshot?`)
  test-only synchronous seams; `InMemoryPublicationStore` keeps implementing
  both and existing tests/typecheck remain green. No canonical refusal/limit/
  port-operation changes.
- **Additive exports:** `PostgresPublicationStore`,
  `createPostgresPublicationStore`, `isProductionPublicationStore`,
  `PostgresPublicationStoreOptions`, and the store-adapter
  input/result/fault/snapshot types exported from `src/publication/index.ts`;
  `isProductionSolomonClient` exported from `src/publication/index.ts` and the
  Solomon module.
- **Composition guard:** rejection message for the in-memory reference store
  now reads `production publication composition requires a durable
  non-reference PublicationStoreAdapter`; other non-sealed/unknown stores are
  rejected with `...requires a sealed PostgresPublicationStore instance
  (durable non-reference PublicationStoreAdapter)`; Solomon must be a sealed
  exact `HttpSolomonClient` with `kind:'solomon_http'`.
- **PGPUB review fixes applied (2026-12-24):** F01 bounded retained/pruned
  cursor bindings in both stores (bounded event cursors + current head + safe
  immediate previous head, at most 2 head bindings; older/orphan demoted and
  count/byte capped); F02 module-private WeakSet sealed exact
  production instances (`isProductionPublicationStore` /
  `isProductionSolomonClient`) rejecting spoofed/subclass objects; F03
  schema-scoped advisory lock; F05 self-enforcing matching-marker release and
  overlapping-restore marker gating in both stores; F06 sanitized read-path
  errors (`listEventsAfter` canonical `internal_error` field `store`, plain
  reads neutral `Error`); F07 owned-pool `'error'` listener; F11 explicit
  `READ COMMITTED` and bounded `SET LOCAL lock_timeout`/`statement_timeout`
  from canonical `request_timeout_seconds`; F10 this coverage correction;
  F09 resolved in the dedicated delta note below; F04 resolved in its dedicated
  delta note below.
- **Delta re-review fixes applied (`2026-12-24`, R01–R04):**
  - **R01:** `normalizeFeedBindings` retains current head + immediately
    previous head only when safe relative to the retained event log (no pruned
    event after its sequence), bounded to at most 2 head bindings; older/orphan
    head bindings demote to the bounded pruned cap. `appendOutbox` passes
    `current.headCursor` (when != nextHead) and max pruned-event sequence and
    validates `input.since` after normalization in both stores. Regression
    tests in-memory and live PG: head-only baseline→event append with
    `since: head-0`, head-only watermark advance with valid old head then older
    head demotion to `resync_required`, pruned-event safety demotion, and empty
    `pullPublishedChanges` nextCursor→next `since` pull.
  - **R02:** `compactFeedBindings` pruned byte cap is a single-pass incremental
    UTF-8 JSON byte budget (each binding measured once plus array framing/
    separators), preserving count and byte caps; tested with a 5000-binding
    pruned set.
  - **R03:** removed conditional old-head assertions; churn tests assert
    guaranteed demoted-head bindings, bounded retained/pruned/total counts
    including head-only churn, and valid-since wording below is corrected.
  - **R04:** `assertProductionComposition` safely extracts store/client and
    wraps validator calls so null/undefined inputs/components, throwing `kind`
    getters, and hostile Proxies throw `PublicationProductionCompositionError`
    (no raw TypeError/getter error); tests cover all cases.
- **F09 resolved (`2026-12-24`, canonical JSON-safe input contract):** added
  shared internal helper `src/publication/store/json-safe.ts` and applied it at
  entry in both `InMemoryPublicationStore` and `PostgresPublicationStore` before
  hooks/transactions/mutations for `saveRecord`, `beginDeletion`,
  `saveSweepStep`, `appendOutbox`, `replaceFeedBaseline`,
  `saveNotificationBatch`, `markNotificationDelivered`,
  `markNotificationDeliveries`, `saveDiscovery`,
  `saveRestoreClosureDirective`, `closeWikiForRestore`,
  `releaseWikiRestoreClosure`, and Outcome-returning `listEventsAfter`.
  Contract: canonical JSON-safe values are null/boolean/string/finite number/
  arrays/plain objects, `-0` normalizes to `0`, key order is preserved, stored/
  returned payloads are canonical clones in both stores; undefined
  properties/elements/holes, functions, symbols/symbol keys, bigints,
  NaN/Infinity, non-plain objects (Date/Map/Set/Buffer/typed arrays/class
  instances), cycles, accessor getters/setters (never invoked), non-enumerable/
  extra array properties, and NUL-containing strings/keys/ids/cursors fail with
  canonical `validation_error` and no mutation. Top-level field tokens: `record`
  (`saveRecord`, `saveDiscovery`), `batch` (`appendOutbox`,
  `replaceFeedBaseline`, `saveNotificationBatch`,
  `markNotificationDeliveries`), `directive`
  (`saveRestoreClosureDirective`), `input` (other mutating wrappers and
  `listEventsAfter`). Hostile/throwing getters and Proxies fail closed with no
  raw throw/value leak. Plain reads (`load`, `loadFeed`,
  `loadNotificationBatches`, `loadDiscovery`, `loadRestoreDirective`,
  `isRestoreClosed`) reject non-JSON-safe/NUL keys with the existing neutral
  sanitized errors (`publication store load unavailable` for `load`,
  `publication store unavailable` for the rest); `listEventsAfter` returns
  `validation_error` field `input`. No canonical refusal/limit names were
  invented. Regression tests: 4 always-run in-memory cases in
  `store-review-fixes.test.ts` plus 3 live PG parity cases in
  `postgres-store.test.ts` (including no DB mutation checks).
- **Tests:** `tests/publication/postgres-store.test.ts` imported from
  `tests/publication/index.js`; 24 tests (1 guard always runs, 23 live PG cases
  skipped without `ZODIAC_TEST_POSTGRES_URL`), plus 12 non-network review-fix/
  delta tests in `tests/publication/store-review-fixes.test.ts`.

## Delta note (2026-12-24) — JSF Low hardening (R01/R02/R04)

- **JSF-R01 resolved:** `src/publication/store/json-safe.ts` array branch now
  requires `Array.prototype` or `null` prototype (rejects `class X extends
  Array {}` and `Object.setPrototypeOf([1], {})` with `non_plain_object` /
  `validation_error`); plain and null-prototype arrays remain accepted and
  canonicalized. Documented contract updated accordingly.
- **JSF-R02 resolved:** added helper negative/positive tests in
  `tests/publication/store-review-fixes.test.ts` and live PG parity matrix
  coverage in `tests/publication/postgres-store.test.ts` for setter-only
  accessors (never invoked), non-enumerable object properties, extra array
  properties, revoked Proxies, null-prototype objects/arrays and shared
  non-cyclic references (allowed, deep-copied independently), and array
  subclass/proto-mutated arrays (rejected). In-memory F09 matrix updated with
  the same negative variants and positive null-prototype/shared round-trip.
- **JSF-R04 resolved:** both stores now validate store ids/cursors as non-NUL
  strings before hooks/transactions in all mutating methods and
  `listEventsAfter`: `wikiId` (including `record.wikiId`/`batch.wikiId`),
  `restoreId` (including `directive.restoreId`), `batchId`/`batchIds`,
  `expectedHead` (string or null), `since` (optional string), and batch/
  notification event/next cursor fields. Refusals are canonical
  `validation_error` with safe matching top-level field tokens (`wikiId`,
  `restoreId`, `batchId`, `batchIds`, `expectedHead`, `since`, or `batch` for
  nested batch content) and no mutation; numeric/undefined/null/NUL ids/cursors
  are covered by a shared >100-case matrix (`tests/publication/store-id-cases.ts`)
  exercised in-memory and live PG with parity, plus numeric read-path
  sanitization. Normal valid calls are unchanged.
- **JSF-R05 resolved:** both stores' `precheckBatchIds` wrap Proxy `length`/
  index handling in try/catch and read length via `Reflect.get` + safe-integer
  validation; hostile/revoked Proxy or throwing `length`/`valueOf` traps return
  canonical `validation_error` field `batchIds` without raw throws, leaks, or
  invoking accessors. Shared matrix includes a throwing-length Proxy case
  exercised in-memory and live PG.
- **JSF-R03 resolved (coordinator):** `.github/workflows/ci.yml` now pins
  `actions/checkout` and `actions/setup-node` to full commit SHAs (v4.4.0) and
  the Postgres service image to a digest, alongside `contents: read`,
  `persist-credentials: false`, and a loopback-only service port mapping.
  **PGPUB-F04 resolved (2026-12-24, architect ruling)** — see the dedicated
  delta note below. F08 live-PG CI wiring and F09 remain as recorded above.
  This component delta wrote only under `src/publication/**` and
  `tests/publication/**` plus the coordinator-owned workflow file.

## Delta note (2026-12-24) — PGPUB-F04 notification batch bounds (architect ruling)

- **Ruling:** per-wiki notification batches reuse the existing canonical D-30
  caps `publication_event_log_rows_max` (10000) and
  `publication_event_log_bytes_max` (67108864); no new canonical limit,
  refusal, cookie, port, or fault ID was introduced. Bounds are resolved from
  the canonical shared loader when direct callers omit them.
- **Bounds/refusal behavior:** duplicate `batchId` saves remain idempotent and
  perform no pruning (checked before bounds/pruning). Otherwise, if adding the
  new batch exceeds either the rows cap (number of retained batches) or the
  UTF-8 byte length of the JSON array serialization (brackets + per-entry
  bytes + comma separators, each batch measured once, linear), prune oldest
  DELIVERED batches in insertion order only as needed. Never prune
  undelivered/pending batches; if pending batches plus the new batch still
  exceed a cap (including a single new batch larger than the byte cap), refuse
  with canonical `payload_too_large` field `notificationBatch` and leave state
  unchanged (no delivered pruning in a refused transaction). Accepted saves
  atomically persist pruning plus the new batch and preserve insertion order.
  Invalid/malformed bounds fail closed (`validation_error` field
  `notificationBatch`, or `internal_error` for canonical-loader failure) with
  no mutation; existing `saveNotificationBatch` fault hooks still apply before
  work. Events remain durable in the outbox feed; notification failure stays
  non-fatal and is logged by the service as designed.
- **Implementation:** additive `NotificationBatchBounds { rowsMax; bytesMax }`
  and `saveNotificationBatch(batch, bounds?)` in
  `ports/publication-store-adapter.ts` (exported from `index.ts`); shared
  helper `notifications/batch-bounds.ts` used by both `InMemoryPublicationStore`
  and `PostgresPublicationStore`; `NotificationBatcher` passes
  `publicationEventLogRowsMax()`/`publicationEventLogBytesMax()`. In-memory
  relies on transaction snapshot rollback; Postgres locks the wiki, loads
  per-wiki batches `FOR UPDATE` in insertion order, and atomically `DELETE`s
  pruned batch rows plus `INSERT`s the new row under the same transaction.
- **Tests:** new always-run `tests/publication/notification-bounds.test.ts`
  (1 shared parity matrix + 2 service fixture tests; parity matrix in
  `notification-bounds-cases.ts`) plus 1 gated live-PG parity case in
  `tests/publication/postgres-store.test.ts`. Publication suite: 141 tests
  (118 pass/23 skipped default; 141 pass live PG); full `npm test`: 783 tests
  (760 pass/23 skipped default; 783 pass live PG); typecheck exit 0;
  docs-lint 0 errors.
- **Residual:** none for publication store; JSF-R03 CI action/image pinning is
  resolved in the coordinator workflow. This delta wrote only under
  `src/publication/**` and `tests/publication/**`.

## Accepted exceptions referenced

- `EX-03` (one-way publication / deletion only exit): `brake-gates.test.ts`
  published→private and cancel-late `publication_irreversible`; deletion tests.
- `EX-04` (published feed timing/liveness accepted/disclosed): `feed.test.ts`
  real-time event timing at `releasedAt=enqueuedAt` distinct from batched
  notifications.
- `EX-05` (embedding comparison absent): no comparison surface added; public
  projection/advertise tests assert no embeddings/counts.
- `EX-06` (whole-store restore only): restore tests exercise `RestoreAuthorization`
  closure/release with no per-wiki import assumption.

## Adapter gaps (tracked, release-gate relevant)

- **Real Postgres/durable store adapter implemented (`2026-12-24`).**
  `PostgresPublicationStore` (`kind:'postgres'`, `src/publication/store/postgres-publication-store.ts`)
  is exported from `src/publication/index.ts` with `createPostgresPublicationStore`
  and `PostgresPublicationStoreOptions`, and `assertProductionComposition`
  accepts it with the recognized `solomon_http` client. Verified live against
  local PostgreSQL 17.12 using the gated suite above (`ZODIAC_TEST_POSTGRES_URL`);
  default non-PG tests remain deterministic on `InMemoryPublicationStore`.
  Schema uses JSON columns for aggregate payloads and per-wiki feed state
  (`events`/`cursor_bindings` arrays) plus revision/sequence/order columns;
  mutations are serialized with per-wiki/per-restore transaction advisory locks
  and row locks. Known limits/remaining deployment work: no RLS/role creation,
  TLS/network policy, backups/WAL configuration (operator-owned); the adapter
  assumes one logical database/schema and a role allowed to create its schema
  when `createSchema` is true (pre-create the schema and pass
  `createSchema:false` if DDL is migration-gated); **PGPUB-F04 resolved
  (`2026-12-24`, architect ruling):** per-wiki `saveNotificationBatch` reuses
  canonical D-30 `publication_event_log_rows_max`/`publication_event_log_bytes_max`,
  keeps duplicate `batchId` idempotent before pruning, prunes oldest delivered
  batches in insertion order only as needed (never pending), refuses overflow
  with canonical `payload_too_large` field `notificationBatch` and no mutation
  (no delivered pruning in a refused transaction), and atomically persists
  pruning + new batch under the per-wiki lock; both stores share
  `notifications/batch-bounds.ts`; direct callers default to canonical limits;
  no new canonical limit/refusal was invented; **PGPUB-F09 resolved
  (`2026-12-24`):** both stores now enforce the shared canonical JSON-safe
  input contract via `src/publication/store/json-safe.ts` before any
  transaction/mutation, reject non-JSON-safe/NUL inputs consistently with
  canonical `validation_error` refusals (no invented refusal/limit) and no
  mutation, store/return canonical clones (including `-0`→`0` and `-0`/key
  order parity on reload), and sanitize invalid/NUL read keys identically (see
  the F09 delta note above); PostgreSQL `text` keys cannot contain NUL bytes
  and are now rejected consistently before reaching SQL; synchronous
  `exportSnapshot`/`importSnapshot` and `mutateRecordForTest` are reference/test
  seams only and not implemented by the PG adapter; fault hooks are implemented
  for parity/testing. Caller-owned pools remain caller-managed (including
  lifecycle and idle-client `'error'` handling); store-owned connectionString
  pools attach a silent no-secret error listener. Transactions use explicit
  `READ COMMITTED` and bounded canonical-derived timeouts. This component
  delta wrote only under `src/publication/` and `tests/publication/`; the
  coordinator installed `pg`/`@types/pg` in `package.json` and owns
  docs/delta/status updates. `pg` is MIT-licensed with MIT/ISC transitive
  dependencies (licence clean).
- **Real Solomon HTTP/client adapter implemented** (`HttpSolomonClient` /
  `createHttpSolomonClient`, `kind:'solomon_http'`), replacing the reference
  Solomon adapter gap for production composition. The HTTP JSON contract
  (`POST` advertise/withdraw, 2xx success including 200/204, non-2xx/network/
  redirect/timeout → canonical `upstream_unavailable`, oversize →
  `payload_too_large`) is publication-defined and documented in
  `src/publication/discovery/solomon-http-contract.md`; verified against a local
  loopback `node:http` stub only. Remaining release integration: verify/align
  the real Solomon peer-network server contract (endpoint paths, auth scheme,
  response schema/idempotency semantics) and deployment TLS/network policy;
  `InMemorySolomonClient` remains the deterministic reference double for unit/
  race tests. **Delta note (2026-12-24):** additive production adapter and
  contract document under `src/publication/discovery/`; no frozen port/signature
  or canonical refusal/limit changes; `HttpSolomonClient` is exported from
  `src/publication/index.ts` and accepted by the production composition guard;
  adversarial-review hardening HSC-01..07 applied (strict baseUrl/URL
  normalization, reserved auth-header denylist, token/path charsets, whitespace
  body rejection + failed-read cancellation, documented non-SSRF trust
  assumption, recognized production kind + fetchImpl validation, index type
  exports, and edge tests). Production guard now recognizes only
  `kind:'solomon_http'`.
- **Notifications (PGPUB-F04 resolved `2026-12-24`)**: read path is
  page-bounded by `api_page_size_max`, delivery marking is atomic in the
  reference adapter, and per-wiki notification batch saves are now bounded by
  the existing canonical D-30 row/byte caps (oldest delivered batches pruned in
  insertion order; pending/oversize refused with `payload_too_large` field
  `notificationBatch` and no mutation; pruning+insert atomic in both stores; no
  invented canonical notification-retention limit). The live PG suite remains
  default-skipped and must run in CI with `ZODIAC_TEST_POSTGRES_URL` (tracked
  residual, PGPUB-F08; coordinator is adding CI wiring).
- **Real timeout/cancellation**: `TimeoutSeam` is deterministic/advisory; the
  Solomon HTTP adapter now uses a real `AbortController` timeout covering fetch
  and bounded body streaming, while real HTTP timeouts/abort propagation for
  Gnosis/catalog/backup/identity remain production-adapter work.
- **Rate limiter**: reference sliding-window limiter is in-memory per process;
  production multi-instance deployments need shared/rate-limiter backing while
  preserving stable operation/wiki/principal keys and expiry eviction.

## Cross-component notes / integration requirements

- **Imports:** publication imports only declared dependency port files
  (`identity-tenancy/ports/identity-port.ts`,
  `identity-tenancy/ports/key-custody-port.ts`,
  `catalog/ports/catalog-port.ts`,
  `gnosis-sync/ports/gnosis-export-port.ts`,
  `backup/ports/backup-repository-port.ts`) plus `src/shared/*.ts`; no sibling
  internals are imported or mutated and publication never calls interlink.
- **Service-api:** owns external HTTP/MCP validation/envelopes (D-24) and must
  call `PublicationPort.checkPublicAvailability` before and after
  `CatalogPort.queryCatalogPublic`, compare `publicationRevision`, discard on
  mismatch/refusal; orchestrate D-27 restore by obtaining
  `RestoreAuthorization` via `IdentityPort.authorizeSystemRestore`, calling
  `closePublicGatesForRestore` before restored data visibility, applying
  `CatalogPort.applyRestoreQuarantineDirective`, and releasing only after
  reconcile.
- **Interlink:** must consume `PublicationPort.checkPublicPublicationGate`
  (`searchability`/`reference`/`citation`/`vector_egress` without target
  authority; never substitute citation for vector egress) and
  `getPublicationTombstone` on resolve/list/pull; publication has no callback
  into interlink. D-26 deleted/tombstoned tombstone records remain
  `tombstoned:true` for cross-tenant consultation; client-encrypted/private/
  unknown collapse to `not_published`.
- **Deployment-licence:** consumes `PublicationDeletionGate`,
  `derivePublicationDeletionGate`, and must verify runtime provenance with
  `isPublicationDeletionGate`/`verifyPublicationDeletionGate` (plain
  structurally matching objects are not accepted as publication-produced); no
  duplicate gate flag.
- **Identity/backup/catalog seams:** deletion finalize reads key metadata via
  `KeyCustodyPort.getKeyRecord` only (never `releaseEscrowKey`/unwrap), calls
  `IdentityPort.requestTenantDeletion` immediately and
  `IdentityPort.finalizeTenantDeletion` only at/after `earliestFinalizeAt` and
  after discovery/catalog/backup/request prerequisites; backup
  `pruneSnapshots(mode:'deleted_wiki_generations')` only at/after window.
  Catalog delete state (`publicRowsWithdrawn`/`privateRowsPurged`) is mirrored
  from `deleteWikiCatalog`; if a production catalog implementation defers
  private-row purge to `finalizeWikiCatalogDeletion`, service-api/composition
  must coordinate that call (the frozen publication consumed surface lists only
  `deleteWikiCatalog`/`getCatalogState`/`projectPublicCatalog`).
- **RestoreAuthorization verifier:** publication validates shape, kind
  `system_operator`, active state, expiry, matching restoreId, non-empty unique
  exact `affectedWikiIds` coverage per frozen interface, and persists
  restoreId-keyed closure markers to verify release ownership. Identity/
  service-api remain responsible for issuing/verifying the authorization
  against identity-owned authority records; catalog's separate verifier
  seam/delta is outside this component's write scope.
- **Catalog/projection races:** publication is the only caller of
  `projectPublicCatalog(decision:'published')` and orchestrates
  `deleteWikiCatalog`; catalog must enforce its own durable closure/tombstone
  seam on public reads and public projection must not reinsert after deleted
  wikis.
- **No edits by this component** to sibling components, `strata/`,
  `strata/canonical/`, `strata/tools/`, `src/shared/`, `package.json`, or
  `IMPLEMENTATION.md` (the coordinator installed `pg`/`@types/pg` and owns
  `IMPLEMENTATION.md` status/residual tracking and docs/delta updates).
