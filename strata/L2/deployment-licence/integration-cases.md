# L2 — `deployment-licence` integration cases

**Component:** `deployment-licence` (prefix `DEP`, wave 5)
**Contract:** `strata/L2/deployment-licence/interface.md`; implementation design in `L3/design.md` and `detailed-plan.md`.
**Parity classes** (from `strata/L1/e2e-test-plan.md` §5): `P1-PARITY` (identical capability in managed and self-instantiated deployments), `P1-MANAGED-OPS` (managed operational default may differ, self-instantiated equivalent exists), `P1-EXTERNAL` (blocked on an external seam; written against the contract).
**Shared assertion rule for every invalid case:** the operation returns exactly one canonical refusal name, emits exactly one allowlist-redacted structured log (`level: error`, `subsystem: deployment-licence`, exact closed `event`/`operation`/`refusal`, safe `subject`/`field`, `correlationId`/`requestId` bounded by `correlation_id_bytes_max`, detail matching `LogDetailSchemas[event]` and ≤ `log_detail_bytes_max` containing no secret/key/token/cookie/capability material/raw host path/DSN/body/encoded value/stack), mutates no state, and throws no uncaught exception/unhandled rejection. HTTP status mapping is canonical `strata/canonical/refusals.json` applied by `service-api`; these cases assert refusal names only.

All `AV-xx` and `ATK-E2E-nn` identifiers below are canonical from `strata/canonical/registry.json`. All decisions `D-17`–`D-30` are accepted (2026-12-23); accepted behavior is asserted directly. Evidence-source fixtures (`fx-evidence-*`) are independent `LicenceEvidenceSource` fixtures, not caller-supplied census or launch claims.

---

## 1. Happy paths

### DEP-IT-01 — Self-instantiated deployment exposes every feature with retained evidence and accepted posture
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-14` (control), `AV-01` (control), `AV-06` (control: D-25 capability posture)
- **Steps:**
  1. Build `fx-profile-self-1`: `profileId:'prof-self-1'`, `mode:'self_instantiated'`, `licence:'AGPL-3.0-only'`, `noticeRef:'notice-self-1'`, `sourceOfferRef:'offer-self-1'`, `gnosisProcess:{posture:'separate_unmodified_process',wireContractOnly:true}`, `backupBackend:'garage'`, `regionPolicy:{defaultRegion:'eu-west-1',allowedRegions:['eu-west-1']}`, restore posture `{scope:'whole_store_only',quarantineOnRestore:true,missingAclReads:'private'}`, discovery posture `{consultPublicationFlag:true,withdrawOnDeletion:true,localOptOutSupported:true}`, parity all canonical P1 features `available` in both modes.
  2. Configure independent `fx-evidence-open` (open manifests, module graph no linked import, process launch separate/unmodified/wire-only, notice/source-offer present).
  3. Call `validateDeploymentProfile` with `ctx { requestId:'req-dep-01', correlationId:'corr-dep-01', surface:'internal' }`.
- **Expected:** `ok:true`; branded `ValidatedDeploymentProfile`; `mode:'self_instantiated'`; `licence:'AGPL-3.0-only'`; `parityManifest` 5 entries all `available`; immutable `regionPolicy`; retained `notice`, `sourceOffer` (`ref:'offer-self-1'`), `gnosisProcess` (`linkedImport:false`, module/process digests); accepted D-21 `instanceRevisitPolicy` (trigger `tenant_requires_own_region_and_own_blast_radius`, owner `deployment-licence`, `instanceProvisionedInP1:false`); accepted D-25 `encryptionCapability` (client levels backup-only/client-owned vectors/no publication/index/reference/citation/discovery/vector egress; public indexed/publishable); accepted D-28 `repositoryKeyHierarchy` (per-wiki hierarchy, deployment/repository master + per-wiki data key, client_owned levels, owner-second-factor escrow, explicit public_managed, scoped capability, raw keys never logged); no hosted-only; no mutation.
- **Log assertion:** optional `deployment_profile_validated` info log with allowlisted detail `{stage:'profile',parity:'verified'}` and ids; no secret/path.
- **No-mutation/no-throw:** returns `Outcome`; state unchanged.

### DEP-IT-02 — Managed deployment differs only in operational defaults
- **Parity class:** `P1-MANAGED-OPS`
- **AV coverage:** `AV-14` (control: no hosted-only capability)
- **Steps:**
  1. Build `fx-profile-managed-1` with `mode:'managed'`, same licence/notice/source-offer/process/restore/discovery declarations and same 5 parity entries, `backupBackend:'managed_s3'`, `regionPolicy:{defaultRegion:'eu-west-1',allowedRegions:['eu-west-1','us-east-1']}`, `sourceOfferRef:'offer-managed-1'`.
  2. Call `validateDeploymentProfile` with `fx-evidence-open`; compare capability availability and accepted D-21/D-25/D-28 posture against DEP-IT-01.
- **Expected:** `ok:true`; `backupBackend:'managed_s3'`; region policy default `'eu-west-1'`; capability availability and accepted posture identical to DEP-IT-01; evidence retained; no mutation.
- **Log assertion:** optional info log allowlisted; no secret/path.
- **No-mutation/no-throw:** returns `Outcome`; state unchanged.

### DEP-IT-03 — Deterministic licence census/lint passes from independent manifests
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-14`
- **Steps:**
  1. Configure `fx-evidence-open` returning sorted open dependencies `alpha@1.0.0 (Apache-2.0)` and `beta@2.3.0 (MIT)`, module graph/process launch clean, notice/source-offer present.
  2. Call `runLicenceLint` with `ctx { requestId:'req-dep-03', correlationId:'corr-dep-03', surface:'internal' }`.
  3. Reconfigure evidence source with `fx-evidence-open-reordered` and call again.
- **Expected:** both `ok:true`; `status:'passed'`, `deterministic:true`, `checkedDependencies:2`, `engineSeam:'separate_unmodified_process'`, `noticePresent:true`, `sourceOfferPresent:true`; both `censusDigest` identical non-empty; module/process digests present; build gate exit `0`; no caller census input exists; no mutation.
- **Log assertion:** optional `licence_lint_passed` info with allowlisted detail `{stage:'lint',checkedDependencies:2}`; no raw path/secret.
- **No-mutation/no-throw:** returns `Outcome`; state unchanged.

