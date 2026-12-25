# L3 — `gnosis-sync` unit tests

**Component:** `gnosis-sync` (prefix `SYN`, wave 1)
This is the design-phase unit-test catalog. No production code or test code is
authored here. Case IDs are `SYN-UT-nn`; integration anchors are `SYN-IT-nn`
from `../integration-cases.md`.

## 1. Harness, fixtures and deterministic seams

- **`WireFixture`** — scripted mock of the published Gnosis wire contract:
  - export pages as exact JSON objects/bytes with `format:'provident-graph/1'`,
    `format_version:1`, `wiki_id`, `wiki`, decimal `watermark`, `limit`,
    `cursor` (`"<watermark>:<ordinal>"` or `null`), `complete`, `counts`,
    optional `ontology`, `items`; scriptable watermark sequences, cursor
    sequences, `retry:true` pages, HTTP 400/401/404/409/502/503, malformed
    JSON/SSE and timeouts; records every request (method, route, query, cursor
    presence, count);
  - `/changes` SSE stream events with opaque cursors; retention-floor script;
    pruned publication event-log cursor script (`D-30`); endless/unbounded SSE
    streams for event/byte bound tests;
  - settings GET/POST/retire responses with structure-valid records and
    `settings_ownership_conflict` 409 script;
  - engine side-effect counters: `/changes` rows created, revisions bumped,
    cursor advances — export, settings and `GET /changes` SSE reads (happy,
    aborted and retention-floor paths) must leave them at zero change;
  - scripted ordinal/counts mutation hooks (skipped/repeated ordinal, spoofed
    `counts`) and staged-bytes/page counters for canonical bound tests.
- **`IdentityFixture`** — deterministic `IdentityPort` stub implementing
  `authorizeAction` for `wiki.read`/`wiki.write` with configurable allowed,
  `wiki_not_found`, `unauthenticated`, `forbidden`, `capability_revoked`,
  `rate_limited`, `internal_error` outcomes; records calls; supports ACL/grant
  revocation toggles.
- **`FaultSeam` fixture** — deterministic injection for canonical fault points
  `fault.gnosis.export`, `fault.gnosis.changes`, `fault.gnosis.import`;
  asserts the import point is never triggered in P1.
- **`Clock`** — fixed deterministic clock returning e.g.
  `2026-12-22T00:00:00.000Z`; no real sleeps; timeout modeled by fixture result.
- **`IdSource`** — fixed sequence `syn-0001`, `exp-0001`, `chg-0001`, `set-0001`
  for deterministic session/correlation/request ids; tests set
  `ctx.requestId`, `ctx.correlationId` explicitly.
- **`LogSink`** — captures every `SyncLogEntry`; tests assert exact schema
  fields and sentinel-redaction; `uncaught`/rejection trap fails test on any
  thrown exception or unhandled rejection.
- **`SettingsFixtures`** — byte-accurate settings record builders at 8192 bytes
  (`settings_record_bytes_max`), 8193 bytes, 16 live keys
  (`settings_live_keys_max`), 17 live keys; values are opaque sentinel objects.
- **`TokenFixtures`** — malformed/foreign/type-confused `FeedCursor`,
  `ExportCursor`, `SettingsBookmark` values; sentinel raw token strings are
  planted to verify they never appear in logs/results.
- **`BoundFixtures`** — byte/page/event builders exactly at and one over the
  canonical bounds: `gnosis_export_staged_bytes_max` (268435456 bytes),
  `gnosis_export_pages_max` (10000 pages), `gnosis_change_batch_events_max`
  (1000 events), `gnosis_change_batch_bytes_max` (16777216 bytes); endless
  distinct advancing cursor generator; large multi-page document builder with no
  per-page byte boundary (`gnosis_export_page_bytes_max` is `not_applicable`,
  `D-22`); pruned-publication-event-log cursor fixtures under
  `publication_event_log_rows_max` (10000, configurable) and
  `publication_event_log_bytes_max` (67108864, configurable); no random data.
- **Fixed ids/bytes:** all cursors, bookmarks, watermarks, wiki ids (`wiki-A`,
  `wiki-B`, `wiki-C`) and byte lengths are fixed in each test; no random data.

## 2. Common assertion rule for every malformed/invalid case

Every row whose expected outcome is a refusal, deferral or internal error
asserts **all** of:

1. exactly one structured log emitted for the boundary operation with
   `subsystem:'gnosis-sync'`, exact `operation`, `event`, expected `level`,
   canonical `refusal`, required `subject`/`field`, and `correlationId` and
   `requestId` equal to the `OperationContext`;
2. redacted allowlisted `detail` only — no raw cursor/bookmark/token, no item
   or settings value, no upstream body, no host path/DSN, no stack trace;
3. no persistent state mutation (no artifact emitted, staging/partial batch
   discarded, no cursor/bookmark advance, no settings record change, no
   `/changes` row);
4. no uncaught throw and no unhandled rejection.

