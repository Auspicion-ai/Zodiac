# L2 — `gnosis-sync` integration test catalog

Scope: boundary-level cases for `GnosisExportPort` against the scripted Gnosis
fixture, the `IdentityPort` fixture and the canonical fault seam. Every invalid
or refusal case asserts the canonical refusal name, a structured host log,
redaction and no persistent state mutation / no uncaught throw. Canonical
refusal names, limits and vectors are referenced from `strata/canonical/`;
parity classes are from `strata/L1/e2e-test-plan.md` §5.

Legend: **Parity** is `P1-PARITY` or `P1-EXTERNAL` (external Gnosis seam such as
import). **AV** vectors are canonical global IDs; `control` marks
happy/control paths.

## Happy paths and controls

### SYN-IT-01 — Multi-page export snapshot with provenance and side-effect-free read

- **Setup:** fixture wiki `wiki-A` returns two pages with equal watermark `42`,
  `limit: 100`, cursors `"42:1"` then `null`, `complete` false then true,
  `counts: {documents: 2, facts: 1}`, item revisions `d1@r7`, `d2@r8`, `f1@r9`.
  `/changes` row counter starts at 0.
- **Steps:** authorize `wiki-A`; call `pullExportSnapshot({ctx, authority,
  wikiId:'wiki-A', limit:100, posture:'direct'})`; observe fixture requests;
  inspect returned `ExportSnapshot`; re-check `/changes` counter and fixture
  revision/cursor state.
- **Expected:** `ok: true`, `status: 'ready'`; provenance carries
  `wikiId:'wiki-A'`, `wikiName`, `watermark:'42'`, `format:
  'provident-graph/1'`, `formatVersion:1`, `perItemRevisions` matching
  `d1@r7/d2@r8/f1@r9`, counts `{documents:2,facts:1,ignoredUnknown:0}`; items in
  page/ordinal order; request 1 had no cursor, request 2 had cursor `"42:1"`;
  no `/changes` row, no revision bump, no cursor advance on the engine.
- **Log assertion:** no refusal log; optional `export.snapshot.accepted` info
  with `subsystem:'gnosis-sync'`, `operation:'pullExportSnapshot'`,
  `correlationId`/`requestId`, no item content, no raw cursor.
- **AV:** control (AV-11, AV-15 safe path). **Parity:** `P1-PARITY`.

### SYN-IT-02 — Single-page empty export snapshot

- **Setup:** one page `watermark:'0'`, `cursor:null`, `complete:true`,
  `counts:{documents:0,facts:0}`, `items:[]`.
- **Steps:** call `pullExportSnapshot` with `posture:'direct'`, no `limit`
  (default from canonical max).
- **Expected:** `status:'ready'`; snapshot with zero items, provenance
  watermark `'0'`, format/version, empty `perItemRevisions`,
  `ignoredUnknown:0`; no refusal; no `/changes` row.
- **Log assertion:** accepted info log only if emitted; no refusal log.
- **AV:** control. **Parity:** `P1-PARITY`.

### SYN-IT-03 — Unknown item kind tolerated and ignored

- **Setup:** one page with items `[{kind:'document', document:{... id:'d1',
  revision:'r1'}}, {kind:'ontology_instance', instance:{...}},
  {kind:'fact', fact:{... id:'f1', revision:'r2'}}]` and equal watermark.
- **Steps:** call `pullExportSnapshot`.
- **Expected:** `ok: true`, `status:'ready'`; `items` has the document and fact
  only; `provenance.counts.ignoredUnknown === 1`; unknown payload not inspected
  or refused; page accepted; watermark/provenance unchanged by the unknown kind.
- **Log assertion:** accepted info log; no refusal log.
- **AV:** control for unknown-kind tolerance (AV-10 boundary). **Parity:**
  `P1-PARITY`.

### SYN-IT-04 — Change-feed batch from cursor

- **Setup:** `/changes?since=<FeedCursor>` fixture emits ordered SSE events
  with cursors `c10`, `c11`, `c12` (wiki-A) and ends the stream.
- **Steps:** call `pullChangeBatch({ctx, authority, wikiId:'wiki-A',
  since:<FeedCursor from prior response>})`.
- **Expected:** `ok: true`; `events` in cursor order; `nextCursor` bound to
  wiki-A and equal to latest event cursor; `hasMore` reflects stream state; no
  silent gap; no cursor regression.
- **Log assertion:** `changes.batch.accepted` info with bounded counts and
  `nextCursorPresent:true`, never raw cursor value; no refusal log.
- **AV:** control (AV-11 safe path; accepted `D-19` real-time outbox/batched
  notifications do not alter gnosis-sync pull-based `/changes` cursor
  discipline). **Parity:** `P1-PARITY`.

### SYN-IT-05 — Read opaque per-wiki settings record