### DEP-IT-04 — Tenant placement from immutable region policy and owner provisioning verification
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-02` (control), `AV-06` control (D-25 eligibility)
- **Steps:**
  1. Use branded validated profile from DEP-IT-01 (`regionPolicy.allowedRegions:['eu-west-1']`, `defaultRegion:'eu-west-1'`).
  2. Call `resolveTenantPlacement` with `requestedRegion:'eu-west-1'` and again without region; capture branded `TenantPlacement`.
  3. Use identity fixture `TenantRecord {tenantId:'t-1', wikiId:'w-1', region:'eu-west-1', databaseId:'opaque-db-1', state:'active'}`, active escrow-wrapped `KeyRecord k-1` (`repositoryKeyId:'rk-1'`, `repositoryKeySource:'client_owned'`), owner `ResolvedAuthority` for `t-1`/`w-1`.
  4. Call `verifyTenantProvisioning` with that validated profile, immutable placement, `tenantId:'t-1'`.
- **Expected:** placement calls `ok:true`, `region:'eu-west-1'` (requested/default), `regionPolicyDigest` matching profile, `databaseIsolation:'one_database_per_tenant_shared_cluster'`, accepted D-21 `instanceRevisitPolicy`; verification `ok:true`, `tenantState:'active'`, `region:'eu-west-1'`, `regionPolicyDigest` matching, `databaseLocatorPresent:true`, no `databaseId`, key active/escrow true, accepted D-21 policy, `backupOnly:true`, `publicationEligible:false`; no mutation; no duplicate allowlist.
- **Log assertion:** optional info log allowlisted; detail does not contain `'opaque-db-1'` or host path/DSN.
- **No-mutation/no-throw:** read-only; state unchanged.

### DEP-IT-05 — Owner escrow recovery with second factor and accepted D-25/D-28/D-17 posture
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-01` (control), `AV-06` control
- **Steps:**
  1. Use active `client_escrow_wrapped` key `k-1` and owner `ResolvedAuthority` from DEP-IT-04; owner has active second factor in identity fixture.
  2. Call `getKeyEscrowPosture`; expect `ok:true` with `secondFactorRequiredForRecovery:true`, `escrowPresent:true`, no hazard, `repositoryKeyId:'rk-1'`, `repositoryKeySource:'client_owned'`, accepted D-28 `keyHierarchy`, `backupOnly:true`, `publicationEligible:false`, `requiresEncryptionLiftForPublication:true`, `clientOwnsVectorIndexing:true`, `retentionWindowDays:30`, `retentionWindowConfigurable:true`, `rotationTiming:'after_retention_window'`, hard-delete/key/repository rotation booleans true.
  3. Call `recoverEscrowKey` with `secondFactor:{method:'totp',proof:'synthetic-factor-0001'}`; capture log sink.
- **Expected:** posture succeeds owner-only with accepted posture; recovery `ok:true` returns imported opaque `EscrowRelease` (`level:'client_escrow_wrapped'`, `wrappedKey` present, `keyId:'k-1'`, `wikiId:'w-1'`); no plaintext key/raw key material; captured logs contain neither `'synthetic-factor-0001'` nor `wrappedKey`; no mutation.
- **Log assertion:** success log canonical allowlisted schema only; no proof/wrapped key.
- **No-mutation/no-throw:** returns `Outcome`; key state unchanged here.

### DEP-IT-06 — Allowlist structured log baseline
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-01` (control), `AV-10` (control)
- **Steps:**
  1. Call `redactStructuredLog` with `ctx {requestId:'req-dep-06',correlationId:'corr-dep-06',surface:'internal'}` and record `{level:'error',event:'deployment_profile_rejected',operation:'validateDeploymentProfile',refusal:'validation_error',field:'parity[0].selfInstantiated',subject:'remote_search',detail:{stage:'parity'}}`.
  2. Inspect returned record and log sink.
- **Expected:** `ok:true`; `subsystem:'deployment-licence'`; closed `event`/`operation`; ids within 128 bytes; `refusal:'validation_error'`; safe `field`/`subject`; detail exactly `{stage:'parity'}` fresh object; serialized detail ≤ 4096; no extra/unknown keys.
- **Log assertion:** emitted record matches closed schema/allowlist exactly; no secret/path/stack.
- **No-mutation/no-throw:** returns `Outcome`; no throw.

### DEP-IT-07 — Deletion proof posture with accepted D-17 retention/rotation and D-28/D-29 facts
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-07` (control), `AV-13`
- **Steps:**
  1. With owner authority for `t-1`, call `getDeletionRotationPosture` with `TenantRecord.state:'deletion_requested'`.
  2. Use fixture `TenantRecord.state:'deleted'` and call again.
- **Expected:** first `ok:true` with `deletionProof:'drop_tenant_database'`, `databaseDropProvable:false`, accepted D-17 `retentionWindowDays:30`, `retentionWindowConfigurable:true`, `softDeleteWindow:'retention_window_days'`, `hardDeleteTiming`/`keyRotationTiming`/`backupGenerationSweepTiming`/`repositoryRotationTiming` all `'after_retention_window'`, `rotationSequence:['hard_delete','key_rotation','repository_rotation']`, accepted D-28 `keyHierarchy`, accepted D-29 `sweepCompletionSemantics:'publication_owned_tombstone_propagation'`, `tombstoneEvidence:'publication_owned'`, `sweepTargets` all six including `backup_generations`/`solomon_advertisements`; second same except `databaseDropProvable:true`; no state mutation; no finalize/destroy call.
- **Log assertion:** optional info log allowlisted; no locator/host path.
- **No-mutation/no-throw:** read-only; state unchanged.

