# backup (`BKP`) unit-test coverage

Target: frozen `strata/L2/backup/L3/unit-tests.md` (`BKP-UT-01`–`BKP-UT-57`),
integration catalog `BKP-IT-01`–`BKP-IT-43`, accepted decisions `D-17`, `D-21`,
`D-22`, `D-25`, `D-27`, `D-28`, `D-29`, the adapter boundary in
`src/backup/repository/restic-repository.ts`, and adversarial review findings
`BKP-REV-01`–`BKP-REV-14`, and second re-review findings `BKP-REV2-01`–`BKP-REV2-09`, and the service-api cross-component delta (`BKP-DELTA-01/02`).

Commands verified:

```sh
node --test tests/backup
node --test tests/backup/index.js
npm run typecheck
node strata/tools/docs-lint.mjs
```

`package.json` is intentionally unchanged in this unit; the coordinator can add
`tests/backup/index.js` to the `npm test` script. Sibling implementations,
`strata/`, canonical JSON, shared utilities and tooling were not modified.

## Test suites (83 tests total)

| Suite | Tests | Coverage |
| --- | --- | --- |
| `happy.test.ts` | 13 | UT-01–UT-08, UT-11, UT-12, UT-44, UT-55, UT-30 happy paths; D-28 issue/redeem internal seam, restic-shaped manifest/document, CDC/chunking, deterministic clock/ID, D-25 backup-only/no projection, directive mapping/mismatch rejection, quarantine with deletion-privileged prune |
| `validation.test.ts` | 17 | UT-13, UT-17–UT-28, UT-32, UT-34, UT-37, UT-39, UT-46/41 oracle checks; exact fields, no dependency call on malformed input, local vs `gnosis-sync` payload origin, cursor tamper/foreign/repository binding, unknown vs foreign snapshot/restore IDs, recursive/extra input (unknown extra keys map to fixed `input`/`ctx` fields), whole-store-only restore/import absence, cross-tenant isolation, viewer delete refusal |
| `keys-authority.test.ts` | 5 | UT-19, UT-29, UT-45, UT-56, UT-57; D-28 `client_owned`/`public_managed`, missing/destroyed/unusable capability, `escrow_factor_required`, forbidden fields, weak authority zero capability calls, unauthorized restore zero capability issue/redeem, exact second-factor forwarding |
| `repository.test.ts` | 9 | UT-09, UT-10, UT-14, UT-15, UT-16, UT-32/42, UT-50/51, UT-52, UT-36; deferral/timeout/direct refusal, read/write faults no mutation, concurrent base/lease conflict, partial staging invisibility, restore faults before record, tamper/manifest/provenance/swapped-content/provenance-spoof refusal (including manifest chunk binding), shared-chunk preservation, durable lease/process takeover, unexpected internal error cleanup |
| `restore-quarantine.test.ts` | 5 | UT-06/07/08/30/31/47/48/49/55; crash before commit, commit failure, crash after commit before response, restart recovery, unactivated replay re-stages/activates, idempotent replay preserving reconciliation, new restore refused while quarantined, missing/inconsistent ACL fail-closed, stale public rows, durable directive before activation, multi-wiki exact operator coverage/per-wiki key authorities/quarantine/reconciliation |
| `retention.test.ts` | 4 | UT-33, UT-38, UT-53, UT-54; D-17 default/configurable window, pre-window `forbidden` `deletion.retention_window` with zero key/lease/repo mutation, exact T0+30d boundary, multi-repository enumeration/purge/repack/residue/key-generation rotation evidence, shared-chunk preservation, quarantine allowed, post-window failure fail-closed, active tenant/identity tenant-record guards, D-29 evidence-only |
| `security-bounds.test.ts` | 3 | UT-35/43 redaction canaries across write/verify/restore/deferral/refusal, no key material/capability ID/proof/operator session/raw locator/request body/payload/stack in logs/outcomes/metadata, log detail bound and secret-key redaction, D-25 no `encryption_lift_required` emission from backup, status/reconcile refusal propagation |
| `review-fixes.test.ts` | 14 | BKP-REV-01–14: directive tamper paths, multi-wiki secondary quarantine + atomic store gate, tenant-scoped composite store/restoreId/wikiId isolation + mismatched replay rejection, forged primary/secondary authority zero KeyCustody calls, attacker key-name redaction, provenance counts mismatch, sweep rotation preflight/second-repo partial evidence/retry, activation failure + unactivated replay, missing-key posture no oracle (verify/restore/prune known vs unknown), explicit cursor key + rotation, instance-unique holder IDs/explicit token reacquire/7-digit numeric fence/open-throw lease release, hung repository/lease/store timeouts and cleanup, reference-only adapter capability/production guard, service-level inert refusals |
| `guards.test.ts` | 1 | Explicit `unhandledRejection`/`uncaughtException` guard across malformed/refusal/logger-throw/late-rejection-after-timeout paths |
| `review-fixes2.test.ts` | 7 | BKP-REV2-01–07: reconciled/partial replay no re-stage/activation; forged-secondary refusal independent of quarantine; late-resolving commit/prune/durable-store mutations fenced/no-mutation, hung binding timeout, deterministic hung-repository deadline refusal/reason; strict D-27 authority order + invalid-proof known/unknown test; idempotent sweep retry/zero-generation counters; record state/perWikiState/scopeTenants/reconciledAt tamper validation; explicit fencing token grammar/opaque-token rejection |
| `import-boundary.test.ts` | 1 | BKP-REV2-08 static/import-boundary guard: production composition has no reference-adapter bypass exports, reference adapter tokens contained to adapter module, service construction only in service/composition, sibling imports only via declared port files, D-09 release gates explicit |
| `delta.test.ts` | 4 | Service-api cross-component delta: durable `restoreAuthorization`/`restoreResult` evidence captured from identity authorization, frozen/cloned on status read, committed before activation and surving activation failure; missing/corrupt/legacy evidence fails closed across status/reconcile/write/replay/recovery/store commit; explicit `signal?: AbortSignal` validation/pre-aborted zero-dependency/no-mutation behavior across operations; abort during delayed repository commit and delayed durable restore commit prevents mutation with recovery evidence and no partial state |

