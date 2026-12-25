# L3 — `catalog` attack surface

**Component:** `catalog` (prefix `CAT`, wave 2)
**Global references:** `strata/L1/attack-surface-analysis.md`,
`strata/L1/e2e-test-plan.md`, canonical `AV-xx`/`ATK-E2E-nn` in
`strata/canonical/registry.json`, canonical refusals/limits/faults in
`strata/canonical/*.json`, accepted exceptions in
`strata/L1/oracle-and-exceptions.md`, and accepted decisions `D-01`–`D-30`
(2026-12-23 rulings applied).
**Contract/design:** `strata/L2/catalog/interface.md`,
`strata/L2/catalog/L3/design.md`.

## 1. Trust boundaries, assets and attacker capabilities

### 1.1 Trust boundaries and assets

| Boundary | Assets | Notes |
| --- | --- | --- |
| Client/shell ↔ `service-api` ↔ `CatalogPort` | query results, cursors, request metadata, correlation ids | External auth/refusal/log envelope is `service-api`; catalog receives resolved authority/authorization only, never raw session/token/request bodies; refusals structured/redacted. |
| `CatalogPort` ↔ tenant database | private rows, payloads, embeddings, generations, watermarks, closure/quarantine/deletion state | Forced RLS every private table; transaction-local tenant context from `ResolvedAuthority`; no caller locator/DSN; public reader role cannot reach private tables; durable closure/directive tables enforce fail-closed. |
| Catalog ↔ `public_catalog` | externally indexable published `public`-level rows, public embeddings, `public_catalog_closure` | Separate table/role boundary; presence = listable; only publication-gated projection writes; private wikis contribute nothing; no count floor (`D-23`); quarantine/deletion closes and removes rows atomically. |
| Catalog ↔ catalog directory | wiki→tenant opaque locator, schema version, lifecycle state | Internal control-plane role only (`catalog_directory_rw`), no tenant/public direct grant; remember on authorized writes/projection, tombstone on deletion, forget on drop; missing/drifted/stale/tombstoned/forgotten fails closed `not_published`; ownership/routing per accepted `D-26`. |
| Catalog ↔ `IdentityPort` | authority binding, ACL rows, tenant DB locator, `RestoreAuthorization`, missing-ACL default | Revalidates authority/ACL every operation; missing ACL reads private; never re-implements roles/lift; system/operator `RestoreAuthorization` must cover every affected wiki (`D-27`), unauthorized -> `forbidden` `subject:'restore.authority'`; no cross-tenant transaction atomicity. |
| Catalog ↔ `KeyCustodyPort` | key record metadata/encryption level/state | Metadata-only `getKeyRecord`; no `releaseEscrowKey`/plaintext keys/escrow material; client-encrypted indexing refused `encryption_lift_required` (`D-25`). |
| Catalog ↔ `GnosisExportPort` | export snapshots, provenance, change batches, feed cursor | Process seam only; no engine library link; watermark discipline and `resync_required`; opaque event payload never interpreted as items; no point-in-time read; pagination handles large docs, no per-page byte cap (`D-22`), staging bounds upstream-enforced. |
| Catalog ↔ publication public gate probe / caller | publication decision `published`/`private`, authority-free availability/searchability/vector-egress/tombstone probe, projected rows | Publication is the single gate (`D-26`); catalog cannot import `PublicationPort` (cycle); composition injects `PublicCatalogGateProbe`; catalog never infers publication; only public-level published rows projected. |
| Catalog ↔ logs/observability | refusal records, operation metadata | Canonical schema; redacted detail bounded by `log_detail_bytes_max`; never logs payloads, vectors, tokens, keys, locators/host paths, counts, stack traces. |

### 1.2 Attacker profiles and preconditions

- **Unauthenticated internet caller** — probes public search, unknown wiki ids,
  malformed/oversized queries, count differences, response shape/timing.
- **Malicious/mistaken tenant member** — holds one tenant/wiki authority,
  attempts cross-tenant reads, RLS bypass, public projection of private wiki,
  oversized payloads, watermark/delta manipulation.
- **Revoked/stale capability holder** — attempts continued private query/
  mutation after ACL/capability revocation; `IdentityPort` revalidation refuses.
- **Malicious published-wiki peer/public observer** — probes public tier for
  private existence/content, vectors, aggregates, residual deleted rows,
  quarantine disclosure, encryption status.
- **Compromised storage/operator** — attempts cross-tenant private reads,
  tamper watermarks/generations/projection/tombstone, extract key/log material.
- **Malformed-input attacker** — wrong shape/type/missing/extra keys, invalid
  cursors/limits, oversized bodies/envelopes, deep nesting, unknown kinds,
  invalid embeddings, upstream malformed/oversized snapshots.