- **Setup:** fixture `GET /wikis/wiki-A/settings` returns a structure-valid
  opaque record: JSON object value, one live key `policy`, `schemaId:'emerald'`,
  integer `version:3`, `bookmark:'b-77'`, serialized bytes ≤ 8192; `/changes`
  row counter at 0.
- **Steps:** call `readWikiSettings` as owner/reader.
- **Expected:** `ok: true`; `WikiSettingsView` with `liveKeyCount:1`,
  `records[0].value` opaque and unmodified, `bookmark` typed
  `SettingsBookmark`; bookmark is not accepted later as `FeedCursor`; no
  `/changes` row and no feed cursor advance.
- **Log assertion:** bounded `settings.validated` info (`liveKeyCount`, bytes,
  `bookmarkPresent`), no record values; no refusal log.
- **AV:** control (AV-15). **Parity:** `P1-PARITY`.

### SYN-IT-06 — Same-schemaId atomic replace, retire, and ownership transfer

- **Setup:** settings fixture accepts `POST /wikis/wiki-A/settings` for live
  key `policy` with same `schemaId:'emerald'`; accepts retire route then a new
  `schemaId:'zodiac-other'` declare.
- **Steps:** call `replaceSettingRecord` with same schemaId and changed opaque
  value; call `retireSettingKey`; call `replaceSettingRecord` with a different
  schemaId after retirement; check `/changes` row counter.
- **Expected:** each call `ok:true`; same-schemaId edit atomically replaces
  record and returns a new `SettingsBookmark`; retire returns bookmark; ownership
  transfer succeeds only after retire+declare; no `/changes` row and no feed
  cursor advance from any call.
- **Log assertion:** `settings.validated` info per success; no refusal logs.
- **AV:** control (AV-15). **Parity:** `P1-PARITY`.

## Malformed and invalid inputs

### SYN-IT-07 — Malformed export operation input

- **Setup:** valid authority for `wiki-A`; `fault.gnosis.export` armed with a
  request counter.
- **Steps:** call `pullExportSnapshot` with each concrete malformed input:
  (a) missing `authority`; (b) missing `wikiId`; (c) extra key `unexpected:1`;
  (d) `wikiId: 42`; (e) `authority.wikiId` set to `wiki-B` while requesting
  `wiki-A`; (f) `posture:'eventual'`.
- **Expected:** each returns `ok:false`, `refusal:'validation_error'` except
  (e) which returns `wiki_not_found`; no Gnosis request issued; no artifact; no
  state mutation; no uncaught throw/unhandled rejection. (For (e), see
  SYN-IT-29 for log detail.)
- **Log assertion:** each `(a)-(d),(f)` emits exactly one
  `export.page.refused` **warn** with `subsystem:'gnosis-sync'`,
  `operation:'pullExportSnapshot'`, `refusal:'validation_error'`, `field` naming
  the offending input (e.g. `authority`, `wikiId`, `posture`), `correlationId`
  and `requestId` matching the operation context, redacted `detail`; no raw
  request body or stack trace.
- **AV:** AV-10. **Parity:** `P1-PARITY`.

### SYN-IT-08 — Invalid export limit values

- **Setup:** same fixture as SYN-IT-07 with request counter.
- **Steps:** call `pullExportSnapshot` with `limit` = `0`, `101`, `-1`, `1.5`,
  `'50'`, `null`, `NaN`.
- **Expected:** every call returns `ok:false`, `refusal:'validation_error'`,
  `field:'limit'`; `gnosis_export_page_limit_min` and
  `gnosis_export_page_limit_max` bounds are enforced from canonical limits;
  no Gnosis request; no staging/artifact; no mutation; no throw.
- **Log assertion:** one **warn** refusal log per call with
  `refusal:'validation_error'`, `field:'limit'`, `operation:'pullExportSnapshot'`,
  correlation/request ids, redacted detail (no raw payload).
- **AV:** AV-10. **Parity:** `P1-PARITY`.

### SYN-IT-09 — Valid limit boundary values

- **Setup:** fixture returns single-page complete export with `limit` echoed
  equal to requested limit for 1 and 100.
- **Steps:** call `pullExportSnapshot` with `limit:1`, then `limit:100`.
- **Expected:** both `ok:true`, `status:'ready'`; request query carries exactly
  the requested limit; page `limit` matches and `items.length <= limit`; no
  refusal.
- **Log assertion:** accepted info logs only; no refusal logs.
- **AV:** control (AV-10 boundary). **Parity:** `P1-PARITY`.

### SYN-IT-10 — Malformed export page cursor

- **Setup:** page 1 is valid with watermark `42`, `complete:false`; page 2
  fixture returns `cursor:'42:not-an-ordinal'` (or omits `cursor`, or cursor
  watermark `'41:2'` disagrees with page watermark `'42'`), `complete:false`.