### DEP-IT-08 — Solomon discovery gating and withdrawal evidence audit
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-08` (control)
- **Steps:**
  1. Call `auditDiscoveryEvidence` with `{wikiId:'w-1',publicationState:'published',advertised:true,publicationFlagConsulted:true,localOptOut:false,withdrawn:false,evidenceRef:'advert-1'}`.
  2. Call with `{wikiId:'w-1',publicationState:'deleted',advertised:false,publicationFlagConsulted:true,localOptOut:false,withdrawn:true,evidenceRef:'withdraw-1'}`.
  3. Call with `{wikiId:'w-1',publicationState:'published',advertised:false,publicationFlagConsulted:true,localOptOut:true,withdrawn:false,evidenceRef:'optout-1'}`.
- **Expected:** all `ok:true`; `gating:'publication_flag'`; published advertised control `advertised:true`; deleted `withdrawalRecorded:true`; local opt-out unadvertised accepted; no mutation. Withdrawal evidence follows accepted D-29 publication-owned tombstone/sweep completion.
- **Log assertion:** optional info log allowlisted; no raw path.
- **No-mutation/no-throw:** read-only; state unchanged.

### DEP-IT-09 — Restore posture declaration enforces whole-store, quarantine and private missing ACL
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-13` (control: restore posture context; `D-08`/`D-16`/`D-27` context/`EX-06`)
- **Steps:**
  1. Validate profile `fx-profile-restore-ok` with `restorePosture:{scope:'whole_store_only',quarantineOnRestore:true,missingAclReads:'private'}` + `fx-evidence-open`.
- **Expected:** `ok:true`; validated `restorePosture` exactly those values; no per-wiki import field/surface; no assertion of Gnosis import; no mutation. Cites `EX-06` narrowly (whole-store restore only until import). Under accepted D-27, system/operator restore authority, fail-closed public-gate closure and durable quarantine belong to identity/backup/publication/catalog; deployment-licence only validates this profile declaration.
- **Log assertion:** optional info log; no secret/path.
- **No-mutation/no-throw:** pure validation + evidence enumeration; no throw.

---

## 2. Malformed, invalid, auth, boundary, race and failure cases

### DEP-IT-10 — Malformed deployment profile, unsafe identifiers and hosted-only/embedding-comparison parity mismatch
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-10`, `AV-14`, `AV-01`
- **Steps:**
  1. Call `validateDeploymentProfile` with missing `regionPolicy`, extra unknown key `hostedOnlyFeature:'x'`, non-safe `profileId:'/var/secret/prof'`, overlong/control/`%2F` `profileId`, each with `fx-evidence-open`.
  2. Call with well-shaped profile where parity `remote_search` has `selfInstantiated:'unavailable'`.
  3. Call where parity omits `discovery`.
  4. Call with parity entry feature `embedding_comparison` (accepted D-20/EX-05 absence).
- **Expected:** each `ok:false`, `refusal:'validation_error'`; step 1 exact fields `regionPolicy` (missing), `hostedOnlyFeature` (unknown key), `profileId` (unsafe id, subject omitted); step 2 `field:'parity[<index>].selfInstantiated'`, `subject:'remote_search'`; step 3 `field:'parity'`, `subject:'discovery'`; step 4 `field:'parity[<index>].feature'`, `subject:'embedding_comparison'`; raw path/encoded value never echoed; no mutation.
- **Log assertion:** each emits one `level:'error'` log `event:'deployment_profile_rejected'`, `operation:'validateDeploymentProfile'`, `refusal:'validation_error'`, exact safe `field`/`subject` (omitted when unsafe), ids; detail `{stage:'shape'}` for shape/profile/unknown-key fixtures and `{stage:'parity'}` for parity fixtures; captured log contains no `'/var/secret/prof'`/`'%2F'`.
- **No-mutation/no-throw:** returns `Outcome`; state unchanged; no uncaught throw.

### DEP-IT-11 — Missing source offer/NOTICE/wrong licence and malformed sourceOfferRef
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-14`, `AV-10`
- **Steps:**
  1. Call `validateDeploymentProfile` with `fx-profile-self-1` + `fx-evidence-missing-source-offer`.
  2. Call with `fx-evidence-missing-notice`.
  3. Call with `fx-evidence-wrong-licence` (and separately `licence:'MIT'` input).
  4. Call with `sourceOfferRef:'/var/secret/offer'`, `'https://host/offer'`, `'%2Foffer'`, `'a..b'`, control string, or 129-byte ref, with `fx-evidence-open`.
- **Expected:** step 1 `ok:false`, `refusal:'licence_boundary_violation'`, `field:'sourceOffer'`; step 2 `field:'notice'`; step 3 `field:'licence'`; subject safe `profileId`; step 4 `ok:false`, `refusal:'validation_error'`, `field:'sourceOfferRef'`, subject safe `profileId`; raw ref never echoed; no mutation.
- **Log assertion:** each emits one `level:'error'` log `event:'deployment_profile_rejected'`, `operation:'validateDeploymentProfile'`, exact canonical refusal (`licence_boundary_violation` steps 1–3, `validation_error` step 4), exact field, safe subject, ids; detail `{stage:'sourceOffer'}` step 1, `{stage:'notice'}` step 2, `{stage:'licence'}` step 3, `{stage:'sourceOffer'}` step 4; no raw ref/URL/path/encoded value in detail/log.
- **No-mutation/no-throw:** state unchanged; no throw.

### DEP-IT-12 — Non-open dependency detected from independent manifests fails lint and build gate
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-14`
- **Steps:**
  1. Configure `fx-evidence-omitted-nonopen`: actual manifests contain open `alpha` and non-open `zeta@9.9.9 (Proprietary-1.0, licenceClass:'non_open')`; no caller declaration exists to omit it.
  2. Call `runLicenceLint` with `ctx {requestId:'req-dep-12',correlationId:'corr-dep-12',surface:'internal'}`.
  3. Invoke build gate with the result.
- **Expected:** `runLicenceLint` returns `ok:false`, `refusal:'licence_boundary_violation'`, `field:'dependencies[1].licenceClass'`, `subject:'zeta'`; build gate exits non-zero; no mutation.
- **Log assertion:** one log `level:'error'`, `subsystem:'deployment-licence'`, `event:'licence_lint_failed'`, `operation:'runLicenceLint'`, `refusal:'licence_boundary_violation'`, `field:'dependencies[1].licenceClass'`, `subject:'zeta'`, `correlationId:'corr-dep-12'`, `requestId:'req-dep-12'`, detail `{stage:'dependencies',dependencyId:'zeta',licenceClass:'non_open'}` only; no raw path/secret.
- **No-mutation/no-throw:** state unchanged; no throw/unhandled rejection.

### DEP-IT-13 — Malformed or oversize second-factor proof shape
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-10`, `AV-01`
- **Steps:**
  1. Call `recoverEscrowKey` owner with active escrow-wrapped `k-1` and `secondFactor:{method:'sms',proof:'123456'}`.
  2. Call with `{method:'totp',proof:''}`.
  3. Call with `{method:'totp',proof:'x'.repeat(70000)}` (> `json_request_body_bytes_max`).