- **Network/timing observer** — observes query timing/response shape/count
  differences/refresh cadence; catalog emits no change-event feed.

## 2. Local vector table mapped to canonical `AV-xx`

Unit test IDs are `CAT-UT` cases; integration anchors are `CAT-IT` cases.
Batteries are canonical `ATK-E2E-nn`.

| Local vector (capability/preconditions) | AV | Impact | Mitigation / canonical refusal | Unit test ID | Battery | Integration anchor / review status |
| --- | --- | --- | --- | --- | --- | --- |
| Cross-tenant private read by direct SQL/port with another tenant/wiki authority | `AV-02` | Tenant data disclosure/corruption | Forced RLS (`ENABLE`+`FORCE`, no `BYPASSRLS`), transaction-local tenant context from `ResolvedAuthority`, `wikiId`/tenant binding, opaque locator only; refusal `wiki_not_found` | CAT-UT-61, CAT-UT-62 | `ATK-E2E-01` | CAT-IT-17, CAT-IT-32 covered |
| Tenant-database confusion or caller-supplied locator/DSN | `AV-02` | Cross-tenant access | Authority-derived tenant DB resolution; extra/locator fields `validation_error`; no host path/DSN logged | CAT-UT-32, CAT-UT-60 | `ATK-E2E-01` | CAT-IT-17 covered |
| Directory poisoning/missing/drifted/stale/tombstoned/forgotten entry | `AV-02`/`AV-03` | Cross-tenant access or existence disclosure | Internal least-privilege directory; opaque locator; remember/tombstone/forget lifecycle; all bad states fail closed uniform `not_published`; no private-table open; per accepted `D-26` | CAT-UT-32, CAT-UT-60, CAT-UT-86 | `ATK-E2E-01`/`ATK-E2E-02` | CAT-IT-45 covered; D-26 accepted |
| Private wiki existence/content oracle via public query/refusal/aggregate | `AV-03` | Disclosure of private wiki existence/content | Private wikis not externally indexed (`D-23`); public tier only externally indexable published `public`-level rows; authority-free gate/tombstone returns identical `not_published` for unknown/private/awaiting-confirmation/deleting/deleted; uniform public empty `{items:[],total:0}` for published zero-match; public reader no private privileges; local closure/tombstone checked in transaction | CAT-UT-63, CAT-UT-64, CAT-UT-82, CAT-UT-85, CAT-UT-86, CAT-UT-89 | `ATK-E2E-02` | CAT-IT-10, CAT-IT-35, CAT-IT-37, CAT-IT-32, CAT-IT-42, CAT-IT-45 covered |
| Private rows exposed by filtering bug/projection without publication decision | `AV-03` | Leak of non-listable rows | Separate public table/role; no filtering; `decision:'private'` -> `not_published` preserving public rows; `published` requires `wiki.publish`, ACL-present, open closure, no tombstone, public-level; only published public-level rows projected; private wikis contribute nothing | CAT-UT-07, CAT-UT-41, CAT-UT-81, CAT-UT-84 | `ATK-E2E-02` | CAT-IT-09, CAT-IT-19, CAT-IT-25, CAT-IT-41, CAT-IT-49, CAT-IT-50 covered |
| Client-encrypted wiki indexed/queried/stored as plaintext/vectors or published | `AV-03`/`AV-04` | Content/vector disclosure or invalid indexing | D-25 backup-only: indexing/rebuild/sync/private query/public projection refuse `encryption_lift_required` `field:'encryptionLevel'`; public query gate propagates `encryption_lift_required`; zero rows/vectors; identity-owned lift required; post-lift normal public rules | CAT-UT-83, CAT-UT-84 | `ATK-E2E-02` | CAT-IT-41 covered |
| Missing ACL defaults public | `AV-12` | Private row exposure | Missing ACL row (`row:null/defaultVisibility:'private'`) never grants private read/projects public; refusals `wiki_not_found`/`not_published`; missing ACL blocks quarantine release; `getCatalogState` missing ACL refused | CAT-UT-33, CAT-UT-34, CAT-UT-35, CAT-UT-75 | `ATK-E2E-06` | CAT-IT-18, CAT-IT-19, CAT-IT-34, CAT-IT-43 covered |
| Restore quarantine bypass, cross-tenant restore, or query before reconcile | `AV-12` | Restored/unreconciled rows exposed or cross-tenant write | D-27 system/operator `RestoreAuthorization` covering affected wikis; durable directive/public closure persisted before visibility; authority-independent quarantine; unauthorized/coverage failure `forbidden` `subject:'restore.authority'` no mutation; public gate/closure `not_published`; private `quarantined`; reconcile ACL+refresh; no cross-tenant transaction atomicity claim | CAT-UT-42, CAT-UT-43, CAT-UT-44, CAT-UT-45, CAT-UT-46, CAT-UT-74, CAT-UT-87, CAT-UT-94 | `ATK-E2E-06` | CAT-IT-11, CAT-IT-27, CAT-IT-28, CAT-IT-34, CAT-IT-48, CAT-IT-52 covered |
| Aggregate count side-channel / private contribution to external aggregates | `AV-04` | Disclosure of private match count/membership | D-23: no count floor (`catalog_count_floor` `not_applicable`), no suppression config/evaluator; `total` plain integer over queried tier; public aggregates count only public-level public rows with zero private contribution; public tier cannot query/count private matches; private search inside authorized tenant only | CAT-UT-15, CAT-UT-65, CAT-UT-66, CAT-UT-88 | `ATK-E2E-02` | CAT-IT-36, CAT-IT-50 covered |
| Vector egress/membership oracle or comparison over private content | `AV-04` (with `D-06`) | Vector/content disclosure or membership oracle | Private queries never return `embedding`; private vector request `validation_error`; public `includeVectors:true` requires publication `vector_egress` gate and reads only `public_catalog`; no embedding-comparison operation (`EX-05`, `D-20` research gate accepted; absence-only); ordinary within-wiki stored-vector search distinct/bounded | CAT-UT-55, CAT-UT-67, CAT-UT-68, CAT-UT-78 | `ATK-E2E-02` | CAT-IT-37 covered; `EX-05` absence asserted |
| Residual public searchability/half-withdrawn deletion/pre-window purge | `AV-07` | Deleted/private data remains searchable or purged early | D-26 authority-free public gates/tombstone + local durable tombstone/closure in public read transaction; `markWikiDeleting`/`deleteWikiCatalog` withdraw public rows immediately, hide private, retain hidden during 30-day default/configurable window; pre-window `finalizeWikiCatalogDeletion` `forbidden` `subject:'deletion.retention_window'` no mutation; at/after hard-delete; atomic rollback on fault | CAT-UT-12, CAT-UT-69, CAT-UT-70, CAT-UT-81, CAT-UT-85, CAT-UT-91 | `ATK-E2E-03` | CAT-IT-13, CAT-IT-35, CAT-IT-39, CAT-IT-42, CAT-IT-44, CAT-IT-49 covered; D-17/D-26 accepted |
| Malformed/wrong-shape/missing/extra-key/oversized/deep input | `AV-10` | Crash, mutation, resource exhaustion, oracle | Ordered fail-closed validation before transaction; canonical `validation_error`/`cursor_invalid`/`payload_too_large`/`rate_limited`; `json_request_body_bytes_max` bounds inbound envelope only; export-derived payloads uncapped (`D-22` `not_applicable`); staging bounds upstream; correlation/request timeout bounds; bounded work; inert refusal | CAT-UT-20..CAT-UT-31, CAT-UT-40, CAT-UT-49..CAT-UT-53, CAT-UT-56, CAT-UT-57, CAT-UT-60, CAT-UT-77, CAT-UT-90, CAT-UT-92, CAT-UT-93 | `ATK-E2E-07` | CAT-IT-15..CAT-IT-23, CAT-IT-29..CAT-IT-31, CAT-IT-38, CAT-IT-40, CAT-IT-51, CAT-IT-53 covered |
| Watermark drift/page splice/delta or stale mismatch/malformed `since`/`resync_required` gap | `AV-11` | Corrupted catalog, duplicate/stale rows, silent gap | One active generation/watermark; monotonic non-decreasing snapshot/rebuild/sync (`validation_error` `field:'watermark'` no mutation); delta exact; `since` validated vs stored cursor (`cursor_invalid` `field:'since'`); `resync_required` no mutation/requires rebuild; event payload opaque; no point-in-time read | CAT-UT-30, CAT-UT-31, CAT-UT-39, CAT-UT-47, CAT-UT-48, CAT-UT-49, CAT-UT-71, CAT-UT-72, CAT-UT-73, CAT-UT-80, CAT-UT-90 | `ATK-E2E-06` | CAT-IT-24, CAT-IT-33, CAT-IT-05, CAT-IT-07, CAT-IT-46, CAT-IT-51 covered |
| Payload/embedding/key/token/host-path leakage via logs/errors | `AV-01` (cross-component; catalog not canonical owner) | Secret/data exfiltration via logs/client error | Canonical structured log schema; redacted detail allowlist bounded `log_detail_bytes_max`; ids bounded `correlation_id_bytes_max`; never-log list; redaction scanner/no-throw sensors | CAT-UT-53, CAT-UT-76, CAT-UT-77, CAT-UT-93 | `ATK-E2E-08` (`AV-01`; also `ATK-E2E-01`) | CAT-IT-22, CAT-IT-26, CAT-IT-40, CAT-IT-47 covered |
| Key unavailable/no-escrow loss handling leaks key material or defaults access | `AV-01` (with `EX-01`) | Key material disclosure or broken hazard handling | Metadata-only `getKeyRecord`; no `releaseEscrowKey`; `key_unavailable` refusal; no key/escrow material logged; `EX-01` narrow no-escrow surface only; D-25 refuses client-encrypted before key check | CAT-UT-37, CAT-UT-38, CAT-UT-76, CAT-UT-83 | `ATK-E2E-01`/`ATK-E2E-08` | CAT-IT-26, CAT-IT-41 covered; `EX-01` exact reference |
| Published-wiki event cadence/liveness timing side-channel attributed to catalog | `AV-18` (canonical owner: `publication`, `interlink`, `service-api`) | Timing/cadence disclosure | Catalog emits no change-event feed/cadence policy; publication owns real-time database outbox stream and batched notifications (`D-19`); query-shape side-channel controlled under `AV-04` | CAT-UT-79 | `ATK-E2E-10` | Cross-reference only; no catalog event-emission anchor |
| Live-link existence/liveness leak attributed to catalog | `AV-09` (owner `interlink`, `publication`; `EX-04`) | Remote wiki existence/liveness disclosure | Catalog creates no live links/liveness channel; public catalog gate/tombstone uniform `not_published`; must not widen `EX-04` | CAT-UT-64 control | `ATK-E2E-05` | Not a catalog surface; `EX-04` exact reference |
| Publication/accidental publish bypass attributed to catalog | `AV-06` (owner `publication`, `service-api`) | Accidental public exposure | No direct unpublish/edit path; `projectPublicCatalog` requires explicit `published` decision, `wiki.publish` authority, ACL, open closure, public-level encryption, no tombstone, atomic projection; `decision:'private'` refused `not_published`; publication owns brake (`D-18`) | CAT-UT-41, CAT-UT-81, CAT-UT-84, CAT-UT-91 | `ATK-E2E-03` | CAT-IT-25, CAT-IT-44, CAT-IT-49 covered; `D-18` publication-owned |