- **Steps:** call `pullExportSnapshot`.
- **Expected:** `ok:false`, `refusal:'cursor_invalid'`, `field:'cursor'`; the
  adapter does **not** issue a follow-up request without cursor (no silent
  restart at ordinal 0); staging discarded; no artifact emitted; no persistent
  state mutation; no throw.
- **Log assertion:** one **warn** refusal log with canonical fields,
  `refusal:'cursor_invalid'`, `field:'cursor'`, correlation/request ids,
  redacted detail (no raw cursor string); no item content.
- **AV:** AV-11, AV-10. **Parity:** `P1-PARITY`.

### SYN-IT-11 — Gnosis `400 validation_error` on cursor request

- **Setup:** page 1 valid (`watermark:'42'`, cursor `'42:1'`); page 2 request
  returns HTTP 400 body `validation_error` for cursor; fixture records all
  requests.
- **Steps:** call `pullExportSnapshot`.
- **Expected:** `ok:false`, `refusal:'cursor_invalid'`, `field:'cursor'`
  (canonical malformed-cursor mapping; Gnosis §2.1 emits 400 validation_error);
  exactly two requests observed (ordinal 0 and continuation with cursor), no
  third request at ordinal 0; staging discarded; no artifact; no state mutation;
  no throw.
- **Log assertion:** one **warn** refusal log with `refusal:'cursor_invalid'`,
  `field:'cursor'`, `operation:'pullExportSnapshot'`, correlation/request ids,
  redacted detail; no upstream body logged.
- **AV:** AV-11, AV-15. **Parity:** `P1-PARITY`.

### SYN-IT-12 — Malformed export page envelope

- **Setup:** scripted single-page responses, one malformed per sub-case:
  `format:'provident-graph/2'`; `format_version:2`; `wiki_id:'wiki-B'`; `wiki`
  name mismatch; `watermark:'4a'`; `limit:0`; `limit:101`; `counts:{documents:-1,
  facts:0}`; `items:{...}` not an array; `complete:true,cursor:'42:1'`;
  `complete:false,cursor:null`; `items.length` = 2 with `limit:1`; non-object
  JSON response.
- **Steps:** call `pullExportSnapshot` for each.
- **Expected:** non-cursor envelope cases return `ok:false`,
  `refusal:'validation_error'`, `subject:'gnosis.export.page'` with field naming
  the offending member; cursor/complete consistency cases (`complete:true` with
  non-null cursor, `complete:false` with null cursor) return
  `refusal:'cursor_invalid'`, `field:'cursor'`; staging discarded, no artifact,
  no state mutation, no throw.
- **Log assertion:** each case emits one **warn** refusal log with canonical
  fields, the matching refusal (`validation_error` or `cursor_invalid`),
  subject/field, correlation/request ids, redacted detail (no upstream body).
- **AV:** AV-10, AV-15. **Parity:** `P1-PARITY`.

### SYN-IT-13 — Malformed export item shape

- **Setup:** page with one malformed item per sub-case: item missing `kind`;
  `kind:42`; `{kind:'document'}` missing `document`; `document` not object;
  `document` missing id/revision; `{kind:'fact', fact:null}`; fact missing
  revision.
- **Steps:** call `pullExportSnapshot` for each sub-case.
- **Expected:** each `ok:false`, `refusal:'validation_error'`,
  `subject:'gnosis.export.page'`, field path naming item/member; unknown kinds
  are excluded from this case (validated in SYN-IT-03); no artifact; no
  mutation; no throw.
- **Log assertion:** one **warn** refusal log per sub-case with
  `refusal:'validation_error'`, field/subject path, correlation/request ids,
  redacted detail; no item payload logged.
- **AV:** AV-10, AV-15. **Parity:** `P1-PARITY`.

### SYN-IT-14 — Watermark drift discards earlier pages and restarts at ordinal 0

- **Setup:** attempt 1: page ordinal 0 watermark `'42'` with item `d1`, next
  cursor `'42:1'`; page ordinal 1 returns watermark `'43'` with item `d2` and
  cursor `'43:2'`. Restart: ordinal 0 returns watermark `'43'` with items `d3`,
  `complete:true`, `cursor:null`.
- **Steps:** call `pullExportSnapshot`.
- **Expected:** `ok:true`, `status:'ready'`; provenance watermark `'43'`;
  items are only the restart attempt's items (no `d1`/`d2` from discarded
  attempt); fixture observed a request with no cursor after drift; no splice;
  no state mutation outside call-local staging.
- **Log assertion:** one `export.watermark.restart` **warn** log with
  `operation:'pullExportSnapshot'`, old/new watermark, restart count, ordinal,
  correlation/request ids; no item content.
