# L2 — `gnosis-sync` detailed plan

**Component:** `gnosis-sync` (prefix `SYN`, wave 1)
**Boundary:** `interface.md` is normative for the public surface. This document
is the implementation-facing design within that boundary. Canonical facts are
referenced from `strata/canonical/*.json`, not copied here.

## 1. Scope and wire surfaces consumed

`gnosis-sync` is the only adapter for the Gnosis sync wire contract
(`docs/gnosis-required-contract.md`):

| Surface | Contract | Consumer-facing operation |
| --- | --- | --- |
| `GET /wikis/:id/export?limit=<1..=100>&cursor=<opaque>` (§2.1) | GET-only JSON, no request body, page snapshot watermark, format `provident-graph/1` version `1`, opaque cursor `"<watermark>:<ordinal>"` or `null`, `complete`, counts, optional ontology summary outside the claim, items `document`/`fact` plus unknown kinds | `pullExportSnapshot` |
| `GET /changes?since=<cursor>` (§2.2) | SSE, cursor-based, monotonic, retention floor returning `resync_required` | `pullChangeBatch` |
| `POST\|GET /wikis/:id/settings`, `POST /wikis/:id/settings/:setting_key/retire` (§2.3) | Opaque per-wiki settings: structure-only validation (grammar, JSON object, 8 KiB, integer version, 16 live keys), atomic replace per `schemaId`, 409 different `schemaId` under live key, no `/changes` row, bookmark is not feed cursor | `readWikiSettings`, `replaceSettingRecord`, `retireSettingKey` |

The client is HTTP-only. It never imports, links or shells out to engine
libraries and never reaches into engine storage (`D-07`,
`docs/gnosis-required-contract.md` §5). Every operation is read-side-effect-free
except the explicit settings pass-through routes; export and settings reads
never create a `/changes` row, bump a revision or advance a cursor.

## 2. State model

All state is scoped to one tenant/wiki derived from `ResolvedAuthority`.
No mutable process-global state is shared across tenants or sessions.

### 2.1 Export snapshot session state

```ts
type ExportSessionPhase =
  | 'init'
  | 'authorizing'
  | 'first_page'
  | 'staging'
  | 'restarting'
  | 'complete'
  | 'refused'
  | 'deferred';

interface ExportSessionState {
  readonly sessionId: string;               // opaque call-local id from deterministic IdSource
  readonly tenantId: string;                // from ResolvedAuthority
  readonly wikiId: string;
  readonly limit: number;                   // 1..100
  readonly posture: SyncPosture;
  phase: ExportSessionPhase;
  expectedWatermark: Watermark | null;      // set from first accepted page; must agree for all pages
  nextOrdinal: number;                      // starts 0; advances by accepted page order
  upstreamCursor: ExportCursor | null;      // last accepted page's cursor; null at ordinal 0
  visitedCursors: Set<string>;              // loop/splice detection within an attempt
  restartCount: number;
  stagedPages: StagedPage[];                // tenant-scoped ephemeral; discarded on drift/refusal
  stagedItemCount: number;
  stagedBytes: number;                     // serialized staged bytes; <= gnosis_export_staged_bytes_max
  pagesAccepted: number;                   // pages accepted in current attempt; <= gnosis_export_pages_max
  ignoredUnknownCount: number;
  pageDigests: PageDigest[];                // for provenance/observability, no raw content logging
}
```

- `StagedPage` holds the validated page's normalized item slice and page
  metadata (watermark, counts, digest). Raw wire payloads are not retained after
  normalization except the opaque item payload needed for downstream delivery.
- `pageDigests` are bounded metadata used for provenance/testing; they are not
  a new canonical artifact field on the public contract.
- Staging is tenant-scoped ephemeral storage (process memory or a tenant-scoped
  temporary spool). It is cleaned on completion, refusal, deferral and process
  shutdown. The total staged bytes per snapshot attempt are bounded by
  `gnosis_export_staged_bytes_max` (268435456 bytes), and accepted pages per
  attempt are bounded by `gnosis_export_pages_max` (10000 pages); breach
  discards staging and refuses with canonical `payload_too_large`. By accepted
  `D-22`, pagination handles large documents and there is no write-side
  per-document body cap: `gnosis_export_page_bytes_max` is `not_applicable`, so
  no per-page byte-bound promise or refusal is made.
