# deployment-licence (DEP) coverage

## Test commands

- `node --test tests/deployment-licence` — 101 tests, 101 pass, 0 fail (Node 26 native TS stripping).
- `node --test tests/deployment-licence/index.js` — same 101 tests via explicit index.
- `npm run typecheck` — clean across the repository (including `src/deployment-licence/**`, `tests/deployment-licence/**`, and `interlink`).
- `node strata/tools/docs-lint.mjs` — 0 errors.

## Implemented files (`src/deployment-licence/`)

- `interface.ts` — frozen interface types; **type-only** publication import/re-export (`PublicationDeletionGate`); no runtime value import/re-export from publication. `PublicationDeletionGateVerifier` is the required injected provenance seam.
- `index.ts` — public module surface (no canonical provider port).
- `profile/` — `deployment-profile.ts`, `parity-manifest.ts`, `restore-posture.ts`, `source-offer.ts`, `encryption-posture.ts`, `key-hierarchy.ts`, `instance-revisit.ts`.
- `evidence/licence-evidence-source.ts` — `LicenceEvidenceSource`, injected enumerator seam, deterministic fixture adapter, sealed/fail-closed production composition guard, timeout wrapper, sealed `FilesystemProcessLicenceEvidenceSource` + factory.
- `evidence/filesystem-evidence-io.ts` — bounded actual filesystem/`/proc` evidence readers: package manifests/lockfile/installed metadata enumeration with SPDX allowlist, source import module-graph scan, process launch inspection, LICENSE/NOTICE/source-offer verification.
- `tenancy/` — `tenant-placement.ts`, `tenant-provisioning-observer.ts`, `tenant-record-shape.ts`.
- `keys/` — `escrow-operations.ts`, `key-custody-gate.ts`, `key-record-shape.ts`.
- `licence/` — `licence-lint.ts`, `process-seam-audit.ts`.
- `lifecycle/` — `deletion-coordination.ts`, `discovery-evidence.ts`.
- `logging/` — `log-schema.ts`, `redaction.ts`.
- `authority/authority-gate.ts`
- `errors/refusal-mapping.ts`
- `bounds/` — `limits.ts`, `freeze.ts`, `digest.ts`
- `surface/deployment-licence-surface.ts` — 12 operations; internal-only D-24 checks; production composition guard; required injected `verifyPublicationDeletionGate`.

No file under `src/deployment-licence/` imports backup/catalog/gnosis-sync/interlink/service-api or sibling implementation internals; no deployment-licence source contains runtime publication imports or `derivePublicationDeletionGate`. `tests/deployment-licence/security-matrix.test.ts` enforces the import boundary (including type-only publication imports); `tests/deployment-licence/helpers.ts` imports publication's real `derivePublicationDeletionGate` and `verifyPublicationDeletionGate` directly from `src/publication/ports/publication-port.ts` for test fixtures/provenance checks.

## Operations implemented

All 12 `DeploymentLicenceSurface` operations:

- `validateDeploymentProfile` — shape/safe IDs, AGPL product licence, D-01 parity, D-09 backend, single region policy, restore/discovery postures, independently enumerated and bounded notice/source-offer/process/module-graph evidence, deep-frozen branded profile retaining D-21/D-25/D-28 posture.
- `resolveTenantPlacement` — internal-only, pure, validated profile region policy only, policy digest verified by `isValidatedDeploymentProfile`, deep-frozen branded placement with D-21 revisit trigger/owner.
- `verifyTenantProvisioning` — owner-only authorizeAction revalidation, immutable placement digest/region check, opaque locator presence, D-25 backup-only/publication eligibility, D-21 policy, operation-wide deadline, no mutation.
- `getKeyEscrowPosture` — owner-only metadata projection, EX-01 narrow hazard only for `client_no_escrow`, D-25/D-28/D-17 posture, frozen hierarchy, no unwrap.
- `recoverEscrowKey` — owner-only, proof shape/bounds validated **before any KeyCustodyPort call**, delegate `releaseEscrowKey`, exact `key_unavailable`/`escrow_factor_required` propagation, no proof/key/wrapped logging.
- `coordinateKeyRotation` — owner-only read-only posture, D-17 after-window rotation sequence (fresh frozen per call), D-28 frozen hierarchy, `destroyRequested:false`, never destroys keys.
- `runLicenceLint` — internal-only, independent manifest/module-graph/process-launch/notice evidence with actual serialized-size/count bounds, single operation-wide deadline, deterministic sorted census digest, fail-closed `fault.deployment.licence_lint`, build gate exits 0/2.
- `auditProcessSeam` — internal-only independent inspection, single deadline, separate/unmodified/wire-only/no-linked-import + retained digest match; module-graph fields map to stage `moduleGraph`, process-launch linked/imported fields map to `processInspection`.
- `getDeletionRotationPosture` — owner-only D-17 retention/rotation, D-28 frozen hierarchy, D-29 publication-owned tombstone/sweep completion context, fresh frozen `rotationSequence`/`sweepTargets`, DB-drop proof only when `deleted`.
- `coordinateTenantDeletionRequest` — owner-only; local gate validation + injected publication runtime provenance verification occur **before** `IdentityPort.authorizeAction` and before any `requestTenantDeletion`; forged complete plain gate rejected `validation_error` `field:'deletionGate'`, zero identity calls/no mutation; only proven matching gate calls `authorizeAction('wiki.delete')` then `requestTenantDeletion` once.
- `auditDiscoveryEvidence` — publication-flag consultation, no private/deleted advertisement, deleted withdrawal, local opt-out not advertised, safe ids/ref.
- `redactStructuredLog` — internal-only closed event/operation/level/refusal schema, correlation/request id bounds, detail size bound first, per-event typed allowlist when detail is present, optional absent detail allowed (record returned without `detail`), fresh scalar object, no rejected-content echo.

## Review finding resolutions (DEP-REV-01..14)

