# L2 — `deployment-licence` detailed plan

**Component:** `deployment-licence` (prefix `DEP`, wave 5)
**Boundary:** deployment and licence posture: managed/self-instantiated parity (`D-01`), tenant database provisioning/region posture (`D-12`, accepted `D-21`), key/escrow/repository-key hierarchy operations (`D-02`, `EX-01`, `D-17`, `D-25`, `D-28`), AGPL-3.0-only source offer, independent licence census/lint and process seam (`D-07`), reference S3 posture (`D-09`), publication-gated deletion/rotation coordination (`D-17`, `D-26`, `D-29`), restore posture (`D-08`, `D-16`, `D-27`, `EX-06`), Solomon discovery gating/withdrawal evidence (`D-14`), observability allowlist/log-redaction baseline, build/operator-internal checks (`D-24`).
**Authority:** `strata/canonical/*.json`, `strata/L1/decisions.md`, `strata/L1/oracle-and-exceptions.md`. All decisions `D-17`–`D-30` are accepted (2026-12-23). Public signatures and operation semantics are in `interface.md`; this document covers implementation-facing state, failure handling, security boundaries, bounds and seams.

## 1. Ownership and persistence model

`deployment-licence` owns no tenant data store, key store, backup repository, catalog schema, publication record or discovery record. It owns:

- **Deployment profile validation outputs** — branded `ValidatedDeploymentProfile` values retaining checked notice, source-offer, process, module-graph and process-launch evidence digests plus accepted `D-21` instance-revisit policy, `D-25` encryption capability map and `D-28` repository key hierarchy posture. Validation is pure apart from independent evidence enumeration; no mutable profile record is persisted or updated.
- **Independent licence evidence enumeration** — `LicenceEvidenceSource` reads actual dependency manifests/lockfiles, module graph, process launch inspection and notice/source-offer evidence. Caller-supplied censuses/launch claims are not trusted and never accepted as evidence.
- **Structured log records** — produced through the closed event allowlist and typed per-event detail schema; the log sink is append-only observability, not domain state. Rejected log inputs never echo rejected content and never mutate state.
- **Build-gate result** — deterministic adapter around `runLicenceLint`; exits `0` only on a passed report and non-zero on any refusal/fault.
- **Coordination calls** — `coordinateTenantDeletionRequest` performs only `IdentityPort.requestTenantDeletion` after owner-only authority revalidation and publication-derived `PublicationDeletionGate` validation. It never finalises deletion, drops databases, destroys keys or rotates repositories; those remain owner surfaces (`publication`/`identity-tenancy`/`backup`).

No local durable domain record is created by profile validation, placement resolution, provisioning observation, key posture/recovery, licence lint, process-seam audit, deletion posture, discovery evidence audit or log redaction.

## 2. Deployment profile state/model (managed vs self-instantiated)

### 2.1 Profile shape and independent evidence binding

A `DeploymentProfileInput` is validated into a branded, immutable `ValidatedDeploymentProfile`. Caller-provided booleans do not attest notice/source-offer/process facts; the validator independently asks `LicenceEvidenceSource` for them and retains the checked evidence digests. Accepted posture blocks are derived deterministically and retained:

- `instanceRevisitPolicy` (accepted `D-21`): `{ currentShape:'one_database_per_tenant_shared_cluster', revisitTrigger:'tenant_requires_own_region_and_own_blast_radius', revisitOwner:'deployment-licence', instanceProvisionedInP1:false }`.
- `encryptionCapability` (accepted `D-25`): client levels (`client_no_escrow`, `client_escrow_wrapped`) backup/restore-only with `clientOwnsVectorIndexing:true`, `privateIndexing:false`, `externalIndexing:false`, publication/reference/citation/discovery/vector-egress false, `requiresEncryptionLiftForPublication:true`; `public` unencrypted/indexed with publication/reference/citation/discovery/vector-egress true.
- `repositoryKeyHierarchy` (accepted `D-28`): per-wiki repository key hierarchy, deployment/repository master key plus per-wiki data key, client levels client-owned, escrow-wrapped release owner-second-factor, public `public_managed` explicit, backup material access via scoped `KeyCustodyPort` capability, raw keys never logged.