The per-row **Log assertion** column below states the case-specific
`level` / `event` / `refusal` / `subject`/`field`; the four rules above apply
to every refusal/deferral row.

## 3. Happy-path cases

| ID | Operation / target | Scenario | Expected outcome | Log assertion | AV | IT anchor |
| --- | --- | --- | --- | --- | --- | --- |
| SYN-UT-01 | `pullExportSnapshot` | single page, watermark `'42'`, `cursor:null`, `complete:true`, one document `d1@r7`, one fact `f1@r8` | `ok:true`, `status:'ready'`; provenance wiki/name/watermark/format/version/per-item revisions/counts; item order preserved | optional `info` `export.snapshot.accepted`; no refusal log | control | SYN-IT-01 |
| SYN-UT-02 | `pullExportSnapshot` | two pages same watermark `'42'`, cursors `'42:1'` then `null`, `complete` false then true; items on both pages | `ok:true`; items concatenated in ordinal order; one provenance watermark `'42'`; second request carries cursor `'42:1'` | accepted info; no refusal | control | SYN-IT-01 |
| SYN-UT-03 | `pullExportSnapshot` | one page watermark `'0'`, `cursor:null`, `complete:true`, `items:[]`, `counts:{documents:0,facts:0}` | `ok:true`; empty snapshot with valid provenance and empty revision list | accepted info; no refusal | control | SYN-IT-02 |
| SYN-UT-04 | `pullExportSnapshot` | page with `document`, `fact`, and two unknown kinds (`ontology_instance`, `future_kind`) | `ok:true`; known items only; `ignoredUnknown:2`; unknown payloads never inspected for policy/refused | accepted info; no refusal | control | SYN-IT-03 |
| SYN-UT-05 | `pullExportSnapshot` | `limit:1` and `limit:100` each with valid single page; omitted `limit` uses canonical max | `ok:true` for all; request query matches requested/canonical default limit; boundary values accepted | accepted info; no refusal | control | SYN-IT-09 |
| SYN-UT-06 | `pullExportSnapshot` | additive posture, all pages valid | `ok:true`, `status:'ready'` (no deferral on success); snapshot provenance identical to direct posture | accepted info; no refusal | control | SYN-IT-01 |
| SYN-UT-07 | `pullExportSnapshot` | page with optional `ontology` summary; watermark and items unchanged between two responses with different ontology summary | `ok:true`; `ontology` copied as summary only; provenance equality/watermark unaffected by ontology change | accepted info; no refusal | control | SYN-IT-01 |
| SYN-UT-08 | `pullExportSnapshot` | two exports of unchanged fixture with fixed clock/ids | `ok:true`; identical provenance/items for unchanged wiki within process lifetime (deterministic `capturedAt` from clock seam) | accepted info; no refusal | control | SYN-IT-01 |
| SYN-UT-09 | `pullChangeBatch` | valid `since` FeedCursor; SSE emits ordered events cursors `c10,c11,c12` | `ok:true`; events ordered; `nextCursor` bound to wiki and equals latest cursor; `hasMore` per stream end | `info` `changes.batch.accepted` with counts/`nextCursorPresent` only | control | SYN-IT-04 |
| SYN-UT-10 | `pullChangeBatch` | omitted `since` (initial feed request) with valid stream | `ok:true`; request issued without `since`; returned cursor bound and monotonic | accepted info; no refusal | control | SYN-IT-04 |
| SYN-UT-11 | `readWikiSettings` | structure-valid view one live key, opaque value, `schemaId`, integer version, bookmark `b-77` | `ok:true`; `liveKeyCount:1`; value untouched/opaque; bookmark typed `SettingsBookmark`; no `/changes` row | `info` `settings.validated` (liveKeyCount/bytes/bookmarkPresent) | control | SYN-IT-05 |
| SYN-UT-12 | `replaceSettingRecord` | same `schemaId` on live key; opaque value changed | `ok:true`; single POST; atomic replace response; new `SettingsBookmark`; no `/changes` row | accepted info; no refusal | control | SYN-IT-06 |
| SYN-UT-13 | `retireSettingKey` | retire existing key; then declare new schemaId | `ok:true`; retire returns bookmark; declaration succeeds only after retire; no `/changes` row | accepted info; no refusal | control | SYN-IT-06 |
| SYN-UT-14 | `AuthorityGate` via all port ops | valid authority for wiki-A | `IdentityPort.authorizeAction` called with `wiki.read` for export/change/settings read and `wiki.write` for replace/retire; wiki-id bound; no identity re-implementation | accepted info; no refusal | control | SYN-IT-29 |

## 4. Malformed / invalid input cases

