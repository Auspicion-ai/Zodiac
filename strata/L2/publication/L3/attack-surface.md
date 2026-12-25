# L3 — `publication` attack surface

**Component:** `publication` (prefix `PUB`, wave 4)
**Design:** `strata/L2/publication/L3/design.md`
**Global references:** `strata/L1/attack-surface-analysis.md` and canonical
`strata/canonical/registry.json` (`AV-01`–`AV-18`, `ATK-E2E-01`–`ATK-E2E-10`).
No new global IDs. All rulings `D-01`–`D-30` accepted.

## 1. Trust boundaries, assets, attacker capabilities and preconditions

| Boundary | Assets | Controls |
| --- | --- | --- |
| Caller/shell ↔ `PublicationPort`/`DiscoveryPort` | publication flag/record, pending transition, durable closure/tombstone, fact-sheet/citable, deletion gate, outbox feed/notifications | Authority revalidated; public no-authority lookups/gates collapse private/unknown/ deleted to identical `not_published`; client-encrypted -> `encryption_lift_required`; no routes/tools exposed by publication (`service-api` owns D-24) |
| `publication` ↔ `CatalogPort` | `public_catalog` projection, deletion, quarantine | Only publication calls `projectPublicCatalog(decision:'published')`/orchestrates `deleteWikiCatalog`; per-wiki fence + post-check + compensating delete; D-23 no external private indexing/count floor; catalog refusals propagated; restore quarantine via D-27 |
| `publication` ↔ `GnosisExportPort` | change-feed cursor/floor, outbox events | Pull `pullChangeBatch`; caller cursor validated before ingestion; real-time outbox stream D-19 (`change_event_max_delay_seconds=0`); raw payload discarded; bounded rows/bytes D-30; resync baseline reset |
| `publication` ↔ `IdentityPort`/`KeyCustodyPort` | ACL authority, encryption level/lift, tenant deletion, restore authority, key metadata | Metadata-only `getKeyRecord`; no unwrap/`releaseEscrowKey`; D-25 `encryption_lift_required`; D-27 system/operator restore authority; D-17 finalize after window |
| `publication` ↔ `BackupRepositoryPort` | deleted-wiki backup generations | Only at/after `earliestFinalizeAt` via `pruneSnapshots(mode:'deleted_wiki_generations')`; early finalize `forbidden` subject `deletion.retention_window`; generations remain until purge succeeds |
| `publication` ↔ Solomon discovery plane | advertisement record, vector opt-out | Publication/vector gates consulted; explicit `advertiseVectors`; advertise/withdraw/delete fenced + compensation; failure `withdraw_pending`; private-never-published deletion zero calls; client-encrypted `encryption_lift_required` |
| `publication` ↔ interlink/`CrossInstanceTransportPort` | public gate/tombstone consultation | Authority-free `checkPublicPublicationGate` paths searchability/reference/citation/vector_egress; no substitution citation for vector_egress; `getPublicationTombstone` durable tombstone; no interlink callback; bounded propagation audit |
| `publication` store ↔ tenant DB | publication/tombstone/outbox/notification/sweep/restore-directive records | Publication-owned tenant store; per-wiki fence + revision/attempt fencing; no sibling reads; no raw paths/content/counts; bounded event log |

Assets: publication truth and one-way/brake invariant; durable closure/tombstone
and deletion gate (`PublicationDeletionGate` bound to wiki/tenant); private wiki
existence/content; external indexing separation (no private contribution, no
count floor); public fact-sheet/citation integrity; real-time outbox integrity
and bounded log; batched notifications separated from events; Solomon
advertisement correctness; restore public-gate closure for all affected wikis;
secrets/credentials never logged/stored.

Attacker profiles: unauthenticated internet caller (public gate/citation/
availability/tombstone probes, malformed inputs, rate limits); mistaken/
malicious tenant member (unauthorized publish/cancel/delete/advertise, repeated
publish); published-wiki peer/network observer (live-link/feed observation,
timing); compromised/malicious dependency operator (malformed/error/timeouts);
malformed-input/soak attacker (oversize/nested/cursor/event-log cap breach);
concurrent/racy caller (publish-delete, advertise-delete, projection-delete,
gate-vs-catalog, concurrent sweep); MCP/surface attacker (service-api-owned
D-24 carve-out, publication exposes no route/tool).

