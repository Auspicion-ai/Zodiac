# L3 — `gnosis-sync` attack surface

**Component:** `gnosis-sync` (prefix `SYN`, wave 1)
**Canonical sources:** `strata/canonical/registry.json` (global `AV-xx`,
`ATK-E2E-nn`, fault points), `strata/L1/attack-surface-analysis.md` and
`strata/L1/oracle-and-exceptions.md`. This document maps local vectors to
canonical global IDs only; it invents no vector, battery or refusal.

## 1. Trust boundaries, assets, attacker capabilities and preconditions

### Trust boundaries

| Boundary | Control |
| --- | --- |
| Zodiac consumers (`backup`, `catalog`, `publication`, `service-api`) ↔ `gnosis-sync` `GnosisExportPort` | Typed port input, `ResolvedAuthority` from `IdentityPort`, shape/type/size validation, canonical refusals, structured logs |
| `gnosis-sync` ↔ Gnosis engine process | HTTP wire contract only; separate unmodified process; no library link; no engine storage access (`D-07`) |
| `gnosis-sync` ↔ `IdentityPort` | Authority resolution/authorization only via declared interface; no re-implemented ACL; no raw session/token input |
| `gnosis-sync` ephemeral staging ↔ process logs/outputs | Tenant-scoped call-local staging, cleanup on every exit; redacted logs; no raw payloads/tokens/cursors/host paths |
| Zodiac consumers ↔ derived artifact/provenance | Provenance carries wiki, watermark, format version, per-item revision; derived copy never edited in place |

### Assets

- Gnosis export snapshot integrity: page-set watermark agreement, item set,
  counts and per-item revisions.
- Change-feed cursor integrity: monotonic cursor, retention-floor detection, no
  silent gap.
- Settings record ownership and opacity: `schemaId` ownership, opaque value,
  bookmark vs feed cursor separation.
- Tenant isolation and authority context (derived from `ResolvedAuthority`).
- Opaque cursors/bookmarks/settings values, upstream payload content and any
  secrets present in operation context or engine error bodies.
- Process seam and AGPL licence boundary (separate engine process, no linked
  library, no import path).
- Derived copies (artifacts) must not be treated as Gnosis authority.

### Attacker capabilities and preconditions

- **Malformed-input caller** (authenticated consumer or external caller via
  `service-api`): can send wrong-shape, missing/extra-key, wrong-type,
  out-of-bounds, oversized, deeply nested, malformed/foreign cursor or
  bookmark, or wrong-authority inputs; precondition: reaches `GnosisExportPort`
  with a context/principal and, for authority-specific cases, an authority that
  may be stale/revoked or bound to another wiki.
- **Compromised or misbehaving Gnosis engine / wire attacker**: can return
  malformed pages/items/SSE/settings, wrong format/version/wiki, inconsistent
  cursor/complete flags, watermark drift, retry pages, retention-floor answers,
  400/401/404/409/502/503 or timeouts; precondition: controls or tampers with
  engine responses on the wire, or the store is concurrently committing.
- **Concurrent writer / timing observer**: commits between page reads to force
  watermark drift or interleaves concurrent export pulls (race precondition:
  one wiki's head moves during a paged export; or two sessions run
  concurrently).
- **Log/observability observer**: reads host logs/errors and attempts to recover
  tokens, cursors, bookmarks, item/settings content, host paths or stack
  traces; precondition: ability to read logs or invoke a refusal.
- **Process-seam/deployment attacker**: attempts to make Zodiac link the engine
  as a library, invoke an import route, or use a non-canonical refusal; precondition:
  changes build/dependency or calls a port operation expecting fallback.
- **Resource-exhaustion attacker**: repeats drift, cursor loops, retry pages,
  deeply nested JSON or oversized settings/export bodies to exhaust CPU,
  memory or stack; precondition: can drive fixture/engine responses or caller
  inputs.

No attacker is assumed to bypass `IdentityPort` authentication/authority; this
component never originates `unauthenticated`/`forbidden` etc., it propagates
identity refusals unchanged. Cross-tenant identity vectors are owned by
`identity-tenancy`/`service-api`; this component owns its boundary discipline
and reports cross-component findings to the coordinator.

## 2. Local vector table (mapped to canonical IDs)