- **Expected:** step 1 `ok:false`, `refusal:'validation_error'`, `field:'secondFactor.method'`; step 2 `ok:false`, `refusal:'validation_error'`, `field:'secondFactor.proof'`; step 3 `ok:false`, `refusal:'payload_too_large'`, `field:'secondFactor.proof'`; subject safe `'k-1'` on all steps; no `releaseEscrowKey` call; no mutation.
- **Log assertion:** each emits one `level:'error'` log `event:'escrow_recovery_rejected'`, `operation:'recoverEscrowKey'`, the step's exact canonical refusal, the step's exact field, `subject:'k-1'`, ids, detail `{stage:'shape'}` on all steps; captured log never contains the proof value or repeated `'x'` body.
- **No-mutation/no-throw:** state unchanged; no throw.

### DEP-IT-14 — Escrow recovery with missing or invalid second factor
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-01`
- **Steps:**
  1. Call `recoverEscrowKey` owner, active `client_escrow_wrapped` `k-1`, omitting `secondFactor`.
  2. Call with `{method:'totp',proof:'wrong-factor-001'}` rejected by identity fixture.
- **Expected:** both propagate `ok:false`, `refusal:'escrow_factor_required'`, `subject:'k-1'`, `field:'secondFactor'`; no wrapped key; no mutation.
- **Log assertion:** each emits one `level:'error'` log `event:'escrow_recovery_rejected'`, `operation:'recoverEscrowKey'`, `refusal:'escrow_factor_required'`, `subject:'k-1'`, `field:'secondFactor'`, ids, detail `{stage:'factor'}`; no proof value.
- **No-mutation/no-throw:** key/tenant state unchanged; no throw.

### DEP-IT-15 — No-escrow key loss refuses, cites EX-01 hazard and exposes backup-only D-25 posture
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-01`, `AV-06` control
- **Steps:**
  1. Use `client_no_escrow` `k-no-escrow-1`, active, `escrowPresent:false`, owner authority.
  2. Call `getKeyEscrowPosture`.
  3. Simulate passphrase/key loss in identity/key fixture and call `recoverEscrowKey` with `{method:'totp',proof:'synthetic-factor-15'}`.
- **Expected:** posture `ok:true` with `level:'client_no_escrow'`, `escrowPresent:false`, `secondFactorRequiredForRecovery:false`, `noEscrowHazard:'EX-01'`, `repositoryKeySource:'client_owned'`, accepted D-28 `keyHierarchy`, accepted D-25 `backupOnly:true`, `publicationEligible:false`, `requiresEncryptionLiftForPublication:true`, `clientOwnsVectorIndexing:true`, accepted D-17 retention/rotation facts; recovery `ok:false`, `refusal:'key_unavailable'`, `subject:'k-no-escrow-1'`, no wrapped key, no mutation. Only allowed `EX-01` use in this component; `encryption_lift_required` is owned by identity/catalog/publication/interlink/service-api and not originated here.
- **Log assertion:** refusal `level:'error'`, `event:'escrow_recovery_rejected'`, `operation:'recoverEscrowKey'`, `refusal:'key_unavailable'`, `subject:'k-no-escrow-1'`, ids, detail `{stage:'key'}`; no key/passphrase/factor proof.
- **No-mutation/no-throw:** state unchanged; no throw.

### DEP-IT-16 — Wrong tenant region / unsafe requested region
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-02`, `AV-10`
- **Steps:**
  1. Call `resolveTenantPlacement` with branded profile `regionPolicy.allowedRegions:['eu-west-1']` and `requestedRegion:'us-east-1'`.
  2. Call with `requestedRegion:''`, and with `requestedRegion:'/var/secret/eu'` / `%2F` / control / overlong.
- **Expected:** each `ok:false`, `refusal:'validation_error'`; step 1 `field:'region'`, `subject` omitted; step 2 malformed grammar `field:'requestedRegion'`, `subject` omitted; raw region/path/encoded value never echoed; no placement returned; no mutation.
- **Log assertion:** one `level:'error'` log per call `event:'tenant_placement_rejected'`, `operation:'resolveTenantPlacement'`, `refusal:'validation_error'`, exact safe field (`region` step 1, `requestedRegion` step 2), `subject` absent, ids; detail `{stage:'region'}` step 1, `{stage:'shape'}` step 2; captured log contains no raw region/path/encoded value.
- **No-mutation/no-throw:** state unchanged; no throw.

### DEP-IT-17 — Oversize and invalid log detail
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-01`, `AV-10`
- **Steps:**
  1. Call `redactStructuredLog` with valid record and detail `{body:'x'.repeat(5000)}` (> `log_detail_bytes_max` 4096).
  2. Call with detail `{stage:'parity'}` valid, and malformed variants `{note:'synthetic-token-17'}`, `{stage:'/var/secret'}`, `{dependencyId:'%2Fvar%2Fsecret'}`, `{dependencyId:'c2VjcmV0'}`, nested object/array, non-object string.
- **Expected:** step 1 `ok:false`, `refusal:'payload_too_large'`, `field:'detail'`; step 2 every malformed/unknown/encoded/path/nested/non-object case `ok:false`, `refusal:'validation_error'`, `field:'detail'`; no rejected value/body/secret/encoded content echoed; no mutation.
- **Log assertion:** oversize log `level:'error'`, `event:'log_record_rejected'`, `operation:'redactStructuredLog'`, `refusal:'payload_too_large'`, `field:'detail'`, ids, detail `{stage:'size'}`; each malformed log same event/operation, `refusal:'validation_error'`, `field:'detail'`, ids, detail `{stage:'detail'}`; captured log contains no `'xxxx'` body, `'synthetic-token-17'`, path, percent/base64 string, no stack.
- **No-mutation/no-throw:** returns `Outcome`; no throw.