| ID | Operation / target | Scenario / concrete input | Expected outcome | Log assertion (level / event / refusal / field-subject) | AV | IT anchor |
| --- | --- | --- | --- | --- | --- | --- |
| SYN-UT-15 | `pullExportSnapshot` | input non-object: `null`, `[]`, `'x'` | `validation_error`; no wire call; no mutation | `warn` / `export.page.refused` / `validation_error` / `field:'input'` | AV-10 | SYN-IT-07 |
| SYN-UT-16 | `pullExportSnapshot` | missing required keys: `ctx`, `authority`, `wikiId` (one at a time) | `validation_error`; no wire call; no mutation | `warn` / `export.page.refused` / `validation_error` / `field` = missing key | AV-10 | SYN-IT-07 |
| SYN-UT-17 | `pullExportSnapshot` | extra key `unexpected:1` | `validation_error`; no wire call | `warn` / `export.page.refused` / `validation_error` / `field:'unexpected'` | AV-10 | SYN-IT-07 |
| SYN-UT-18 | `pullExportSnapshot` | wrong types: `wikiId:42`, `authority:null`, `ctx:{}` missing ids, `posture:'eventual'`, `limit:'50'`/`null`/`NaN` | `validation_error`; no wire call | `warn` / `export.page.refused` / `validation_error` / `field` = offending key (`wikiId`, `authority`, `ctx`, `posture`, `limit`) | AV-10 | SYN-IT-07, SYN-IT-08 |
| SYN-UT-19 | `pullExportSnapshot` | limit bounds: `0`, `101`, `-1`, `1.5` (canonical min 1/max 100) | `validation_error`; no wire call; canonical bounds not invented | `warn` / `export.page.refused` / `validation_error` / `field:'limit'` | AV-10 | SYN-IT-08 |
| SYN-UT-20 | `pullExportSnapshot` | `authority.wikiId:'wiki-B'`, requested `wikiId:'wiki-A'` | `wiki_not_found`; no Gnosis request; no artifact | `warn` / `export.page.refused` / `wiki_not_found` / `field:'wikiId'` | AV-10 | SYN-IT-07, SYN-IT-29 |
| SYN-UT-21 | `pullExportSnapshot` | `IdentityPort.authorizeAction` returns `wiki_not_found`, `unauthenticated`, `forbidden`, `capability_revoked`, `rate_limited` (each run) | same identity refusal propagated unchanged; no Gnosis request; no mutation | `warn` (or `error` for identity `internal_error`) / `export.page.refused` / propagated refusal / `subject:'authority'` | AV-10 | SYN-IT-29 |
| SYN-UT-22 | `pullExportSnapshot` | upstream page cursor malformed: `'42:not-an-ordinal'`, missing when `complete:false`, wrong type (`42`) | `cursor_invalid`, `field:'cursor'`; staging discarded; no ordinal-0 fallback request; no artifact | `warn` / `export.page.refused` / `cursor_invalid` / `field:'cursor'` | AV-11 | SYN-IT-10 |
| SYN-UT-23 | `pullExportSnapshot` | cursor watermark `'41:2'` disagrees with page watermark `'42'`; or `complete:true` with non-null cursor; or `complete:false` with null cursor | `cursor_invalid`, `field:'cursor'`; staging discarded; no artifact; no mutation | `warn` / `export.page.refused` / `cursor_invalid` / `field:'cursor'` | AV-11 | SYN-IT-10, SYN-IT-12 |
| SYN-UT-24 | `pullExportSnapshot` | upstream returns repeated cursor or a cursor loop while `complete:false`; or skipped ordinal (`"42:2"` where `"42:1"` expected) / requested-next mismatch | `cursor_invalid`, `field:'cursor'`; bounded requests (loop/skip detected); staging discarded; no artifact | `warn` / `export.page.refused` / `cursor_invalid` / `field:'cursor'` | AV-10, AV-11 | SYN-IT-10, SYN-IT-36 |
| SYN-UT-25 | `pullExportSnapshot` | Gnosis continuation returns HTTP 400 `validation_error` on cursor | `cursor_invalid`, `field:'cursor'`; exactly ordinal-0 + one continuation request; never retries ordinal 0; staging discarded; no artifact | `warn` / `export.page.refused` / `cursor_invalid` / `field:'cursor'` | AV-11, AV-15 | SYN-IT-11 |
| SYN-UT-26 | `pullExportSnapshot` | Gnosis returns HTTP 404 `wiki_not_found` | `wiki_not_found`; no artifact; no mutation | `warn` / `export.page.refused` / `wiki_not_found` / `subject:'wiki'` | AV-15 | SYN-IT-18 |
| SYN-UT-27 | `pullExportSnapshot` | direct posture; Gnosis HTTP 401, 502 `engine_error`, 503 `persistence_unavailable`, timeout, connection refused | `upstream_unavailable`; no artifact; no mutation; no throw | `error` / `export.snapshot.failed` / `upstream_unavailable` / `subject:'gnosis.export'` | AV-10, AV-15 | SYN-IT-18 |
| SYN-UT-28 | `pullExportSnapshot` | additive posture; fault injects timeout, connection refused, 502, 503, or valid `retry:true` page | `ok:true`, `status:'deferred'`, `refusal:'upstream_unavailable'`; no artifact; no persistent mutation (`EX-02`) | `warn` / `export.snapshot.deferred` / `upstream_unavailable` / `subject:'gnosis.export'` | AV-10 | SYN-IT-19, SYN-IT-16 |
| SYN-UT-29 | `pullExportSnapshot` | retry page valid `{retry:true,items:[],complete:false,cursor:'42:1'}`; then malformed retry page with non-empty items/`complete:true` | valid: direct `upstream_unavailable` / additive deferred, no staging commit; malformed: `validation_error`, subject `gnosis.export.page`; no artifact/no mutation | `warn` or `error` per posture for valid (`refusal:'upstream_unavailable'`, `subject:'gnosis.export'`); `warn` `export.page.refused` / `validation_error` / `subject:'gnosis.export.page'` for malformed | AV-10, AV-15 | SYN-IT-16 |
| SYN-UT-30 | `pullExportSnapshot` | malformed envelope: `format:'provident-graph/2'`, `format_version:2`, `wiki_id:'wiki-B'`, wiki name mismatch, response non-object | `validation_error`; subject `gnosis.export.page`; field names member; no staging/artifact | `warn` / `export.page.refused` / `validation_error` / `subject:'gnosis.export.page'`, `field` member | AV-10, AV-15 | SYN-IT-12 |
| SYN-UT-31 | `pullExportSnapshot` | malformed fields: `watermark:'4a'`, `limit:0/101`, negative/non-integer `counts`, `items` not array, malformed optional `ontology` | `validation_error`; subject `gnosis.export.page`; field member (`counts` for counts shape); staging discarded; no artifact | `warn` / `export.page.refused` / `validation_error` / `subject:'gnosis.export.page'`, `field` member | AV-10, AV-15 | SYN-IT-12 |
| SYN-UT-32 | `pullExportSnapshot` | `items.length` > `limit`, or items array length > `gnosis_export_page_limit_max` | `validation_error`; no staging/artifact | `warn` / `export.page.refused` / `validation_error` / `subject:'gnosis.export.page'`, `field:'items'` | AV-10 | SYN-IT-12 |
| SYN-UT-33 | `pullExportSnapshot` | item missing `kind`, non-string `kind` (`42`, `null`), item non-object | `validation_error`; subject `gnosis.export.page`, field item/kind; no artifact | `warn` / `export.page.refused` / `validation_error` / `subject:'gnosis.export.page'`, `field:'items[].kind'` | AV-10 | SYN-IT-13 |
| SYN-UT-34 | `pullExportSnapshot` | `document` item missing/malformed `document` id/revision; `fact` item `fact:null` or missing revision | `validation_error`; subject `gnosis.export.page`, field member; no artifact | `warn` / `export.page.refused` / `validation_error` / `subject:'gnosis.export.page'`, `field` item member | AV-10, AV-15 | SYN-IT-13 |
| SYN-UT-35 | `pullExportSnapshot` | watermark drift: page0 W`'42'` item d1, page1 W`'43'` item d2, restart page0 W`'43'` item d3 complete | `ok:true`; provenance W`'43'`; only d3; request with no cursor after drift; no splice | `warn` / `export.watermark.restart` / (no refusal; `detail` old/new watermark, restartCount, ordinal) | AV-11 | SYN-IT-14 |
| SYN-UT-36 | `pullExportSnapshot` | drift on every attempt; restart budget 2; direct then additive | bounded attempts; direct `upstream_unavailable`, additive deferred `upstream_unavailable`; no artifact/no mutation | direct `error` `export.snapshot.failed`; additive `warn` `export.snapshot.deferred`; refusal `upstream_unavailable`; `subject:'gnosis.export'` | AV-10, AV-11 | SYN-IT-15 |
| SYN-UT-37 | `pullExportSnapshot` | large single document (arbitrarily many bytes) delivered across pages each within `gnosis_export_page_limit_min..gnosis_export_page_limit_max` (1..=100) and within total staged-bytes/pages bounds; `gnosis_export_page_bytes_max` is `not_applicable` (`D-22`) | `ok:true`; snapshot accepted with provenance and items; no per-page byte-bound promise or refusal; no false `payload_too_large`; total staging/page bounds remain enforced (SYN-UT-63/64); no mutation | accepted info only; no refusal log | AV-10 control | SYN-IT-20 |
| SYN-UT-38 | `pullChangeBatch` | malformed `since`: `'not-a-cursor'`, foreign-wiki cursor, `SettingsBookmark` string, object/number | `cursor_invalid`; no Gnosis request; no silent restart; no cursor advance | `warn` / `changes.refused` / `cursor_invalid` / `field:'since'` | AV-11 | SYN-IT-23, SYN-IT-28 |
| SYN-UT-39 | `pullChangeBatch` | input wrong shape/missing `ctx`/`authority`/`wikiId`/extra key/wrong types | `validation_error`; no Gnosis request | `warn` / `changes.refused` / `validation_error` / `field` offending key | AV-10 | SYN-IT-23 |
| SYN-UT-40 | `pullChangeBatch` | retention-floor signal from feed, or pruned publication event-log cursor (`D-30`, caps `publication_event_log_rows_max = 10000`, `publication_event_log_bytes_max = 67108864`, configurable) | `resync_required`; no cursor advance; no partial event batch; no state mutation; explicit resync/rebuild on pruned cursor | `warn` / `changes.refused` / `resync_required` / `subject:'changes'` | AV-11 | SYN-IT-21 |
| SYN-UT-41 | `pullChangeBatch` | malformed SSE event: missing cursor, missing kind, wrong type, non-JSON event | `validation_error`; no cursor advance; no accepted events | `warn` / `changes.refused` / `validation_error` / `field` event/cursor/kind | AV-10, AV-11 | SYN-IT-22 |
| SYN-UT-42 | `pullChangeBatch` | decreasing event cursor `c11`→`c10`, or duplicate cursor in one batch | `validation_error`; no cursor advance; no partial batch | `warn` / `changes.refused` / `validation_error` / `field:'cursor'` | AV-11 | SYN-IT-22 |
| SYN-UT-43 | `pullChangeBatch` | upstream failure/timeout/aborted SSE mid-batch | `upstream_unavailable`; no cursor advance; no mutation | `error` / `changes.refused` / `upstream_unavailable` / `subject:'gnosis.changes'` | AV-10, AV-15 | SYN-IT-24 |
| SYN-UT-44 | `readWikiSettings` | input non-object/missing `ctx`/`authority`/`wikiId`/extra key/wrong types | `validation_error`; no wire call | `warn` / `settings.refused` / `validation_error` / `field` offending key | AV-10 | SYN-IT-25 |
| SYN-UT-45 | `readWikiSettings` | response malformed: non-JSON text, JSON array, missing/empty `schemaId`, bad grammar, non-integer `version`, missing bookmark, wrong record type | `validation_error`; values never interpreted; no mutation | `warn` / `settings.refused` / `validation_error` / `subject:'settings.record'`, field member | AV-10 | SYN-IT-25 |
| SYN-UT-46 | `replaceSettingRecord` | malformed input: missing/extra key, non-object value, non-integer version, bad key/schemaId grammar, wrong types | `validation_error`; no wire POST; no mutation | `warn` / `settings.refused` / `validation_error` / `field` offending key | AV-10 | SYN-IT-25 |
| SYN-UT-47 | `replaceSettingRecord` | serialized record bytes 8193 (> `settings_record_bytes_max` 8192) | `payload_too_large`; refused before network/mutation | `warn` / `settings.refused` / `payload_too_large` / `field:'value'`, `subject:'settings.record'` | AV-10 | SYN-IT-26 |
| SYN-UT-48 | `readWikiSettings` / `replaceSettingRecord` | response/input with 17 live keys (> `settings_live_keys_max` 16) | `validation_error`; no mutation | `warn` / `settings.refused` / `validation_error` / `field:'liveKeyCount'` or `'records'` | AV-10 | SYN-IT-26 |
| SYN-UT-49 | `replaceSettingRecord` | Gnosis returns 409 ownership conflict (different `schemaId` under live key) | `settings_ownership_conflict`, `field:'settingKey'`; record not overwritten; no mutation; no `/changes` row | `warn` / `settings.refused` / `settings_ownership_conflict` / `field:'settingKey'` | AV-15, AV-10 | SYN-IT-27 |
| SYN-UT-50 | settings bookmark handling | malformed/foreign bookmark; feed cursor submitted where bookmark expected; bookmark submitted where feed cursor expected | bookmark issues: `validation_error`; feed-cursor issue: `cursor_invalid`; no mutation/network on invalid token | matching `warn` `settings.refused` / `changes.refused` with refusal and `field:'bookmark'` or `field:'since'` | AV-11 | SYN-IT-28 |
| SYN-UT-51 | read/replace/retire settings | upstream unavailable/timeout/502/503 on each route | `upstream_unavailable`; no record/bookmark change; no mutation | `error` / `settings.refused` / `upstream_unavailable` / `subject:'gnosis.settings'` | AV-10, AV-15 | SYN-IT-24 pattern (settings) |
| SYN-UT-52 | `replaceSettingRecord` / read JSON guard | deeply nested JSON value within 8 KiB; pathologically deep JSON beyond parser depth guard | within depth guard and ≤ 8192 bytes: structure-valid opaque accepted as value (no interpretation); beyond depth guard: `validation_error`, no crash/stack overflow | deep failure: `warn` / `settings.refused` / `validation_error` / `field:'value'`, detail redacted | AV-10 | SYN-IT-25 |
| SYN-UT-53 | service all ops | injected unexpected internal exception in wire/logger seam | `internal_error`; redacted result; no stack trace; no uncaught throw/unhandled rejection; no state mutation | `error` / `sync.internal_error` / `internal_error` / `subject:'internal'`, redacted detail | AV-10 | SYN-IT-18, SYN-IT-32 |
| SYN-UT-54 | `WatermarkSession` | wrong-state transition: accept page after session `complete`/`refused` | `validation_error`; session state unchanged; no artifact | `warn` / `export.page.refused` / `validation_error` / `subject:'gnosis.export.session'`, `field:'state'` | AV-10, AV-11 | SYN-IT-14 |