| Finding | Resolution | Regression coverage |
| --- | --- | --- |
| REV-01 | Deep-clone/deep-freeze all nested validated profile structures (region policy/allowedRegions, parity, restore/discovery, posture blocks, notice/sourceOffer/gnosisProcess) and placement nested policy; `isValidatedDeploymentProfile` validates exact D-25 capability map and recomputes region policy digest. | `profile-validation.test.ts` DEP-REV-01 nested freeze/mutation tests; happy profile/placement tests. |
| REV-02 | Required injected `verifyPublicationDeletionGate` seam on surface and deletion coordinator; type-only `PublicationDeletionGate`; runtime provenance verified on original gate object; forged complete plain gate rejected `field:'deletionGate'`, zero identity calls. | `deletion-discovery.test.ts` complete forged gate + rejecting verifier tests; `helpers.ts` test verifier backed by real `derivePublicationDeletionGate`. |
| REV-03 | Removed runtime `derivePublicationDeletionGate` re-export from interface/index; kept `export type { PublicationDeletionGate }`; tests import derive directly from publication port; import-boundary test rejects runtime publication value/side-effect imports. | `security-matrix.test.ts` strengthened import boundary. |
| REV-04 | Guarded reads/snapshots for `rawCtxOf`, `safeContextIds`, `validateOperationContext`, `buildLogRecord`, redactor input/record/detail, profile snapshot, and catch logging; hostile getters/Proxies resolve to canonical refusal + structured log without throwing. | `security-matrix.test.ts` DEP-REV-04 hostile proxy/getter tests; `logging.test.ts` hostile detail getter test. |
| REV-05 | Actual serialized-size/count bounds (`JSON_REQUEST_BODY_BYTES_MAX`, derived `MAX_EVIDENCE_ITEMS`) enforced before evidence processing in lint and profile validator; breaches map to `payload_too_large` with exact `evidence` / `evidence.importedModuleIds` / `evidence.inspectedModuleCount` / `dependencies` fields. | `licence-lint.test.ts` DEP-REV-05 actual oversized manifests/module-id arrays and oversized notice payload tests. |
| REV-06 | `OperationDeadline` gives one operation-wide deadline across sequential evidence and port calls; remaining budget passed to evidence calls and identity/key gates. | `licence-lint.test.ts` DEP-REV-06 multi-call hanging evidence test. |
| REV-07 | Production guard ignores caller `evidenceKind` and trusts only adapters sealed by the internal registration in `licence-evidence-source.ts`; the sealed `FilesystemProcessLicenceEvidenceSource` is accepted while fixture, injected, proxied, subclassed and forged objects fail closed. | `licence-lint.test.ts` guard/production factory tests; `security-matrix.test.ts` normal-surface positive control; `evidence-production.test.ts` sealed/forged matrix and production surface end-to-end. |
| REV-08 | Removed pre-validation getKeyRecord metadata read in `recoverEscrowKey`; proof shape/bounds validated before any KeyCustodyPort call; proof-shape refusals use safe authority subject; release refusals use propagated key subject. | `tenancy-keys.test.ts` DEP-UT-31 zero key calls assertion; `logging.test.ts` UT-69 zero key calls on oversize proof. |
| REV-09 | Frozen constants and per-call frozen copies of `rotationSequence` / `sweepTargets` (plus frozen posture providers/constants); mutation isolation tested. | `tenancy-keys.test.ts` DEP-REV-09 rotation test; `deletion-discovery.test.ts` DEP-REV-09 posture test. |
| REV-10 | Deletion request validates gate locally + provenance after owner check and tenant binding but before `authorizeAction`; gate refusals assert zero `IdentityPort` calls. | `deletion-discovery.test.ts` UT-63/REV-02; `security-matrix.test.ts` AV-07; all gate-refusal assertions include `authorizeAction.length === 0`. |
| REV-11 | Process seam stage mapping aligned: processLaunch `linkedImport`/`importedModuleIds` -> `processInspection`; moduleGraph fields remain `moduleGraph`. | `licence-lint.test.ts` UT-41 added process-launch linked/imported cases. |
| REV-12 | Optional `detail` allowed when absent (record returned without detail); per-event schema still enforced when present. | `logging.test.ts` DEP-REV-12 absent/present/invalid detail tests; helper allows absent detail. |
| REV-13 | Removed trivial `assertNoRefusalLogs([])` assertions; deleted/valid gates use real `derivePublicationDeletionGate`; added forged gate, nested immutability, noticeRef, absent detail, process-launch linked/imported regression tests. | `profile-validation.test.ts`, `deletion-discovery.test.ts`, `logging.test.ts`, `licence-lint.test.ts`, `security-matrix.test.ts`. |
| REV-14 | Removed dead `schemaFieldForRedaction`, `safeRegion`, `propagateRefusal`; refreshed this coverage file. | `grep`/typecheck; this document. |

## Re-review follow-up resolutions (DEP-REV2-02..06)

| Finding | Resolution | Regression coverage |
| --- | --- | --- |
| REV2-02 | `verifyProvenance` accepts only strict `true` or strict `{ok:true}` with no failure refusal/value/extra keys; rejects `{ok:false,value:true}`, `{ok:true,value:false}`, `{valid:true}`, `{value:true}`, thrown verifiers, non-booleans and all other shapes. | `deletion-discovery.test.ts` fail-open verifier-shape matrix, thrown verifier, positive `true`/`{ok:true}` controls. |
| REV2-03 | `OperationDeadline` stores injected `#now` and uses it in `remaining()`/`expired()`; `createOperationDeadline(timeoutMs, now)` passes the clock through; deadline utilities exported. | `security-matrix.test.ts` deterministic clock test. |
| REV2-04 | Hostile-ctx regression now invokes all 12 operations with throwing `requestId`/`correlationId`/`surface` getters and asserts canonical refusal + structured log for each of the 36 cases. | `security-matrix.test.ts` DEP-REV-04 hostile getter/proxy test. |
| REV2-05 | Manifest count/oversize evidence refusals unified on canonical `payload_too_large` field `'evidence'` (DEP-UT-39); added 1025 minimal manifests regression. | `licence-lint.test.ts` REV-05 tests. |
| REV2-06 | `COVERAGE.md` refreshed: 84 tests, full `npm test` includes deployment-licence + interlink, repository typecheck clean, real publication provenance verifier used; added frozen/tampered/cloned/proxied derived-gate refusal regression with zero identity calls. | `deletion-discovery.test.ts` DEP-REV2-06 regression. |

