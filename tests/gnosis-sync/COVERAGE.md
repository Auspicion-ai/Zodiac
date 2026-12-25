# gnosis-sync (`SYN`) unit-test coverage

Target: frozen `strata/L2/gnosis-sync/L3/unit-tests.md` (`SYN-UT-01`–`SYN-UT-70`), integration catalog `SYN-IT-01`–`SYN-IT-36`, adversarial review findings `SYN-REV-01`–`SYN-REV-10`, and re-review findings `NEW-01`–`NEW-08`.

Commands verified:

```sh
node --test tests/gnosis-sync
npm run typecheck
node strata/tools/docs-lint.mjs
```

`package.json` is intentionally unchanged in this unit; the coordinator can add
`tests/gnosis-sync/index.js` to the `npm test` script. Existing
`tests/shared` and `tests/identity-tenancy` suites were not modified.

## Test suites

| Suite | Coverage |
| --- | --- |
| `export.test.ts` | UT-01–UT-09, UT-15–UT-37, UT-45/58 (concurrent export sessions), UT-57/61 (side-effect-free export and consecutive watermarks), REV-02/07/NEW-03 export total raw staged-byte guard and strict envelope/item/retry unknown-field rejection; IT-01–IT-03, IT-07–IT-09, IT-10–IT-20, IT-29, IT-30, IT-36 export paths |
| `changes.test.ts` | UT-09/10, UT-14/39, UT-38/50, UT-40–UT-43, UT-59/62/65/66/67/70, HMAC FeedCursor tamper/rebind/foreign-key/legacy-token checks, monotonic comparator, unknown `/changes` body field rejection, retention floor/pruned cursor rebuild, D-19 pull discipline; IT-04, IT-21–IT-24, IT-28, IT-30, IT-33, IT-35 |
| `settings.test.ts` | UT-11–UT-14/50, UT-44–UT-49, UT-51/52, strict JSON value validation (undefined, NaN/Infinity, functions/symbols/BigInt, non-plain/Date/class, holes/undefined elements, cycles, accessors, symbol keys), duplicate snake+camel alias rejection, retire schema mismatch, feed-token-shaped bookmark rejection, 8192/8193 byte boundary, 16/17 live-key boundary, deep JSON guard, 409 ownership conflict and retire+declare, side-effect-free reads/writes (no `/changes` rows); NEW-04 full-descriptor strict JSON/null-prototype frozen tree tests; NEW-06 truthful settings log tests; IT-05/06, IT-25–IT-28, IT-30 |
| `security-bounds.test.ts` | UT-63/64 canonical staged-byte (268,435,456) and page (10,000/10,001) bounds (UT-63 tightened to exact request count/cleanup), UT-53 internal_error/logger seam no-throw, UT-54 WatermarkSession wrong-state transition, UT-55/IT-32 sentinel redaction matrix, UT-56/IT-31 fault seam with `fault.gnosis.import` never triggered, UT-57/60/IT-30/33 D-17/D-19/D-22/D-30 controls and side-effect matrix, OperationContext surface validation; REV-03 composition key fail-closed, REV-06 hostile getters/Proxies across all 5 operations, REV-08 log-detail fields, REV-09 colliding IdSource session isolation, REV-10/NEW-03 exact remaining normalized budget at/over, page/event/byte bounds at/over and service staging cleanup; NEW-05 hostile thrown Proxy from all 5 operations; NEW-07 weak key rejected and rotation semantics |
| `http-client.test.ts` | Process-seam `GnosisHttpClient` over injected `fetch`: GET export URL/query/no body, `/changes` SSE parsing, settings GET/POST/retire wire bodies, status/upstream refusal mapping, timeout/connection/protocol mapping, base URL credential/query/hash rejection; REV-01 redirect `manual` 302/307/308 GET/POST never followed/no body re-send/cursor leak; REV-02 oversized/never-ending ReadableStream byte caps with reader cancellation for export/settings; SSE incremental event/byte bounds and SSE protocol/content-type/event:error/empty-stream tests; NEW-01 raw consumed-byte SSE accounting for comments/id/retry/framing, chunk-split exact-bound (at bound accepted/+1 refused), hung streams ignoring abort resolve timeout; NEW-02 max metadata/view caps and oversized-body refusal |
| `http-streaming.test.ts` | Service-level `GnosisHttpClient` integration: streamed `/changes` event/byte never-ending bounds, non-SSE HTML/JSON and `event:error` fail-closed, explicit empty SSE success, streamed settings GET/POST/retire body caps with reader cancellation and canonical logs, streamed export 200 breach staging discard/cleanup; NEW-01 service comment-only never-ending stream cancellation; NEW-02 max 8KiB value record with max metadata and 16-record max view accepted over HTTP plus oversized bodies refused; NEW-03/D-22 HTTP later page with large ignored unknown payload and formatting accepted |

## NEW-01..08 resolutions covered