## 2. Local vector table mapped to canonical global IDs

Every negative case asserts canonical refusal, one structured redacted host log
(`level`, `subsystem:'publication'`, `event`, `operation`, `refusal`,
`correlationId`/`requestId`, `subject`/`field`, redacted `detail` within
`log_detail_bytes_max`), no persistent mutation and no uncaught throw/unhandled
rejection. Happy-path controls prevent refuse-all implementations.

| Local vector | Global AV | Capability / preconditions | Impact | Mitigation / canonical refusal | Unit tests | Battery | Integration anchor |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Secret/key/token/path leakage via publication logs/errors/records | `AV-01` | Malformed/dependency error with tokens/keys/escrow/paths/bodies | Exfiltration | Allow-list fields, `log_detail_bytes_max`; metadata-only keys; never-log list; canonical refusals | UT-52, UT-163, UT-168 | `ATK-E2E-08` (`ATK-E2E-01` secondary) | PUB-IT-25, PUB-IT-81, PUB-IT-82, PUB-IT-83; covered |
| Private-wiki existence/content oracle via public gate/citation/availability/tombstone/feed/discovery | `AV-03` | Caller compares private vs unknown/deleted/ pending responses | Existence/content disclosure | Public lookups/gates return identical `not_published` for private/unknown/pending/deleting/deleted; authority ops bind wiki -> `wiki_not_found`; no data/counts; client-encrypted `encryption_lift_required` | UT-40, UT-60, UT-65, UT-68, UT-70, UT-81, UT-83, UT-91, UT-93, UT-129, UT-169 | `ATK-E2E-02` | PUB-IT-02, PUB-IT-29, PUB-IT-34, PUB-IT-35, PUB-IT-48, PUB-IT-49, PUB-IT-50, PUB-IT-94, PUB-IT-95; covered |
| External private indexing or aggregate side-channel | `AV-04` | Caller probes external/public catalog/aggregates/publication surfaces | Inference of private content/counts | D-23 private wikis not externally indexed; `public_catalog` only externally indexable published `public`-level rows; external aggregates contain no private contribution; no count-floor suppression exists; publication surfaces no counts | UT-32, UT-164, UT-170 | `ATK-E2E-02` | PUB-IT-11, PUB-IT-88; covered |
| Unauthorized, accidental or repeated publication | `AV-06` | Member lacking publish; mistaken owner; duplicate/concurrent publish; client-encrypted publish attempt | Unauthorized publication, duplicate effects | Two-step request/confirm + cancellation delay D-18 (`publication_confirm_delay_seconds=86400`); cancel within delay; complete early `validation_error` publishAfter; cancel late `publication_irreversible`; `wiki.publish` authority; idempotent complete; conditional commit/fence; client-encrypted `encryption_lift_required` | UT-03, UT-04, UT-45–58, UT-145–147, UT-162, UT-163, UT-171 | `ATK-E2E-03` | PUB-IT-01, PUB-IT-04, PUB-IT-18, PUB-IT-25, PUB-IT-54, PUB-IT-55, PUB-IT-80, PUB-IT-81, PUB-IT-84, PUB-IT-85, PUB-IT-90, PUB-IT-91, PUB-IT-101–103; covered |
| Public-to-private bypass, residual searchability, projection reinsert or premature hard-delete | `AV-07` | Unpublish/hide attempts; projection/advertise races; deletion outage; before-window finalize; restore partial/race | Wiki remains visible/rows reinserted/premature deletion/restored public exposure | No unpublish; durable closure/tombstone before sweep; pre/post availability; fenced projection + compensating delete; D-17 30-day soft-delete window; early finalize `forbidden` subject `deletion.retention_window`; D-29 tombstone propagation/lazy audit; D-27 restore closure only with validated identity `RestoreAuthorization` (system_operator/active/unexpired/restoreId/exact affectedWikiIds) fail-closed; concurrent sweep idempotent | UT-19–23, UT-27–30, UT-46–48, UT-72–74, UT-116, UT-123, UT-124, UT-145–154, UT-160, UT-161, UT-166–167, UT-172, UT-187–189 | `ATK-E2E-03` | PUB-IT-16–19, PUB-IT-54, PUB-IT-55, PUB-IT-59–61, PUB-IT-67, PUB-IT-68, PUB-IT-75–77, PUB-IT-86, PUB-IT-89, PUB-IT-92, PUB-IT-93, PUB-IT-96–100, PUB-IT-106, PUB-IT-107; covered |
| Restore quarantine bypass or restored public-gate exposure | `AV-12` | Restore path/operator restore authority forged/malformed/expired/wrong-kind/incomplete affectedWikiIds; partial persistence failure; release before catalog reconcile | Restored wiki becomes publicly visible before quarantine/public-gate closure | Publication validates identity `RestoreAuthorization` (`authorityKind:'system_operator'`, state active, unexpired, restoreId match, non-empty unique exact affectedWikiIds coverage); malformed -> `validation_error` field `restoreAuthorization`, scope/expiry/coverage mismatch -> `forbidden` subject `restore.authority`, no mutation; durable closures for all affected wikis before visibility; partial `complete:false` fail-closed; release only after catalog reconcile (`quarantined` propagated); no cross-tenant transaction atomicity claim | UT-124, UT-166, UT-187, UT-188, UT-189 | `ATK-E2E-06` | PUB-IT-96–99, PUB-IT-106, PUB-IT-107; covered |
| Solomon discovery bypass, advertise/delete race or false withdrawal | `AV-08` | Private/pending/deleting/client-encrypted advertise; adapter failure; concurrent advertise/delete; private deletion | Private/deleted wiki advertised/orphan; false withdrawn | Discoverability + vector gates; explicit `advertiseVectors`; client-encrypted `encryption_lift_required`; per-wiki fence + post-call revalidation/conditional save + compensating withdraw; public withdrawal on deletion; failure keeps `withdraw_pending`; private-never-published zero Solomon calls | UT-31–36, UT-129–135, UT-142, UT-143, UT-148–150, UT-173 | `ATK-E2E-04` | PUB-IT-10–15, PUB-IT-17, PUB-IT-28–32, PUB-IT-51, PUB-IT-56–58, PUB-IT-69, PUB-IT-70, PUB-IT-83; covered |
| Live-link/published-feed existence/liveness leak | `AV-09` | Published peer observes feed/event timing; tries private feed/citation | Existence/liveness disclosure | Published public-level feed only; trigger metadata only; private/unknown identical `not_published`; real-time event timing accepted/disclosed under EX-04; batched notifications distinct; tombstone consulted by interlink | UT-14–16, UT-18, UT-25, UT-26, UT-155, UT-156, UT-165, UT-174 | `ATK-E2E-05` | PUB-IT-05, PUB-IT-06, PUB-IT-36, PUB-IT-78, PUB-IT-86, PUB-IT-94, PUB-IT-95, PUB-IT-100; covered |
| Malformed, oversized, recursive input, stale cursor stuck or unbounded store | `AV-10` | Malformed/nested/oversize/out-of-range/malformed cursor/cap breach/stale head | Crash/mutation/resource exhaustion/stuck resync/unbounded log | Closed shapes; body/correlation/log/timeout/rate limits; cursor validation before ingestion (`cursor_invalid`/`resync_required` no mutation); explicit `resyncPublishedFeed` without stale since; D-30 row/byte caps prune/compact + rebuild; bounded sweep/pulls; no recursion/unbounded queue/throw | UT-17–18, UT-38–44, UT-51, UT-59, UT-64, UT-69, UT-75, UT-79–80, UT-84, UT-87–90, UT-97–108, UT-139, UT-157–159, UT-175, UT-181–186 | `ATK-E2E-07` | PUB-IT-22–24, PUB-IT-30, PUB-IT-33, PUB-IT-37–47, PUB-IT-52, PUB-IT-72–74, PUB-IT-79, PUB-IT-87, PUB-IT-104; covered |
| MCP carve-out/D4 parity bypass | `AV-17` | MCP caller with altered `surface` or insufficient authority | Extra capability/security config via MCP | Publication exposes no route/tool; service-api owns D-24 surface/carve-out; `surface` never grants authority; all mutations revalidate identity action | UT-176 | `ATK-E2E-09` | PUB-IT-05, PUB-IT-06, PUB-IT-53; covered |
| Event-feed/notification timing side-channel | `AV-18` | Observer correlates real-time events/notification batching; caller cadence override | Editing cadence/liveness inference | Real-time outbox event timing accepted/disclosed EX-04 D-19; batched notifications separate delay (300s default); no caller cadenceOverride (`validation_error`); deterministic clock; monotonic sequence/cursor | UT-14–16, UT-18, UT-88, UT-139, UT-155–159, UT-177 | `ATK-E2E-10` | PUB-IT-05, PUB-IT-06, PUB-IT-36, PUB-IT-39, PUB-IT-72–74, PUB-IT-78, PUB-IT-79, PUB-IT-87, PUB-IT-104, PUB-IT-105; covered |