## Unit case coverage (`DEP-UT-nn`)

| Case IDs | Test file / coverage | Status |
| --- | --- | --- |
| UT-01..14 | `happy.test.ts` (profile self/managed/backends, placement, provisioning, key posture, escrow recovery, rotation, lint determinism/build gate, process seam, deletion posture/request, discovery, log redaction) | Covered |
| UT-15..20, UT-58, UT-68, noticeRef | `profile-validation.test.ts` | Covered |
| UT-36..42, UT-58, UT-60/66, UT-65, REV-05/06/07 | `licence-lint.test.ts` | Covered |
| UT-19, UT-21..35, UT-54, UT-62, UT-70, REV-08/09 | `tenancy-keys.test.ts` | Covered |
| UT-43..49, UT-55, UT-56, UT-63, REV-02/09/10 | `deletion-discovery.test.ts` | Covered |
| UT-50..53, UT-64, UT-67, UT-69, REV-12 | `logging.test.ts` | Covered |
| UT-53, UT-54, UT-61, UT-63, UT-64, UT-65, UT-66, REV-03/04/07 | `security-matrix.test.ts` | Covered (UT-61 is a broad hostile/malformed sweep plus dedicated malformed cases) |
| Production evidence adapter matrix | `evidence-production.test.ts` (actual manifests/installed metadata, SPDX open/non-open/unknown/dangling-operator fail-closed, module graph clean/linked/string-literal masking/digest, `/proc` fixture separate/unmodified/wire/linked/native-lib/absent/hostile/EACCES, notice/source-offer actual files and missing/unsafe/explicit refs, sealed guard forged/subclass/Proxy, production surface profile+lint end-to-end) | Covered |
| Production adapter adversarial review fixes (pass 1) | F1 native `libgnosis` matching + `/proc` EACCES fail-closed; F2 explicit `noticeRef`/`sourceOfferRef` no fallback substitution; F3 SPDX operator alternation + AGPLv3 title/version/body check; F4 string-literal masking + `} import` capture + bare scope false-positive fix; F5 bounded `opendir` traversal + `O_NOFOLLOW`/opened-fd root verification; F6 preload injection makes `wireContractOnly:false` | Covered in `evidence-production.test.ts` |
| Production adapter adversarial review fixes (DEP-EV-01..11) | DEP-EV-01 plain-data deps snapshot + Proxy/accessor refusal with single read; DEP-EV-02 configured engine executable/digest identity + decoy/ambiguous refusal; DEP-EV-03 environ `NODE_OPTIONS`/`LD_PRELOAD` checks + allowed maps/loaders; DEP-EV-04 deleted/spaced maps parser; DEP-EV-05 tokenizer with template interpolation/regex/static/dynamic/require call scanning and computed fail-closed; DEP-EV-06 canonical AGPLv3 sections/fingerprint, conflicting-grant rejection, meaningful NOTICE/source-offer shape; DEP-EV-07 proc root containment/O_NOFOLLOW/symlink rejection + streaming configurable fd cap; DEP-EV-08 all non-engine maps/fds inspection + neutral service detection; DEP-EV-09 `MAX_EVIDENCE_ITEMS` walk/specifier/dir/entry/token caps + deadlines; DEP-EV-10 per-observation hashed manifestIds + v1/workspace/link handling + declared-dep lock-presence decision; DEP-EV-11 expanded deterministic tests | Covered in `evidence-production.test.ts` |
| Production adapter second hardening (DELTA-01..08) | DELTA-01 `gnosis-core.js`/`gnosis-engine.ts` extension-stripped engine recognition; DELTA-02 explicit service candidate selection with best-effort unrelated process scan, expanded common system library allowlist and realistic Node maps; DELTA-03 configured neutral service env verification and ambiguous service refusal; DELTA-04 string escape decoding, property/aliased `require`, long import clauses, JSX `.tsx`/`.jsx` support; DELTA-05 canonical normalized AGPL-3.0 full/body SHA-256 fingerprint + ordered section titles, structured copyright/licence NOTICE and structured source-offer checks; DELTA-06 fd-dir opened-path containment, deleted-exe refusal, digest-only scan cache/64-path bound; DELTA-07 declared dependencies require installed metadata unless workspace/link/explicitly allowed (`allowedLockOnlyDependencies`/`allowLockOnlyDeclaredDependencies`); DELTA-08 expanded tests | Covered in `evidence-production.test.ts` |