## 5. Boundary, failure, race and attack-vector cases

| ID | Operation / target | Scenario | Expected outcome | Log assertion | AV | IT anchor |
| --- | --- | --- | --- | --- | --- | --- |
| SYN-UT-55 | all log paths | refusal matrix with sentinels in inputs/fixture bodies: raw token, raw cursor/bookmark, settings value, host path, item content, upstream body | no sentinel appears in any log or refusal result; canonical schema fields present; no stack trace; no secret/host path | exact schema fields (`level`, `subsystem`, `event`, `operation`, `refusal`, `correlationId`, `requestId`, `subject`/`field`, redacted `detail`) | AV-01 (control), AV-10 | SYN-IT-32 |
| SYN-UT-56 | all ops / fault seam | arm all canonical fault points; run export, changes, settings paths | `fault.gnosis.export`/`changes` behave per cases; `fault.gnosis.import` is **never** invoked on any path; no import fallback | no import log; canonical refusal logs for injected faults | AV-15 | SYN-IT-31 |
| SYN-UT-57 | export/change/settings reads | engine side-effect counters: `/changes` rows created, revision, feed cursor; run export happy/drift/refusal/deferral, settings read/replace/retire, and `GET /changes` SSE happy/aborted/retention-floor paths | zero `/changes` rows created, zero revision bumps, zero cursor advances beyond returned event cursors; aborted/floor paths leave prior cursor and counters unchanged; no state mutation | accepted/refusal logs only as dedicated cases | AV-15 | SYN-IT-30 |
| SYN-UT-58 | concurrent sessions | two sessions same wiki with watermarks `'60'`/`'61'` interleaved; third session wiki-B | each result has its own watermark/items; no cross-session staging/cursor sharing; no splice | per-session logs with matching correlation/request ids; no cross-session data | AV-11 | SYN-IT-17 |
| SYN-UT-59 | direct vs additive parity | same upstream outage on direct vs additive export and on change/settings direct paths | export direct `upstream_unavailable`; export additive deferred with `refusal:'upstream_unavailable'`; change/settings direct `upstream_unavailable`; no persistent mutation | direct `error` `export.snapshot.failed`; additive `warn` `export.snapshot.deferred`; change/settings `error` `changes.refused`/`settings.refused` with `upstream_unavailable` | AV-10, control for `EX-02` | SYN-IT-18, SYN-IT-19, SYN-IT-24 |
| SYN-UT-60 | accepted ruling controls (`D-17`, `D-19`, `D-22`, `D-30`) | run change batch and export with accepted limits (`retention_window_days = 30`, `change_event_max_delay_seconds = 0`, `notification_batch_delay_seconds = 300`, `gnosis_export_page_bytes_max = not_applicable`, publication event-log caps 10000 rows/67108864 bytes configurable) | pull-based `/changes` cursor discipline unchanged; no batching/delay/notification added by gnosis-sync; no durable sync state retained and ephemeral staging cleaned; artifact retention follows 30-day `D-17` window in downstream components; pruned event-log cursor (`D-30`) yields `resync_required`; large documents paginate with no per-page byte bound (`D-22`) | only normal accepted/refusal logs; pruned-cursor refusal logs `resync_required`; no cadence/notification or event-log-persistence claims | control | SYN-IT-33 |
| SYN-UT-61 | `pullExportSnapshot` | two consecutive calls separated by engine watermark advance `'42'`→`'43'` | first snapshot W`'42'`, second W`'43'`; no append/merge across calls; each provenance distinct | accepted info per call; no refusal | AV-11 | SYN-IT-30 |
| SYN-UT-62 | `pullChangeBatch` + `pullExportSnapshot` | retention floor then full export rebuild; compare item sets | floor yields `resync_required` with no cursor advance; export yields complete snapshot; rebuild produces no duplicates when caller replaces state | `changes.refused` warn `resync_required`; export accepted info | AV-11 | SYN-IT-21 |
| SYN-UT-63 | `pullExportSnapshot` | valid same-watermark pages whose staged serialized bytes exceed `gnosis_export_staged_bytes_max` (268435456 bytes) | `payload_too_large`, `field:'bytes'`; staging discarded; no artifact; no persistent mutation; no throw | `warn` / `export.page.refused` / `payload_too_large` / `subject:'gnosis.export.page'`, `field:'bytes'` | AV-10 | SYN-IT-34 |
| SYN-UT-64 | `pullExportSnapshot` | endless distinct advancing valid cursors `"42:1"`, `"42:2"`, ... exceeding `gnosis_export_pages_max` (10000 pages) | `payload_too_large`, `field:'pages'`; requests stop at canonical bound; staging discarded; no artifact; no unbounded loop/queue; no mutation; no throw | `warn` / `export.page.refused` / `payload_too_large` / `subject:'gnosis.export.page'`, `field:'pages'` | AV-10, AV-11 | SYN-IT-34 |
| SYN-UT-65 | `pullChangeBatch` | SSE stream emits 1001 events (> `gnosis_change_batch_events_max` 1000) with monotonic distinct cursors | `payload_too_large`, `field:'events'`; partial batch discarded; no cursor advance; no partial events accepted; no mutation; no throw | `warn` / `changes.refused` / `payload_too_large` / `field:'events'` | AV-10, AV-11 | SYN-IT-35 |
| SYN-UT-66 | `pullChangeBatch` | SSE events serialized bytes exceed `gnosis_change_batch_bytes_max` (16777216) or stream is unbounded/never-ending | `payload_too_large`, `field:'bytes'`; consumption stops at canonical bound; partial batch discarded; no cursor advance; no unbounded queue; no mutation; no throw | `warn` / `changes.refused` / `payload_too_large` / `field:'bytes'` | AV-10, AV-11 | SYN-IT-35 |
| SYN-UT-67 | `pullChangeBatch` side-effect-free | fixture counters: `GET /changes` SSE happy path, aborted mid-batch path, retention-floor path and pruned-event-log cursor path (`D-30`) | no `/changes` row created, no revision bump, no cursor advance beyond returned event cursors; aborted/floor/pruned-paths leave prior cursor and counters unchanged; no state mutation | no refusal log on happy; `changes.refused` error `upstream_unavailable` on abort, warn `resync_required` on floor/pruned cursor per dedicated cases | AV-15 | SYN-IT-30 |
| SYN-UT-68 | `pullExportSnapshot` exact ordinal progression | page 0 cursor `"42:2"` (skipped, expected `"42:1"`); page 1 cursor `"42:3"` (mismatch); page 0 cursor `"42:0"` (repeated); page 1 repeats `"42:1"` | `cursor_invalid`, `field:'cursor'` for each; staging discarded; no ordinal-0 fallback request; no artifact; no mutation; no throw | `warn` / `export.page.refused` / `cursor_invalid` / `field:'cursor'` | AV-11, AV-10 | SYN-IT-36 |
| SYN-UT-69 | `pullExportSnapshot` page counts reconciliation | page has one document item but `counts:{documents:2,facts:0}`; or `counts:{documents:0,facts:1}` with no fact item; or spoofed counts differing from known-kind item counts | `validation_error`, `subject:'gnosis.export.page'`, `field:'counts'`; staging discarded; no artifact; no mutation; no throw | `warn` / `export.page.refused` / `validation_error` / `subject:'gnosis.export.page'`, `field:'counts'` | AV-11, AV-15 | SYN-IT-36 |
| SYN-UT-70 | accepted `D-30` event-log bound/pruned-cursor control | run change batch under canonical per-batch bounds and a pruned publication event-log cursor at configured `publication_event_log_rows_max`/`publication_event_log_bytes_max` caps | per-batch event/byte bounds enforced; a pruned event-log cursor yields `resync_required` with no silent gap and no cursor advance; publication owns event-log persistence/pruning while gnosis-sync surfaces refusal; no durable event log retained/pruned by gnosis-sync | pruned-case `changes.refused` warn `resync_required`; bounded-breach cases `payload_too_large`; no event-log-persistence claims | control | SYN-IT-33, SYN-IT-21 |