| Finding | Resolution and tests |
| --- | --- |
| `NEW-01` | `readSseBounded` counts all raw consumed stream bytes (`comments`, `id`, `retry`, framing, data) against `gnosis_change_batch_bytes_max`; accounting is chunk-boundary independent because bytes are counted on each raw chunk before decode/parse. Abort signal is checked before/after every read and parsed line; hung streams race against abort, cancel the reader non-blockingly, and resolve `unavailable`/timeout. Tests cover never-ending comment/id/retry streams (`payload_too_large` bytes + cancel), exact raw SSE at bound accepted/at +1 refused across multiple chunk splittings, and hung streams across export/changes/settings operations resolving without hanging. |
| `NEW-02` | Settings streaming envelope caps are derived from canonical `settings_record_bytes_max`/`settings_live_keys_max` plus permitted metadata maximums (wiki id, key/schema grammar bounds, worst-case JSON-escaped bookmark, syntax allowances). Tests accept a single max 8KiB value record with maximum-length key/schema/wiki id and max escaped bookmark, accept a 16-record max-size view, and refuse oversized single/view HTTP bodies as bounded `payload_too_large`. |
| `NEW-03` | Export raw memory-safety guard is the total `gnosis_export_staged_bytes_max` for every page request, independent of remaining normalized staged bytes; normalized staged-byte accounting remains enforced in `WatermarkSession` after validation. Tests assert every page request passes the total raw guard, exact remaining normalized budget accepts at max/refuses +1, and a later HTTP page with a large ignored unknown-kind payload and formatting is accepted with normalized staged bytes fitting. |
| `NEW-04` | Settings strict JSON validation inspects all own string property names/descriptors (including non-enumerable) and symbols, rejects accessors, non-enumerable properties, `toJSON`/`prototype`/`constructor` keys, symbol keys, holes/undefined elements, cycles, non-finite numbers and non-plain objects, and clones into a fresh frozen null-prototype JSON tree before serializing/returning. Tests cover static/stateful toJSON never invoked, non-enumerable properties, prototype/constructor, symbol+non-enumerable combos, array non-enumerable/holes, and post-validation mutation isolation for input and response values. |
| `NEW-05` | `SyncRefusalSignal` brand check uses a WeakSet brand with defensive try/catch (no hostile `instanceof`/prototype trap), and operation catch returns canonical `internal_error` + redacted log for any thrown value. Tests throw a hostile Proxy (get/getPrototypeOf/has/ownKeys/getOwnPropertyDescriptor traps) from all five operations. |
| `NEW-06` | `settings.validated` logs are truthful: read logs `liveKeyCount`/`bytes`/`bookmarkPresent`; replace logs `recordCount: 1` and actual response record value bytes + `bookmarkPresent` (no fabricated `liveKeyCount`); retire logs only `bookmarkPresent` (no fabricated count/bytes). Tests assert exact values and omissions for all three operations. |
| `NEW-07` | `FeedCursorCodec` and `createGnosisSync` require a cursor signing key of at least 32 UTF-8 bytes; rotation semantics are documented and tested: a token signed with the previous key decodes as `cursor_invalid` (no multi-key window; callers resync from full export). Tests reject weak/31-byte keys and verify rotation yields `cursor_invalid`. |
| `NEW-08` | `COVERAGE.md` updated for all NEW findings; UT-63 loose request-range assertion replaced with exact request-count and staging-cleanup assertions; exact at/one-over bounds and truthful log assertions tightened. |

## Per-ID disposition

