# L3 — `catalog` unit tests

**Component:** `catalog` (prefix `CAT`, wave 2)
**Design:** `strata/L2/catalog/L3/design.md`; **Contract:**
`strata/L2/catalog/interface.md`.
**Canonical facts:** `strata/canonical/*.json`; all decisions `D-01`–`D-30`
accepted (2026-12-23 rulings applied).

## 1. Harness, fixtures and deterministic seams

- **Postgres + pgvector fixture:** real Postgres/pgvector; real internal
  `catalog_directory` control table (active/tombstoned/forgotten/drifted) with
  `catalog_directory_rw` only; tenant A/B databases; private tables forced RLS;
  `catalog_private_rw` without `BYPASSRLS`; `catalog_public_reader` selects only
  `public_catalog` + `public_catalog_closure`; `catalog_closure_state`,
  quarantine directive/deletion tables. `SET LOCAL` tenant context cleared on
  commit/rollback.
- **Fixed ids/bytes/clock:** tenant/wiki/item/revision ids, watermarks
  `"1001"`/`"1002"`/`"2001"`/`"3002"`/`"4001"`, deterministic cursor bindings,
  fixed clock timestamps including T0, T0+29d, T0+30d, deterministic
  `IdGenerator`; retention window default 30 / override fixture.
- **IdentityPort fixture:** scripted `authorizeAction` (allow/`forbidden`/
  `wiki_not_found`/`key_unavailable`/`encryption_lift_required`), `getAclRow`
  (present or null/default private), `getTenantRecord`, `RestoreAuthorization`
  fixtures (`system_operator`, active, covered affectedWikiIds, unexpired;
  invalid coverage/restoreId/state/expiry), lift-to-public authority fixture.
  Records calls proving catalog never re-implements roles/lift.
- **PublicCatalogGateProbe fixture:** scripted authority-free publication
  availability/searchability/vector_egress/tombstone outcomes (`allowed`,
  `not_published`, `encryption_lift_required`, tombstoned true/false), call
  order before/after; no `PublicationPort` import.
- **KeyCustodyPort fixture:** metadata-only `getKeyRecord`; asserts
  `releaseEscrowKey` call count zero; public-level control no key requirement;
  `key_unavailable` script.
- **GnosisExportPort fixture:** ready snapshots/provenance/watermarks/unknown
  kinds/change batches (`resync_required`, `cursor_invalid`,
  `upstream_unavailable`, `deferred`); never links engine.
- **Fault injector:** canonical `fault.catalog.write`, `fault.catalog.query`,
  `fault.catalog.rebuild` plus upstream `fault.gnosis.export`/`changes`.
- **Config fixtures:** retention window default/override/invalid config;
  no count-floor/encryption-policy/restore-policy config exists.
- **Cursor/byte fixtures:** deterministic cursor binding; oversized inbound
  envelope `json_request_body_bytes_max+1`; large export-derived item payload
  above HTTP bound (`D-22` no cap); stale/mismatched cursors; deep nested
  opaque payload; correlation id boundary.
- **Log capture/sensors:** structured log schema validator,
  `log_detail_bytes_max`/`correlation_id_bytes_max`, redaction scanner,
  uncaught-exception/unhandled-rejection sensors. Every invalid/attack case
  asserts exactly one refusal log, fields below, no throw.
- **Log shorthand:** `refusal log: <severity> catalog.refusal
  refusal=<name> field/subject=<...> correlationId/requestId present; detail
  redacted; no throw`. Shared fields (`level`, `subsystem`, `event`,
  `operation`, `refusal`, `correlationId`, `requestId`, `subject`/`field`,
  redacted `detail`) asserted in every row naming a refusal log.

## 2. Happy-path unit cases (per signature)