### DEP-IT-18 — Linked-engine import or non-separate process seam detected independently
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-14`, `AV-15`
- **Steps:**
  1. Call `auditProcessSeam` with branded profile declaring separate/unmodified + `fx-evidence-linked-import` whose module graph and process launch report `linkedImport:true` and `importedModuleIds:['gnosis-core']`.
  2. Call `auditProcessSeam` with fixture where `linkedImport:false`, `importedModuleIds:[]`, `unmodified:true`, `wireContractOnly:true`, `separateProcess:false`.
  3. Call `runLicenceLint` with the `fx-evidence-linked-import` fixture from step 1.
  4. Verify test module graph has no library import of Gnosis.
- **Expected:** step 1 `ok:false`, `refusal:'licence_boundary_violation'`, `field:'launch.linkedImport'`, subject `'gnosis'`; step 2 `ok:false`, `refusal:'licence_boundary_violation'`, `field:'launch.separateProcess'`, subject `'gnosis'`; step 3 `ok:false`, `refusal:'licence_boundary_violation'`, `field:'engine.linkedImport'`, subject `'gnosis'`, build gate non-zero; no linked import accepted; no mutation.
- **Log assertion:** step 1 `event:'process_seam_rejected'`, `operation:'auditProcessSeam'`, `refusal:'licence_boundary_violation'`, `field:'launch.linkedImport'`, `subject:'gnosis'`, ids, detail `{stage:'moduleGraph'}`; step 2 same event/operation/refusal with `field:'launch.separateProcess'`, detail `{stage:'processInspection'}`; step 3 `event:'licence_lint_failed'`, `operation:'runLicenceLint'`, `refusal:'licence_boundary_violation'`, `field:'engine.linkedImport'`, `subject:'gnosis'`, ids, detail `{stage:'engine'}`; no raw module path.
- **No-mutation/no-throw:** state unchanged; no throw.

### DEP-IT-19 — Concurrent tenant provisioning observed before activation
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-02`
- **Steps:**
  1. Identity fixture `TenantRecord.state:'provisioning'` for `t-1`; owner authority + branded profile + immutable placement.
  2. Issue two concurrent `verifyTenantProvisioning` calls.
  3. Flip fixture to `state:'active'` and issue two concurrent calls again.
- **Expected:** provisioning calls each `ok:false`, `refusal:'validation_error'`, `field:'tenantState'`, `subject:'t-1'`, no mutation; active calls each `ok:true` observation with accepted D-21 policy and D-25 `backupOnly:true`/`publicationEligible:false` for `client_escrow_wrapped`; no DB created/dropped by deployment-licence; no dual writer.
- **Log assertion:** each refused call one `level:'error'` log `event:'tenant_provisioning_rejected'`, `operation:'verifyTenantProvisioning'`, `refusal:'validation_error'`, `field:'tenantState'`, `subject:'t-1'`, ids, detail `{stage:'tenantState'}`; active calls emit no refusal log.
- **No-mutation/no-throw:** state changes only by fixture toggle; no uncaught throw/unhandled rejection.

### DEP-IT-20 — Escrow key unwrap failure yields exact key_unavailable without leakage
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-01`
- **Steps:**
  1. Configure canonical fault seam `fault.identity.key_unwrap` at identity/key-custody boundary for `client_escrow_wrapped` `k-1`.
  2. Call `recoverEscrowKey` owner with valid `{method:'totp',proof:'synthetic-factor-20'}`.
  3. Clear fault and repeat.
- **Expected:** faulted call `ok:false`, **exact** `refusal:'key_unavailable'`, no `wrappedKey`, no key material in response/log, no mutation; cleared call `ok:true` control; no uncaught throw.
- **Log assertion:** faulted call one `level:'error'` log `event:'escrow_recovery_rejected'`, `operation:'recoverEscrowKey'`, `refusal:'key_unavailable'`, `subject:'k-1'`, ids, detail `{stage:'unwrap'}`; captured logs contain neither proof nor wrapped key.
- **No-mutation/no-throw:** key state unchanged; no throw/unhandled rejection.

### DEP-IT-21 — Licence lint fault fails closed and blocks build
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-14`
- **Steps:**
  1. Configure canonical fault seam `fault.deployment.licence_lint`.
  2. Call `runLicenceLint` with `ctx {surface:'internal'}` and `fx-evidence-open`.
  3. Invoke build gate.
- **Expected:** `ok:false`, `refusal:'internal_error'` (no false pass, no report); build gate exit non-zero; no mutation.
- **Log assertion:** one `level:'error'` log `subsystem:'deployment-licence'`, `event:'licence_lint_failed'`, `operation:'runLicenceLint'`, `refusal:'internal_error'`, ids, detail `{stage:'lint'}`; no raw path/secret.
- **No-mutation/no-throw:** state unchanged; no throw/unhandled rejection.

### DEP-IT-22 — Discovery evidence violation refused
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-08`
- **Steps:**
  1. Call `auditDiscoveryEvidence` with `publicationState:'private'`, `advertised:true`, flag consulted, no opt-out, not withdrawn.
  2. Call with `'deleted'`, `advertised:false`, `withdrawn:false`.
  3. Call with `'published'`, `advertised:true`, `publicationFlagConsulted:false`.
  4. Call with `'published'`, `advertised:true`, `localOptOut:true`, flag consulted.
- **Expected:** all `ok:false`, `refusal:'validation_error'`; call 1 `field:'evidence.advertised'`, `subject:'w-1'`; call 2 `field:'evidence.withdrawn'`; call 3 `field:'evidence.publicationFlagConsulted'`; call 4 `field:'evidence.localOptOut'`; no advertisement/withdrawal mutation.
- **Log assertion:** each one `level:'error'` `event:'discovery_evidence_rejected'`, `operation:'auditDiscoveryEvidence'`, `refusal:'validation_error'`, exact field/`subject:'w-1'`, ids, detail `{stage:'advertisement'|'withdrawal'|'flagConsultation'|'localOptOut'}` mapped per step.
- **No-mutation/no-throw:** state unchanged; no throw.

### DEP-IT-23 — Deletion-request coordination with accepted D-17/D-28/D-29 posture
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-07`, `AV-13`
- **Steps:**
  1. Call `coordinateTenantDeletionRequest` owner (`wiki.delete`) with private tenant `t-1`, branded profile, `deletionGate` = publication `PublicationDeletionGate` fixture `fx-gate-private` (derived via `derivePublicationDeletionGate` from `PublicationPort.requestWikiDeletion` status in composition); identity fixture transitions `t-1` to `deletion_requested`.
  2. Call `getDeletionRotationPosture` owner for `t-1`.
  3. Inspect sweep targets and captured call log of backup/catalog/publication/discovery fixtures.