## Per-ID disposition

| ID | Status | Notes / tests |
| --- | --- | --- |
| BKP-UT-01 | covered | happy: additive write, manifest/provenance/restic shape, D-28 encrypt issue/redeem internal, no Gnosis writes |
| BKP-UT-02 | covered | happy: direct base precondition and `previousSnapshotId` |
| BKP-UT-03 | covered | happy: verify expected provenance, deterministic `checkedAt`, repository unchanged |
| BKP-UT-04 | covered | happy: default/max page limits, opaque cursor follow, deterministic order |
| BKP-UT-05 | covered | happy: explicit prune repack/residue evidence and index removal |
| BKP-UT-06 | covered | happy: operator authorization before key capability, durable directive, activation after commit, no import fault |
| BKP-UT-07 | covered | happy: status read-only durable quarantine |
| BKP-UT-08 | covered | happy: ACL/authority reconcile, idempotent replay preserves timestamp/record |
| BKP-UT-09 | covered | repository: export deferred retryAfterMs; timeout additive deferral/direct refusal; late rejection handled by guard |
| BKP-UT-10 | covered | repository: repository read/write faults additive deferral vs direct `upstream_unavailable`, no state mutation |
| BKP-UT-11 | covered | happy: public `public_managed` write with no client escrow/second factor |
| BKP-UT-12 | covered | happy: unknown kind ignored/counted; export counts must match computed `documents`/`facts`/`ignoredUnknown` exactly (mismatch refused per REV-06) |
| BKP-UT-13 | covered | validation: malformed write refuses before any dependency call |
| BKP-UT-14 | covered | repository: concurrent base writes one commits/one conflict; omitted-base lease serialization no lost update |
| BKP-UT-15 | covered | repository: commit fault after staging additive deferral/direct refusal, no visible partial |
| BKP-UT-16 | covered | repository: restore fault and repository read faults leave no record/staging |
| BKP-UT-17 | covered | validation: write malformed envelope and local oversize exact fields/origin; unknown extra key maps to fixed `input` field (never echoed) |
| BKP-UT-18 | covered | validation: verify/list malformed envelope fields, limits, cursor type |
| BKP-UT-19 | covered | validation: prune selector/mode pairing malformed refusals |
| BKP-UT-20 | covered | validation: restore/status/reconcile malformed envelopes; scope missing/per_wiki |
| BKP-UT-21 | covered | validation: wiki/authority mismatch and malformed authority |
| BKP-UT-22 | covered | validation: identity refusal propagation with no later dependency calls |
| BKP-UT-23 | covered | validation: malformed/unknown repository binding refused before repository/lease access |
| BKP-UT-24 | covered | validation: export provenance/format/version/watermark/wikiId failures |
| BKP-UT-25 | covered | validation: revisions/counts/item kind/non-object item failures |
| BKP-UT-26 | covered | validation: local origin `local`, upstream origin `gnosis-sync`, large document accepted via CDC (no per-page byte cap) |
| BKP-UT-27 | covered | validation: malformed/tampered/foreign repository or wiki cursor `cursor_invalid`; explicit key rotation invalidates old cursors (REV-10) |
| BKP-UT-28 | covered | validation: malformed vs unknown vs foreign snapshot/restore IDs; verify/restore/prune/status/reconcile oracle; unknown/foreign restore runs strict-order system auth + authority/posture checks before `snapshot_not_found` with zero key capability calls |
| BKP-UT-29 | covered | keys-authority: key unavailable/forbidden/destroyed/missing/escrow factor/public posture; no raw key canaries |
| BKP-UT-30 | covered | happy: quarantine blocks write/restore, read-only allowed, prune allowed without release |
| BKP-UT-31 | covered | restore-quarantine: missing ACL `wiki_not_found` field `wikiId`; inconsistent ACL `quarantined` subject `restore.acl` |
| BKP-UT-32 | covered | repository: chunk tamper, manifest format/version/provenance, expected provenance, swapped snapshot, provenance spoof in both metadata copies caught by manifest chunk binding, restore refusal before auth |
| BKP-UT-33 | covered | retention: pre-window `forbidden` `deletion.retention_window` no mutation; exact boundary; configurable window; preflight/partial-sweep fail-closed evidence; malformed selector covered UT-19 |
| BKP-UT-34 | covered | validation: whole-store only, missing/invalid scope, import never invoked/absent |
| BKP-UT-35 | covered | security-bounds: redaction sentinels across outcomes, detail bound, secret-like key redaction, malicious field/subject tokens redacted |
| BKP-UT-36 | covered | repository: unexpected clock/Error returns redacted `internal_error`, lease released, no commit |
| BKP-UT-37 | covered | validation/keys-authority/review-fixes: cross-tenant foreign IDs, cross-tenant same restoreId/wikiId composite isolation, weak viewer delete, local owner restore refused, no oracle |
| BKP-UT-38 | covered | retention/review-fixes: publication-style deleted sweep seam, rotation preflight, second-repo partial evidence/retry, evidence-only boundary |
| BKP-UT-39 | covered | validation: recursive/extra input (fixed `input` field), logger failure swallowed, bounded timeout/cursors/limits |
| BKP-UT-40 | covered | validation/review-fixes: provenance/format/version/counts/kind/unknown/stored mismatch; all three counts validated against items |
| BKP-UT-41 | covered | restore-quarantine/review-fixes: quarantine bypass, missing ACL, stale public rows, deletion-privileged prune, directive tamper fail-closed |
| BKP-UT-42 | covered | repository/review-fixes: tamper/provenance/conflict fields including fence takeover/stale commit and numeric 7-digit fence |
| BKP-UT-43 | covered | security-bounds/review-fixes: sentinel exfiltration control across logs/outcomes/storage and attacker key names |
| BKP-UT-44 | covered | happy/review-fixes: client-encrypted backup-only, normal backup/verify/restore via D-28, no index/publish surface |
| BKP-UT-45 | covered | keys-authority: scoped capability fail-closed, raw-key-shaped extra input rejected with fixed `input` field, internal surface exact operation |
| BKP-UT-46 | covered | validation: unknown vs foreign ID oracle with identical outcome/log shape excluding ctx ids |
| BKP-UT-47 | covered | restore-quarantine/review-fixes/review-fixes2: durable crash before/after commit, commit failure, restart recovery re-assert, fully-quarantined/unreconciled unactivated replay re-stages/activates visibly, activation failure after commit stays fail-closed with `activationPending` evidence, idempotent replay, new restore blocked; fully reconciled replay returns existing result and partially reconciled replay refuses **without** re-staging/activation/mutation (BKP-REV2-01) |
| BKP-UT-48 | covered | restore-quarantine: missing ACL + stale public rows fail-closed, directive committed before activation, mapping preserved |
| BKP-UT-49 | covered | restore-quarantine: multi-wiki exact operator coverage, uncovered/local refused zero key calls, per-wiki authorities after auth, durable directive, per-wiki reconcile; secondary quarantine checked before keys/staging and atomically in store |
| BKP-UT-50 | covered | repository/happy: prune under quarantine with repack/shared-chunk isolation and remaining blocked writes |
| BKP-UT-51 | covered | repository: shared chunk retained for other wiki, unique chunk removed, S2 still verifies |
| BKP-UT-52 | covered | repository/review-fixes/review-fixes2: two durable lease-store instances, active conflict, expiry takeover monotonic token, stale worker commit rejected, instance-unique holders with same requestId, explicit token same-holder reacquire, explicit `fence-<digits>` grammar/numeric 7-digit fence compare, opaque token rejection, lease release on adapter-open throw |
| BKP-UT-53 | covered | retention: multi-repo deleted sweep pre/post window, configurable window, active tenant refusal, malformed selector UT-19 |
| BKP-UT-54 | covered | retention/review-fixes: post-window residual removal, retained shared chunk, key-generation rotation evidence, D-29 no tombstone/global claim, rotation/second-repo failures with partial-mutation evidence and retry |
| BKP-UT-55 | covered | happy/review-fixes/delta: directive mapping preserves `restoreId`/`affectedWikiIds`/`durable`/`persistedAt`; mismatches rejected `quarantined` `restore.quarantine`; durable record directive and durable restore evidence (`restoreAuthorization`/`restoreResult`) tamper/absence validated on status/reconcile/replay/write/recovery/store paths with no release/mutation |
| BKP-UT-56 | covered | keys-authority/review-fixes: local owner/uncovered restore refusal before any key capability issue/redeem, no record/staging/cross-tenant write; forged primary/secondary `keyAuthorities` rejected before KeyCustody calls |
| BKP-UT-57 | covered | keys-authority: owner `key.repository` authority required for write/verify/prune; missing second factor `escrow_factor_required`; exact proof forwarded to issue seam |