| Local vector | Attack description | Capability / preconditions | Impact | Mitigation / canonical refusal | Unit test ID | Battery `ATK-E2E-nn` | Integration anchor / review status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| SYN-LV-01 | Malformed, missing/extra, wrong-type or out-of-bounds port input; bad export `limit`; recursive/deep payload; oversized settings record | Caller sends crafted input to `pullExportSnapshot`/`pullChangeBatch`/settings ops or fixture returns malformed page/item/SSE/settings | Crash, mutation, resource exhaustion, corrupt artifact | Shape/type/bound validation before network; canonical `validation_error`, `payload_too_large`; depth guard; no mutation/no throw | SYN-UT-15, SYN-UT-16, SYN-UT-17, SYN-UT-18, SYN-UT-19, SYN-UT-22, SYN-UT-23, SYN-UT-24, SYN-UT-25, SYN-UT-26, SYN-UT-27, SYN-UT-30, SYN-UT-31, SYN-UT-32, SYN-UT-33, SYN-UT-34, SYN-UT-38, SYN-UT-39, SYN-UT-41, SYN-UT-42, SYN-UT-44, SYN-UT-45, SYN-UT-46, SYN-UT-47, SYN-UT-48, SYN-UT-52, SYN-UT-53, SYN-UT-54, SYN-UT-63, SYN-UT-64, SYN-UT-65, SYN-UT-66, SYN-UT-68, SYN-UT-69 | `ATK-E2E-07` (AV-10) | SYN-IT-07, SYN-IT-08, SYN-IT-10, SYN-IT-11, SYN-IT-12, SYN-IT-13, SYN-IT-22, SYN-IT-23, SYN-IT-25, SYN-IT-26, SYN-IT-32, SYN-IT-34, SYN-IT-35, SYN-IT-36 — covered |
| SYN-LV-02 | Watermark drift, page splice, ordinal skip or mixing pages from two watermarks | Misbehaving engine/concurrent commit returns changed watermark/ordinal on a later page; concurrent sessions interleave | Corrupt snapshot/backup/catalog with mixed revisions; false provenance | Equal watermark required across pages; exact cursor ordinal progression/requested-next consistency (`cursor_invalid` field `cursor` on skip/mismatch/repeat); page `counts` reconciled against known `document`/`fact` item counts (`validation_error` field `counts` on mismatch/spoof); drift discards earlier pages and restarts ordinal 0; bounded restarts; no append across watermarks; `upstream_unavailable`/deferred on budget/retry exhaustion | SYN-UT-35, SYN-UT-36, SYN-UT-54, SYN-UT-58, SYN-UT-61, SYN-UT-68, SYN-UT-69 | `ATK-E2E-06` (AV-11) | SYN-IT-14, SYN-IT-15, SYN-IT-17, SYN-IT-30, SYN-IT-36 — covered |
| SYN-LV-03 | Malformed, foreign or type-confused cursor/bookmark; silent restart temptation | Caller passes malformed/foreign `since`, a `SettingsBookmark` as `since`, or upstream page cursor malformed/mismatched | Duplicate items from silent restart, cross-wiki cursor confusion, settings/feed token crossover | Distinct branded opaque tokens bound to tenant/wiki; malformed/foreign pagination/feed cursor → `cursor_invalid`; malformed settings bookmark → `validation_error`; Gnosis cursor 400 → `cursor_invalid` field `cursor` with no ordinal-0 fallback; no state advance | SYN-UT-22, SYN-UT-23, SYN-UT-24, SYN-UT-25, SYN-UT-38, SYN-UT-50, SYN-UT-68 | `ATK-E2E-06` (AV-11) | SYN-IT-10, SYN-IT-11, SYN-IT-23, SYN-IT-28, SYN-IT-36 — covered |
| SYN-LV-04 | Retention-floor change feed silently skipped (silent gap), pruned-cursor cursor silently reset, or cursor silently reset | Engine answers below retention floor or publication event log pruned/compacted under `D-30` | Missed changes, catalog/backup divergence, silent duplicate/splice | `resync_required` refusal without cursor advance for retention floor or pruned event-log cursor (`publication_event_log_rows_max = 10000`, `publication_event_log_bytes_max = 67108864`, configurable, with pruning/compaction); caller discards incremental state and rebuilds from full export; no silent gap | SYN-UT-40, SYN-UT-62, SYN-UT-67, SYN-UT-70 | `ATK-E2E-06` (AV-11) | SYN-IT-21, SYN-IT-33 — covered |
| SYN-LV-05 | Wire-contract misuse or compromised engine response: wrong format/version/wiki/limit/counts/item/retry/SSE/409 | Tampered or compromised engine answers with malformed contract objects, wrong ownership conflict, non-monotonic SSE, retry loops | Corrupt snapshot, overwrite of settings ownership, protocol confusion | Fail-closed structural validation and canonical mapping: `validation_error` (with subject/field), `cursor_invalid`, `payload_too_large`, `wiki_not_found`; settings 409 maps to `settings_ownership_conflict` (field `settingKey`) without overwrite; page counts reconciled; upstream errors map only to canonical names; no raw engine body surfaced | SYN-UT-22, SYN-UT-23, SYN-UT-24, SYN-UT-25, SYN-UT-26, SYN-UT-27, SYN-UT-28, SYN-UT-29, SYN-UT-30, SYN-UT-31, SYN-UT-32, SYN-UT-33, SYN-UT-34, SYN-UT-41, SYN-UT-42, SYN-UT-43, SYN-UT-44, SYN-UT-45, SYN-UT-46, SYN-UT-47, SYN-UT-48, SYN-UT-49, SYN-UT-50, SYN-UT-51, SYN-UT-53, SYN-UT-56, SYN-UT-63, SYN-UT-64, SYN-UT-65, SYN-UT-66, SYN-UT-68, SYN-UT-69 | `ATK-E2E-08` (AV-15) | SYN-IT-10, SYN-IT-11, SYN-IT-12, SYN-IT-13, SYN-IT-16, SYN-IT-25, SYN-IT-26, SYN-IT-27, SYN-IT-31, SYN-IT-34, SYN-IT-35, SYN-IT-36 — covered |
| SYN-LV-06 | Engine process-seam violation, linked engine import, or hidden import fallback | Deployment/dependency changes link Gnosis as a library or code invokes an import route/fallback | AGPL/licence boundary breach; false per-wiki restore promise; engine state corruption | HTTP-only adapter over separate process; no library link/imports; `fault.gnosis.import` never invoked in P1; export refusal/deferral never falls back to import; `D-16`, `EX-06` | SYN-UT-56 | `ATK-E2E-08` (AV-15) | SYN-IT-31 — covered |
| SYN-LV-07 | Secret, token, raw cursor/bookmark, settings value, item content, host path or stack trace leaked via logs/errors | Log observer reads host logs/refusal results; sentinel values planted in inputs/responses | Credential/capability/data disclosure (cross-component `AV-01`) | Canonical structured log fields with allowlisted redacted `detail`; refusal results carry only `refusal`/`field`/`subject`; never-log list enforced; no stack traces to clients | SYN-UT-55 and log assertions in every refusal row | `ATK-E2E-08` (AV-01; also cross-ref `ATK-E2E-01`) | SYN-IT-32 — covered |
| SYN-LV-08 | Resource exhaustion via unbounded retry/restart/cursor loop, endless distinct cursors, unbounded SSE or oversized staging/depth | Engine returns repeated drift/retry pages/endless distinct advancing cursors/unbounded SSE; caller sends deeply nested or oversized settings/export input | CPU/memory/stack exhaustion causing denial of service or crash | Bounded restart budget; staged export bytes/pages bounded by `gnosis_export_staged_bytes_max` / `gnosis_export_pages_max` (breach discards staging -> `payload_too_large`); change batches bounded by `gnosis_change_batch_events_max` / `gnosis_change_batch_bytes_max` (breach discards partial batch -> `payload_too_large`, no cursor advance); publication event log bounded by `D-30` (`publication_event_log_rows_max = 10000`, `publication_event_log_bytes_max = 67108864`, configurable) with pruned-cursor `resync_required`; loop/repeated-cursor detection; bounded retries; depth-bounded JSON validation; settings `settings_record_bytes_max` / `settings_live_keys_max`; accepted `D-22` pagination handles large documents with no per-page byte bound (`gnosis_export_page_bytes_max` is `not_applicable`); no unbounded queue/loop | SYN-UT-24, SYN-UT-36, SYN-UT-37, SYN-UT-47, SYN-UT-48, SYN-UT-52, SYN-UT-63, SYN-UT-64, SYN-UT-65, SYN-UT-66, SYN-UT-70 | `ATK-E2E-07` (AV-10) | SYN-IT-15, SYN-IT-16, SYN-IT-20, SYN-IT-26, SYN-IT-34, SYN-IT-35 — covered |
| SYN-LV-09 | Settings ownership overwrite on 409 conflict | Caller writes different `schemaId` under a live key; adapter might overwrite or silently transfer ownership | Ownership takeover, policy corruption | Upstream 409 mapped to canonical `settings_ownership_conflict` (field `settingKey`); no overwrite/no mutation; ownership only via retire + declare; no `/changes` row | SYN-UT-49 | `ATK-E2E-08` (AV-15) | SYN-IT-27 — covered |
| SYN-LV-10 | Export/settings/change-feed reads mutate engine state or advance feed cursor | Engine fixture checks `/changes` rows created/revision/cursor counters around reads incl. aborted/floor SSE | Spurious change events, cursor drift, derived copy treated as writer | GET-only reads; settings bookmark never feed cursor; no `/changes` row creation/revision bump/cursor advance beyond returned events; side-effect-free read assertions on happy/aborted/retention-floor paths | SYN-UT-57, SYN-UT-67 | `ATK-E2E-08` (AV-15) | SYN-IT-30 — covered |
| SYN-LV-11 | Export page counts spoof/mismatch or skipped/repeated ordinal accepted | Misbehaving engine supplies `counts` inconsistent with known-kind items or non-contiguous cursor ordinal | False snapshot counts/provenance; duplicate or skipped items | Exact requested-next cursor ordinal check; known `document`/`fact` counts reconciled with page `counts`; mismatch refuses `cursor_invalid` or `validation_error` (field `cursor`/`counts`) and discards staging | SYN-UT-68, SYN-UT-69 | `ATK-E2E-06` (AV-11) | SYN-IT-36 — covered |