- **AV:** AV-11. **Parity:** `P1-PARITY`.

### SYN-IT-15 — Repeated watermark drift exhausts restart budget

- **Setup:** fixture alternates watermarks `'50'` → `'51'` → `'52'` on every
  page set so each attempt drifts before completion; restart budget fixed by
  test seam to 2.
- **Steps:** call `pullExportSnapshot` with `posture:'direct'`, then repeat with
  `posture:'additive'` and `fault.gnosis.export` not failing.
- **Expected:** bounded number of attempts (≤ restart budget + initial); direct
  returns `ok:false`, `refusal:'upstream_unavailable'`; additive returns
  `ok:true`, `status:'deferred'`, `refusal:'upstream_unavailable'`; no artifact,
  no persistent mutation; no unbounded loop; no throw.
- **Log assertion:** final `export.snapshot.failed` **error** (direct) or
  `export.snapshot.deferred` **warn** (additive) with
  `refusal:'upstream_unavailable'`, correlation/request ids, redacted detail;
  restart logs count bounded.
- **AV:** AV-10, AV-11. **Parity:** `P1-PARITY`.

### SYN-IT-16 — Retry-exhausted page vs malformed retry page

- **Setup:** (a) page 1 valid watermark `'42'`, cursor `'42:1'`; page 2 returns
  `200 {retry:true, items:[], complete:false, cursor:'42:1'}`. (b) same but
  malformed retry page `{retry:true, items:[{kind:'document',...}],
  complete:true, cursor:null}`.
- **Steps:** call `pullExportSnapshot` direct and additive for (a); direct for
  (b).
- **Expected:** (a) direct `ok:false`, `refusal:'upstream_unavailable'`;
  additive `ok:true`, `status:'deferred'`, `refusal:'upstream_unavailable'`; no
  artifact; no state mutation; (b) `ok:false`, `refusal:'validation_error'`,
  `subject:'gnosis.export.page'`; no artifact; no mutation; no throw.
- **Log assertion:** (a) `export.snapshot.failed` error / `deferred` warn with
  `refusal:'upstream_unavailable'`; (b) `export.page.refused` **warn** with
  `refusal:'validation_error'`, subject/field, correlation/request ids, redacted
  detail.
- **AV:** AV-10, AV-15. **Parity:** `P1-PARITY`.

### SYN-IT-17 — Concurrent export pulls do not cross-splice

- **Setup:** fixture serves two concurrent scripted snapshots: session A wiki-A
  watermark `'60'` pages 1–2, session B wiki-A watermark `'61'` pages 1–2,
  interleaved in time (B completes first); a third session C for wiki-B with
  watermark `'60'`.
- **Steps:** start `pullExportSnapshot` for A, B, C concurrently; interleave
  fixture responses; collect results.
- **Expected:** each `ok:true`; each snapshot's provenance watermark matches its
  own page set; items are not mixed across sessions; wiki-B result only under
  wiki-B authority; no shared cursor/watermark/staging leakage; no mutation; no
  throw.
- **Log assertion:** accepted info logs per session with matching
  `correlationId`/`requestId`; any refusal log scoped to its own session; no
  cross-session data.
- **AV:** AV-11, AV-10. **Parity:** `P1-PARITY`.

## Boundary, failure and race behaviour

### SYN-IT-18 — Direct upstream unavailable on export

- **Setup:** inject canonical `fault.gnosis.export` failure modes: connection
  refused, timeout, HTTP 502 `engine_error`, HTTP 503
  `persistence_unavailable`.
- **Steps:** call `pullExportSnapshot` with `posture:'direct'` for each mode.
- **Expected:** each `ok:false`, `refusal:'upstream_unavailable'`; no artifact;
  no persistent state mutation; no uncaught throw/unhandled rejection.
- **Log assertion:** exactly one `export.snapshot.failed` **error** per call
  with `subsystem:'gnosis-sync'`, `operation:'pullExportSnapshot'`,
  `refusal:'upstream_unavailable'`, correlation/request ids, redacted detail
  (no host path/DSN/upstream body); no stack trace.
- **AV:** AV-10, AV-15. **Parity:** `P1-PARITY`.

### SYN-IT-19 — Additive backup path defers on unavailability

- **Setup:** same `fault.gnosis.export` modes as SYN-IT-18; backup-shaped call
  with `posture:'additive'`; local core/other fixtures unaffected.
- **Steps:** call `pullExportSnapshot` with `posture:'additive'`; assert caller
  receives deferral (not error), no throw; verify local non-sync operations
  still work.
- **Expected:** `ok:true`, `status:'deferred'`, `refusal:'upstream_unavailable'`
  (accepted exception `EX-02`, `D-15`); no artifact; no persistent state
  mutation; backup scheduling records deferral; no error outcome.