## BKP-REV-01–14 resolutions

| Finding | Resolution and tests |
| --- | --- |
| BKP-REV-01 | `validateRestoreRecordQuarantine` (`validateRestoreQuarantineDirective` + `directiveMatchesRecord`, persistedAt bound to `createdAt`) is enforced in store `get`/`replayCommitted`/`markReconciled`/`listForWiki`/`findRecord`/`recoverOnStartup`/`commitRestoreAtomically` and service `getRestoreStatus`/`reconcileRestore`/replay/recovery. Tampered `restoreId`, `affectedWikiIds`, `durable`, `persistedAt`, `state` all refuse `quarantined` subject `restore.quarantine` with no release/mutation; tested service-level. |
| BKP-REV-02 | `restoreStore` checks `isQuarantined(affected, tenant)` for every affected wiki before key acquisition/staging; `commitRestoreAtomically` repeats the atomic check across all affected wiki scopes. Quarantined secondary refuses `quarantined` with zero key calls/staging/new records/no overwrite; service and direct-store tests. |
| BKP-REV-03 | Durable store keyed by `(tenantId, wikiId, restoreId)`; `get`/`lookupByRestoreId`/`replayCommitted`/`listForWiki`/`isQuarantined`/`findRecord`/`markReconciled` tenant scoped. Replay rejects mismatched tenant (invisible), repository, or snapshot. Cross-tenant same-restoreId/same-wikiId isolation and replay-mismatch tests. |
| BKP-REV-04 | Every authority candidate used for D-28 capabilities (including primary `keyAuthorities`) is identity-revalidated (`key.repository`, owner role, tenant/wiki match) before any KeyCustody call; primary posture candidate is revalidated before metadata key posture check. Forged primary/secondary candidates refuse before any key capability issue/redeem; zero KeyCustody/test counter assertions. |
| BKP-REV-05 | Unknown extra envelope keys map to fixed canonical field `input`; unknown context keys map to fixed `ctx`; logging sanitizes/bounds `field`/`subject` tokens and redacts non-canonical values. Canary tests with raw path, newline, `SENTINEL`, and 500-char key names show no echo in outcomes or logs. |
| BKP-REV-06 | Export provenance `documents`, `facts`, and `ignoredUnknown` are all validated against computed items; mismatch refuses `snapshot_integrity_failed` field `counts` before key/repository mutation. UT-12 updated to exact counts; mismatch negative added. |
| BKP-REV-07 | Sweep phase 1 acquires leases and preflights read/list/fence/rotation for every repository before any mutation; phase 2 uses combined atomic `deleteSnapshotsAndRotateKeyGeneration` (delete + repack + rotation evidence in one state transition). Rotation failure preflights leave both repos unchanged; second-repo mutation failure returns refusal with structured partial-mutation evidence (`partialMutation`, mutated/pending counts, `failedRepositoryId`, `retryRequired`) and no misleading success; retry is idempotent. |
| BKP-REV-08 | Activation after durable commit is timeout/failure controlled; activation failure/timeout returns refusal `upstream_unavailable` with `activationPending` evidence, keeps durable quarantined record, discards unactivated staging, and blocks writes. Replay of committed-but-unactivated restore re-stages/activates visibly and idempotently (deterministic tenant/wiki/restore target ref, no duplicate record, persistedAt preserved); subsequent replay after activation needs no key capability. Tests for activation failure + crash replay. |
| BKP-REV-09 | `verifySnapshot` acquires key capability before `findSnapshot`; `pruneSnapshots` already keys before listing; `restoreStore` performs metadata-only key posture precheck (with primary candidate identity validation) before read-only snapshot plan. Known vs unknown snapshot now produce identical `escrow_factor_required`/`key_unavailable`/`forbidden` outcomes/logs under missing second factor, destroyed key, or weak authority; tests cover verify/prune/restore. **Validation-order note (updated BKP-REV2-04):** read-only snapshot plan runs first, then `authorizeSystemRestore` (exact affected set; requested wiki set on unknown plan failure), then authority validation, replay, metadata key posture precheck, quarantine gate, and key-capability issuance/redemption. Posture never issues/redeems a key capability; known/unknown snapshot restore returns identical authorization/posture/invalid-proof refusals when the optional metadata proof seam is available. |
| BKP-REV-10 | Cursor signing key is required explicitly (UTF-8 >=32 bytes); no hard-coded fallback; service/composition throws on missing/short key. Test harness supplies explicit deterministic `TEST_CURSOR_SIGNING_KEY`. Tests cover missing/short key throw, rotation invalidating old cursors (no silent restart), and old/new cursor validity. |
| BKP-REV-11 | Lease holder IDs come from an instance-unique service source (`holderInstanceId` or random UUID + counter) unrelated to `requestId`; same-holder reacquire requires explicit `resumeFencingToken`; fencing comparisons use numeric monotonic sequence; adapter open occurs inside try/finally so lease is released on open throw. Tests: same-requestId cross-worker conflict, explicit-token reacquire, 6→7-digit fence crossing, open-throw lease release. |
| BKP-REV-12 | All repository read/write/prune/restore/activate, lease acquire/release/isCurrent, key-capability, authority/ACL, and durable quarantine store phases are bounded by `request_timeout_seconds` via `raceWithTimeout`; timeouts map to additive deferral (write additive) or `upstream_unavailable` with `reason: 'timeout'` (and `activationPending` for activation), with staged/lease cleanup. Tests cover hung repository read/commit/prune/restore/activate, hung durable commit, hung lease acquire/release, and late rejection guard. |
| BKP-REV-13 | `AdapterCapabilities` marks the in-memory adapter `engine: 'in-memory-reference'`, `referenceOnly: true`, `productionReady: false`, `embeddedRusticCore: false`, `stockResticOracleVerified: false`, `s3BackendFixtureVerified: false`; factory exposes it. `assertProductionRepositoryFactory` and default `createBackupRepositoryService` fail closed unless a production `rustic-core` adapter claims all gates; explicit `createReferenceBackupRepositoryService`/`allowReferenceAdapter` is reference-only. `BACKUP_ADAPTER_RELEASE_GATES` tracks embedded rustic_core, stock restic inspect/restore oracle, S3-compatible fixture parity. |
| BKP-REV-14 | Explicit `unhandledRejection`/`uncaughtException` guard test added; service-level refusal inertness test verifies no snapshot/lease/quarantine mutation and canonical logs. COVERAGE claims corrected (UT-12/17/47/55/45/39 and sweep/lease/timeout behavior). |