- `ExportSnapshot` emitted on `complete` is immutable; downstream `backup` and
  `catalog` own persistence of the artifact/derived rows. By accepted `D-30`,
  the publication per-wiki event log is bounded (`publication_event_log_rows_max =
  10000`, `publication_event_log_bytes_max = 67108864`, configurable) with
  pruning/compaction and explicit resync/rebuild for a pruned cursor; this
  component exposes the pruned-cursor outcome as `resync_required` and does not
  persist or prune the publication event log itself.

### 2.2 Watermark discipline state transitions

```text
init -> authorizing -> first_page
first_page --valid page--> staging           (expectedWatermark := page.watermark)
first_page --retry page--> deferred|upstream_unavailable (staging empty)

staging --page same watermark, complete=false--> staging
staging --page same watermark, complete=true--> complete
staging --page different watermark--> restarting  (discard stagedPages, stagedItemCount, stagedBytes, pagesAccepted, pageDigests, cursor, expectedWatermark)
restarting --> first_page                     (restartCount += 1; re-request ordinal 0, no cursor)

staging --retry page or upstream unavailable--> deferred (additive) | upstream_unavailable (direct)
staging --malformed page/counts--> refused (canonical validation_error)
staging --malformed/foreign/ordinal-mismatch cursor/loop--> refused (canonical cursor_invalid)
staging --staged bytes/pages bound breach--> refused (canonical payload_too_large; discard staging)
any --authority/input refusal--> refused (no session state persisted)
```

Rules:

1. **First page at ordinal 0.** No request carries a cursor for ordinal 0. A
   page returned for ordinal 0 establishes `expectedWatermark`.
2. **Same-watermark append only.** Every subsequent page must have the exact
   same `watermark` value. If the watermark differs, all earlier pages are
   discarded immediately and the next request starts again with no cursor
   (ordinal 0). The drifted page is never appended to the old set nor used as
   the first page of the new attempt.
3. **Exact cursor ordinal progression.** A page at requested ordinal `k`
   (`0` on the first request, then the exact cursor previously returned) must
   return either `complete: true` with `cursor: null`, or `complete: false`
   with a cursor exactly equal to `"<watermark>:<k+1>"`. The next request sends
   that exact cursor; a skipped ordinal, repeated ordinal, requested-next
   mismatch, cursor watermark disagreement, malformed cursor string, or
   non-null cursor on `complete:true`/null cursor on `complete:false` is refused
   with canonical `cursor_invalid` (field `cursor`). Staging is discarded, no
   artifact is emitted, and no ordinal-0 fallback request occurs.
4. **Page counts reconciliation.** For each page, count known item kinds in
   `items` (`document`, `fact`; unknown kinds ignored) and compare with that
   page's `counts.documents` and `counts.facts`. Any mismatch (including
   spoofed or negative/non-integer counts) is refused with canonical
   `validation_error` (field `counts`, subject `gnosis.export.page`), staging is
   discarded and no artifact is emitted.
5. **Bound breach.** Before staging a page, reject if `pagesAccepted + 1 >
   gnosis_export_pages_max` or `stagedBytes + pageBytes >
   gnosis_export_staged_bytes_max`; discard staging and refuse with canonical
   `payload_too_large` (field `pages` or `bytes`). Bound checks run before any
   loop can advance indefinitely; endless distinct advancing cursors are
   therefore refused at `gnosis_export_pages_max`.
6. **Bounded restarts.** `restartBudget` is an operational bound supplied by
   deployment configuration/test seam (not a canonical limit key). Exhaustion
   yields `upstream_unavailable` for direct posture or `deferred` for additive
   posture; no partial snapshot is emitted and no unbounded restart loop is
   possible.
7. **Retry page.** A valid `200 {retry:true, items:[], complete:false,
   cursor:<unchanged>}` means the engine exhausted its watermark retry. It is
   not appended; the operation returns `upstream_unavailable` (direct) or
   `deferred` (additive) with no artifact and no persistent mutation. It never
   loops internally without a bound.

### 2.3 Change-feed cursor state

```ts
interface ChangeFeedCheckpoint {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly lastCursor: FeedCursor | null; // caller-supplied/returned; not persisted by gnosis-sync
  readonly lastBatchSize: number;
}
```

- `FeedCursor` is an opaque token bound to `{tenantId, wikiId, upstreamCursor}`
  by a runtime validator. A malformed, tampered or foreign-wiki value is
  `cursor_invalid`; it is never silently replaced by the first page/cursor.
- `pullChangeBatch` validates the `since` cursor shape/binding, then consumes
  the SSE feed per contract. Returned `nextCursor` is strictly monotonic with
  respect to the last event cursor observed; events in a batch are ordered by
  cursor.