| Field group | Accepted values / rule | Source |
| --- | --- | --- |
| `profileId` | `SafeLogicalId` (1..64 bytes, safe logical grammar); malformed → `validation_error` field `profileId`, raw value never echoed | safe-subject rule |
| `mode` | `managed` or `self_instantiated` | `D-01` |
| `licence` | exactly `AGPL-3.0-only`; mismatch → `licence_boundary_violation` field `licence` | `D-07`, canonical product licence |
| `noticeRef`, `sourceOfferRef` | optional `SafeLogicalRef` (1..128 bytes, no `/`, `\`, `%`, `..`, control/whitespace); malformed → `validation_error` field `noticeRef`/`sourceOfferRef` | source-offer rule |
| Notice and source offer evidence | independently checked `noticePresent`/`sourceOfferPresent`; missing → `licence_boundary_violation` field `notice`/`sourceOffer`; ref mismatch → `licence_boundary_violation` field `sourceOfferRef` | `D-07`; retained in validated profile |
| `gnosisProcess` | desired declaration `{ posture:'separate_unmodified_process', wireContractOnly:true }`; independently confirmed by module graph + process launch inspection; linked import/library/non-separate/modified → `licence_boundary_violation` field `gnosisProcess`/`gnosisProcess.linkedImport` subject `'gnosis'` | `D-07`; retained evidence digests |
| `backupBackend` | `garage`, `seaweedfs` or `managed_s3` | `D-09` reference S3 |
| `regionPolicy` | `allowedRegions` non-empty unique `SafeRegion`s; `defaultRegion` if present member of `allowedRegions`; immutable `RegionPolicy` with `policyDigest` | `D-12`; single source for placement/observation |
| `restorePosture` | `scope:'whole_store_only'`, `quarantineOnRestore:true`, `missingAclReads:'private'` | `D-08`, `D-16`, `D-27` context, `EX-06` |
| `discoveryPosture` | `consultPublicationFlag:true`, `withdrawOnDeletion:true`, `localOptOutSupported:true` | `D-14`, `D-29` |
| `parity` | exactly one entry per canonical P1 feature; both `managed` and `selfInstantiated` exactly `'available'`; unknown feature (including `embedding_comparison`) refused | `D-01`, `D-20`/`EX-05` |

Retained evidence in `ValidatedDeploymentProfile` (never dropped): `notice`, `sourceOffer`, `gnosisProcess` (with module-graph/process-launch digests), `regionPolicy`, `instanceRevisitPolicy`, `encryptionCapability`, `repositoryKeyHierarchy`, top-level `evidenceDigest`. The type carries a nominal brand (`__brand:'ValidatedDeploymentProfile'`) constructed only by the validator; plain objects or profiles missing retained evidence are rejected by downstream operations (`validation_error` field `profile`).

### 2.2 Validation order and refusal/log mapping

1. **Surface/schema:** `ctx.surface` must be `'internal'` (build/operator-internal; accepted `D-24`); `http`/`mcp` → `forbidden` field `ctx.surface`, event `operator_surface_rejected`. `ctx.requestId`/`correlationId` non-empty and ≤ `correlation_id_bytes_max`; malformed → `validation_error` field `ctx`.
2. **Input shape:** object, required keys, no unknown/extra keys, correct types, safe identifier grammars (`profileId`, `noticeRef`, `sourceOfferRef`); malformed → `validation_error` field first offending key (raw caller values never echoed).
3. **Product licence:** `AGPL-3.0-only`; otherwise `licence_boundary_violation` field `licence` subject safe `profileId` if valid.
4. **Parity manifest:** exact P1 feature set, no duplicates, both availability `'available'`; unknown feature including `embedding_comparison` refused; else `validation_error` field `parity`/`parity[i].<field>`, subject feature enum.
5. **Backup backend:** accepted reference S3 posture; else `validation_error` field `backupBackend`.
6. **Region policy:** safe region grammar, non-empty unique allowed list, default within list; else `validation_error` field `regionPolicy.defaultRegion`/`regionPolicy.allowedRegions`; raw invalid region values omitted from subject.
7. **Restore posture:** exact values; else `validation_error` field `restorePosture.<field>`.
8. **Discovery posture:** exact values; else `validation_error` field `discoveryPosture.<field>`.
9. **Independent notice/source-offer evidence:** call `LicenceEvidenceSource.verifyNoticeAndSourceOffer(ctx, { noticeRef, sourceOfferRef })`; propagate `internal_error`/`payload_too_large`/timeout refusal; missing notice/source offer/wrong licence → `licence_boundary_violation` field `notice`/`sourceOffer`/`licence`; ref mismatch → `licence_boundary_violation` field `sourceOfferRef`; malformed evidence → `validation_error` field `evidence`.
10. **Independent process/module-graph inspection:** inspect module graph and process launch; linked import/imported module ids/non-separate/modified/non-wire-contract or mismatch with desired declaration → `licence_boundary_violation` field `gnosisProcess`/`gnosisProcess.linkedImport` subject `'gnosis'`.
11. **Bind evidence:** build branded `ValidatedDeploymentProfile` retaining evidence digests, region policy, accepted posture blocks and parity/posture. No mutation; no throw.

Refusal log mapping for `validateDeploymentProfile`: `level:'error'`, `subsystem:'deployment-licence'`, `event:'deployment_profile_rejected'`, `operation:'validateDeploymentProfile'`, canonical `refusal`, safe `field`/`subject` only, ids, allowlisted typed detail `{ stage:'<enum>' }`. On success optional info event `deployment_profile_validated` with detail `{ stage:'profile', parity:'verified' }`.

## 3. Tenant database provisioning and region posture (accepted D-21)

- **Accepted shape:** one database per tenant on a shared Postgres cluster, per-tenant data keys, optional region (`D-12`), accepted `D-21`. `identity-tenancy` owns `TenantRecord`, provisioning, compensation and database creation/drop; `catalog` owns per-tenant schema/RLS.
- **Revisit policy:** recorded on profile/placement/observation: trigger `tenant_requires_own_region_and_own_blast_radius`, owner `deployment-licence`, `instanceProvisionedInP1:false`. No per-tenant instance is provisioned in P1; only the recorded trigger/owner revisits it.
- **Locator discipline:** tenant database locator is opaque and owned by `TenantRecord.databaseId`; `deployment-licence` never accepts caller locator/DSN, never returns the locator (only `databaseLocatorPresent`) and never logs it or any host path. The locator is derived by identity from resolved `tenantId`.
- **Region policy single source:** `validateDeploymentProfile` validates `regionPolicy` once; the branded `ValidatedDeploymentProfile.regionPolicy` is passed explicitly to `resolveTenantPlacement`, which returns an immutable `TenantPlacement` carrying `region` (requested if allowed, else `defaultRegion`, else absent), `regionPolicyDigest`, `databaseIsolation` and accepted `instanceRevisitPolicy`. `verifyTenantProvisioning` takes that `placement` and compares `TenantRecord.region` to `placement.region`; it has no independent `expectedRegion` parameter and no duplicated allowlist.
- **State observation:** `verifyTenantProvisioning` is owner-only (`authority.role === 'owner'`) and read-only. It binds `tenantId` to `authority.tenantId`, revalidates authority via `IdentityPort.authorizeAction` (`wiki.read`), reads `TenantRecord` via `IdentityPort.getTenantRecord` and `KeyRecord` via `KeyCustodyPort.getKeyRecord`. It requires `tenantState === 'active'`, `databaseLocatorPresent === true`, region equal to `placement.region`, active key metadata for the wiki level. It returns accepted `instanceRevisitPolicy`, `backupOnly` (`true` for client-encrypted levels under `D-25`) and `publicationEligible` (`true` only for `public`).
- **Provisioning flow:** validate `ctx`/branded `profile`/safe identifiers; owner check (`forbidden` field `authority.role` for editor/viewer before identity lookup); revalidate `IdentityPort.authorizeAction('wiki.read')`; validate safe `tenantId === authority.tenantId` (malformed/unsafe → `validation_error` field `tenantId`, subject omitted; safe mismatch/invisible propagates `wiki_not_found`); validate branded `placement` digest matches `profile.regionPolicy.policyDigest`; read tenant record (non-active → `validation_error` field `tenantState`; region mismatch → `validation_error` field `region`); read key metadata (missing/non-active for client-encrypted → `key_unavailable`); return observation without locator; no mutation.
- **Race/failure:** deployment-licence creates/drops nothing and compensates nothing; identity provisioning owns create-with-compensation. Concurrent verification calls are read-only/idempotent; while `TenantRecord.state === 'provisioning'`, each refuses `validation_error` field `tenantState` with no mutation; once active they succeed. Identity/key refusals and `fault.identity.grant_lookup`/`fault.identity.key_unwrap` propagate canonical refusals (key unwrap exact `key_unavailable`).

## 4. Key/escrow/repository key hierarchy lifecycle and rotation (accepted D-17, D-25, D-28)

### 4.1 Encryption levels, backup-only posture and repository key hierarchy

Canonical levels from `D-02`:

| Level | Escrow / repository key | D-25 capability posture | Recovery / deployment disclosure |
| --- | --- | --- | --- |
| `client_no_escrow` | no escrow; `escrowPresent:false`; repository key `client_owned` | backup/restore-only; client owns vector indexing; no private/external indexing, publication, references, citation, discovery or vector egress; lift required to publish | irrecoverable on key/passphrase loss; `key_unavailable`; `noEscrowHazard:'EX-01'` warning, not a defect |
| `client_escrow_wrapped` (default) | `escrowPresent:true`; repository key `client_owned` | backup/restore-only; same D-25 denials; lift required to publish | owner second factor required; missing/invalid `escrow_factor_required`; escrow release only with owner second factor |
| `public` | unencrypted, indexed; repository key `public_managed` explicit | private/external indexing allowed; publication/references/citation/discovery/vector egress allowed | no client escrow recovery needed; explicit documented `public_managed` repository-key handling |

Under accepted `D-28`: per-wiki repository key hierarchy is a deployment/repository master key plus per-wiki data key; client-side levels are generated/owned client-side; escrow-wrapped release requires owner second factor; `public` uses explicit `public_managed` handling; backup obtains an opaque operation-scoped capability from `KeyCustodyPort` (`issueRepositoryKeyCapability`/`redeemRepositoryKeyCapability`, backup-only redemption on internal surface, exact wiki/operation match); raw keys are never logged or placed in API envelopes. Deployment-licence observes `KeyRecord` metadata (`repositoryKeyId`, `repositoryKeySource`, `repositoryKeyGeneration`) and exposes the accepted hierarchy posture; it never issues/redeems raw key material, never logs keys/escrow material and never claims server decryption of client content.

`getKeyEscrowPosture` is owner-only and read-only; it never unwraps a key and never treats `public` as requiring a client escrow key. `KeyRecord.state` is observed (`active`/`pending_destroy`/`destroyed`); deployment-licence never transitions it. Under accepted `D-17`, rotation happens after the retention window (30 days default, configurable) following hard-delete; `coordinateKeyRotation` reports `retentionWindowDays:30`, `retentionWindowConfigurable:true`, `rotationTiming:'after_retention_window'`, `rotationSequence:['hard_delete','key_rotation','repository_rotation']`, `keyHierarchy` and no `destroyWikiKey` call.

### 4.2 Escrow recovery operation flow

1. Validate `ctx`/branded `profile`/`authority`; owner check (`forbidden` field `authority.role`); revalidate `IdentityPort.authorizeAction` with `key.recover`.
2. If `secondFactor` present validate `method` ∈ canonical `SecondFactorMethod` (`totp`, `webauthn`, `recovery_code`) and `proof` non-empty string ≤ `json_request_body_bytes_max`; malformed → `validation_error` field `secondFactor.method`/`secondFactor.proof`; oversize proof → `payload_too_large` field `secondFactor.proof`; never echo proof.
3. Call `KeyCustodyPort.releaseEscrowKey(ctx, authority, secondFactor)`. Identity enforces owner role, `client_escrow_wrapped` level, active key and active second factor. `fault.identity.key_unwrap` maps to **exact canonical `key_unavailable`**; missing/invalid factor returns `escrow_factor_required`; no-escrow loss returns `key_unavailable`; `forbidden`/`wiki_not_found` propagate.
4. Success returns imported `EscrowRelease` unchanged; wrapped material is opaque, never logged/stored/decrypted here.
5. Emit one structured log: refusal `level:'error'`, `event:'escrow_recovery_rejected'`, `operation:'recoverEscrowKey'`, canonical `refusal`, safe subject/field, ids, allowlisted detail (`stage` enum); never proof/wrapped key/passphrase/raw path. Optional success info log obeys the allowlist schema.

### 4.3 Key-loss and encryption-lift interactions

- `client_no_escrow` loss returns `key_unavailable`; tests citing `EX-01` assert only warning/hazard state and that refusal for `client_no_escrow`.
- `public` is unencrypted and indexed; never treated as requiring client escrow recovery; uses `public_managed` explicitly.
- Accepted `D-25`: client-encrypted wikis are backup-only; the client owns vector indexing locally; publication, references, citation, discovery and vector egress are denied until encryption is lifted. `encryption_lift_required` is owned by identity/catalog/publication/interlink/service-api; deployment-licence posture reports eligibility (`backupOnly:true`, `publicationEligible:false`, `requiresEncryptionLiftForPublication:true`, `clientOwnsVectorIndexing:true`) and propagates identity refusals if raised through consumed ports. Lifting encryption (`identity-tenancy` `liftWikiEncryption`) is owner-only, explicit, irreversible (converts to `public`/`public_managed`, invalidates old client-level escrow/capabilities).

## 5. Deletion and backup-generation rotation coordination (accepted D-17, D-26, D-28, D-29)

### 5.1 Publication gate and retention/rotation model

- **Publication gate (accepted D-26/D-29):** publication owns the durable closure/tombstone, deletion sweep, `finalizeWikiDeletion` and single-source deletion gate. Publication exports branded `PublicationDeletionGate` (`__brand`, `wikiId`, `tenantId`, `publicationState`, `gateClosed`, `sweepInitialized`, `sweepId?`, `source`) and `derivePublicationDeletionGate(status)` (the only constructor). `service-api` calls `derivePublicationDeletionGate` on the `DeletionSweepStatus` returned by `PublicationPort.requestWikiDeletion` and passes the gate to `coordinateTenantDeletionRequest` before `IdentityPort.requestTenantDeletion`. Deployment-licence imports/re-exports the type, does not construct a gate or accept caller boolean pairs, and does not call `PublicationPort` directly.
- **Gate validation:** `coordinateTenantDeletionRequest` requires `deletionGate.__brand === 'PublicationDeletionGate'`, `source === 'publication_deletion_sweep'`, matching `wikiId`/`tenantId`, `publicationState === 'deletion_pending'`, `gateClosed === true`, `sweepInitialized === true`, optional safe `sweepId`; exact refusal fields are `deletionGate`, `deletionGate.__brand`, `deletionGate.source`, `deletionGate.wikiId`, `deletionGate.tenantId`, `deletionGate.publicationState`, `deletionGate.gateClosed`, `deletionGate.sweepInitialized`, `deletionGate.sweepId` (`validation_error`). No `IdentityPort.requestTenantDeletion` call and no mutation on refusal. A published wiki cannot enter tenant deletion without gate closure/sweep initialisation.
- **Accepted D-17 retention/rotation:** `retention_window_days = 30` default, configurable/documented (managed and self-instantiated same capability). Publication records `retentionWindowDays` and `earliestFinalizeAt = requestedAt + retentionWindowDays`; deletion keeps truthful soft-delete state for the window, then hard-delete and key/repository rotation across projections, indexes, caches, discovery advertisements, backup generations and keys; deletion proof remains tenant DB drop after the window. Before `earliestFinalizeAt`, owner publication/identity finalisation refuses `forbidden` subject `deletion.retention_window` with no mutation; at/after window publication `finalizeWikiDeletion` purges backup generations and finalises tenant deletion, identity drops the tenant database/destroys keys; deployment-licence itself never calls finalize/destroy.
- **Accepted D-29 tombstone/sweep completion:** publication-owned durable deletion tombstone consulted by every interlink path plus bounded revalidation/propagation; sweep completion requires gate closure, local fence and tombstone propagation (or explicitly recorded lazy-revalidation audit state); `getDeletionRotationPosture` reports `sweepCompletionSemantics:'publication_owned_tombstone_propagation'`, `tombstoneEvidence:'publication_owned'` and never claims completion beyond publication status.
- **Accepted D-28 key hierarchy:** `getDeletionRotationPosture` reports `keyHierarchy` per-wiki hierarchy posture; key/repository rotation after window is owned by identity/backup; no raw keys in logs.
- `getDeletionRotationPosture` is owner-only (`authority.role === 'owner'`, revalidate `wiki.read`, `getTenantRecord`): `deletionProof:'drop_tenant_database'`; `databaseDropProvable` true only when `tenantState === 'deleted'`; `retentionWindowDays:30`; `retentionWindowConfigurable:true`; `softDeleteWindow:'retention_window_days'`; optional `earliestFinalizeAt` when publication status observed; `hardDeleteTiming`/`keyRotationTiming`/`backupGenerationSweepTiming`/`repositoryRotationTiming` all `'after_retention_window'`; `rotationSequence:['hard_delete','key_rotation','repository_rotation']`; `sweepCompletionSemantics`, `tombstoneEvidence`, `keyHierarchy`, six sweep targets.
- `coordinateTenantDeletionRequest` is owner-only (`authority.role === 'owner'`), validates safe `tenantId === authority.tenantId`, revalidates `IdentityPort.authorizeAction('wiki.delete')`, validates branded profile + `PublicationDeletionGate`, and only after gate check passes calls `IdentityPort.requestTenantDeletion(ctx, authority, tenantId)` once; propagate identity refusals unchanged; return `TenantDeletionCoordination` with accepted posture. Never call `finalizeTenantDeletion`, `destroyWikiKey`, `BackupRepositoryPort`, `CatalogPort`, `PublicationPort` or `DiscoveryPort`.

### 5.2 Backup-generation sweep ownership and ordering

- `backup` owns snapshot/repository deletion (`pruneSnapshots(mode:'deleted_wiki_generations')`), client-side encryption and accepted `D-28` scoped capability use; `catalog` owns public-catalog withdrawal/private-row retention and `D-25` backup-only client-encrypted posture; `publication` owns deletion sweep, `finalizeWikiDeletion`, `DiscoveryPort` withdrawal and accepted `D-29` tombstone/sweep completion; `identity-tenancy` owns tenant DB drop and key destruction under accepted `D-17`/`D-28`.
- Deployment-licence supplies accepted posture and deletion-gate validation only: retention window facts, sweep target list, deletion-proof observation, key hierarchy posture and tombstone evidence reference. Cross-component sweep remains routed through `service-api`/`publication` and owner surfaces; no direct port call from deployment-licence.

## 6. Independent licence evidence, lint and build gate (`D-07`)

### 6.1 Evidence source (no caller-trusted census)

`runLicenceLint` and `auditProcessSeam` consume `LicenceEvidenceSource` output, not caller claims:

- **Dependency enumeration:** walks actual dependency manifests/lockfile graph, emitting `DependencyManifestRecord[]` with safe `dependencyId`, bounded `version`/`licenceId`, `licenceClass` (`open`/`non_open`) and `manifestId`. A declaration that omits a non-open dependency cannot hide it because enumeration reads manifests directly; omitted dependency still appears and fails lint.
- **Module-graph inspection:** actual module graph shows whether Gnosis is linked/imported as a library (`linkedImport`, `importedModuleIds`, `graphDigest`); a falsely declared separate process is contradicted by graph inspection and refused.
- **Process-launch inspection:** actual launch inspection records separate process, unmodified, wire-contract-only, linked import/module ids and `launchDigest`; caller claims cannot override inspection.
- **Notice/source-offer evidence:** reads actual `LICENSE`/`NOTICE`/source-offer availability (logical evidence digests/refs, no raw host paths) and validates `sourceOfferRef`.

Evidence-source faults: timeout bounded by `request_timeout_seconds` 30s returns fail-closed `internal_error`; oversize body/evidence returns `payload_too_large`; malformed source contract returns `internal_error`/`validation_error` (no pass). `fault.deployment.licence_lint` injected at lint/build-gate boundary returns `internal_error` with redacted log; no partial pass.

### 6.2 Deterministic normalisation, validation order and build gate

1. `ctx.surface === 'internal'` (else `forbidden` field `ctx.surface`, event `operator_surface_rejected`); input shape strict (only `ctx`; any extra key such as caller `census` → `validation_error` field naming that key); ids bounded by `correlation_id_bytes_max`.
2. Enumerate dependency manifests + module graph + process launch + notice/source-offer evidence through `LicenceEvidenceSource`; any source refusal propagates/fails closed.
3. Normalise dependency records: sort by `(dependencyId, version)`; reject duplicate `(dependencyId, version)`, empty/invalid safe ids/licence class, non-open class, malformed records; compute stable `censusDigest` over normalised evidence independent of manifest ordering/paths/timestamps/locale.
4. Product licence must be `AGPL-3.0-only`; else `licence_boundary_violation` field `licence`.
5. Iterate sorted dependencies: first `licenceClass !== 'open'` → `licence_boundary_violation`, `field: 'dependencies[<normalisedIndex>].licenceClass'`, `subject: dependencyId` (safe).
6. Process/module graph seam: linked import, non-empty imported module ids, non-separate, modified or non-wire-contract-only → `licence_boundary_violation`, field `engine.linkedImport`/`engine.importedModuleIds`/`engine.separateProcess`/`engine.unmodified`/`engine.wireContractOnly`, subject `'gnosis'`.
7. Notice/source offer: missing or wrong licence → `licence_boundary_violation`, field `notice`/`sourceOffer`; malformed shape → `validation_error`; oversize → `payload_too_large`.
8. Success returns `LicenceLintReport` with deterministic digest, checked count, seam, notice/source-offer true, module-graph/process-launch digests.
Build gate: exits `0` only on `ok:true` + `status:'passed'`; any refusal (`validation_error`, `licence_boundary_violation`, `payload_too_large`, `internal_error`, `forbidden`) exits non-zero.

Failure logs: `level:'error'`, `subsystem:'deployment-licence'`, `event:'licence_lint_failed'`/`deployment_profile_rejected`/`process_seam_rejected`, `operation` exact, canonical `refusal`, safe `field`/`subject`, ids, allowlisted typed detail (`{ stage, dependencyId?, licenceClass? }`; `{ stage, field? }`; `{ stage }`); no raw path/secret/body.

### 6.3 Process-seam audit

`auditProcessSeam` requires `ctx.surface === 'internal'`, strict input shape (only `ctx` and `profile`; extra `launch` → `validation_error` field `launch`), validates branded `profile`, and independently inspects module graph + process launch. It requires separate process, unmodified, no linked import, empty `importedModuleIds`, wire-contract-only, and match with profile retained `moduleGraphDigest`/`processLaunchDigest`/process facts. Any linked/modified/non-separate/non-wire/mismatch is `licence_boundary_violation` field `launch.<field>` (linkedImport/importedModuleIds/separateProcess/unmodified/wireContractOnly/engine) subject `'gnosis'`; malformed shape → `validation_error`; refusal log `event:'process_seam_rejected'`, allowlisted detail `{ stage:'launch'|'moduleGraph'|'processInspection'|'shape', field? }`. Never trusts caller launch claims; no raw module paths.

## 7. Observability and allowlist log-redaction pipeline

### 7.1 Pipeline (allowlist, not denylist)

`redactStructuredLog` is the reference validation/sanitisation seam:

1. **Surface/schema:** `ctx.surface === 'internal'` (else `forbidden` field `ctx.surface`, `operator_surface_rejected`), `ctx.requestId`/`correlationId` non-empty safe logical ids ≤ `correlation_id_bytes_max` (128 bytes); `level` ∈ `debug|info|warn|error`; `event` in closed `DeploymentLogEvent` set; `operation` in closed deployment operation list; `refusal` if present in canonical `DeploymentRefusalName`; `subject` if present safe logical id/enum only; `field` if present safe field-path grammar; any failure → `validation_error` with exact field and rejected content never echoed.
2. **Size bound first:** serialised detail must be ≤ `log_detail_bytes_max` (4096 bytes); oversize → `payload_too_large`, `field:'detail'`, never echo content (refusal detail `{ stage:'size' }`).
3. **Detail allowlist:** look up `LogDetailSchemas[event]`. `detail` must be a plain object whose every key exists in that event's schema and whose value matches the declared type/enum/`SafeLogicalId`/bounded integer; unknown keys, keys from other events, free-form strings, encoded/path-like values, nested objects/arrays, non-finite numbers, functions/symbols or prototype keys are rejected as `validation_error` `field:'detail'` (no echo; refusal detail `{ stage:'detail' }`). There is no deny-list pass-through.
4. **Scalar sanitisation:** values are re-materialised as fresh primitives from validated enums/safe ids/integers; strings are never taken from caller input except validated safe logical ids; control characters, whitespace, `/`, `\`, `%`, `..`, encoded/base64-like tokens are rejected. Output detail is a new object containing only schema-validated keys.
5. **Emission:** return `StructuredLogRecord` with `subsystem:'deployment-licence'`, closed `event`/`operation`, safe `subject`/`field`, canonical `refusal`, `correlationId`/`requestId`, allowlisted `detail`; no shared mutable reference; no throw.

### 7.2 Never-log list

Secrets, passwords, device/capability tokens, cookies, authorization material, capability material, plaintext/wrapped data keys, scoped repository key material/capabilities, escrow material, second-factor proofs, OIDC codes/assertions, raw host paths/filesystem paths/DSNs/database locators, request/response/snapshot bodies, stack traces to clients. Because detail is closed-schema and subjects/fields are safe logical values, these cannot be represented; any attempt to smuggle them (including benign key names, base64/percent/URL-encoded values, path-like or overlong strings) is rejected with `validation_error`/`payload_too_large` and never echoed to response or log.

### 7.3 Refusal-log mapping summary

| Operation / refusal | `level` / `event` | Detail allowlist `stage` |
| --- | --- | --- |
| Profile invalid/licence boundary | `error` / `deployment_profile_rejected` | `shape`, `licence`, `notice`, `sourceOffer`, `process`, `parity`, `backend`, `region`, `restore`, `discovery`, `surface` |
| Placement invalid | `error` / `tenant_placement_rejected` | `shape`, `region`, `profile` |
| Provisioning verify invalid/propagated | `error` / `tenant_provisioning_rejected` | `shape`, `authority`, `tenantState`, `region`, `key` |
| Key posture invalid/propagated | `error` / `key_posture_rejected` | `shape`, `authority`, `key` |
| Escrow recovery refused | `error` / `escrow_recovery_rejected` | `shape`, `authority`, `factor`, `key`, `unwrap` |
| Rotation coordinate invalid | `error` / `key_rotation_rejected` | `shape`, `authority`, `key` |
| Licence lint refused | `error` / `licence_lint_failed` | `census`, `productLicence`, `dependencies`, `engine`, `notice`, `sourceOffer`, `lint` (+ safe `dependencyId`, `licenceClass`) |
| Process seam refused | `error` / `process_seam_rejected` | `shape`, `launch`, `moduleGraph`, `processInspection` (+ safe `field`) |
| Deletion posture refused | `error` / `deletion_posture_rejected` | `shape`, `authority`, `tenant`, `publicationGate` |
| Deletion request refused | `error` / `deletion_request_rejected` | `shape`, `authority`, `publicationGate`, `identityRequest` |
| Discovery evidence refused | `error` / `discovery_evidence_rejected` | `shape`, `advertisement`, `withdrawal`, `flagConsultation`, `localOptOut` |
| Log input refused | `error` / `log_record_rejected` | `schema`, `detail`, `size`, `redaction` |
| Operator surface refused | `error` / `operator_surface_rejected` | `surface` |

All refusals include `correlationId`/`requestId` from `OperationContext`; safe `subject`/`field` only. HTTP status mapping applied by `service-api` from canonical `refusals.json`.

## 8. Discovery gating and withdrawal evidence (`D-14`, `D-29`)

- `DiscoveryGatingPosture` requires publication-flag consultation, withdrawal on deletion and local opt-out support; profile validation refuses dropping these.
- `auditDiscoveryEvidence` validates safe `wikiId` (`SafeLogicalId`) and `evidenceRef` (`SafeLogicalRef`); malformed/path-like/encoded/overlong values → `validation_error` field `evidence.wikiId`/`evidence.evidenceRef` without echo.
- Rules: private/deleted advertised → `validation_error` field `evidence.advertised` subject safe `wikiId`; deleted not withdrawn → `evidence.withdrawn`; published advertised with flag not consulted → `evidence.publicationFlagConsulted`; local opt-out advertised → `evidence.localOptOut`. Controls: published advertised with flag consulted, deleted withdrawn, local-opt-out unadvertised pass. Pure audit; no DiscoveryPort/PublicationPort call; no mutation. Deletion withdrawal evidence follows accepted `D-29` publication-owned tombstone/sweep completion.
- Failure log: `level:'error'`, `event:'discovery_evidence_rejected'`, `operation:'auditDiscoveryEvidence'`, `refusal:'validation_error'`, safe `field`/`subject`, ids, allowlisted detail.

## 9. Test seams, deterministic fixtures and fault points

- **Evidence source seam (`LicenceEvidenceSource`):** fixtures return deterministic manifest records, module-graph inspection, process-launch inspection and notice/source-offer evidence; negative fixtures include omitted non-open dependency in manifests, linked import/imported module ids in module graph, process inspection showing non-separate/modified, missing notice/source offer, malformed/oversize evidence. Reordered manifests produce identical digest.
- **Deployment profile fixtures:** managed/self-instantiated profiles with safe `profileId`, `regionPolicy`, Garage/SeaweedFS/managed S3, restore/discovery postures; negative variants for shape/identifiers/parity (including unknown `embedding_comparison` feature)/backend/region/restore/discovery; profile with forged/unbranded validated profile refused downstream; accepted D-21/D-25/D-28 posture blocks asserted.
- **Identity/key fixtures:** owner, editor, viewer `ResolvedAuthority`; `TenantRecord` states with opaque locator; `KeyRecord` states/levels/escrow/repository key source/generation; valid/invalid second-factor proofs; refusal fixtures for `escrow_factor_required`, exact `key_unavailable`, `wiki_not_found`, `forbidden`; client-encrypted backup-only posture fixtures.
- **Publication deletion gate fixtures (`PublicationDeletionGate` from `derivePublicationDeletionGate`):** `fx-gate-private`, `fx-gate-published` valid derived gates; negative `fx-gate-malformed`, `fx-gate-bad-brand`, `fx-gate-bad-source`, `fx-gate-foreign-wiki`, `fx-gate-foreign-tenant`, `fx-gate-not-closed`, `fx-gate-closed-flag-false`, `fx-gate-initialised-flag-false`, `fx-gate-unsafe-sweepid`; test published without valid matching derived gate refused before identity call; owner-only. Publication `DeletionSweepStatus` fixtures include `retentionWindowDays:30`, `earliestFinalizeAt`, `tombstonePropagation`, `completionBlockedBy`.
- **Fault seams (canonical):** `fault.deployment.licence_lint` (fail-closed `internal_error`, redacted log, build gate non-zero), `fault.identity.key_unwrap` (propagated exact `key_unavailable`; no wrapped material in logs; no mutation), `fault.identity.grant_lookup` (propagated canonical authority refusal; redacted log; no mutation).
- **Log sink capture:** in-memory sink asserts closed event set, allowlisted detail keys/values only, `log_detail_bytes_max` bound, absence of synthetic secrets/paths/encoded values and no stack trace.
- **Surface/auth fixtures:** `ctx.surface` internal control vs `http`/`mcp` refusal `forbidden` for build/operator-internal checks (`D-24`); owner positive vs editor/viewer negative for owner-only identity operations.

## 10. Bounds, limits and security boundaries

- **Canonical limits:** `log_detail_bytes_max` (4096 bytes serialized redacted log detail), `correlation_id_bytes_max` (128 bytes ids), `json_request_body_bytes_max` (65536 bytes structured record/proof baseline), `request_timeout_seconds` (30 seconds evidence/operation deadline), `rate_limit_requests_per_minute` (600 external route baseline), `retention_window_days` (30 days default/configurable per accepted `D-17`). All values single-sourced in `strata/canonical/limits.json`; no invented limit keys/retention days/region names/rotation cadence.
- **Oversize handling:** body/detail/proof over canonical bounds → `payload_too_large` (owned, 413) before mutation. Malformed shapes/subjects/details → `validation_error` (400). Licence/process-seam/missing notice/source-offer/wrong licence/non-open dependency/linked engine → `licence_boundary_violation` (409). Operator-only surface violation or non-owner authority → `forbidden` (403). Faults → `internal_error` (500). `rate_limited` (429) is owned canonical for external routes; `service-api` applies route rate limiting under `D-24`; not originated by internal build checks.
- **Trust boundaries:** deployment boundary (profile/parity/source offer/dependencies/module graph/process launch/build gate), Zodiac↔Gnosis process seam, tenant DB↔shared cluster placement/region, key/escrow/repository-key-hierarchy boundary, observability log boundary, publication-gated deletion boundary, discovery evidence boundary. See `L3/attack-surface.md`.
- **Security boundary rules:** fail-closed on validation/lint/fault refusal; no secret/key/token/path in logs or responses; owner-only identity operations with editor/viewer `forbidden`; build/operator checks internal-only under `D-24`; safe subjects only; no cross-tenant tenant lookup; no caller-trusted census/launch/gate claims; no MCP security-configuration form; no hosted-only capability; client-encrypted wikis backup-only (`D-25`); repository key hierarchy scoped/opaque (`D-28`).
- **Failure handling:** every malformed input returns one canonical refusal with exact safe `field`/`subject` (or omitted), one allowlist-redacted structured log with correlation/request id, no state mutation and no uncaught throw/unhandled rejection; propagated identity refusals keep canonical names/status mappings.
- **Accepted decisions applied:** `D-17`, `D-20`, `D-21`, `D-24`, `D-25`, `D-26`, `D-27` (restore authority context), `D-28`, `D-29`.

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