## BKP-REV2-01–09 resolutions

| Finding | Resolution and tests |
| --- | --- |
| BKP-REV2-01 | Replay checks `perWikiState`/`reconciledAt` before any staging/activation. Fully reconciled replay returns the existing committed result only (no staging, activation, key calls, record mutation or progress reset); any partially reconciled record fails closed `quarantined` subject `restore.quarantine` with no staging/activation/overwrite and no quarantine bypass. Tests cover fully reconciled + lost staging and partial reconciliation + lost staging (visibility stays false, reconciled state preserved, secondary quarantine still blocks writes). |
| BKP-REV2-02 | Restore validates every affected-wiki authority through `IdentityPort.authorizeAction` before using any `keyAuthorities.tenantId` for quarantine checks, key posture, or KeyCustody; plan failure path validates primary authority before posture too. Forged-secondary probe tests assert identical `forbidden`/`authority` outcome/log and zero KeyCustody calls whether the secondary wiki is quarantined or not. |
| BKP-REV2-03 | `OperationDeadline`/`AbortSignal` is created per operation and threaded through repository adapter calls (`EngineCallContext.signal`), binding resolution (`BindingOperationOptions.signal`), lease store phases, durable quarantine store mutations, key capability posture/acquire, and module phases; binding resolution is deadline-wrapped in write/verify/list/prune/restore/sweep. Mutating-call timeouts return explicit recovery evidence (`ambiguousMutation`, `recoveryRequired`, `fencingRetained`) and retain the fencing lease instead of releasing/reporting inert no-mutation; adapter mutating methods recheck the aborted signal/token immediately before atomic apply so late-resolving commit/delete/restore/store commits do not mutate after refusal. Tests cover late-resolving commit, prune delete, durable restore commit, hung binding, and deadline refusal/reason for a hung repository phase after binding resolution (deterministic assertion, no tight real-time elapsed threshold). |
| BKP-REV2-04 | Restore order is strict D-27: read-only snapshot plan -> `authorizeSystemRestore` (exact affected set) -> authority revalidation -> replay -> key posture precheck -> quarantine -> key capability. The unknown-snapshot path runs `authorizeSystemRestore` (requested wiki set) -> authority validation -> posture before returning `snapshot_not_found`, eliminating the avoidable authorization/posture existence oracle. Added optional non-mutating `MetadataSecondFactorVerifier.verifySecondFactorProof` seam (detected at runtime on KeyCustodyPort; no capability issuance); fixture implements it, so invalid-proof known vs unknown restore snapshots return identical `escrow_factor_required`/`escrow.factor` logs/outcomes with zero key capability calls. Authority-order test instruments identity/key-custody ports and asserts `authorizeSystemRestore` is first and precedes any authority action/key posture/capability call. **Tracked cross-component seam:** declared `KeyCustodyPort` does not yet expose metadata proof verification; if the runtime key-custody port lacks the optional method, invalid non-empty escrow proofs are verified only at `issueRepositoryKeyCapability` after authorization/plan/posture (documented residual invalid-proof existence gap; missing-factor, destroyed-key, weak-authority and authorization signals are eliminated). Owner: identity-tenancy + backup; recheck trigger: identity adds a non-mutating second-factor proof verification metadata op. |
| BKP-REV2-05 | Adapter persists per-repository/wiki sweep evidence and combined sweep skips mutation when no wiki snapshots remain: already-purged sweep retries report `keyGenerationRotated: true` without incrementing repack/keyGeneration; zero-generation repositories report `keyGenerationRotated: false` with no increments. Tests assert counters/generation stability across partial retry, repeated sweep, and zero-generation sweep. |
| BKP-REV2-06 | `validateRestoreRecordState` enforces `perWikiState` exact coverage of `affectedWikiIds` with allowed values only, `scopeTenants` exact coverage (when present) with non-empty tenant ids, `perWikiReconciledAt` exact match to reconciled wikis and ISO timestamps, and `reconciledAt` iff all affected wikis are reconciled. Store lookup/find/list use primary-tuple fallback so corrupted scope maps are found and rejected fail-closed rather than hidden; tamper tests cover all fields across status/reconcile/write paths. |
| BKP-REV2-07 | Fencing token grammar is explicit `^fence-(\d+)$` with numeric sequence/version; `parseFencingToken`, `isValidFencingToken`, `parseFencingTokenSequence`, `isFencingTokenOlder` reject opaque/non-numeric tokens fail-closed; lease store validates tokens on acquire/resume/renew/release/isCurrent; adapter validates lease token before preflight/commit/delete/rotate/combined mutations. Tests cover invalid token parsing, opaque resume rejection, adapter preflight/delete rejection with snapshot intact, and 6→7-digit numeric ordering. |
| BKP-REV2-08 | `src/backup/composition.ts` exports only `assertProductionRepositoryFactory`, `createBackupRepositoryService` (fail-closed production guard) and `BACKUP_ADAPTER_RELEASE_GATES`; `BackupRepositoryService`/reference constructor/`allowReferenceAdapter` bypass exports are removed. `import-boundary.test.ts` statically asserts no reference-adapter token/construction outside `repository/restic-repository.ts`, no direct service construction outside its module/composition, sibling imports only via declared port files, and D-09 gates explicit. Unit harness constructs internal service under `tests/backup` only. |
| BKP-REV2-09 | New detail fields/seams mapped here: `ambiguousMutation`/`recoveryRequired`/`fencingRetained` (mutating timeout recovery evidence), `activationPending`, `reconciled`/`reconciledCount`/`quarantinedCount`, partial sweep evidence fields; `OperationDeadline`/AbortSignal threading; optional metadata proof verification seam; explicit fencing token grammar; persisted sweep evidence; `ImportBoundary` static guard. Coordinator may record a design delta for these implementation notes/seams. |