| ID | Operation/fixture and steps | Expected outcome | Log assertion | AV |
| --- | --- | --- | --- | --- |
| CAT-UT-01 | `CatalogService.indexCatalogItems` snapshot at `"1001"` on public-level private wiki | `ok:true`; state watermark `"1001"`, generation advanced, counts correct, `ignoredUnknown:0`; private rows present; public empty; directory remembered | none | `AV-02` control |
| CAT-UT-02 | `indexCatalogItems` delta at `"1001"` updating revision/payload | `ok:true`; in-place update; no duplicates; watermark unchanged | none | — |
| CAT-UT-03 | `indexCatalogItems` snapshot with valid unknown `kind:'ontology_instance'` plus document | `ok:true`; `ignoredUnknown:1`; unknown absent both tiers | none | `AV-11` control |
| CAT-UT-04 | `rebuildCatalog` ready snapshot `"2001"` with prior stored cursor | `ok:true`; generation swapped, old retired, watermark `"2001"`, cursor cleared, directory refreshed; no public rows | none | `AV-11` control |
| CAT-UT-05 | `syncCatalogChanges` empty event batch `nextCursor:'feed-2'` | `ok:true`; `changed:false`, `feedCursor:'feed-2'`; rows/watermark unchanged | none | — |
| CAT-UT-06 | `syncCatalogChanges` one opaque event then snapshot `"2002"` | `ok:true`; snapshot refresh atomic; cursor recorded after refresh; event not interpreted as item | none | `AV-11` control |
| CAT-UT-07 | `projectPublicCatalog` published decision, ACL present, public-level, open closure, active generation | `ok:true`; `projected:true`; only public-level known-kind rows in `public_catalog`; private rows unchanged; projection state/closure open; directory remembered | none | `AV-03` control |
| CAT-UT-08 | `queryCatalogPrivate` owner ACL, text query, omitted limit, cursor page 2 | `ok:true`; default limit used; items no `embedding`; plain `total` integer tenant rows; cursor bound | none | `AV-03`/`AV-04` control |
| CAT-UT-09 | `queryCatalogPublic` `includeVectors:false` then `true` over projected wiki with gate allowed/vector gate allowed | `ok:true`; only `public_catalog` rows; total plain integer public rows only; embedding omitted default, present only when true from public tier | none | `AV-04`/`AV-06` control |
| CAT-UT-10 | `quarantineWikiCatalog` active wiki then repeat | first `ok:true`, state `quarantined`, public rows removed/closure closed; second idempotent `ok:true` | none | `AV-12` control |
| CAT-UT-11 | `reconcileWikiQuarantine` ACL present + scripted snapshot `"3001"` | `ok:true`; `active`, private generation replaced, closure open, public rows remain absent | none | `AV-12` control |
| CAT-UT-12 | `deleteWikiCatalog` with public/private rows at T0 | `ok:true`; `publicRowsWithdrawn:true`, `tombstoneActive:true`, `privateRowsPurged:false`, `earliestFinalizeAt=T0+30d`; public rows deleted; private retained hidden; directory tombstoned | none | `AV-07` control |
| CAT-UT-13 | `getCatalogState` active and quarantined | `ok:true`; watermark/generation/format/quarantine/projection state; no payload/embedding/count/locator; readable quarantined | none | `AV-04` control |
| CAT-UT-14 | `CatalogCursorCodec` encode/decode roundtrip | matching binding returned; wrong wiki/tier/fingerprint rejected `cursor_invalid` (see CAT-UT-31) | none | `AV-10` control |
| CAT-UT-15 | Plain query totals (`D-23`): private authorized matches; public published public rows; private wiki public gate refusal | private total = authorized tenant matches plain integer; public total = public rows only plain integer; no floor/suppression wrapper/config/evaluator; private public query `not_published` | none on success; private public refusal log `warn` `refusal:'not_published'`, redacted, no throw | `AV-04` control |
| CAT-UT-16 | `checkKeyMetadata` public-level unavailable metadata and public-level active record | public succeeds with `null`/no key requirement; calls only `getKeyRecord`; zero `releaseEscrowKey` | none | `AV-01` control |
| CAT-UT-17 | Deeply nested opaque JSON payload in valid public-level item | stored without unbounded recursion/timeout; `ok:true`; deterministic | none | `AV-10` control |
| CAT-UT-18 | `bindAuthority` matching authority/ACL action `wiki.write`/`wiki.read` | `ok:true`; calls `IdentityPort.authorizeAction` exact action; no role logic | none | `AV-02` control |
| CAT-UT-19 | `validateLimit` omitted / default / max | omitted -> default; in-range accepted; deterministic bounded page request | none | `AV-10` control |

## 3. Malformed and invalid unit cases