## 3. Happy-path control, malformed negative and error-log verification

- **Happy controls:** PUB-IT-01 (two-step publish + projection + fact sheet),
  PUB-IT-05/06/36/78/105 (real-time outbox and batched notifications),
  PUB-IT-08/09/94/95 (citation/public gate/tombstone), PUB-IT-10/11
  (discovery advertise), PUB-IT-16/17/86/92/93/100 (deletion, retention window,
  tombstone propagation), PUB-IT-96–99/106 (restore closure/release/authorization),
  PUB-IT-88 (external indexing/no count floor), PUB-IT-89 (deletion gate). All parity
  `P1-PARITY` (configurable operational defaults keep self-instantiated
  equivalent).
- **Malformed negative:** every malformed/invalid row in
  `integration-cases.md`/`unit-tests.md` asserts exact canonical refusal
  (including `encryption_lift_required`, `cursor_invalid`, `resync_required`,
  `forbidden` subject `deletion.retention_window`, `validation_error`
  publishAfter/transition/to/state), exact field/subject, inert state, no throw.
- **Error-log verification:** one structured log per refusal/fault with
  canonical fields, severity `warn` for client/state/retention/encryption/cursor/
  floor refusals and `error` for `upstream_unavailable`/`internal_error`/faults;
  redacted detail within `log_detail_bytes_max`; no secrets/tokens/keys/escrow/
  paths/bodies/raw payloads/counts/stack traces. No unresolved-policy logs remain.