- **Log assertion:** one `export.snapshot.deferred` **warn** log with
  `refusal:'upstream_unavailable'`, correlation/request ids, redacted detail;
  no secret/host path.
- **AV:** AV-10 control for additive path. **Parity:** `P1-PARITY`.

### SYN-IT-20 — Large documents use pagination; no per-page byte bound (`D-22`)

- **Setup:** fixture returns a wiki whose single document is arbitrarily large
  in bytes, delivered across multiple valid pages each within the canonical
  `gnosis_export_page_limit_min..gnosis_export_page_limit_max` (1..=100) item
  limit, with agreeing watermark, exact ordinal progression and matching
  `counts`; total staged bytes remain within
  `gnosis_export_staged_bytes_max` (268435456) and total pages within
  `gnosis_export_pages_max` (10000). `gnosis_export_page_bytes_max` is
  `not_applicable` by accepted `D-22`.
- **Steps:** call `pullExportSnapshot`; observe that no per-page byte-bound
  check/refusal occurs; verify snapshot provenance and counts; separately
  verify total staging/page bound breach still refuses `payload_too_large`
  (SYN-IT-34).
- **Expected:** `ok:true`, `status:'ready'`; snapshot accepted with provenance
  and all document pages/items; no per-page byte-bound promise or refusal; no
  false `payload_too_large` on a large single-page document within item/page and
  total staging bounds; no state mutation; no throw.
- **Log assertion:** accepted info only (`export.snapshot.accepted`); no refusal
  log.
- **AV:** AV-10 control (no per-page byte cap; total staging/page bounds remain
  enforced). **Parity:** `P1-PARITY`.

### SYN-IT-21 — Retention floor and pruned event-log cursor yield `resync_required`

- **Setup:** fixture `/changes?since=<old>` returns (a) retention-floor signal
  (below floor) and (b) pruned publication event-log cursor answer under
  accepted `D-30` (`publication_event_log_rows_max = 10000`,
  `publication_event_log_bytes_max = 67108864`, configurable, with
  pruning/compaction). Full export fixture for wiki-A returns complete snapshot
  watermark `'70'`.
- **Steps:** call `pullChangeBatch` with old/pruned cursor for each mode; observe
  caller discards incremental state; call `pullExportSnapshot`; verify no
  duplicate append.
- **Expected:** each `pullChangeBatch` returns `ok:false`,
  `refusal:'resync_required'`; no silent gap, no cursor advance, no partial
  batch; `pullExportSnapshot` succeeds with watermark `'70'`; no duplicate items
  if caller rebuilds; pruned-cursor semantics are explicit (resync/rebuild, not
  silent gap).
- **Log assertion:** one **warn** `changes.refused` log with
  `refusal:'resync_required'`, `operation:'pullChangeBatch'`, correlation/request
  ids, redacted detail (no raw cursor).
- **AV:** AV-11. **Parity:** `P1-PARITY`.

### SYN-IT-22 — Malformed change-feed payload / non-monotonic cursor

- **Setup:** `/changes` fixture emits (a) event missing cursor; (b) event
  missing kind; (c) event cursor decreases from `c11` to `c10`; (d) repeated
  identical cursor in one batch.
- **Steps:** call `pullChangeBatch` for each sub-case from a valid `FeedCursor`.
- **Expected:** each returns `ok:false`, `refusal:'validation_error'`; no
  cursor advance; no events emitted as accepted; no state mutation; no throw.
- **Log assertion:** one **warn** `changes.refused` log per sub-case with
  `refusal:'validation_error'`, field/subject naming event/cursor,
  correlation/request ids, redacted detail.
- **AV:** AV-10, AV-11. **Parity:** `P1-PARITY`.

### SYN-IT-23 — Malformed/foreign cursor or bookmark used as feed cursor

- **Setup:** valid authority for wiki-A; fixture change-feed request counter.
- **Steps:** call `pullChangeBatch` with `since` values: (a) `'not-a-cursor'`;
  (b) a cursor bound to wiki-B; (c) a `SettingsBookmark` string from SYN-IT-05;
  (d) an object instead of string.
- **Expected:** each `ok:false`, `refusal:'cursor_invalid'`; no Gnosis request;
  no silent restart at initial cursor; no cursor advance/state mutation; no
  throw.
- **Log assertion:** one **warn** `changes.refused` log per call with
  `refusal:'cursor_invalid'`, `field:'since'`, `operation:'pullChangeBatch'`,
  correlation/request ids, redacted detail (never log the raw token/bookmark).
- **AV:** AV-11, AV-01 (redaction). **Parity:** `P1-PARITY`.

### SYN-IT-24 — Change-feed upstream unavailable

- **Setup:** inject `fault.gnosis.changes` connection failure/timeout, and a
  fixture SSE stream that aborts mid-batch after event `c10`.