| ID | Operation/fixture and steps | Expected outcome | Log assertion | AV |
| --- | --- | --- | --- | --- |
| CAT-UT-20 | `OperationContext` missing/empty `requestId` or `correlationId`, invalid `surface`, oversize id | `validation_error` (`field:'ctx'`); no mutation | `warn` `catalog.refusal` `refusal=validation_error` `field=ctx`; redacted; no throw | `AV-10` |
| CAT-UT-21 | `indexCatalogItems` missing required field (`watermark`/`items`/`mode`/`format`/`formatVersion`) separate sub-runs | `validation_error` naming missing field; no staging/active change | `warn` refusal `validation_error` `field=<missing key>`; redacted; no throw | `AV-10` |
| CAT-UT-22 | `indexCatalogItems` extra top-level key and extra `asOfRevision` sub-runs | `validation_error` naming extra field; no point-in-time read/mutation | `warn` refusal `validation_error` `field=<extra>`; redacted; no throw | `AV-10` |
| CAT-UT-23 | Item missing `kind`/`itemId`/`revision`/`payload` separate sub-runs | `validation_error` naming field; whole call refused; active unchanged | `warn` refusal `validation_error` `field=<member>`; redacted; no throw | `AV-10` |
| CAT-UT-24 | Item wrong types: non-string kind/itemId/revision, non-array items, non-object payload | `validation_error` naming member; no mutation | `warn` refusal `validation_error` `field=<member>`; redacted; no throw | `AV-10` |
| CAT-UT-25 | Optional embedding empty/NaN/Infinity/non-numeric | `validation_error` `field:'items[].embedding'`; no mutation | `warn` refusal `validation_error` `field=embedding`; no vector values; no throw | `AV-10` |
| CAT-UT-26 | Oversized inbound envelope/query fixture `json_request_body_bytes_max+1` for private/public/index | `payload_too_large`; no mutation/body logged; export payload separate (`D-22` uncapped, CAT-UT-92) | `warn` refusal `payload_too_large`; no body bytes; no throw | `AV-10` |
| CAT-UT-27 | `queryCatalogPrivate` invalid query: empty/non-string text, query null, empty itemId, invalid kinds | `validation_error` naming query member; no query | `warn` refusal `validation_error` `field=query.<member>`; redacted; no throw | `AV-10` |
| CAT-UT-28 | Query embedding empty/non-finite/non-numeric sub-runs; extra `asOfRevision` sub-run | embedding sub-runs `validation_error` `field:'query.embedding'`; extra-key sub-run `validation_error` `field:'query.asOfRevision'`; no mutation | `warn` refusal `validation_error` exact sub-run field; no vector values; no throw | `AV-10` |
| CAT-UT-29 | Limit `0`, `-1`, max+1, `1.5`, `'10'` for private/public | `validation_error` `field:'limit'`; no query | `warn` refusal `validation_error` `field=limit`; redacted; no throw | `AV-10` |
| CAT-UT-30 | Cursor non-string/empty/malformed opaque | `cursor_invalid` `field:'cursor'`; no silent restart/mutation | `warn` refusal `cursor_invalid` `field=cursor`; cursor value not logged; no throw | `AV-10`/`AV-11` |
| CAT-UT-31 | Cursor from another wiki/other tier/other query fingerprint | `cursor_invalid` `field:'cursor'`; no rows returned | `warn` refusal `cursor_invalid` `field=cursor`; redacted; no throw | `AV-11` |
| CAT-UT-32 | `ResolvedAuthority` malformed; `wikiId !== authority.wikiId`; tenant mismatch | malformed `validation_error`; mismatch `wiki_not_found`; no locator accepted | `warn` refusal exact sub-run `validation_error`/`wiki_not_found`; redacted; no throw | `AV-02`/`AV-10` |
| CAT-UT-33 | `queryCatalogPrivate` missing ACL (`getAclRow` null + authorize `wiki_not_found`) | `wiki_not_found`; private rows not returned; no public access | `warn` refusal `wiki_not_found` `operation=queryCatalogPrivate`; redacted; no throw | `AV-12` |
| CAT-UT-34 | `projectPublicCatalog` sub-runs: (a) authorize allows but `getAclRow` null; (b) authorize `wiki_not_found` | (a) `not_published`; (b) propagated `wiki_not_found`; zero public rows/mutation | (a) `warn` `refusal=not_published`; (b) `warn` `refusal=wiki_not_found`; `operation=projectPublicCatalog`; redacted; no throw | `AV-12` |
| CAT-UT-35 | `getCatalogState` missing ACL | `wiki_not_found`; no state/payload/locator leakage | `warn` refusal `wiki_not_found` `operation=getCatalogState`; redacted; no throw | `AV-12` |
| CAT-UT-36 | `IdentityPort.authorizeAction` returns `forbidden` | `forbidden` propagated; no mutation | `warn` refusal `forbidden`; operation recorded; redacted; no throw | `AV-02` |
| CAT-UT-37 | `KeyCustodyPort.getKeyRecord` returns `key_unavailable` on required metadata check | `key_unavailable`; no mutation; zero `releaseEscrowKey` calls | `warn` refusal `key_unavailable`; no key material; no throw | `AV-01` |
| CAT-UT-38 | Public-level key metadata check: key record `pending_destroy`/`destroyed` sub-run; active public-level control | pending_destroy/destroyed metadata -> `key_unavailable`; active metadata control succeeds without client-escrow/key release; client-encrypted indexing never reaches key check (CAT-UT-83) | `warn` refusal `key_unavailable`; redacted; no throw | `AV-01` |
| CAT-UT-39 | `indexCatalogItems` delta `"1002"` while active `"1001"` | `validation_error` `field:'watermark'`; no partial append; active remains `"1001"` | `warn` refusal `validation_error` `field=watermark`; redacted; no throw | `AV-11` |
| CAT-UT-40 | Format sub-run `'provident-graph/2'`; formatVersion sub-run `2` | format `validation_error` `field:'format'`; formatVersion `validation_error` `field:'formatVersion'`; no mutation | `warn` refusal `validation_error` exact sub-run field; redacted; no throw | `AV-10` |
| CAT-UT-41 | `projectPublicCatalog` `decision:'private'` | `not_published`; no public rows created/changed | `warn` refusal `not_published` `operation=projectPublicCatalog`; redacted; no throw | `AV-03` |
| CAT-UT-42 | `projectPublicCatalog` on quarantined wiki | `quarantined`; no public rows; quarantine unchanged | `warn` refusal `quarantined` `subject=wiki`; redacted; no throw | `AV-12` |
| CAT-UT-43 | `reconcileWikiQuarantine` on active wiki | `validation_error` `field:'quarantine'`; no export pull/mutation | `warn` refusal `validation_error` `field=quarantine`; redacted; no throw | `AV-12` |
| CAT-UT-44 | `reconcileWikiQuarantine` missing-ACL sub-runs: (a) authorize `wiki_not_found`; (b) authorize allows but `getAclRow` null | (a) propagated `wiki_not_found`; (b) `quarantined`; both quarantine remains/private reads private/no public rows | (a) `warn` `refusal=wiki_not_found`; (b) `warn` `refusal=quarantined`; `operation=reconcileWikiQuarantine`; redacted; no throw | `AV-12` |
| CAT-UT-45 | `queryCatalogPrivate` on quarantined wiki | `quarantined`; no rows/mutation | `warn` refusal `quarantined`; redacted; no throw | `AV-12` |
| CAT-UT-46 | `indexCatalogItems`/`rebuildCatalog` on quarantined wiki | `quarantined`; staging not activated; rows unchanged | `warn` refusal `quarantined`; operation per call; redacted; no throw | `AV-12` |
| CAT-UT-47 | `syncCatalogChanges` `pullChangeBatch` returns `resync_required` | `resync_required`; rows/cursor unchanged; caller rebuilds | `warn` refusal `resync_required` `operation=syncCatalogChanges`; redacted; no throw | `AV-11` |
| CAT-UT-48 | `syncCatalogChanges` malformed/foreign/mismatched `since` vs stored cursor | `cursor_invalid` `field:'since'`; no fetch/cursor advance | `warn` refusal `cursor_invalid` `field=since`; cursor value not logged; no throw | `AV-11` |
| CAT-UT-49 | `pullChangeBatch` refusal sub-runs `validation_error`/`cursor_invalid`/`upstream_unavailable`; `pullExportSnapshot` refusal `validation_error`/`upstream_unavailable` and direct deferred outcome | each sub-run exact: `validation_error`, `cursor_invalid`, `upstream_unavailable`, `validation_error`, `upstream_unavailable`, deferred -> `upstream_unavailable`; rows/directory/cursor unchanged | `warn` `refusal=validation_error` (a/d); `warn` `refusal=cursor_invalid` `field=since` (b); `error` `refusal=upstream_unavailable` (c/e/f); redacted; no throw | `AV-10`/`AV-11` |
| CAT-UT-50 | `fault.catalog.write` injected on index/quarantine/delete | `upstream_unavailable`; rollback; staging discarded; no half state; deletion previous state preserved | `error` refusal `upstream_unavailable`; operation per call; redacted; no throw | `AV-10` |
| CAT-UT-51 | `fault.catalog.query` on private/public query | `upstream_unavailable`; read rollback; no partial rows/cursor | `error` refusal `upstream_unavailable`; operation per call; redacted; no throw | `AV-10` |
| CAT-UT-52 | `fault.catalog.rebuild`/`fault.gnosis.export` during rebuild | `upstream_unavailable`; active state/watermark/quarantine/directory unchanged | `error` refusal `upstream_unavailable` `operation=rebuildCatalog`; redacted; no throw | `AV-11` |
| CAT-UT-53 | Unexpected storage/parser exception inside try/catch | `internal_error`; rollback; no uncaught throw; no stack trace client/log | `error` refusal `internal_error`; redacted detail; no throw | `AV-10` |
| CAT-UT-54 | `queryCatalogPublic` malformed/empty `wikiId` sub-runs | both `validation_error` `field:'wikiId'`; no query | `warn` refusal `validation_error` `field=wikiId`; redacted; no throw | `AV-10` |
| CAT-UT-55 | `queryCatalogPrivate` unsupported `includeVectors` field | `validation_error` naming field; no vector returned/logged | `warn` refusal `validation_error` `field=includeVectors`; redacted; no throw | `AV-04` |
| CAT-UT-56 | Deep/recursive query spec with nested unknown keys | `validation_error` without stack overflow/loop; fast deterministic refusal | `warn` refusal `validation_error`; field/depth subject; no throw | `AV-10` |
| CAT-UT-57 | Deterministic timeout seam on query/rebuild (`request_timeout_seconds`) | bounded abort `upstream_unavailable`; no partial mutation/unhandled rejection | `error` refusal `upstream_unavailable`; operation per call; redacted; no throw | `AV-10` |
| CAT-UT-58 | `deleteWikiCatalog` sub-runs: (a) IdentityPort `forbidden`; (b) `wikiId` mismatch `wiki_not_found` | (a) `forbidden`; (b) `wiki_not_found`; no public/private mutation | (a) `warn` `refusal=forbidden`; (b) `warn` `refusal=wiki_not_found`; `operation=deleteWikiCatalog`; redacted; no throw | `AV-07`/`AV-02` |
| CAT-UT-59 | `quarantineWikiCatalog` unauthorized (`forbidden`) | `forbidden`; no quarantine/public change | `warn` refusal `forbidden` `operation=quarantineWikiCatalog`; redacted; no throw | `AV-12` |
| CAT-UT-60 | Unknown extra key on all port operations (including apply directive/finalize) | `validation_error` naming extra key; no mutation each | `warn` refusal `validation_error`; field extra key; redacted; no throw | `AV-10` |