Canonical vector ownership note: `AV-10`, `AV-11` and `AV-15` are owned or
co-owned by `gnosis-sync` per `registry.json`; `AV-01` is owned by
`identity-tenancy`, `deployment-licence` and `service-api`, and `gnosis-sync`
participates only as a log/error redaction control (its `AV-01` coverage
supports `ATK-E2E-08` and `ATK-E2E-01` without claiming ownership).

## 3. Required control assertions

### Happy-path / control assertion

A test suite that refuses everything must fail. The control assertions are:

- A valid multi-page export with one agreeing watermark, exact ordinal cursor
  progression and matching page counts returns `status:'ready'` with provenance
  (`wiki`, `watermark`, `formatVersion`, per-item revisions, counts) and creates
  no `/changes` row (`SYN-UT-01`, `SYN-UT-02`, `SYN-UT-57`; `SYN-IT-01`,
  `SYN-IT-30`).
- Unknown item kinds are accepted and ignored, not refused
  (`SYN-UT-04`; `SYN-IT-03`).
- Valid change-feed batches return ordered events and a bound monotonic cursor
  without engine side effects (`SYN-UT-09`, `SYN-UT-10`, `SYN-UT-67`; `SYN-IT-04`,
  `SYN-IT-30`).
- Valid settings records round-trip opaquely, same-schemaId replace and
  retire+declare succeed (`SYN-UT-11`, `SYN-UT-12`, `SYN-UT-13`; `SYN-IT-05`,
  `SYN-IT-06`).