- **Steps:** call `pullChangeBatch` for each mode.
- **Expected:** `ok:false`, `refusal:'upstream_unavailable'`; no partial batch
  accepted; no cursor advance; no state mutation; no throw.
- **Log assertion:** one **error** `changes.refused` log with
  `refusal:'upstream_unavailable'`, correlation/request ids, redacted detail
  (no upstream body/host path).
- **AV:** AV-10, AV-15. **Parity:** `P1-PARITY`.

### SYN-IT-25 — Malformed settings record structure

- **Setup:** settings fixture returns/accepts one malformed record per
  sub-case: non-JSON text; JSON array instead of object; missing `schemaId`;
  empty `schemaId`; bad key grammar; non-integer `version:'3'`/`3.5`; extra
  unknown top-level key on settings operation input.
- **Steps:** call `readWikiSettings` / `replaceSettingRecord` for each
  sub-case.
- **Expected:** each `ok:false`, `refusal:'validation_error'` with
  field/subject naming the structure member; setting values are never
  interpreted; no upstream mutation on replace refusal; no state mutation; no
  throw.
- **Log assertion:** one **warn** `settings.refused` log per sub-case with
  `refusal:'validation_error'`, field/subject, operation, correlation/request
  ids, redacted detail (no record values).
- **AV:** AV-10. **Parity:** `P1-PARITY`.

### SYN-IT-26 — Oversized settings record and live-key count bound

- **Setup:** (a) settings record serialized body 8193 bytes (> 
  `settings_record_bytes_max`); (b) GET response with 17 live keys (> 
  `settings_live_keys_max`); (c) replace input with 17 keys.
- **Steps:** call `replaceSettingRecord`/`readWikiSettings` for each.
- **Expected:** (a) `ok:false`, `refusal:'payload_too_large'`, refused before
  mutation; (b) and (c) `ok:false`, `refusal:'validation_error'` (key-count
  out-of-bounds; structure bound), no mutation; no state mutation; no throw.
- **Log assertion:** one **warn** `settings.refused` per call with
  `refusal:'payload_too_large'` or `'validation_error'`, subject/field, bytes or
  liveKeyCount in redacted detail (no values), correlation/request ids.
- **AV:** AV-10. **Parity:** `P1-PARITY`.

### SYN-IT-27 — Settings 409 ownership conflict

- **Setup:** settings fixture has live key `policy` owned by
  `schemaId:'emerald'`; a `replaceSettingRecord` with `schemaId:'other'` is
  sent.
- **Steps:** call `replaceSettingRecord` with different schemaId on live key;
  verify fixture record unchanged; then retire key and declare new schemaId.
- **Expected:** conflict call returns `ok:false`,
  `refusal:'settings_ownership_conflict'`, `field:'settingKey'`; record is not
  overwritten; no state mutation; retire+declare succeeds and returns a
  `SettingsBookmark`; no `/changes` row.
- **Log assertion:** one **warn** `settings.refused` log with
  `refusal:'settings_ownership_conflict'`, `field:'settingKey'`, correlation/
  request ids, redacted detail (no record values).
- **AV:** AV-15, AV-10. **Parity:** `P1-PARITY`.

### SYN-IT-28 — Settings bookmark vs feed cursor separation

- **Setup:** valid settings record with bookmark `b-77`; valid feed cursor
  `c10`; fixture counters.
- **Steps:** (a) call `replaceSettingRecord`/`retireSettingKey` with malformed
  bookmark handling request (e.g. caller tries to submit a feed cursor where a
  bookmark-bound continuation is required); (b) pass `b-77` as `since` to
  `pullChangeBatch`; (c) pass feed cursor as a settings bookmark where rejected.
- **Expected:** (a) `ok:false`, `refusal:'validation_error'`; (b) `ok:false`,
  `refusal:'cursor_invalid'`; (c) `ok:false`, `refusal:'validation_error'`;
  no upstream call on malformed token, no mutation, no throw, and no `/changes`
  row.
- **Log assertion:** one structured **warn** refusal log per call with the
  matching canonical refusal, field (`since`/`bookmark`), operation,
  correlation/request ids, redacted detail (no raw token/bookmark).
- **AV:** AV-11, AV-01. **Parity:** `P1-PARITY`.

### SYN-IT-29 — Authority/tenant mismatch and identity refusal propagation

- **Setup:** `IdentityPort` fixture has active wiki-A authority, revoked
  capability/expired authority for wiki-B; export request counter at 0.
- **Steps:** (a) call `pullExportSnapshot` with authority for wiki-B and
  `wikiId:'wiki-A'`; (b) call with authority whose `wikiId` matches but
  `IdentityPort.authorizeAction` returns `wiki_not_found`; (c) return
  `unauthenticated`/`forbidden`/`capability_revoked` from the identity stub; (d)
  valid authority after ACL revocation takes effect on next call.