## 6. Integration-test review

All `SYN-IT-nn` cases from `../integration-cases.md` were reviewed for happy
path, malformed/invalid input, required structured error-log assertion, attack
vectors and parity classification.

| Integration case | Classification | Unit coverage anchor(s) | Notes |
| --- | --- | --- | --- |
| SYN-IT-01 | covered | SYN-UT-01, SYN-UT-02, SYN-UT-04, SYN-UT-06, SYN-UT-08, SYN-UT-57 | happy provenance + side-effect-free read |
| SYN-IT-02 | covered | SYN-UT-03 | empty snapshot |
| SYN-IT-03 | covered | SYN-UT-04 | unknown kinds tolerated |
| SYN-IT-04 | covered | SYN-UT-09, SYN-UT-10 | change feed happy |
| SYN-IT-05 | covered | SYN-UT-11, SYN-UT-57 | settings read happy |
| SYN-IT-06 | covered | SYN-UT-12, SYN-UT-13, SYN-UT-57 | replace/retire ownership transfer |
| SYN-IT-07 | covered | SYN-UT-15, SYN-UT-16, SYN-UT-17, SYN-UT-18, SYN-UT-20 | input shape/type/extra/mismatch refusals |
| SYN-IT-08 | covered | SYN-UT-19 | limit bounds |
| SYN-IT-09 | covered | SYN-UT-05 | limit boundary acceptance |
| SYN-IT-10 | covered | SYN-UT-22, SYN-UT-23, SYN-UT-24, SYN-UT-54, SYN-UT-68 | malformed page cursor/loop/wrong state |
| SYN-IT-11 | covered | SYN-UT-25 | upstream cursor 400 maps to `cursor_invalid`; no restart |
| SYN-IT-12 | covered | SYN-UT-23, SYN-UT-30, SYN-UT-31, SYN-UT-32 | envelope shape failures |
| SYN-IT-13 | covered | SYN-UT-33, SYN-UT-34 | item shape failures |
| SYN-IT-14 | covered | SYN-UT-35, SYN-UT-54 | drift discard/restart |
| SYN-IT-15 | covered | SYN-UT-36 | restart budget exhaustion |
| SYN-IT-16 | covered | SYN-UT-28, SYN-UT-29 | retry page direct/additive/malformed |
| SYN-IT-17 | covered | SYN-UT-58 | concurrent session isolation |
| SYN-IT-18 | covered | SYN-UT-26, SYN-UT-27, SYN-UT-53, SYN-UT-59 | direct unavailable/404/internal |
| SYN-IT-19 | covered | SYN-UT-28, SYN-UT-59 | additive deferral `EX-02` |
| SYN-IT-20 | covered | SYN-UT-37 | large-document pagination; no per-page byte cap (`D-22` accepted) |
| SYN-IT-21 | covered | SYN-UT-40, SYN-UT-62, SYN-UT-70 | retention floor/pruned event-log cursor + rebuild |
| SYN-IT-22 | covered | SYN-UT-41, SYN-UT-42 | malformed/non-monotonic SSE |
| SYN-IT-23 | covered | SYN-UT-38 | malformed/foreign/type-confused `since` |
| SYN-IT-24 | covered | SYN-UT-43, SYN-UT-59 | change-feed unavailable |
| SYN-IT-25 | covered | SYN-UT-44, SYN-UT-45, SYN-UT-46, SYN-UT-52 | settings input/response structure |
| SYN-IT-26 | covered | SYN-UT-47, SYN-UT-48 | settings byte/key-count bounds |
| SYN-IT-27 | covered | SYN-UT-49 | 409 ownership conflict -> `settings_ownership_conflict` |
| SYN-IT-28 | covered | SYN-UT-38, SYN-UT-50 | bookmark vs feed cursor separation |
| SYN-IT-29 | covered | SYN-UT-14, SYN-UT-20, SYN-UT-21 | authority mismatch/identity propagation |
| SYN-IT-30 | covered | SYN-UT-57, SYN-UT-61, SYN-UT-67 | side-effect-free export/change-feed/settings reads incl. aborted/floor |
| SYN-IT-31 | covered | SYN-UT-56 | import boundary never invoked |
| SYN-IT-32 | covered | SYN-UT-15, SYN-UT-16, SYN-UT-17, SYN-UT-18, SYN-UT-19, SYN-UT-22, SYN-UT-23, SYN-UT-24, SYN-UT-25, SYN-UT-30, SYN-UT-31, SYN-UT-32, SYN-UT-33, SYN-UT-34, SYN-UT-38, SYN-UT-39, SYN-UT-41, SYN-UT-42, SYN-UT-44, SYN-UT-45, SYN-UT-46, SYN-UT-47, SYN-UT-48, SYN-UT-49, SYN-UT-50, SYN-UT-51, SYN-UT-52, SYN-UT-53, SYN-UT-54, SYN-UT-55, SYN-UT-63, SYN-UT-64, SYN-UT-65, SYN-UT-66, SYN-UT-68, SYN-UT-69 | structured log + redaction audit |
| SYN-IT-33 | covered | SYN-UT-60, SYN-UT-70 | accepted `D-17`/`D-19`/`D-22`/`D-30` boundaries applied |
| SYN-IT-34 | covered | SYN-UT-63, SYN-UT-64, SYN-UT-68 | staged bytes/pages bounds + endless distinct cursors |
| SYN-IT-35 | covered | SYN-UT-65, SYN-UT-66, SYN-UT-67 | change-batch event/byte bounds; no unbounded SSE |
| SYN-IT-36 | covered | SYN-UT-68, SYN-UT-69 | exact ordinal progression + page counts reconciliation |

**Missing L2 cases:** none. No exact missing `SYN-IT-nn` case is recommended
from this review; the accepted ruling behaviors (`D-22` pagination/no per-page
byte cap, `D-17` 30-day retention, `D-19` real-time outbox/batched notifications,
`D-30` event-log caps/pruned-cursor `resync_required`) are anchored by SYN-IT-20,
SYN-IT-21 and SYN-IT-33.