Integration cases `DEP-IT-01`..`DEP-IT-31` are covered by the corresponding unit cases above. `DEP-IT-26` post-window owner finalisation/sweep remains owned by publication/identity/backup; deployment-licence reports posture only and never calls owner ports. All deletion-gate refusal tests use gates derived by publication's `derivePublicationDeletionGate` through the injected verifier seam; only forged/unproven gates bypass derivation and are rejected.

## Attack-vector mapping

- `AV-01`: closed event/allowlisted detail, scalar grammar incl. base64-like rejection, size/id/proof bounds, canaries, no proof/wrapped/key/escrow material; `logging.test.ts`, `tenancy-keys.test.ts`, `security-matrix.test.ts`.
- `AV-02`: owner-before-identity/gate checks, tenant binding, `wiki_not_found` no-oracle, immutable placement, no locator; `tenancy-keys.test.ts`, `deletion-discovery.test.ts`, `security-matrix.test.ts`.
- `AV-06`/`AV-08`: D-25 capability map, posture flags, discovery gating/withdrawal audit; `happy.test.ts`, `profile-validation.test.ts`, `deletion-discovery.test.ts`, `security-matrix.test.ts`.
- `AV-07`/`AV-13`: publication-derived + runtime-proven gate exact validation before identity, D-17/D-28/D-29 posture only, no owner-port calls; `deletion-discovery.test.ts`, `security-matrix.test.ts`.
- `AV-10`: hostile proxy/getter sweep, shape/size/count/deadline bounds, canonical refusals and allowlisted logs; `security-matrix.test.ts`, `logging.test.ts`, `licence-lint.test.ts`.
- `AV-14`/`AV-15`: independent bounded evidence enumeration, deterministic lint/build gate, linked-import/process-seam audits, no Gnosis library import; `licence-lint.test.ts`, `profile-validation.test.ts`, `security-matrix.test.ts`.
- `AV-17`: internal-only rejection on five operator checks, no MCP/HTTP adapter, MCP configuration key refused; `licence-lint.test.ts`, `profile-validation.test.ts`, `security-matrix.test.ts`.

Accepted exceptions used narrowly: `EX-01` only for `client_no_escrow` hazard/`key_unavailable`; `EX-05`/D-20 absence-only parity test; `EX-06` whole-store restore posture only.

## Adapter gaps and tracked residuals