| ID | Status | Notes |
| --- | --- | --- |
| SYN-UT-01–UT-14 | covered | Happy export/change/settings/authority paths, provenance, unknown kinds, limits, ontology, deterministic clock, side-effect counters. |
| SYN-UT-15–UT-21 | covered | Input shape/types/extra/missing keys, limit bounds, authority mismatch, identity refusal propagation (incl. `internal_error` level `error`). |
| SYN-UT-22–UT-25 | covered | Malformed/missing/wrong-type/watermark-mismatched/complete-inconsistent/skipped/repeated page cursors; upstream 400 cursor mapping with no ordinal-0 fallback. |
| SYN-UT-26–UT-29 | covered | 404, direct unavailable fault/status/timeout/connection/protocol, additive deferral, retry page valid/malformed. |
| SYN-UT-30–UT-32 | covered | Envelope format/version/wiki/name/watermark/limit/counts/items/ontology/complete-cursor failures plus strict unknown-field rejection. |
| SYN-UT-33–UT-34 | covered | Item shape and known-member id/revision failures plus known-item wrapper unknown-field rejection. |
| SYN-UT-35–UT-37 | covered | Watermark drift discard/restart; bounded restart budget direct/additive; large multi-page document with no per-page byte cap (D-22). |
| SYN-UT-38–UT-43 | covered | Malformed/foreign/type-confused/settings-bookmark `since`; tampered/rebound signed cursors; malformed/non-monotonic/duplicate SSE events; retention floor and upstream unavailable/aborted SSE. |
| SYN-UT-44–UT-47 | covered | Settings input/response structure, grammar, integer version, bookmark, 8192 accepted / 8193 refused before wire call, strict JSON value types. |
| SYN-UT-48 | partial | 17 live keys refused before record parsing and 16 accepted on settings read views; replace request/response carries a single record, so a 17-live-key replace response is not part of the frozen port shape. Extra-key replace input is covered separately. |
| SYN-UT-49 | covered | 409 `settings_ownership_conflict` field `settingKey`, no overwrite/no `/changes` row, ownership transfer only after retire+declare. |
| SYN-UT-50 | covered (port-shape note) | Settings bookmark is rejected as `since` (`cursor_invalid`); `bookmark`/feed-crossover extra keys on settings operations are refused `validation_error` field `bookmark`. The frozen settings inputs have no bookmark continuation field. |
| SYN-UT-51–UT-53 | covered | Settings unavailable on read/replace/retire; nested-within-guard vs over-depth opaque values; unexpected wire/logger exceptions return redacted `internal_error` without throws/unhandled rejections; hostile getters/Proxies and thrown hostile Proxies across all 5 ops. |
| SYN-UT-54 | partial | `WatermarkSession.acceptPage` wrong-state refusal, state preservation and staging cleanup are tested directly at the internal module; the public port cannot reach an already-complete session, so no boundary log assertion is attached to this internal-only path. |
| SYN-UT-55–UT-56 | covered | Sentinel redaction across refusal matrix; all canonical fault points armed, `fault.gnosis.import` never checked/invoked, no import route/fallback. |
| SYN-UT-57–UT-62 | covered | Side-effect-free reads incl. aborted/floor/pruned paths, concurrent sessions, direct/additive parity across suites, D-17/D-19/D-22/D-30 controls, consecutive export watermarks, retention-floor + full export rebuild. |
| SYN-UT-63–UT-64 | covered | Staged-byte bound test now asserts exact 16 page requests and staging cleanup; exact 16 × 16MiB normalized budget accepted, +1 byte refused at `bytes`; 10,000 pages accepted, 10,001st refused before request at `pages`. |
| SYN-UT-65–UT-66 | covered | Exact 1,000 events accepted / 1,001 refused at `events`; exact 16,777,216 bytes accepted / +1 refused at `bytes`; unbounded SSE event/byte/comment/id/retry streams cancelled at bounds; chunk-split raw SSE exact-bound accounting. |
| SYN-UT-67–UT-69 | covered | Side-effect-free `/changes` happy/aborted/floor/pruned; skipped/repeated/requested-next mismatch cursors and page `counts` spoof/mismatch with staging discarded. |
| SYN-UT-70 | covered | D-30 canonical caps asserted; pruned/retention-floor cursor yields `resync_required` with no cursor advance/silent gap; gnosis-sync retains no event log state. |

## Integration-case coverage

`SYN-IT-01`–`SYN-IT-36` are covered by the unit suites above: IT-01–IT-06 happy
paths (`export.test.ts`/`changes.test.ts`/`settings.test.ts`), IT-07–IT-13 and
IT-16–IT-20 invalid/limit/retry/fault/D-22 paths (`export.test.ts`), IT-14/15
drift/restart (`export.test.ts`), IT-17 concurrency (`export.test.ts`), IT-21–IT-24
change feed (`changes.test.ts`), IT-25–IT-28 settings (`settings.test.ts`),
IT-29 authority/identity (`export.test.ts`/`changes.test.ts`/`settings.test.ts`),
IT-30 side-effect-free matrix (`changes.test.ts`/`settings.test.ts`/`security-bounds.test.ts`),
IT-31 import boundary and IT-32 redaction (`security-bounds.test.ts`),
IT-33 accepted rulings (`security-bounds.test.ts`), IT-34–IT-36 bounds/cursors/counts
(`security-bounds.test.ts`/`export.test.ts`/`changes.test.ts`). `SYN-IT-26`
replace live-key-count input remains the same port-shape partial as UT-48.

## Remaining / partial gaps

- **Real Gnosis transport:** unit tests use the deterministic `WireFixture` and a
  fake `fetch` for `GnosisHttpClient`; no network, database or engine process is
  started. Production transport/process supervision is an integration/E2E
  concern.
- **UT-48 replace-side live-key count:** the frozen `replaceSettingRecord`
  input/return type is a single `SettingsRecord`, not a view; read-side live-key
  bounds are enforced and tested at 16/17. A future replace response that returns
  a multi-key view would need contract support.
- **UT-50 bookmark continuation:** frozen settings inputs do not accept a
  bookmark; crossover is enforced by `since` decode rejecting bookmarks and by
  extra-key refusal for a `bookmark` field.
- **UT-54 internal-only wrong-state transition:** tested directly on
  `WatermarkSession` without a logger because no public operation can invoke it
  after session completion.
- **Settings streaming envelope cap:** per-record opaque value is capped at
  `settings_record_bytes_max` (8192) after parse; HTTP streaming caps are derived
  from canonical record/key bounds plus permitted metadata maximums for single
  records and up to `settings_live_keys_max` records. They are bounded internal
  JSON envelope guards, not new canonical limits; no record value over 8192 bytes
  is accepted.
- **Real timeout scheduling:** `GnosisHttpClient` timeout handling is tested via
  injected aborting/hung fetch streams; real wall-clock delays are limited to the
  client timeout timer (no sleeps).