- A single batch is bounded by `gnosis_change_batch_events_max` (1000 events)
  and `gnosis_change_batch_bytes_max` (16777216 serialized SSE event bytes).
  On breach while consuming, stop reading, discard the partial batch and
  refuse with canonical `payload_too_large` (field `events` or `bytes`); no
  cursor advance, no partial batch accepted and no unbounded queue.
- A retention-floor answer or a pruned publication event-log cursor
  (accepted `D-30`: `publication_event_log_rows_max = 10000`,
  `publication_event_log_bytes_max = 67108864`, configurable, with
  pruning/compaction) yields `resync_required`. It is a refusal with no state
  mutation and no cursor advance; the caller discards incremental state and
  rebuilds from `pullExportSnapshot`.
- `GET /changes` SSE consumption is side-effect-free: it creates no `/changes`
  row, bumps no revision and advances no cursor beyond the returned event
  cursors; aborted and retention-floor/pruned-cursor paths leave engine state
  and the prior cursor unchanged.
- Pull-based `/changes` cursor discipline remains per `D-13`; no inbound push
  channel is required. By accepted `D-19`, publication pushes change events
  real-time through its database outbox stream (`change_event_max_delay_seconds
  = 0`) and batches notifications (`notification_batch_delay_seconds = 300`
  default, configurable/documented); real-time delivery discloses edit-timing
  liveness (`EX-04`). `gnosis-sync` adds no cadence/batching/notification policy;
  it consumes the feed batches bounded by `gnosis_change_batch_events_max` and
  `gnosis_change_batch_bytes_max` and returns `resync_required` for a pruned
  cursor.
- `gnosis-sync` persists no feed checkpoint; consumers own durable cursor
  storage. Cursor values are not logged raw (only presence/binding status).

### 2.4 Settings state and bookmark separation

```ts
interface SettingsValidationState {
  readonly wikiId: string;
  readonly settingKey: string;
  readonly schemaId: string;
  readonly version: number;
  readonly serializedBytes: number; // <= settings_record_bytes_max
  readonly liveKeyCount: number;    // <= settings_live_keys_max on reads
}
```

- Settings records are opaque JSON objects validated for structure only:
  JSON object shape, key/schema grammar as published by Gnosis, UTF-8 byte
  length `settings_record_bytes_max`, integer `version`, and live key count
  `settings_live_keys_max`. Values are never interpreted, evaluated or logged.
- Same `schemaId` edit is an atomic replace (no partial write in our adapter;
  the HTTP request is a single POST). A different `schemaId` under a live key
  is the 409 ownership conflict: no overwrite, no implicit ownership transfer.
  The conflict is surfaced with canonical `settings_ownership_conflict`
  (field `settingKey`), as expected by `service-api`.
- Ownership transfers only through retire + declare
  (`retireSettingKey` then a new `replaceSettingRecord`).
- A settings response carries a `bookmark` (`SettingsBookmark`) which is the
  write record token, not the `/changes` feed cursor. Type brands plus runtime
  binding checks reject a bookmark where a `FeedCursor` is required
  (`cursor_invalid`) and reject a feed cursor where a settings bookmark is
  expected (`validation_error`).
- Settings operations produce no `/changes` row and never advance the feed
  cursor. Export and settings reads are side-effect free.

## 3. Operations

### 3.1 `pullExportSnapshot`

1. Validate input shape/type (known keys only, required keys present, `limit`
   integer in `[gnosis_export_page_limit_min, gnosis_export_page_limit_max]`,
   `posture` in `'direct'|'additive'`, non-empty `wikiId`). Invalid →
   `validation_error` before any network call or state change.
2. Bind `authority.wikiId === input.wikiId` and derive `tenantId` from
   `authority`; mismatch → `wiki_not_found` (no existence oracle).
3. Call `IdentityPort.authorizeAction({ ctx, authority, action: 'wiki.read' })`;
   propagate any `IdentityPort` refusal unchanged; on refusal do not contact
   Gnosis.