- **Expected:** (a) `ok:false`, `refusal:'wiki_not_found'` before any Gnosis
  request; (b)-(c) identity refusal propagated unchanged; no Gnosis request; no
  artifact; no state mutation; no throw; (d) refused after revocation, no
  mutation.
- **Log assertion:** one structured refusal log per call with canonical
  refusal, operation, correlation/request ids, subject/field (`wikiId` or
  authority), redacted detail; no token/capability material.
- **AV:** AV-10 (malformed authority context); cross-component AV-01 redaction.
  **Parity:** `P1-PARITY`.

### SYN-IT-30 — Export/change-feed/settings reads are side-effect free

- **Setup:** fixture tracks `/changes` rows created, revision counter and feed
  cursor; run export multi-page happy path, drift-restart path, malformed
  refusal path, additive deferral path, settings read/replace/retire, and
  `pullChangeBatch` GET `/changes` SSE happy path, aborted SSE path,
  retention-floor path and pruned-event-log cursor path (`D-30`).
- **Steps:** record engine counters before each operation; call operation;
  compare counters after, including partial/aborted streams, floor and
  pruned-cursor refusals.
- **Expected:** export reads, settings reads/writes and `GET /changes` SSE
  reads never create a `/changes` row, never bump a revision, and advance no
  cursor beyond the returned event cursors; settings writes never advance the
  feed cursor; aborted SSE, retention-floor and pruned-cursor paths leave
  counters and prior cursor unchanged; refusal/deferral paths also leave counters
  unchanged; no throw.
- **Log assertion:** no refusal logs for happy paths; for invalid/deferred/
  aborted/floor steps matching canonical logs as in their dedicated cases; no
  mutation.
- **AV:** AV-15 control (side-effect-free read guarantee). **Parity:**
  `P1-PARITY`.

### SYN-IT-31 — Import boundary not assumed or invoked

- **Setup:** canonical fault seam has `fault.gnosis.import` armed; fixture has
  no import route.
- **Steps:** run `pullExportSnapshot` happy, refused, and additive-deferred
  paths; inspect fixture calls for any import request; verify `fault.gnosis.import`
  was not triggered.
- **Expected:** no import call or fallback to import on any path; export
  behavior matches its contract; `D-16` accepted boundary and `EX-06` respected;
  no artifact is labelled restorable per-wiki; no throw.
- **Log assertion:** no import attempt log; refusals/deferrals log only their
  own canonical refusal and redacted detail.
- **AV:** AV-15 control (process seam). **Parity:** `P1-PARITY`.

### SYN-IT-32 — Structured log schema and redaction audit across refusals

- **Setup:** run representative refusal/deferral cases (SYN-IT-07, 08, 10, 11,
  12, 13, 18, 19, 21, 22, 23, 24, 25, 26, 27, 34, 35, 36); capture `LogSink`; include
  sentinel strings in inputs/fixture bodies (e.g. `secret-token-XYZ`, raw
  cursor `raw-cursor-XYZ`, record value `opaque-value-XYZ`, raw host path
  `/host/secret/path`).
- **Steps:** inspect every captured log record and every returned refusal.
- **Expected:** every refusal has exactly one log with `level`,
  `subsystem:'gnosis-sync'`, `event`, `operation`, `refusal`, `correlationId`,
  `requestId`, `subject`/`field` where applicable, and redacted `detail`;
  none of the sentinel strings appear in logs or returned results; no stack
  trace to client; no uncaught throw/unhandled rejection; state counters
  unchanged.
- **Log assertion:** this case is the redaction assertion for the sentinel
  values across the matrix; expected severities/refusals match the dedicated
  cases.
- **AV:** AV-01 (cross-component control), AV-10. **Parity:** `P1-PARITY`.

### SYN-IT-33 — Accepted ruling boundaries (D-17, D-19, D-22, D-30)

- **Setup:** normal gnosis-sync fixture; accepted ruling limits active:
  `retention_window_days = 30` (`D-17`), real-time publication outbox stream
  with batched notifications (`change_event_max_delay_seconds = 0`,
  `notification_batch_delay_seconds = 300`; `D-19`),
  `gnosis_export_page_bytes_max = not_applicable` (`D-22`), and publication
  event-log caps `publication_event_log_rows_max = 10000`,
  `publication_event_log_bytes_max = 67108864` baseline/configurable (`D-30`).