## Service-api cross-component delta (BKP-DELTA-01/02)

Additive deltas for coordinator/design-delta recording:

- **Durable restore evidence (BKP-DELTA-01):** `RestoreRecord` now requires `restoreAuthorization: RestoreAuthorization` and `restoreResult: RestoreResult`; `RestoreStatus` now requires both fields. `restoreStore` captures the identity-issued `system_operator` `RestoreAuthorization` returned by `authorizeSystemRestore` and builds the durable `RestoreResult` (provenance + quarantine directive + `restoredAt`) atomically inside the same `commitRestoreAtomically` record commit before activation. `getRestoreStatus` returns validated, cloned, deep-frozen copies of the durable evidence (`cloneRestoreAuthorization`/`cloneRestoreResult`); tampering/absence/legacy records lacking evidence fail closed with `quarantined` subject `restore.quarantine` on status/reconcile/write/replay/recovery/store paths and are never synthesized. Validation checks exact authorization fields (`authorityKind: system_operator`, `state: active`, restoreId/affectedWikiIds match, ISO timestamps), exact result identity/scope/state/restoredAt/quarantine and provenance shape/content, and rejects extra fields.
- **Explicit deadline signal (BKP-DELTA-02):** Declared optional `signal?: AbortSignal` on `WriteSnapshotInput`, `VerifySnapshotInput`, `ListSnapshotsInput`, `PruneSnapshotsInput`, `RestoreStoreInput`, `GetRestoreStatusInput`, and `ReconcileRestoreInput`. Input validation accepts only duck-typed `AbortSignal` objects (`aborted: boolean`, `addEventListener` function) and refuses invalid shapes with `validation_error` field `signal`. The service combines the caller signal with the operation-wide `OperationDeadline` (`AbortSignal.any` or linked controller fallback), checks it before any dependency call, and threads it through binding/repository/lease/durable-store phases; aborting maps timeout-style outcomes with `detail.reason: 'aborted'`, prevents staging/commit/delete/restore/activation/durable-store mutation (including late-resolving delayed calls via adapter/store signal/fence rechecks), and preserves fenced recovery semantics (`ambiguousMutation`, `recoveryRequired`, `fencingRetained`).
- **Implementation note:** pre-aborted `writeSnapshot` follows additive deferral for `posture: 'additive'` and canonical `upstream_unavailable` for `posture: 'direct'`; all other operations return `upstream_unavailable` with `reason: 'aborted'` and perform zero dependency/lookup/mutation calls.