4. Initialize a call-local `ExportSessionState` at ordinal 0 with no cursor.
5. Loop with bounded attempts and per-attempt bounds:
   - Request `GET /wikis/:id/export?limit=<limit>` (ordinal 0) or
     `...&limit=<limit>&cursor=<upstreamCursor>` (continuation), where the
     continuation cursor is exactly the previous accepted page's cursor.
   - Validate HTTP response and JSON shape (see §4).
   - Validate page watermark, exact cursor ordinal progression
     (`"<watermark>:<k+1>"` for page ordinal `k`, or `null` when complete),
     cursor/complete consistency, item shapes, item count `<= limit`, and page
     `counts` reconciliation against known-kind item counts; unknown item kinds
     are accepted and ignored/counted.
   - Enforce `gnosis_export_pages_max` (pages accepted in the attempt) and
     `gnosis_export_staged_bytes_max` (serialized staged bytes) before appending
     the page; breach discards staging and refuses `payload_too_large` (field
     `pages` or `bytes`), never loops past the bound.
   - Apply watermark state transitions in §2.2.
   - On `complete: true`, verify the staged set is non-empty or empty-but-valid
     (an empty wiki may complete with zero items and valid counts), assemble
     `ExportSnapshot` with provenance: `wikiId`, `wikiName`, `watermark`,
     `format`, `formatVersion`, per-item revisions, counts including ignored
     unknown, and deterministic `capturedAt` from the clock seam. Optional
     `ontology` is copied as summary only and marked outside the claim.
6. Return `ready`/snapshot. On upstream unavailable with additive posture
   return `deferred`; with direct posture return `upstream_unavailable`.
   On any refusal discard ephemeral staging and persist nothing.

### 3.2 `pullChangeBatch`

1. Validate input shape/type; missing/extra/wrong-type keys →
   `validation_error`. Validate `since` if present: malformed/foreign/brand
   mismatch → `cursor_invalid` without contacting Gnosis; never restart at the
   first cursor.
2. Bind authority/wiki and call `IdentityPort.authorizeAction` with
   `wiki.read`; propagate refusals unchanged.
3. Request `GET /changes?since=<cursor>` (or without `since` when omitted) and
   consume the SSE stream up to the response stream boundary:
   - Validate each event's shape and cursor monotonicity; a malformed event or
     decreasing/duplicate cursor is `validation_error` (no cursor advance).
   - Enforce `gnosis_change_batch_events_max` (events in this batch) and
     `gnosis_change_batch_bytes_max` (serialized SSE event bytes) incrementally;
     breach stops consumption, discards the partial batch and refuses
     `payload_too_large` (field `events` or `bytes`), with no cursor advance and
     no unbounded queue.
   - If the feed answers below the retention floor, return `resync_required`
     (no state mutation, no cursor advance, no silent gap).
   - Unknown event kinds may be carried but are never interpreted as authority
     or catalog mutations.
   - The GET `/changes` SSE consumption is side-effect-free: it creates no
     `/changes` row, bumps no revision and advances no cursor beyond the
     returned events; aborted and retention-floor paths leave engine state
     unchanged.
4. Return `ChangeBatchResult` with `nextCursor`, ordered events, `hasMore`.
   Upstream failure/timeout/aborted stream → `upstream_unavailable` (no cursor
   advance, no partial batch accepted). A pruned publication event-log cursor
   (`D-30`) returns `resync_required`; no silent gap.

### 3.3 `readWikiSettings`, `replaceSettingRecord`, `retireSettingKey`

1. Validate input shape/type and authority/wiki binding; then
   `IdentityPort.authorizeAction` (`wiki.read` for read, `wiki.write` for
   replace/retire). Propagate identity refusals.
2. For replace input, validate structure before any network call: JSON object,
   non-empty `settingKey`/`schemaId` grammar, integer `version`, serialized
   record bytes ≤ `settings_record_bytes_max` (else `payload_too_large` before
   mutation), no policy interpretation.
3. Issue the contract request (`GET /wikis/:id/settings`,
   `POST /wikis/:id/settings`, or `POST /wikis/:id/settings/:setting_key/retire`).
4. Validate response structure structure-only:
   - Oversized bytes → `payload_too_large` before returning/persisting.
   - More than `settings_live_keys_max` live keys, bad grammar, wrong JSON
     type, non-integer version → `validation_error`.
   - 409 different `schemaId` under live key → canonical
     `settings_ownership_conflict` (field `settingKey`), no overwrite/mutation.
   - Bookmark is parsed and bound as `SettingsBookmark`, never as `FeedCursor`.
5. Return the opaque record/view/bookmark. No `/changes` row is produced and no
   feed cursor changes. Publication event-log bounds/pruning follow accepted
   `D-30` and are owned by `publication`; a pruned cursor yields
   `resync_required` on the change feed.

## 4. Validation order and contract shape checks

Validation always runs in this order; the first failure refuses with no
mutation and one structured log:

1. **Operation input shape** — object, no missing/extra keys, expected primitive
   types, enum values, non-empty ids, integer bounds. Failure:
   `validation_error` with `field`/`subject` naming the input field.