- **Expected:** coordination `ok:true`, `tenant.state:'deletion_requested'`, posture `databaseDropProvable:false`, accepted D-17 `retentionWindowDays:30`/`retentionWindowConfigurable:true`/after-window hard-delete/key/backup-generation/repository rotation/rotationSequence, accepted D-28 `keyHierarchy`, accepted D-29 `sweepCompletionSemantics:'publication_owned_tombstone_propagation'`/`tombstoneEvidence:'publication_owned'`, `sweepTargets` all six; deployment-licence calls no `BackupRepositoryPort`/`CatalogPort`/`PublicationPort`/`DiscoveryPort` operation; no finalize/destroy; no premature deletion claim; no mutation beyond delegated identity request.
- **Log assertion:** optional info log allowlisted; no secret/locator/path.
- **No-mutation/no-throw:** only identity request transition occurs; deployment-licence mutates nothing else; no throw.

### DEP-IT-24 — Invisible/cross-tenant verification and unsafe tenantId refused without oracle
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-02`, `AV-10`
- **Steps:**
  1. Owner authority for `t-1`/`w-1`; call `verifyTenantProvisioning` with safe `tenantId:'t-2'` (other tenant) and immutable placement.
  2. Call with `tenantId:'t-1'` and missing ACL row (`authorizeAction` refuses `wiki_not_found`).
  3. Call with unsafe `tenantId:'/var/secret/t'`, overlong/control/`%2F`; and `getDeletionRotationPosture` with safe `t-2` under `t-1` authority and with unsafe tenantId.
- **Expected:** steps 1–2 propagate `wiki_not_found`, safe subject requested tenantId, no distinction missing/other-tenant and no locator; step 3 unsafe `tenantId` fixtures each return `validation_error` with `field:'tenantId'`, subject omitted, raw value never echoed; safe cross-tenant deletion posture returns `wiki_not_found`; no mutation.
- **Log assertion:** steps 1–2 `level:'error'`, `event:'tenant_provisioning_rejected'`, `operation:'verifyTenantProvisioning'`, `refusal:'wiki_not_found'`, safe subject, ids, detail `{stage:'authority'}`; step 3 verify unsafe id `event:'tenant_provisioning_rejected'`, `refusal:'validation_error'`, `field:'tenantId'`, subject absent, detail `{stage:'shape'}`, and deletion posture unsafe id `event:'deletion_posture_rejected'`, `refusal:'validation_error'`, `field:'tenantId'`, subject absent, detail `{stage:'shape'}`; safe deletion posture `event:'deletion_posture_rejected'`, `operation:'getDeletionRotationPosture'`, `refusal:'wiki_not_found'`, safe subject, detail `{stage:'authority'}`; no locator/host path/unsafe raw value.
- **No-mutation/no-throw:** state unchanged; no throw.

### DEP-IT-25 — Deployment/security configuration cannot declare an MCP form
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-17`
- **Steps:**
  1. Call `validateDeploymentProfile` with otherwise valid profile carrying extra field `mcpSecurityConfiguration:'enabled'`.
  2. Call with parity entry claiming feature `mcp_security_config` available managed-only (`selfInstantiated:'unavailable'`).
- **Expected:** step 1 `ok:false`, `refusal:'validation_error'`, `field:'mcpSecurityConfiguration'`, subject safe profileId; step 2 `ok:false`, `refusal:'validation_error'`, `field:'parity[<index>].feature'`, subject `'mcp_security_config'`; no security-configuration mutation; no MCP surface provided. Under accepted D-24, HTTP JSON API + non-security MCP tools are service-api-owned, security configuration returns `mcp_not_available` (owned identity/service-api), and deployment/licence/operator checks remain unexposed over HTTP/MCP.
- **Log assertion:** step 1 one `level:'error'` `event:'deployment_profile_rejected'`, `operation:'validateDeploymentProfile'`, `refusal:'validation_error'`, `field:'mcpSecurityConfiguration'`, safe subject, ids, detail `{stage:'shape'}`; step 2 same event/operation/refusal, `field:'parity[<index>].feature'`, `subject:'mcp_security_config'`, ids, detail `{stage:'parity'}`.
- **No-mutation/no-throw:** state unchanged; no throw.

### DEP-IT-26 — Post-window deletion finalisation and rotation sweep (accepted D-17/D-28/D-29)
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-07`, `AV-13`
- **Steps:**
  1. With `TenantRecord.state:'deletion_requested'` for `t-1`, publication request status fixture carrying `retentionWindowDays:30` and `earliestFinalizeAt = requestedAt + 30 days`, call `getDeletionRotationPosture`; assert accepted D-17/D-28/D-29 posture (retention 30 configurable, after-window hard-delete/key/backup-generation/repository rotation, key hierarchy, publication-owned tombstone evidence).
  2. Before `earliestFinalizeAt`, invoke the owning `publication`/`identity` finalisation surface through its declared interface; verify it refuses `forbidden` with `subject:'deletion.retention_window'` and no mutation (deployment-licence itself never calls finalize/destroy).
  3. At/after `earliestFinalizeAt`, invoke owning `publication` finalisation (`finalizeWikiDeletion`), `backup` generation prune and `identity` finalisation through declared surfaces (never a deployment-licence port call), respecting accepted D-28 key hierarchy and D-29 tombstone propagation/recorded-lazy audit.
  4. Verify end state through `getDeletionRotationPosture` and owner fixtures: `TenantRecord.state:'deleted'`, `databaseDropProvable:true`, `KeyRecord.state:'destroyed'`, catalog projections/indexes/caches/Solomon advertisements/interlinks and backup generations swept with no residual searchability/advertisement.
- **Expected:** deployment-licence posture reports exact accepted fields and never calls finalize/destroy/owner ports, mutating nothing. Before window owner finalisation returns `forbidden` subject `deletion.retention_window`; at/after window owner surfaces complete DB-drop deletion, key destruction and projection/backup-generation/repository rotation sweep with truthful D-29 tombstone completion evidence. No `encryption_lift_required` involved for public wiki.
- **Log assertion:** owner-surface refusal logs use canonical `forbidden` with `subject:'deletion.retention_window'` per their owner contracts; deployment-licence emits no refusal logs on valid reads, optional passing posture logs carry accepted retention/rotation/key-hierarchy/tombstone facts and logical ids (no locator/host path/secret).
- **No-mutation/no-throw:** deployment-licence makes no mutation; identity calls happen only through owner surfaces; no throw/unhandled rejection.

### DEP-IT-27 — Independent evidence rejects omitted non-open dependency and falsely declared separate process
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-14`, `AV-15`
- **Steps:**
  1. Configure `fx-evidence-omitted-nonopen` where actual manifests include non-open `zeta@9.9.9`; call `runLicenceLint` (`ctx.surface:'internal'`).
  2. Configure `fx-evidence-linked-import` where module graph/process launch show `linkedImport:true`/`importedModuleIds:['gnosis-core']` while `fx-profile-self-1` declares separate/unmodified; call `validateDeploymentProfile`.
  3. Call `auditProcessSeam` with the same `fx-evidence-linked-import` and branded profile.
  4. Attempt to pass caller declaration fields: `runLicenceLint` with extra key `census`; `auditProcessSeam` with extra key `launch`.