- **Cross-references:** `strata/L1/attack-surface-analysis.md` §1–§4,
  `strata/L1/e2e-test-plan.md` §2/§3, batteries `ATK-E2E-02`–`05`, `07`–`10`.

## 4. Accepted exceptions (exact references)

- **`EX-03` — Publication deletion is irreversible and publication has no undo**
  (`strata/L1/oracle-and-exceptions.md` §2 EX-03; D-03, D-18). Narrow surface:
  published wiki no published→private; tests for `publication_irreversible` and
  deletion sweep only (`PUB-IT-18`, `PUB-IT-91`, `PUB-UT-47`, `PUB-UT-58`).
- **`EX-04` — Live links and published-wiki change feeds leak existence and
  liveness** (`strata/L1/oracle-and-exceptions.md` §2 EX-04; broadened to
  published-wiki change-feed observation; D-19 real-time outbox timing is
  accepted and disclosed). Narrow surface: live-link consumption and
  published-wiki feed observation between published peers; never private wikis
  or unrelated surfaces (`PUB-IT-36`, `PUB-IT-78`, `PUB-UT-155`, `PUB-UT-174`).
- **`EX-05` — Embedding comparison remains speculative, not available**
  (`strata/L1/oracle-and-exceptions.md` §2 EX-05; D-06, D-20). Narrow surface:
  compacted-embedding comparison; tests assert absence only (`PUB-IT-11`,
  `PUB-UT-32`).
- **`EX-06` — Whole-store restore is the only restore until Gnosis import
  lands** (`strata/L1/oracle-and-exceptions.md` §2 EX-06; D-16, D-08). Narrow
  surface: restore path only; quarantine/restore public-gate tests cite D-08/
  D-27, not EX-06 as a private-index exception; publication assumes no per-wiki
  import. (`PUB-IT-63`, `PUB-IT-65`, `PUB-IT-96`–`99` cite D-27/D-08.)