2. **Cursor/bookmark binding** — decode opaque token, verify tenant/wiki/resource
   binding and type brand. Failure: `cursor_invalid` (pagination/feed cursor) or
   `validation_error` (settings bookmark).
3. **Authority binding and authorization** — derive `tenantId`/`wikiId` from
   `ResolvedAuthority`, compare to requested `wikiId`, call
   `IdentityPort.authorizeAction`. Failure: `wiki_not_found` or propagated
   identity refusal.
4. **Upstream HTTP status mapping** (see §5.1).
5. **Upstream response shape** for export:
   - top-level object, required members present with exact types:
     `format === 'provident-graph/1'`, `format_version === 1`, non-empty
     `wiki_id` equal to requested `wikiId`, `wiki: { wiki_id, name }` matching,
     `watermark` decimal string, `limit` integer in
     `[gnosis_export_page_limit_min, gnosis_export_page_limit_max]`, `cursor`
     either valid `"<watermark>:<ordinal>"` string or `null`, boolean
     `complete`, `counts` with non-negative integer `documents`/`facts`,
     `items` array with length `<= limit`; optional `ontology` validated as a
     summary object if present;
   - `retry: true` page: exact `items: []`, `complete: false`, `cursor`
     unchanged/valid (and no watermark claim is staged);
   - `complete: true` iff `cursor === null`; `complete: false` requires a
     non-null cursor; cursor watermark component agrees with page watermark and
     its ordinal is exactly the requested ordinal + 1 (requested-next
     consistency); skipped, repeated or mismatched ordinal, malformed cursor,
     or non-null cursor on `complete:true`/null cursor on `complete:false` →
     `cursor_invalid` (field `cursor`), staging discarded, no artifact;
   - `cursor_invalid` is also the canonical mapping for a Gnosis export
     `400 validation_error` on a cursor request (field `cursor`); never restart
     at ordinal 0 as fallback;
   - items: each is an object with a non-empty string `kind`. For
     `kind === 'document'`, member `document` is an object carrying the
     wire-contract document id and per-item revision; for `kind === 'fact'`,
     member `fact` is an object carrying the wire-contract fact id and
     per-item revision; any other non-empty string `kind` is accepted as an
     unknown kind and ignored without inspecting its member. Missing/malformed
     known members or missing per-item revision → `validation_error`
     (`subject: 'gnosis.export.page'`, `field` naming the member path).
     Extra unknown item kinds are never refused.
   - Page counts reconciliation: count known `document`/`fact` items on the page
     and require equality with `counts.documents`/`counts.facts` (unknown kinds
     ignored); mismatch/spoofed counts → `validation_error`
     (`subject: 'gnosis.export.page'`, `field: 'counts'`), staging discarded, no
     artifact.
   - page watermark/cursor consistency and loop detection (§2.2).
   - Bound checks: before staging a page, reject if accepted pages would exceed
     `gnosis_export_pages_max` or staged serialized bytes would exceed
     `gnosis_export_staged_bytes_max`; discard staging and refuse
     `payload_too_large` (field `pages` or `bytes`), including endless advancing
     distinct cursors. By accepted `D-22`, there is no write-side per-document
     body cap and `gnosis_export_page_bytes_max` is `not_applicable`: no
     per-page byte-bound refusal is made; item count and total pages/staged
     bytes bounds apply.
6. **Upstream response shape** for changes/settings as in §2.3/§2.4. Change
   batch consumption increments event count and byte size and refuses
   `payload_too_large` on breach of `gnosis_change_batch_events_max`/
   `gnosis_change_batch_bytes_max`, discarding the partial batch with no cursor
   advance. A pruned publication event-log cursor (`D-30`, caps
   `publication_event_log_rows_max = 10000` and
   `publication_event_log_bytes_max = 67108864`, configurable) yields
   `resync_required`; no silent gap.

All structural validators are iterative or depth-bounded so a deeply nested
JSON payload cannot cause a stack overflow; exceeding the implementation's
depth safety guard is `validation_error` (no canonical depth key is invented).

## 5. Failure handling

### 5.1 Canonical refusal mapping table

Only canonical names from `strata/canonical/refusals.json` are used.