- **Expected:** step 1 `ok:false`, `refusal:'licence_boundary_violation'`, `field:'dependencies[1].licenceClass'`, subject `'zeta'`, build gate non-zero; step 2 `ok:false`, `refusal:'licence_boundary_violation'`, `field:'gnosisProcess.linkedImport'`, subject `'gnosis'`; step 3 `ok:false`, `refusal:'licence_boundary_violation'`, `field:'launch.linkedImport'`, subject `'gnosis'`; step 4 `runLicenceLint` with extra key `census` returns `validation_error` `field:'census'`; `auditProcessSeam` with extra key `launch` returns `validation_error` `field:'launch'`; no caller census/launch accepted; no mutation.
- **Log assertion:** step 1 `level:'error'`, `event:'licence_lint_failed'`, `operation:'runLicenceLint'`, `refusal:'licence_boundary_violation'`, exact field/`subject:'zeta'`, ids, detail `{stage:'dependencies',dependencyId:'zeta',licenceClass:'non_open'}`; step 2 `event:'deployment_profile_rejected'`, `operation:'validateDeploymentProfile'`, `refusal:'licence_boundary_violation'`, `field:'gnosisProcess.linkedImport'`, `subject:'gnosis'`, ids, detail `{stage:'process'}`; step 3 `event:'process_seam_rejected'`, `operation:'auditProcessSeam'`, `refusal:'licence_boundary_violation'`, `field:'launch.linkedImport'`, `subject:'gnosis'`, ids, detail `{stage:'moduleGraph'}`; step 4 each `event:'licence_lint_failed'`/`'process_seam_rejected'`, `refusal:'validation_error'`, `field:'census'`/`'launch'`, ids, detail `{stage:'census'}`/`{stage:'shape'}`; no raw path/module path.
- **No-mutation/no-throw:** state unchanged; no throw.

### DEP-IT-28 — Allowlist log detail rejects benign-key secret/path and encoded values
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-01`, `AV-10`
- **Steps:**
  1. Call `redactStructuredLog` (`ctx.surface:'internal'`) with valid record and detail `{stage:'parity', note:'synthetic-token-28', comment:'/var/secret/file'}`.
  2. Call with detail `{stage:'/var/secret'}`, `{dependencyId:'%2Fvar%2Fsecret'}`, `{dependencyId:'c2VjcmV0LXRva2Vu'}`, `{dependencyId:'a..b'}` under event `licence_lint_failed`.
  3. Call with detail `{stage:'parity', nested:{token:'secret-28'}}`.
- **Expected:** all `ok:false`, `refusal:'validation_error'`, `field:'detail'`, subject absent; no rejected key/value/secret/path/encoded/base64 value echoed; no mutation.
- **Log assertion:** each one `level:'error'` log `event:'log_record_rejected'`, `operation:'redactStructuredLog'`, `refusal:'validation_error'`, `field:'detail'`, ids, detail `{stage:'detail'}` only; captured log contains none of `'synthetic-token-28'`, `'/var/secret/file'`, `'%2Fvar%2Fsecret'`, `'c2VjcmV0LXRva2Vu'`, `'secret-28'`, no stack.
- **No-mutation/no-throw:** state unchanged; no throw.

### DEP-IT-29 — Published wiki cannot enter deletion without publication-derived gate closure/sweep initialisation
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-07`, `AV-02`
- **Steps:**
  1. Owner authority (`wiki.delete`) for `t-1`; call `coordinateTenantDeletionRequest` for published wiki `w-1` with `deletionGate` omitted/malformed (`fx-gate-malformed`).
  2. Call with `fx-gate-bad-brand` (`__brand:'OtherGate'`), then `fx-gate-bad-source` (`source:'caller_claim'`).
  3. Call with `fx-gate-foreign-wiki` (`wikiId:'w-other'`), then `fx-gate-foreign-tenant` (`tenantId:'t-other'`).
  4. Call with `fx-gate-not-closed` (`publicationState:'private'`), then `fx-gate-closed-flag-false` (`gateClosed:false`), then `fx-gate-initialised-flag-false` (`sweepInitialized:false`), then `fx-gate-unsafe-sweepid` (`sweepId:'/var/secret'`).
  5. Call with `fx-gate-published` (publication-owned `PublicationDeletionGate` derived by `derivePublicationDeletionGate` from `PublicationPort.requestWikiDeletion` status for `w-1`/`t-1`: `publicationState:'deletion_pending'`, `gateClosed:true`, `sweepInitialized:true`, `sweepId:'sweep-1'`, `source:'publication_deletion_sweep'`).