- Additive backup path on upstream outage returns `ok:true` with
  `status:'deferred'` and `refusal:'upstream_unavailable'`, not an error
  (`SYN-UT-28`, `SYN-UT-59`; `SYN-IT-19`), while direct paths return the
  canonical refusal.

### Malformed/invalid negative assertion

Every malformed/invalid case in the `SYN-UT-nn` malformed/negative rows
(`SYN-UT-15` through `SYN-UT-54`, plus `SYN-UT-63` through `SYN-UT-69`) and the
`SYN-IT-nn` invalid/bound rows (`SYN-IT-07` through `SYN-IT-13`, `SYN-IT-16`,
`SYN-IT-20` through `SYN-IT-28`, `SYN-IT-32`, `SYN-IT-34` through `SYN-IT-36`)
asserts the canonical refusal name (`validation_error`, `cursor_invalid`,
`payload_too_large`, `settings_ownership_conflict`, `resync_required` as
applicable), no persistent state mutation, staging/partial-batch discarded, no
artifact/cursor/bookmark/record change, and no uncaught throw or unhandled
rejection. No wildcard expectation is accepted.

### Error-log verification

Every refusal/deferral emits exactly one structured host log with the canonical
schema: `level`, `subsystem:'gnosis-sync'`, `event`, `operation`, `refusal`,
`correlationId`, `requestId`, `subject`/`field` where applicable, and redacted
allowlisted `detail`. `SYN-UT-55` / `SYN-IT-32` perform the sentinel redaction
audit across the refusal matrix; expected severities are `warn` for client
malformed/input/cursor/shape/bound-breach/retention-floor/ownership-conflict/
deferred cases and `error` for direct upstream unavailable and internal errors.
Settings ownership conflict logs `refusal:'settings_ownership_conflict'` with
`field:'settingKey'` (no invented subject). Never logged:
secrets, tokens, cookies, capability material, raw host paths/DSNs, request/
response bodies, item/document/fact content, settings values, raw opaque
cursors/bookmarks, upstream raw error bodies, stack traces to clients.