## 3. Happy-path control assertions

- **Index/query control:** CAT-IT-01, CAT-IT-04, CAT-IT-08, CAT-IT-09 pass
  with valid owner authority, ACL, public-level key posture and fixtures
  (CAT-UT-01, CAT-UT-08, CAT-UT-09, CAT-UT-18); CAT-IT-41 post-lift control
  indexes/searches public-level wiki normally while client-encrypted refuses
  `encryption_lift_required`.
- **Rebuild/change-sync control:** CAT-IT-05, CAT-IT-06, CAT-IT-07 succeed from
  scripted ready export/change fixtures and replace generations without stale
  rows (CAT-UT-04, CAT-UT-05, CAT-UT-06); monotonic stale rejection control
  CAT-IT-51/CAT-UT-90.
- **Publication-gated public control:** CAT-IT-09 and CAT-IT-14 project only
  externally indexable published public-level rows after `published` decision
  and ACL check; CAT-IT-10/45 show gate `not_published` uniform refusal and
  CAT-IT-36/50 show public aggregates contain only public rows with total 0 for
  published zero-match; CAT-IT-44 proves atomic auto-rebuild/projection
  replacement/fault rollback.
- **Quarantine/deletion control:** CAT-IT-11 quarantines/reconciles; CAT-IT-13
  withdraws public rows immediately; CAT-IT-35 proves retention window immediate
  public withdrawal, pre-window finalize refusal, post-window hard delete;
  CAT-IT-42 proves deletion-request tombstone/closure blocks direct public query
  with/without vectors; CAT-IT-52 verifies system/operator restore directive/
  closure and authority-independent quarantine (`CAT-UT-10`, `CAT-UT-11`,
  `CAT-UT-12`, `CAT-UT-69`, `CAT-UT-85`, `CAT-UT-87`, `CAT-UT-94`).