- **Expected:** step 1 `ok:false`, `refusal:'validation_error'`, `field:'deletionGate'`; step 2 exact fields `deletionGate.__brand` then `deletionGate.source`; step 3 exact fields `deletionGate.wikiId` then `deletionGate.tenantId`; step 4 exact fields `deletionGate.publicationState`, `deletionGate.gateClosed`, `deletionGate.sweepInitialized`, `deletionGate.sweepId`; safe subject `'t-1'`; `IdentityPort.requestTenantDeletion` is NOT called in steps 1–4; no mutation. Step 5 `ok:true`, identity `requestTenantDeletion` called once, accepted D-17/D-28/D-29 posture with `databaseDropProvable:false`; no finalize/destroy. Publication owns single-source gate and cross-instance gate/tombstone seam under accepted D-26/D-29; deployment-licence makes no PublicationPort call.
- **Log assertion:** each refused call one `level:'error'` log `event:'deletion_request_rejected'`, `operation:'coordinateTenantDeletionRequest'`, `refusal:'validation_error'`, exact field for that fixture, safe subject `'t-1'`, ids, detail `{stage:'publicationGate'}`; step 5 optional info only.
- **No-mutation/no-throw:** no mutation on refusal; no throw; no bypass.

### DEP-IT-30 — Editor/viewer refused owner-only; owner succeeds on control
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-02`
- **Steps:**
  1. For each of `verifyTenantProvisioning`, `getKeyEscrowPosture`, `recoverEscrowKey`, `coordinateKeyRotation`, `getDeletionRotationPosture`, `coordinateTenantDeletionRequest` invoke with editor `ResolvedAuthority` then viewer `ResolvedAuthority` for `t-1`/`w-1` (valid fixtures).
  2. Repeat the same six operations with owner `ResolvedAuthority` and valid fixtures (`TenantRecord.state:'active'`, active `KeyRecord`, valid second-factor, matching publication-owned deletion gate `fx-gate-private`).
- **Expected:** every editor/viewer call `ok:false`, `refusal:'forbidden'`, `field:'authority.role'`, subject safe tenant/wiki id; no `IdentityPort`/`KeyCustodyPort` read/mutation call. Every owner control in step 2 returns `ok:true`; no cross-role bypass.
- **Log assertion:** each refused call one `level:'error'` log with the operation's exact mapped event (`verifyTenantProvisioning`→`tenant_provisioning_rejected`, `getKeyEscrowPosture`→`key_posture_rejected`, `recoverEscrowKey`→`escrow_recovery_rejected`, `coordinateKeyRotation`→`key_rotation_rejected`, `getDeletionRotationPosture`→`deletion_posture_rejected`, `coordinateTenantDeletionRequest`→`deletion_request_rejected`), `operation` same as operation, `refusal:'forbidden'`, `field:'authority.role'`, safe subject, ids, detail `{stage:'authority'}`; owner controls emit no refusal logs.
- **No-mutation/no-throw:** no mutation on refusal; no throw.

### DEP-IT-31 — Build/operator checks internal-only; HTTP/MCP refused under accepted D-24
- **Parity class:** `P1-PARITY`
- **AV coverage:** `AV-17`
- **Steps:**
  1. Invoke `validateDeploymentProfile`, `resolveTenantPlacement`, `runLicenceLint`, `auditProcessSeam`, `redactStructuredLog` with `ctx.surface:'http'` and then `'mcp'` (valid inputs/evidence otherwise).
  2. Invoke the same with `ctx.surface:'internal'` (control).
- **Expected:** all http/mcp calls `ok:false`, `refusal:'forbidden'`, `field:'ctx.surface'`, subject absent; no evidence enumeration/lint/log/placement work performed; internal controls with valid inputs/evidence return `ok:true` for all five operations. No HTTP/MCP adapter in deployment-licence; accepted D-24 HTTP JSON API + non-security MCP surface is owned by service-api, external adapters derive `http`/`mcp` and reject caller-supplied `internal`; deployment/licence/operator checks remain build/operator-internal and unexposed; security configuration returns `mcp_not_available` owned identity/service-api.
- **Log assertion:** each refused call one `level:'error'` log `event:'operator_surface_rejected'`, `operation` exact, `refusal:'forbidden'`, `field:'ctx.surface'`, ids, detail `{stage:'surface'}`; no secret/path/raw ctx echo; internal controls emit no refusal log.
- **No-mutation/no-throw:** no mutation; no throw.

---

## 3. Canonical cross-references for these cases

- **Global vectors covered/co-covered:** `AV-01`, `AV-02`, `AV-06` (D-25 publication/indexing posture control), `AV-07`, `AV-08`, `AV-10` (cross-component malformed input participation), `AV-13`, `AV-14`, `AV-15` (process-seam co-control), `AV-17`.
- **Global batteries:** `ATK-E2E-01` (`AV-01`, `AV-02`), `ATK-E2E-03` (`AV-06`, `AV-07`), `ATK-E2E-04` (`AV-08`), `ATK-E2E-06` (`AV-13`), `ATK-E2E-07` (`AV-10`), `ATK-E2E-08` (`AV-01`, `AV-14`, `AV-15`), `ATK-E2E-09` (`AV-17`).
- **E2E flows:** `E2E-11` (self-instantiated parity and licence audit); deletion cases contribute to `E2E-05`; discovery cases contribute to `E2E-09`; restore posture declaration contributes to `E2E-06`; encryption posture contributes to `E2E-07`; `D-24` surface contributes to `E2E-12`.
- **Accepted decisions applied:** `D-17` (30-day default retention, configurable, then hard-delete/key/repository rotation), `D-20` (embedding comparison absent, `EX-05`), `D-21` (one DB per tenant accepted; revisit trigger own region + blast radius with owner), `D-24` (HTTP JSON API canonical + non-security MCP, security carve-out, deployment checks internal-only/unexposed, adapters derive surface and reject caller internal), `D-25` (client-encrypted backup-only, client owns vector indexing, no publication/index/reference/citation/discovery/vector egress until encryption lifted, `encryption_lift_required` owned identity/catalog/publication/interlink/service-api), `D-26` (cross-instance transport/authority-free public gate/tombstone seam accepted), `D-27` (restore authority/quarantine context), `D-28` (per-wiki repository key hierarchy; deployment/repository master + per-wiki data key; client-owned levels; owner-second-factor escrow; explicit public_managed; scoped capability; raw keys never logged), `D-29` (publication-owned tombstone/sweep completion).
- **Accepted exceptions referenced narrowly:** `EX-01` (DEP-IT-15 only), `EX-05` (absence only), `EX-06` (DEP-IT-09 only). `EX-02`/`EX-03` are not cited by deployment-licence cases (owned by `backup`/`gnosis-sync`/`service-api` and `publication`/`service-api`).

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