## Integration-case coverage

`BKP-IT-01`–`BKP-IT-43` are covered at unit/reference-adapter level as follows:
IT-01–IT-08 happy paths (`happy.test.ts`, `repository.test.ts`),
IT-09–IT-12 deferral/fault mapping (`repository.test.ts`),
IT-13–IT-19 integrity/key/quarantine (`repository.test.ts`, `keys-authority.test.ts`, `happy.test.ts`, `review-fixes.test.ts`),
IT-20/38/40 retention window/multi-repo sweep (`retention.test.ts`, `review-fixes.test.ts`),
IT-21 large docs/total staging bounds (`validation.test.ts`),
IT-22–IT-29 validation/IDs/redaction (`validation.test.ts`, `security-bounds.test.ts`, `review-fixes.test.ts`),
IT-30 S3-compatible reference/managed parity is **partial** (reference in-memory adapter only; no S3 backend fixture or network),
IT-31–IT-33 faults (`repository.test.ts`, `review-fixes.test.ts`),
IT-34 crash/recovery/replay (`restore-quarantine.test.ts`, `review-fixes.test.ts`),
IT-35/36/42/43 D-27 multi-wiki/missing ACL/directive mapping/zero key calls (`restore-quarantine.test.ts`, `keys-authority.test.ts`, `review-fixes.test.ts`),
IT-37 D-25 backup-only (`happy.test.ts`, `security-bounds.test.ts`),
IT-39/IT-41 shared chunks/ID indistinguishability (`repository.test.ts`, `validation.test.ts`).