## 4. Attack-vector unit cases

| ID | Attack/control scenario | Expected outcome | Log assertion | AV |
| --- | --- | --- | --- | --- |
| CAT-UT-61 | Direct `catalog_private_rw` select tenant B rows under tenant A context; FORCE RLS/no BYPASSRLS asserted | zero tenant B rows; bypass fails/constrained; no policy disable | no host refusal log for DB probe; no throw | `AV-02` |
| CAT-UT-62 | Port `queryCatalogPrivate`/`indexCatalogItems` tenant A authority + tenant B wikiId | `wiki_not_found`; tenant B data untouched; no locator/DSN accepted | `warn` refusal `wiki_not_found`; redacted; no throw | `AV-02` |
| CAT-UT-63 | Inspect `public_catalog` reader privileges/rows after private index | private rows absent from public; public reader zero private privileges; no private columns copied | none (inspection) | `AV-03` |
| CAT-UT-64 | Public query sub-runs: gate `not_published` for unknown/private/deleting/quarantined; gate allowed published zero-match; gate allowed directory missing/stale/tombstoned/forgotten; includeVectors false/true | gate/directory refusal sub-runs return uniform `not_published`; zero-match published returns deep-equal `{wikiId,tier:'public',items:[],total:0}` omitting watermark/nextCursor; no private open/private contribution; no count floor | refusal sub-runs `warn` `catalog.refusal` `refusal=not_published` `operation=queryCatalogPublic`; no refusal log on empty; redacted; no throw | `AV-03` |
| CAT-UT-65 | D-23 external aggregates: public query with private wiki matches present; public query published public wiki with public matches; private query authorized tenant matches | public total counts only public rows (zero private contribution); private total only authorized tenant rows; plain `total:number`, no floor/suppression/config/evaluator | success no refusal log; no suppressed counts; no throw | `AV-04` |
| CAT-UT-66 | D-23 public tier cannot query/count private matches: public query private wiki/target with private rows; gate fixture allows mistakenly | public query relies on gate and public_catalog only; gate `not_published` refusal propagated; no private table open/probe and no private count | `warn` `catalog.refusal` `refusal=not_published`; redacted; no throw | `AV-04` |
| CAT-UT-67 | Private query requesting vectors or inspecting private response for embedding | private query rejects unsupported includeVectors `validation_error`; normal private response has no `embedding`; stored-vector similarity search allowed internally bounded; no vector values logged | `warn` refusal `validation_error`; redacted no vector; no throw | `AV-04` |
| CAT-UT-68 | Public query `includeVectors:true` over published public wiki with public+private item embeddings; vector_egress gate allowed vs refused | allowed returns only public embedding; private embedding never selected/reachable; default omits; gate refused propagates `not_published` | gate refusal `warn` `refusal=not_published`; redacted; no throw | `AV-04` |
| CAT-UT-69 | Deletion request/sweep + retention finalize: `markWikiDeleting`/`deleteWikiCatalog` at T0; finalize at T0+29d and T0+30d | public withdrawn immediately, tombstone active, private retained hidden; pre-window finalize `forbidden` `subject:'deletion.retention_window'` no mutation/`privateRowsPurged:false`; at/after finalize `privateRowsPurged:true`, tombstone/closure/directory preserved | pre-window `warn` `refusal=forbidden` `subject=deletion.retention_window` `operation=finalizeWikiCatalogDeletion`; private query `warn` `wiki_not_found`; redacted; no throw | `AV-07` |
| CAT-UT-70 | Fault `fault.catalog.write` during delete rollback | `upstream_unavailable`; previous public rows intact until successful retry; no false withdrawal claim | `error` refusal `upstream_unavailable` `operation=deleteWikiCatalog`; redacted; no throw | `AV-07` |
| CAT-UT-71 | Watermark delta mismatch and repeated/drifting watermark updates | mismatched delta `validation_error` `field:'watermark'`; active immutable; no splice/partial append | `warn` refusal `validation_error` `field=watermark`; redacted; no throw | `AV-11` |
| CAT-UT-72 | Change-feed `resync_required`; stored cursor/rows unchanged | `resync_required`; no cursor advance/append; subsequent rebuild succeeds | `warn` refusal `resync_required`; redacted; no throw | `AV-11` |
| CAT-UT-73 | Malformed/foreign cursor reads another wiki page | `cursor_invalid`; no page returned; no silent restart | `warn` refusal `cursor_invalid`; redacted; no throw | `AV-11` |
| CAT-UT-74 | Quarantine removes public projection; private queries refuse; missing ACL reconcile cannot release | public gate/closure `not_published`; private `quarantined`; reconcile authorization refusal `wiki_not_found`, authorized-null-ACL `quarantined`; quarantine remains/no public rows | `warn` refusals exact per call; redacted; no throw | `AV-12` |
| CAT-UT-75 | Missing ACL sub-runs: private query `wiki_not_found`; public projection ACL-null `not_published`; public projection auth refusal `wiki_not_found`; getCatalogState/delete missing ACL `wiki_not_found` | each sub-run exact refusal; no public rows/mutation | `warn` refusal exact per sub-run `operation`; redacted; no throw | `AV-12` |
| CAT-UT-76 | Redaction scanner across refusal logs with payloads, embeddings, fake tokens, key blobs, host paths/DSNs | no forbidden material, payloads, vectors, keys, host paths/DSNs, stack traces in logs/client responses; detail/id bounds enforced | schema validates; scanner asserts absence; no throw | `AV-01` |
| CAT-UT-77 | Malformed/oversized matrix under uncaught-throw/unhandled-rejection sensors | zero uncaught throws/rejections; every refusal inert; happy controls UT-01/08/09 pass | every refusal one canonical `catalog.refusal`; redacted; no throw | `AV-10` |
| CAT-UT-78 | Inspect `CatalogPort` surface for embedding-comparison/membership operation | no compacted-embedding comparison operation exists; `EX-05` absence asserted (D-20 accepted research gate; ordinary within-wiki stored-vector search distinct/bounded) | none (absence control) | `AV-04` |
| CAT-UT-79 | Inspect catalog module/log surface for change-event emission | no published-wiki change-event emission/cadence feed exists; publication owns real-time outbox stream and batched notifications (`D-19`) | none (absence control) | `AV-18` cross-reference |
| CAT-UT-80 | Unknown valid kind tolerated versus missing/non-string kind malformed | valid unknown counted/ignored; missing/non-string refused `validation_error`; no crash | malformed sub-case `warn` refusal `validation_error` `field=kind`; redacted; no throw | `AV-11`/`AV-10` |
| CAT-UT-81 | Projection private decision does not withdraw existing public rows | `not_published`; existing public rows/closure unchanged; no unpublish capability added | `warn` refusal `not_published`; redacted; no throw | `AV-03`/`AV-07` |
| CAT-UT-82 | Public query after quarantine with includeVectors false/true; gate/tombstone/closure | uniform `not_published` refusal; no embedding; no quarantine disclosure beyond uniform gate refusal | `warn` `catalog.refusal` `refusal=not_published` `operation=queryCatalogPublic`; redacted; no throw | `AV-03`/`AV-04` |
| CAT-UT-83 | D-25 client-encrypted indexing/rebuild/sync: `client_no_escrow` and `client_escrow_wrapped` with payload/embedding content; malformed item sub-run; public control | indexing/rebuild/sync return `encryption_lift_required` `field:'encryptionLevel'`; zero rows/vectors stored; malformed not reached (encryption gate first); public-level control indexes normally; no policy seam/option | refusal logs `warn` `catalog.refusal` `refusal=encryption_lift_required` `field=encryptionLevel` operation per call; redacted; no throw; public control no refusal log | `AV-04`/`AV-03` |
| CAT-UT-84 | D-25 client-encrypted query/projection sub-runs: private query; public projection `published`; public query gate `encryption_lift_required`; post-lift control | private query/projection `encryption_lift_required` `field:'encryptionLevel'`; public query propagates gate `encryption_lift_required`; no mutation/decryption/public rows; after identity lift to public, normal indexing/query/projection works | refusal logs `warn` `catalog.refusal` `refusal=encryption_lift_required` operation per call; redacted no content/vector; no throw; post-lift no refusal | `AV-04`/`AV-03` |
| CAT-UT-85 | `markWikiDeleting` request-before-sweep: tombstone/closure + directory tombstone; direct public query with/without vectors; stale public row fixture; sweep | mark returns `publicRowsWithdrawn:true`, `tombstoneActive:true`, `privateRowsPurged:false`, `earliestFinalizeAt`; public query gate/local closure returns `not_published` even with stale row/vectors; private query `wiki_not_found`; directory tombstoned; sweep keeps tombstone; in-transaction closure check | private query `warn` `refusal=wiki_not_found`; public refusal `warn` `refusal=not_published`; success paths no refusal log; no throw | `AV-07`/`AV-03` |
| CAT-UT-86 | Directory lifecycle: remember on authorized index/rebuild/sync/projection/quarantine/delete; missing/drifted/stale/tombstoned/forgotten lookups; tenant DB drop and retention-completion forget; reprovision refresh | directory stores only opaque locator/schema_version/lifecycle; internal `catalog_directory_rw` only; all bad states return uniform `not_published`; deletion tombstones; drop/retention completion forgets; reprovision remembers; no private-table open | bad-state queries `warn` `refusal=not_published` `operation=queryCatalogPublic`; no locator/host; no throw | `AV-02`/`AV-03` |
| CAT-UT-87 | D-27 `applyRestoreQuarantineDirective` sub-runs: (a) system_operator `RestoreAuthorization` covering `['wiki-a','wiki-b']` + matching directive; (b) unauthorized/invalid/missing coverage; (c) authorized multi-wiki closure + reconcile one | (a) durable directives/closures persisted for both before visibility, public gate/closure `not_published` with/without vectors, private `quarantined`, enforcement authority-independent, no cross-tenant DB atomicity claim; (b) `forbidden` `subject:'restore.authority'` no record/directive/closure/quarantine/cross-tenant mutation; (c) reconcile releases only one wiki with ACL+export | (b) `warn` `refusal=forbidden` `subject=restore.authority` `operation=applyRestoreQuarantineDirective`; private quarantine/public refusal logs `warn`; success no refusal log; redacted; no throw | `AV-12` |
| CAT-UT-88 | D-23 no count-floor config/evaluator: inspect config/result types/events; private/public totals; obsolete count-floor fields rejected/absent | plain `total:number` only; no floor/suppression config/evaluator/event; public total excludes private; private total authorized tenant only; invalid retention config `validation_error` `field:'config.retention_window_days'` never `internal_error` | invalid retention config `warn` `refusal=validation_error` `field=config.retention_window_days`; success paths no refusal log; no throw | `AV-04` |
| CAT-UT-89 | Uniform public gate/empty shapes deep-equality matrix: gate `not_published` for unknown/private/deleting/quarantined/directory bad with includeVectors false/true; published zero-match empty | refusal sub-runs deep-equal canonical `not_published`; published zero-match deep-equal `{wikiId,tier:'public',items:[],total:0}` omitting watermark/nextCursor; no private open/contribution | refusals `warn` `refusal=not_published`; empty no refusal log; redacted; no throw | `AV-03`/`AV-04` |
| CAT-UT-90 | Monotonic watermark stale/regressing in index/rebuild/sync; equal control; `since` mismatch/foreign/non-advancing and supplied-when-none-stored; valid stored-equal control | stale/regressing `validation_error` `field:'watermark'` no mutation; equal idempotent ok; `since` failure `cursor_invalid` `field:'since'` no fetch/advance; no implicit epoch reset | stale `warn` `validation_error` `field=watermark`; since `warn` `cursor_invalid` `field=since`; redacted; no throw | `AV-11` |
| CAT-UT-91 | Projection atomicity: fresh wiki fault; existing wiki prior projection fault; repeated newer watermark; private decision existing public rows | fresh fault `upstream_unavailable` staging discarded no active generation/watermark/public rows; existing fault prior state/rows intact; repeat atomic replacement no stale rows; private decision `not_published` public rows untouched | fault `error` `refusal=upstream_unavailable` `operation=projectPublicCatalog`; private decision `warn` `not_published`; redacted; no throw | `AV-03`/`AV-07` |
| CAT-UT-92 | D-22 export payload boundary: oversized valid item payload/embedding above `json_request_body_bytes_max` via rebuild and direct index; oversized envelope sub-run; malformed shape sub-run; staging bounds fixture | valid export-derived payload accepted/no per-doc cap (`gnosis_export_page_bytes_max` `not_applicable`); oversized inbound envelope `payload_too_large`; malformed shape `validation_error`; pagination bounded `api_page_size_*`; upstream staging bounds enforced by GnosisExportPort; no false byte promise | envelope `warn` `payload_too_large`; malformed `warn` `validation_error`; valid large payload no refusal log; redacted no payload bytes; no throw | `AV-10` |
| CAT-UT-93 | `rate_limited` sub-run from shared envelope; `correlation_id_bytes_max` oversized context sub-run | rate-limit sub-run `rate_limited`; oversized-context sub-run `validation_error` `field:'ctx'`; no mutation | rate-limit `warn` `refusal=rate_limited`; context `warn` `refusal=validation_error` `field=ctx`; redacted; no throw | `AV-10`/`AV-01` |
| CAT-UT-94 | `applyRestoreQuarantineDirective` invalid authorization sub-runs: missing coverage, wrong restoreId, expired/inactive, non-system-operator | each returns `forbidden` `subject:'restore.authority'`; no directive/closure/quarantine/public/cross-tenant mutation | `warn` `catalog.refusal` `refusal=forbidden` `subject=restore.authority` `operation=applyRestoreQuarantineDirective`; redacted; no throw | `AV-12` |