| Condition | Outcome refusal | Notes |
| --- | --- | --- |
| Invalid caller input shape/type/missing/extra key/limit out of bounds | `validation_error` | field/subject names input; no network call |
| Malformed/foreign/type-confused pagination or feed cursor at Zodiac boundary | `cursor_invalid` | never silent restart; no mutation |
| Gnosis export returns `400 validation_error` (e.g. cursor rejected) or upstream page cursor malformed/skipped/mismatched/repeated | `cursor_invalid` with `field: 'cursor'` | canonical malformed cursor mapping; never restart at ordinal 0 as fallback; staging discarded |
| Gnosis returns `404 wiki_not_found` | `wiki_not_found` | no existence disclosure |
| Gnosis returns `401 unauthenticated` on the wire | `upstream_unavailable` | engine wire auth is deployment configuration, not a caller credential refusal |
| Gnosis returns `502 engine_error`, `503 persistence_unavailable`, timeout, connection failure, retry-exhausted page | `upstream_unavailable` (direct) / `deferred` with `refusal: 'upstream_unavailable'` (additive backup) | additive path never errors (`EX-02`) |
| Upstream response violates non-cursor wire shape/format/version/wiki/limit/item or page counts reconciliation | `validation_error` with subject `gnosis.export.page` and field naming the member | no staging commit/artifact; counts mismatch refused |
| Upstream item/record bytes or staged export bytes/pages or change-batch events/bytes exceed a canonical bound (`settings_record_bytes_max`, `gnosis_export_staged_bytes_max`, `gnosis_export_pages_max`, `gnosis_change_batch_events_max`, `gnosis_change_batch_bytes_max`) | `payload_too_large` | discard staging/partial batch before mutation; `gnosis_export_page_bytes_max` is `not_applicable` (`D-22`) — no per-page byte-bound refusal |
| Settings live keys exceed `settings_live_keys_max` or invalid structure/grammar/version | `validation_error` | structure only; values never interpreted |
| Settings 409 ownership conflict (different `schemaId` under live key) | `settings_ownership_conflict` with `field: 'settingKey'` | no overwrite; ownership transfer only via retire then declare |
| `/changes` cursor below retention floor or pruned publication event-log cursor (`D-30`) | `resync_required` | no cursor advance; caller rebuilds from export; event log bounded (`publication_event_log_rows_max = 10000`, `publication_event_log_bytes_max = 67108864`, configurable) with pruning/compaction |
| Unexpected internal fault | `internal_error` | redacted client result; structured host log with correlation id; no uncaught throw |
| IdentityPort refusal | propagated `IdentityRefusalName` unchanged | does not re-implement identity authority |

### 5.2 Retry and backoff

- Network-level retries are bounded per operation (deployment policy; no
  canonical retry-count key exists and none is invented). Retry decisions use
  the deterministic clock seam; no unbounded retry loop.
- A valid `retry: true` page is an explicit engine signal that its watermark
  retry was exhausted; the adapter returns unavailable/deferred rather than
  hot-looping. `retryAfterMs` is advisory and never logged with secrets.
- Watermark drift restarts are bounded by `restartBudget`; exhaustion maps to
  `upstream_unavailable` / additive `deferred`.
- Refusals are not retried internally; the caller decides whether to retry a
  refused operation with corrected input.

### 5.3 Drift discard and restart

On a watermark change between accepted pages, the adapter discards all staged
pages, clears cursor/watermark/visited-cursor state for that attempt and
re-requests ordinal 0. If the new attempt also drifts, the same rule applies up
to the restart budget. The emitted artifact contains only one watermark and no
page from a discarded attempt. A `retry:true` page or refusal leaves no emitted
artifact.

### 5.4 Retention floor

`pullChangeBatch` surfaces `resync_required` without mutating cursor state and
without emitting a partial batch marked as complete. The caller (or
`service-api`) treats this as "discard incremental state and rebuild from full
export". No silent gap, no append across the floor. The `GET /changes` SSE
request itself is side-effect-free: no `/changes` row created, no revision
bump, no cursor advance beyond returned events, including on aborted and
retention-floor/pruned-cursor paths. Accepted `D-30` bounds the publication
per-wiki event log (`publication_event_log_rows_max = 10000`,
`publication_event_log_bytes_max = 67108864`, configurable) with
pruning/compaction and explicit resync/rebuild when a pruned cursor is
requested; `gnosis-sync` surfaces the pruned-cursor refusal and does not own
event-log persistence/pruning.

### 5.5 Unavailable and additive deferral

- `posture: 'additive'` exists only on `pullExportSnapshot` for the backup path.
  On `upstream_unavailable` (including wire outage, fault injection,
  retry-exhausted page and restart-budget exhaustion) it returns
  `{ status: 'deferred', refusal: 'upstream_unavailable' }`, emits one
  structured deferral log (severity `warn`, `refusal:
  'upstream_unavailable'`), and mutates no persistent state (`D-15`, `EX-02`).