## Adapter gap (explicit, tracked)

**Real `rustic_core` / stock `restic` adapter is NOT implemented in this
environment.** `src/backup/repository/restic-repository.ts` defines the
`BackupRepositoryEngineAdapter` (`ResticRepository`) seam with runtime
`AdapterCapabilities` marking the in-memory reference adapter as
`referenceOnly`/`productionReady: false`, and implements a deterministic
in-memory reference adapter modeling restic-format snapshot documents,
mandatory content-defined chunking, client-side AES-GCM chunk encryption with
key fingerprints/variants, atomic staged commit under lease/fence, physical
prune/repack/shared-chunk/residue verification, combined delete+repack+rotation
atomic sweep mutation, restore stage/activate and key-generation rotation
evidence.

What is **not** verified or faked:

- No `rustic_core` native binding/embedded engine is loaded and no `restic`
  binary exists here; stock `restic inspect/restore` oracle execution is **not
  run**. Tests assert the modeled restic-shaped document fields and manifest
  tag but make no claim that the stock oracle passed.
- Production composition fails closed via `assertProductionRepositoryFactory`
  / `createBackupRepositoryService` unless a production adapter reports
  `engine: 'rustic-core'`, `embeddedRusticCore`, `stockResticOracleVerified`
  and `s3BackendFixtureVerified`. The release gates are exported as
  `BACKUP_ADAPTER_RELEASE_GATES`. There is no exported reference-adapter
  bypass constructor or option; unit harnesses construct the internal service
  class directly under `tests/backup`, and `import-boundary.test.ts` enforces
  the static boundary.