- **Aggregate control (`D-23`):** CAT-IT-36/50 verify plain tier-local totals,
  public zero private contribution, no count floor/suppression, private search
  confined to authorized tenant scope.

## 4. Malformed/invalid negatives and error-log verification

- **Malformed negatives:** every invalid input class has a refusal, structured
  error log, no-mutation and no-uncaught-throw assertion in CAT-IT-15..34,
  CAT-IT-37, CAT-IT-39..41, CAT-IT-43..49, CAT-IT-51..53, mapping to
  CAT-UT-20..60 and CAT-UT-76..77/CAT-UT-83..94. Classes cover wrong shape/type,
  missing/extra key, empty/edge values, invalid limit, malformed/foreign/tier
  cursor, mismatched `since`, stale/regressing watermark, oversize inbound
  envelope, large export payload (D-22 accepted no cap), non-finite/empty
  embedding, malformed query spec, deep/recursive query shape, wrong tenant/wiki
  authority, missing ACL/unauthorized state read, D-25 client-encrypted
  `encryption_lift_required`, D-26 gate/directory `not_published`, D-27 invalid
  restore authorization `forbidden` `subject:'restore.authority'`, D-17
  pre-window finalize `forbidden` `subject:'deletion.retention_window'`, wrong
  state (quarantine/delta/reconcile/deletion), unavailable key/upstream, config
  validation `validation_error`, rate limit, and fault points
  `fault.catalog.write`/`query`/`rebuild`.