- **Production filesystem/process licence evidence adapter implemented.** `FilesystemProcessLicenceEvidenceSource` independently reads actual `package.json`/`package-lock.json` (v1/v2/v3; link entries recorded and skipped, workspace/unnamed entries deterministically named)/installed `node_modules` metadata into bounded `DependencyManifestRecord[]` (SPDX allowlist with strict operator alternation; missing/unknown licence fails closed as `non_open`/`NOASSERTION`; per-observation hashed safe logical `manifestId`). **Lock-only decision:** declared dependencies must have installed metadata unless they are workspace/link entries or explicitly allowed via `allowedLockOnlyDependencies` / `allowLockOnlyDeclaredDependencies`; otherwise fail-closed `internal_error`. Source roots are scanned with a JS/TS tokenizer (string escape decoding with unknown escapes failing closed, template interpolation recursion, regex masking, static/side-effect/dynamic/require/property/alias require detection, unlimited import/export `from` clause scan to statement terminator, `.tsx`/`.jsx` JSX text masking with `{...}` expression tokenization, computed dynamic import/require fail-closed, bounded specifiers/module ids/files/dirs/tokens/deadlines). `/proc` inspection uses configurable `procRoot`, root-containment-verified bounded reads, symlink pid/fd rejection, opened-fd dir path containment, configurable streaming fd cap, explicit service candidates (configured `expectedServiceExecutablePath`, service marker/current pid, or engine-reference evidence), best-effort engine-ref scan of unrelated processes (unreadable unrelated entries skipped), expanded common system library allowance plus configurable allowed maps/loaders, `/proc/<pid>/environ` checks (`NODE_OPTIONS`/`LD_PRELOAD`/etc.), engine executable path and/or SHA-256 identity (decoys/ambiguous/no-match fail closed; deleted exe fails closed; digest-only scanning caches by exe and caps 64 distinct exe paths). LICENSE requires canonical normalized AGPL-3.0 full/body SHA-256 fingerprint, ordered section titles and conflicting-grant rejection; NOTICE requires structured copyright/licence lines; source offer requires structured offer/availability text. Sealed via module-private WeakSet; `createProductionDeploymentLicenceSurface` snapshots plain-data deps once and refuses Proxy/accessor deps.
- **Release-gate environment caveats for the real adapter.** The current repository root contains `LICENSE` but no `NOTICE` or `SOURCE_OFFER` file, so default production `verifyNoticeAndSourceOffer`/`runLicenceLint`/`validateDeploymentProfile` fail closed until those actual files exist (or roots/refs are configured appropriately). Process inspection requires an explicit expected engine executable path (`engineExecutablePath`/`expectedEngineExecutablePath`/`engineIdentity.executablePath`) and/or `expectedEngineBinaryDigest`/`engineBinarySha256`/`engineBinaryDigest`, readable `/proc/<pid>/environ`, allowed runtime maps (configurable `allowedEngineMaps`/`allowedServiceMaps`/`allowedMaps`/`allowedLibraryPaths`), and a single matching separate engine process; configured service identity must identify exactly one non-engine process. Real process supervision/integration remains owned by build/release tooling. Recheck trigger: build/release tooling wave and root NOTICE/source-offer files.
- Publication runtime gate provenance is injected through `verifyPublicationDeletionGate`; deployment-licence imports publication **types only** and never calls `PublicationPort`. Composition/service-api must provide the verifier from publication's public port. Publication now freezes and provenance-binds derived gates; tests use the real `derivePublicationDeletionGate` and `verifyPublicationDeletionGate` from publication's public port, and assert frozen/tampered/cloned gates are refused before any identity call.
- No external HTTP/MCP adapter exists by design (D-24; owned by `service-api`).
- No durable store/tenant-cluster/key-custody implementation in this component; in-memory test stubs only.
- `fault.deployment.licence_lint` is injectable through evidence metadata, `DeploymentLicenceDeps.faults`, or `isFaultActive`; `fault.identity.*` are exercised through dependency port refusal outcomes.

## Interpretation notes / cross-component issues

- `DEP-UT-46` listed a malformed `deletionGate` detail `{stage:'shape'}` while `DEP-UT-63`/`DEP-IT-29` require `{stage:'publicationGate'}`; implementation uses `{stage:'publicationGate'}` for all gate failures and `{stage:'shape'}` for non-gate input shape errors.
- `resolveTenantPlacement` with wholly non-object input refuses `field:'ctx'`; non-object/blank `requestedRegion` refuses `field:'requestedRegion'`.
- `package.json` now includes `tests/deployment-licence/index.js` and `tests/interlink/index.js` in `npm test`; repository typecheck and design lint are clean.