- Chunking/encryption in the reference adapter are deterministic reference
  implementations, not restic's wire-compatible pack/index format.

## Other partials / cross-component notes

- **Repository key-generation rotation evidence:** `KeyCustodyPort` exposes no
  repository-key rotation operation; the adapter records rotation evidence
  (`repositoryKeyGeneration` increment + `keyGenerationRotated: true`) under
  the `D-28` `repository.encrypt` capability. Wiring identity-owned
  `KeyRecord.repositoryKeyGeneration` rotation / key destruction timing remains
  a cross-component integration seam (identity-tenancy + deployment-licence +
  backup adapter).
- **Durable stores / processes:** lease store and restore/quarantine store are
  durable-shaped in-memory backings shared across service instances in tests
  (simulating restart/another worker); no Postgres/Redis/S3 persistence is
  exercised. D-21 one-database-per-tenant placement is a deployment/identity
  concern and is not implemented here; backup carries opaque `repositoryId`
  bindings and tenant/wiki filters.
- **Sweep partial mutation evidence:** per-repository delete+repack+rotation is
  atomic in the reference adapter, and all repositories are preflighted before
  mutation. A second-repository failure after a first repository committed
  returns refusal `upstream_unavailable` with structured partial evidence in
  the structured log (`partialMutation`, mutated/pending counts,
  `failedRepositoryId`, `retryRequired`; timed-out mutations add
  `ambiguousMutation`/`recoveryRequired`/`fencingRetained` and retain their
  lease) and retry is idempotent with persisted per-repository sweep evidence
  (already-purged/zero-generation repositories do not increment repack or
  key-generation counters again). The frozen `PruneResult` type has no
  partial-results variant, so partial evidence is carried in the redacted log
  and durable repository state rather than a new public field.
- **Composition boundaries not owned by backup:** catalog row quarantine,
  publication public-gate closure, D-29 durable cross-tenant tombstone and
  global sweep completion, and service-api's validated directive-to-catalog
  mapping are exercised in tests with fixtures/helpers, not sibling
  implementations. `backup` emits `RestoreQuarantineDirective` and
  backup-generation evidence only and never writes sibling rows.
- **D-25 publish/consumer gates:** backup/verify/restore work for
  client-encrypted wikis via `D-28`; `encryption_lift_required` on publish,
  index, reference, cite, discovery and vector-egress paths is owned by
  identity/catalog/publication/interlink/service-api and is not emitted by
  backup.
- **Timeout mechanics:** timeout tests use injected `requestTimeoutMs` (default
  canonical `request_timeout_seconds`) with real short timers and hung
  promise fixtures; no wall-clock 30-second waits. One `OperationDeadline`/
  `AbortSignal` is shared by all phases of an operation; cleanup lease/staging
  races remain bounded; mutating timeouts retain fencing and expose recovery
  evidence instead of claiming no mutation while late work may still resolve.
- **S3-compatible backend parity (BKP-IT-30):** partial as noted above; no
  Garage/SeaweedFS/managed-S3 fixture or network is present in this unit.