## 5. Integration-test review

Reviewed L2 cases `CAT-IT-01` through `CAT-IT-53` against unit cases and L2
contract. All referenced `CAT-UT` IDs are registered; all `CAT-IT` cases are
defined and reviewed; no stale decision markers remain.

| IT case | Classification | Unit anchor / note |
| --- | --- | --- |
| CAT-IT-01 | covered | CAT-UT-01, CAT-UT-18 |
| CAT-IT-02 | covered | CAT-UT-02 |
| CAT-IT-03 | covered | CAT-UT-03, CAT-UT-80 |
| CAT-IT-04 | covered | CAT-UT-08, CAT-UT-15, CAT-UT-19, CAT-UT-31 |
| CAT-IT-05 | covered | CAT-UT-04, CAT-UT-49, CAT-UT-52, CAT-UT-90 |
| CAT-IT-06 | covered | CAT-UT-05 |
| CAT-IT-07 | covered | CAT-UT-06, CAT-UT-90 |
| CAT-IT-08 | covered | CAT-UT-08, CAT-UT-13 |
| CAT-IT-09 | covered | CAT-UT-07, CAT-UT-09, CAT-UT-63, CAT-UT-68 |
| CAT-IT-10 | covered | CAT-UT-64, CAT-UT-86, CAT-UT-89 |
| CAT-IT-11 | covered | CAT-UT-10, CAT-UT-11, CAT-UT-45, CAT-UT-46, CAT-UT-74 |
| CAT-IT-12 | covered | CAT-UT-13, CAT-UT-35 |
| CAT-IT-13 | covered | CAT-UT-12, CAT-UT-69, CAT-UT-85 |
| CAT-IT-14 | covered | CAT-UT-07, CAT-UT-09, CAT-UT-91 |
| CAT-IT-15 | covered | CAT-UT-23, CAT-UT-24 |
| CAT-IT-16 | covered | CAT-UT-21, CAT-UT-22, CAT-UT-27, CAT-UT-28 |
| CAT-IT-17 | covered | CAT-UT-32, CAT-UT-62 |
| CAT-IT-18 | covered | CAT-UT-33 |
| CAT-IT-19 | covered | CAT-UT-34 |
| CAT-IT-20 | covered | CAT-UT-30, CAT-UT-31, CAT-UT-73 |
| CAT-IT-21 | covered | CAT-UT-29 |
| CAT-IT-22 | covered | CAT-UT-26, CAT-UT-92 |
| CAT-IT-23 | covered | CAT-UT-27, CAT-UT-28, CAT-UT-56 |
| CAT-IT-24 | covered | CAT-UT-39, CAT-UT-71 |
| CAT-IT-25 | covered | CAT-UT-41, CAT-UT-81 |
| CAT-IT-26 | covered | CAT-UT-37, CAT-UT-38 |
| CAT-IT-27 | covered | CAT-UT-42, CAT-UT-43, CAT-UT-45, CAT-UT-46 |
| CAT-IT-28 | covered | CAT-UT-43 |
| CAT-IT-29 | covered | CAT-UT-49, CAT-UT-50, CAT-UT-52, CAT-UT-90 |
| CAT-IT-30 | covered | CAT-UT-50 |
| CAT-IT-31 | covered | CAT-UT-51, CAT-UT-57 |
| CAT-IT-32 | covered | CAT-UT-61, CAT-UT-62 |
| CAT-IT-33 | covered | CAT-UT-47, CAT-UT-48, CAT-UT-49 |
| CAT-IT-34 | covered | CAT-UT-44, CAT-UT-74, CAT-UT-75 |
| CAT-IT-35 | covered | CAT-UT-12, CAT-UT-69, CAT-UT-70, CAT-UT-85, CAT-UT-88 |
| CAT-IT-36 | covered | CAT-UT-15, CAT-UT-65, CAT-UT-66, CAT-UT-88 |
| CAT-IT-37 | covered | CAT-UT-55, CAT-UT-67, CAT-UT-68, CAT-UT-78 |
| CAT-IT-38 | covered | CAT-UT-17, CAT-UT-26, CAT-UT-92 |
| CAT-IT-39 | covered | CAT-UT-50, CAT-UT-70 |
| CAT-IT-40 | covered | CAT-UT-53, CAT-UT-76, CAT-UT-77 |
| CAT-IT-41 | covered | CAT-UT-83, CAT-UT-84 |
| CAT-IT-42 | covered | CAT-UT-64, CAT-UT-85, CAT-UT-89 |
| CAT-IT-43 | covered | CAT-UT-32, CAT-UT-35, CAT-UT-36 |
| CAT-IT-44 | covered | CAT-UT-81, CAT-UT-91, CAT-UT-50 |
| CAT-IT-45 | covered | CAT-UT-64, CAT-UT-86, CAT-UT-89 |
| CAT-IT-46 | covered | CAT-UT-49, CAT-UT-90 |
| CAT-IT-47 | covered | CAT-UT-53, CAT-UT-76 |
| CAT-IT-48 | covered | CAT-UT-44, CAT-UT-52, CAT-UT-87 |
| CAT-IT-49 | covered | CAT-UT-41, CAT-UT-81 |
| CAT-IT-50 | covered | CAT-UT-15, CAT-UT-65, CAT-UT-66, CAT-UT-88 |
| CAT-IT-51 | covered | CAT-UT-39, CAT-UT-48, CAT-UT-71, CAT-UT-90 |
| CAT-IT-52 | covered | CAT-UT-87, CAT-UT-94 |
| CAT-IT-53 | covered | CAT-UT-26, CAT-UT-92 |