- `posture: 'direct'` returns the canonical `upstream_unavailable` refusal and
  an `error`-level structured log.
- Other operations are direct and return `upstream_unavailable` on outage.
- Wire-contract violations are not outages: they refuse
  `validation_error`/`cursor_invalid`/`payload_too_large` even on the additive
  path, because deferral must not mask tampering/malformed engine output or
  bound breaches (`AV-15`, `AV-10`).

## 6. Persistence and security boundaries

- **No authoritative persistence.** `gnosis-sync` stores no source-of-truth
  data. Snapshot artifacts are derived copies handed to `backup`/`catalog`;
  provenance is returned to the caller, who persists it within its own
  contract. Durable change-feed cursors live with the consuming component.
- **Ephemeral staging.** In-flight page sets and normalized items exist only
  for the duration of one `pullExportSnapshot` call, keyed by tenant id from
  `ResolvedAuthority`. Staging is cleaned on every exit path (success, refusal,
  deferral, crash recovery on process restart). Staging paths are never logged
  raw.
- **Tenant isolation.** All state, staging keys and logs derive from
  `tenantId`/`wikiId` in `ResolvedAuthority`; a mismatch with requested
  `wikiId` refuses `wiki_not_found` before any Gnosis request. No cross-tenant
  cache key or shared mutable session table.
- **Secrets and redaction.** Never log or return in an error: device/capability/
  session tokens, credentials, cookies, OIDC codes/assertions, second-factor
  proofs, escrow/key material, raw host paths or DSNs, raw HTTP request or
  response bodies, export item/document/fact content, settings record values,
  raw opaque cursors/bookmarks, upstream error bodies, or stack traces to
  clients. Logs use the canonical fields with redacted allowlisted `detail`.
- **Process seam.** HTTP client talks only to the configured Gnosis base
  endpoint; no library import, no engine database access, no filesystem access
  to engine storage. The AGPL boundary is preserved (`D-07`, `AV-15`).
- **Delete/retention interaction.** By accepted `D-17`, tenant deletion uses a
  configurable 30-day soft-delete window (`retention_window_days = 30`)
  followed by hard-delete and key/repository rotation across projections,
  indexes, caches, discovery advertisements, backup generations and keys.
  `gnosis-sync` keeps no durable sync state or cached cursors; ephemeral
  staging is cleaned on every exit and any derived artifact retention belongs to
  `backup`/`catalog`. Publication event-log bounds/pruning follow accepted
  `D-30`; `gnosis-sync` surfaces a pruned cursor as `resync_required`. Import is
  not designed (`D-16`, `EX-06`).

## 7. Bounds and limits

Only canonical keys from `strata/canonical/limits.json` are referenced; no
numeric limit is invented.

| Canonical key | Use in `gnosis-sync` |
| --- | --- |
| `gnosis_export_page_limit_min` (1 item) | Lower bound for requested/response `limit`; below → `validation_error` |
| `gnosis_export_page_limit_max` (100 items) | Upper bound for requested/response `limit` and `items.length`; above → `validation_error`; default requested limit is this canonical max |
| `gnosis_export_page_bytes_max` (`not_applicable`, `D-22`) | No per-document body cap; Gnosis pagination handles arbitrarily large documents. No per-page byte-bound promise or refusal; item count and total staged bytes/pages bounds apply |
| `settings_record_bytes_max` (8192 bytes) | Settings record serialized size bound; exceeded → `payload_too_large` before mutation |
| `settings_live_keys_max` (16 keys) | Maximum live keys validated on settings views/writes; exceeded → `validation_error` (structure/key-count bound) |
| `gnosis_export_staged_bytes_max` (268435456 bytes) | Total staged export bytes per snapshot attempt; breach discards staging and refuses `payload_too_large` (field `bytes`) |
| `gnosis_export_pages_max` (10000 pages) | Total export pages per snapshot attempt; endless advancing distinct cursors refused with `payload_too_large` (field `pages`) and staging discarded |
| `gnosis_change_batch_events_max` (1000 events) | Maximum events per change-feed batch; breach discards partial batch and refuses `payload_too_large` (field `events`), no cursor advance |
| `gnosis_change_batch_bytes_max` (16777216 bytes) | Maximum serialized SSE event bytes per change-feed batch; breach discards partial batch and refuses `payload_too_large` (field `bytes`), no cursor advance |
| `publication_event_log_rows_max` (10000 rows baseline/configurable, `D-30`) | Publication per-wiki event log is bounded/pruned by `publication`; a pruned cursor yields `resync_required`; `gnosis-sync` does not persist/prune the event log and enforces per-batch bounds above |
| `publication_event_log_bytes_max` (67108864 bytes baseline/configurable, `D-30`) | Paired per-wiki event-log byte cap with pruning/compaction and pruned-cursor `resync_required` semantics; owned by `publication` |
| `retention_window_days` (30 days fixed/configurable, `D-17`) | Tenant deletion soft-delete window before hard-delete and key/repository rotation; `gnosis-sync` has no durable sync state to retain and cleans ephemeral staging on every exit |
| `json_request_body_bytes_max` (65536 bytes baseline) | Baseline HTTP request bound applied by `service-api` at the external surface; `gnosis-sync` port inputs are typed and validated structurally |