### Accepted exceptions (exact references)

- **`EX-02`** — *Remote unavailability degrades rather than errors for additive
  paths* (`D-15`). Narrow surface: only the additive backup path
  (`pullExportSnapshot` with `posture:'additive'`) may return `deferred` with
  `refusal:'upstream_unavailable'`; direct client calls to unavailable services
  still return `upstream_unavailable` (`SYN-UT-28`, `SYN-UT-59`; `SYN-IT-19`).
  Owner: `backup`, `gnosis-sync`, `service-api`. Recheck trigger: availability
  expectations or backup guarantee wording change.
- **`EX-06`** — *Whole-store restore is the only restore until Gnosis import
  lands* (`D-16`). Narrow surface: restore/import path; `gnosis-sync` P1 has no
  import operation, never invokes import, and makes no per-wiki restorable
  backup claim (`SYN-UT-56`; `SYN-IT-31`). Owner: `backup`, `gnosis-sync`.
  Recheck trigger: Gnosis import proposal/route lands.
- **`EX-07`** — *P3 crawl/mine features are out of P1*: only to confirm this
  component does not assume crawler/enrichment endpoints; no P3 behavior is in
  scope here.

Accepted rulings are not exceptions (binding behavior, no exception claimed):
`D-22` — pagination handles large documents, no write-side per-document body
cap, `gnosis_export_page_bytes_max` is `not_applicable`, item and total
staging/page bounds apply; `D-17` — 30-day configurable soft-delete window
(`retention_window_days = 30`) then hard-delete/rotation, gnosis-sync retains no
durable state and cleans ephemeral staging; `D-19` — real-time publication
outbox stream (`change_event_max_delay_seconds = 0`) with batched notifications
(`notification_batch_delay_seconds = 300` default), while gnosis-sync `/changes`
cursor discipline stays pull-based (`D-13`); `D-30` — publication event log
bounded at `publication_event_log_rows_max = 10000` and
`publication_event_log_bytes_max = 67108864` (baseline/configurable) with
pruning/compaction and explicit pruned-cursor `resync_required`.

## 4. Cross-references

- Global trust boundaries and attacker profiles:
  `strata/L1/attack-surface-analysis.md` §1–§2.
- Global vectors and batteries: `strata/canonical/registry.json` (rendered in
  `strata/canonical/generated/registry.md`); specifically `AV-10`, `AV-11`,
  `AV-15` (owned/co-owned) and `AV-01` (redaction control), with batteries
  `ATK-E2E-06`, `ATK-E2E-07`, `ATK-E2E-08` (and cross-reference `ATK-E2E-01`).
- E2E flow and parity classes: `strata/L1/e2e-test-plan.md` (`E2E-01`,
  `E2E-02`, `E2E-08`, `E2E-10`, `E2E-11`; `P1-PARITY`, `P1-EXTERNAL`).
- Oracle/refusal expectations: `strata/L1/oracle-and-exceptions.md` §1 and
  `strata/canonical/refusals.json`, `limits.json`, `contracts.json`.