- **Steps:** (a) verify `pullChangeBatch` keeps pull-based `/changes` cursor
  discipline and passes through feed events without adding batching/delay or
  notifications; (b) verify `pullExportSnapshot` keeps no durable
  snapshot/staging state after return, ephemeral staging is cleaned, and any
  derived artifact retention follows the 30-day `D-17` soft-delete window then
  hard-delete/rotation (owned by downstream components); (c) verify a pruned
  publication event-log cursor (`D-30`) yields `resync_required` with no silent
  gap while publication event-log persistence/pruning is owned by `publication`;
  (d) verify large documents are paginated with no per-page byte bound or
  refusal (`D-22`).
- **Expected:** `gnosis-sync` adds no cadence/notification policy; retention is
  aligned to the accepted 30-day window with no durable state retained by
  gnosis-sync; event-log caps/pruned-cursor semantics are explicit and produce
  `resync_required`; pagination handles large documents with no false per-page
  byte bound; change feed and export contract behavior unchanged; no artifact or
  event-log persistence claimed by gnosis-sync.
- **Log assertion:** only normal accepted/refusal logs from the exercised
  operations; a pruned-cursor refusal logs `refusal:'resync_required'`; no
  cadence/notification or event-log-persistence claims logged.
- **AV:** control. **Parity:** `P1-PARITY`.

### SYN-IT-34 — Export staged work bounds and endless advancing cursors

- **Setup:** fixture returns pages with valid same watermark and distinct
  advancing cursors `"42:1"`, `"42:2"`, ...; (a) staged serialized bytes exceed
  `gnosis_export_staged_bytes_max` (268435456); (b) pages exceed
  `gnosis_export_pages_max` (10000) via endless advancing distinct cursors.
- **Steps:** call `pullExportSnapshot` for each mode; count fixture page
  requests; inspect staging cleanup and artifact emission.
- **Expected:** each `ok:false`, `refusal:'payload_too_large'` (field `bytes`
  for (a), `pages` for (b)); requests stop at the canonical bound (no unbounded
  loop/queue); staging discarded; no artifact; no persistent mutation; no throw.
- **Log assertion:** one **warn** `export.page.refused` log per call with
  `refusal:'payload_too_large'`, `field:'bytes'` or `'pages'`, operation,
  correlation/request ids, redacted detail (no item content/raw cursor).
- **AV:** AV-10, AV-11. **Parity:** `P1-PARITY`.

### SYN-IT-35 — Change-feed batch event/byte bounds

- **Setup:** `/changes` SSE fixture streams (a) 1001 events (> 
  `gnosis_change_batch_events_max` 1000) with monotonic distinct cursors; (b)
  events whose serialized bytes exceed `gnosis_change_batch_bytes_max`
  (16777216); (c) an unbounded/never-ending SSE stream.
- **Steps:** call `pullChangeBatch` for each; inspect engine counters and
  returned outcome.
- **Expected:** each stops consumption at the canonical bound and returns
  `ok:false`, `refusal:'payload_too_large'` (field `events` for (a), `bytes` for
  (b)/(c)); partial batch discarded, no cursor advance, no partial events
  accepted, no unbounded queue/loop, no state mutation, no throw.
- **Log assertion:** one **warn** `changes.refused` log per call with
  `refusal:'payload_too_large'`, `field:'events'` or `'bytes'`, operation,
  correlation/request ids, redacted detail (no raw cursor/event body).
- **AV:** AV-10, AV-11. **Parity:** `P1-PARITY`.

### SYN-IT-36 — Exact export cursor ordinal progression and page counts reconciliation

- **Setup:** scripted export responses per sub-case: (a) page 0 returns
  `complete:false` cursor `"42:2"` (skipped ordinal, expected `"42:1"`); (b) page
  1 requested with `"42:1"` returns cursor `"42:3"` (ordinal mismatch); (c)
  page 0 returns cursor `"42:0"` (repeated ordinal); (d) page 0 returns
  `complete:false` cursor `"42:1"` then page 1 returns same cursor `"42:1"`;
  (e) page has one document item but `counts:{documents:2,facts:0}` (spoofed
  counts); (f) page has `counts:{documents:0,facts:1}` with no fact item.
- **Steps:** call `pullExportSnapshot` for each.
- **Expected:** (a)–(d) return `ok:false`, `refusal:'cursor_invalid'`,
  `field:'cursor'`, staging discarded, no ordinal-0 fallback request, no
  artifact; (e)–(f) return `ok:false`, `refusal:'validation_error'`,
  `subject:'gnosis.export.page'`, `field:'counts'`, staging discarded, no
  artifact; no persistent mutation; no throw.
- **Log assertion:** one **warn** refusal log per sub-case with matching
  canonical refusal (`cursor_invalid`/`validation_error`), field (`cursor`/
  `counts`), subject `gnosis.export.page` where applicable, operation,
  correlation/request ids, redacted detail (no raw cursor/item content).
- **AV:** AV-11, AV-10, AV-15. **Parity:** `P1-PARITY`.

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