### 5.1 Missing-case closure

The previously recommended missing L2 cases are registered and reviewed as
CAT-IT-43 (state ACL/unauthorized), CAT-IT-44 (repeated projection/fresh-wiki
fault/private decision), CAT-IT-45 (directory lifecycle), CAT-IT-46
(change-sync upstream unavailable), CAT-IT-47 (internal error), CAT-IT-48
(reconcile export unavailable), CAT-IT-49 (private decision with public rows).
Ruling coverage is registered as CAT-IT-35 (D-17), CAT-IT-36/50 (D-23),
CAT-IT-38/53 (D-22), CAT-IT-41 (D-25), CAT-IT-42/45 (D-26), CAT-IT-52 (D-27),
CAT-IT-37 (D-20/EX-05), CAT-IT-51 (watermark/since). No unregistered L2 catalog
case gap remains.

### 5.2 Accepted-ruling coverage notes

- D-17: CAT-IT-35, CAT-UT-12/69/85 exact 30-day default/configurable window,
  immediate public withdrawal, pre-window `forbidden`
  `subject:'deletion.retention_window'`, post-window hard delete.
- D-19: CAT-IT-37/40, CAT-UT-79 absence-only; publication owns real-time outbox
  and batched notifications.
- D-20: CAT-IT-37, CAT-UT-78 absence-only (`EX-05`); ordinary within-wiki
  stored-vector search remains distinct/bounded.
- D-22: CAT-IT-22/38/53, CAT-UT-26/92 `gnosis_export_page_bytes_max`
  `not_applicable`; pagination handles large docs; inbound envelope and
  upstream staging bounds remain.
- D-23: CAT-IT-10/36/50, CAT-UT-15/64/65/66/82/88/89 no count floor, plain
  tier-local totals, public no private contribution.
- D-25: CAT-IT-41, CAT-UT-83/84 `encryption_lift_required`, backup-only, no
  private/external indexing or vector storage, lift then normal public rules.
- D-26: CAT-IT-10/42/45/51, CAT-UT-64/85/86/89 authority-free public
  gates/tombstone/routing.
- D-27: CAT-IT-52, CAT-UT-87/94 system/operator `RestoreAuthorization`
  covering affected wikis, durable directive/closure before visibility,
  authority-independent quarantine, no cross-tenant transaction atomicity.