- **Error-log verification:** CAT-UT-76 scans every refusal log for canonical
  `subsystem:'catalog'`, `event:'catalog.refusal'`, `operation`, `refusal`,
  `correlationId`, `requestId`, `field`/`subject`, expected severity
  (`warn`/`error`), redacted `detail` bounded by `log_detail_bytes_max`, and
  absence of payloads, embedding vectors, tokens/cookies/capability material,
  keys/escrow material, raw host paths/DSNs/locators, counts/aggregates and
  stack traces. CAT-IT-40 repeats the matrix with uncaught-throw/
  unhandled-rejection sensors and happy controls. Every negative case asserts
  persistent state unchanged (except successful deletion public withdrawal or
  post-window finalize) and no uncaught throw.
- **Redaction/no-leak:** no catalog operation logs request/response bodies,
  item payloads, embeddings, capability/session/device tokens, keys/escrow
  material, database locators/host paths, counts or stack traces,
  `correlation_id_bytes_max`/`log_detail_bytes_max` bound identifiers/detail.

## 5. Accepted exceptions and cross-references

- **`EX-01` — No-escrow key loss is irrecoverable.** Narrow surface: wikis
  explicitly at `client_no_escrow` (`D-02`); losing passphrase yields
  `key_unavailable` as stated hazard, not defect. Owner:
  `identity-tenancy`/`service-api`; catalog propagates `key_unavailable` from
  metadata-only key checks. Only tests asserting `client_no_escrow`
  refusal/warning state cite this exception (CAT-IT-26, CAT-UT-37/UT-38;
  CAT-IT-41 uses client-encrypted D-25 refusal context).
- **`EX-04` — Live links leak existence and liveness.** Narrow surface: live
  links between published wikis (`D-11`, `D-03`), owned by `interlink` and
  `publication`; catalog creates no live links/liveness channels and must not
  widen it; only interlink live-link surfaces cite it.
- **`EX-05` — Embedding comparison remains absent.** Narrow surface:
  compacted-embedding comparison (`D-06`, `D-20` accepted research gate).
  Feature remains absent; tests assert absence only (CAT-UT-78/CAT-IT-37); no
  membership/comparison operation on `CatalogPort`. Ordinary within-wiki
  stored-vector search remains distinct/bounded.
- **Accepted rulings cross-referenced:** `D-17` retention window 30-day default
  configurable/pre-window `forbidden` `subject:'deletion.retention_window'`;
  `D-19` publication real-time outbox/batched notifications; `D-20` embedding
  comparison absent; `D-22` `gnosis_export_page_bytes_max` `not_applicable` and
  no per-page byte cap; `D-23` private not externally indexed/no count floor;
  `D-25` client-encrypted backup-only/`encryption_lift_required`/lift then
  normal public rules; `D-26` authority-free public gates/tombstone/routing;
  `D-27` system/operator restore authority covering affected wikis/durable
  directive+closure before visibility/authority-independent quarantine/no
  cross-tenant transaction atomicity; `D-30` publication event-log bounds.
- **Cross-references:** global trust boundaries/attacker profiles in
  `strata/L1/attack-surface-analysis.md` §1–§2; global vectors/batteries in
  `strata/canonical/registry.json` and generated views; E2E flows E2E-02,
  E2E-03, E2E-05, E2E-06 and E2E-08 in `strata/L1/e2e-test-plan.md`; oracle
  match rules in `strata/L1/oracle-and-exceptions.md` §1 (catalog visibility,
  refusal/log contract).