No per-document body bound is assumed (`docs/gnosis-required-contract.md` §4).

## 8. Fault points and test seams

Canonical fault points used via the deterministic fault seam:

- `fault.gnosis.export` — inject failure/timeout/502/503/retry-page on export
  page requests. Expected: direct `upstream_unavailable`, additive `deferred`,
  no state mutation, no artifact, structured log.
- `fault.gnosis.changes` — inject failure/timeout/malformed SSE/retention-floor
  signalling on change-feed requests. Expected: `upstream_unavailable` or
  `resync_required`, no cursor advance, structured log.
- `fault.gnosis.import` — reserved for the future import path; P1
  `gnosis-sync` must never invoke it and tests assert no import request is
  issued (`D-16`, `EX-06`).

Test seams (design only; no code):

- `WireFixture`: scripted Gnosis HTTP/SSE fixture speaking the published wire
  contract — exact page bytes/objects, watermark sequences, cursor strings,
  retry pages, retention-floor answers, pruned-event-log cursor answers
  (`D-30`), malformed responses, settings records, endless distinct advancing
  cursors, oversized/unbounded SSE streams, large multi-page documents (no
  per-page byte cap, `D-22`), and counters for `/changes` rows created, revisions
  bumped and feed cursor advances proving export, settings and change-feed reads
  are side-effect-free (including aborted, retention-floor and pruned-cursor
  paths).
- `Clock`: deterministic clock/IDs for `capturedAt`, session/request ids and
  retry timing; no real sleeps in unit tests.
- `IdSource`: fixed opaque session/correlation ids where determinism matters.
- `LogSink`: capture structured log records for assertion of canonical fields,
  severity, refusal, field/subject, correlation/request id and redaction.
- `FaultSeam`: inject canonical fault points without linking an engine library.
- `IdentityStub`: deterministic `IdentityPort` fixture for authority
  resolution/authorization/refusals; unit tests may also run against the real
  identity interface fixture in integration.

## 9. Observability

Every operation emits structured logs with the canonical schema fields:
`level`, `subsystem: 'gnosis-sync'`, `event`, `operation`, `refusal` (present
for every refusal/deferral), `correlationId`, `requestId`, `subject`, `field`,
and redacted allowlisted `detail`.

Event classes:

- `export.snapshot.accepted` (info) — snapshot accepted; detail: wikiId,
  watermark, pageCount, itemCount, ignoredUnknownCount, formatVersion.
- `export.page.refused` (warn) — invalid page/item/cursor/limit; refusal,
  field/subject, stage, pageOrdinal; never raw payload/cursor.
- `export.watermark.restart` (warn) — drift discard/restart; detail:
  previousWatermark, newWatermark, restartCount, ordinal; no item content.
- `export.snapshot.deferred` (warn) — additive upstream unavailable; refusal
  `upstream_unavailable`, retryAfterMs when present.
- `export.snapshot.failed` (error) — direct upstream unavailable/internal error.
- `changes.batch.accepted` (info) — eventCount, nextCursorPresent (never raw
  cursor), hasMore.
- `changes.refused` (warn/error) — `resync_required`, `cursor_invalid`,
  `validation_error`, `payload_too_large`, `upstream_unavailable`.
- `settings.validated` (info) — liveKeyCount, bytes (bounded), bookmarkPresent;
  no values.
- `settings.refused` (warn) — `validation_error`, `payload_too_large`,
  `settings_ownership_conflict`, `upstream_unavailable`; ownership conflict
  logs field `settingKey` (no invented subject).
- `sync.internal_error` (error) — redacted; correlation id; no stack trace to
  clients.

Refusal logs are exactly one per refused/deferred operation; no double logging
at inner and outer boundary. Log fields are validated by the unit harness.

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
