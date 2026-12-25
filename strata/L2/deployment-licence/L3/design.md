# L3 — `deployment-licence` implementation design

**Component:** `deployment-licence` (prefix `DEP`, wave 5)
**L2 contract:** `strata/L2/deployment-licence/interface.md`
**Authority:** Canonical facts live in `strata/canonical/*.json`; binding rulings live in `strata/L1/decisions.md` (all decisions `D-17`–`D-30` accepted on 2026-12-23). Public types and operations are defined in `interface.md`; this document gives planned implementation-facing classes/functions, validation order, state transitions, logging/refusal contract and module boundaries. No production code is authored here.

## 1. Scope, responsibilities and boundaries

In scope:

- deployment profile validation bound to independent evidence and P1 feature parity manifest (`D-01`, `D-07`), retaining accepted `D-21` instance-revisit policy, `D-25` encryption capability map and `D-28` repository key hierarchy posture;
- tenant placement/region policy from the branded validated profile and owner-only provisioning observation (`D-12`, accepted `D-21`);
- owner-only key/escrow posture, escrow recovery delegation and accepted rotation/key-hierarchy posture (`D-02`, `EX-01`, `D-17`, `D-25`, `D-28`);
- independent dependency-licence evidence enumeration, deterministic lint, build-gate adapter and Gnosis process-seam audit (`D-07`);
- publication-gated deletion/rotation coordination hooks and provable-deletion posture (`D-17`, `D-26`, `D-28`, `D-29`);
- Solomon discovery gating/withdrawal evidence audit (`D-14`, `D-29`);
- closed-event allowlist structured log schema/redaction baseline (`AV-01`, `AV-10`);
- build/operator-internal checks unexposed over HTTP/MCP (`D-24`).

Out of scope: identity accounts/ACL/capability grants/tenant records/key custody/key hierarchy implementation/encryption lift (`identity-tenancy`); backup repository/snapshots/scoped capability redemption/restore execution (`backup`); catalog schema/RLS/query tiers/backup-only client-encrypted indexing posture (`catalog`); publication state machine/deletion sweep/`PublicationPort.requestWikiDeletion`/`finalizeWikiDeletion`/DiscoveryPort transport/tombstone (`publication`); Gnosis wire client (`gnosis-sync`); external HTTP JSON API/non-security MCP surface (`service-api`, accepted `D-24`).

`deployment-licence` provides **no canonical provider port** (`provides: []`). It consumes only `IdentityPort` and `KeyCustodyPort` via `identity-tenancy`'s declared interface, plus the type-only `PublicationDeletionGate` from publication's declared interface; `backup` and `catalog` are posture-context dependencies only and no port is imported or called. It owns no sibling internals and introduces no dependency cycle/back-edge.

## 2. File and module map

```text
deployment-licence/
  profile/
    deployment-profile.ts         validateDeploymentProfile; branded ValidatedDeploymentProfile
    parity-manifest.ts            ParityManifestEvaluator (D-01, D-20 absence)
    restore-posture.ts            RestorePostureValidator (D-08, D-16, D-27 context, EX-06)
    source-offer.ts               sourceOfferRef SafeLogicalRef rule + retained checked evidence
    encryption-posture.ts         accepted D-25 encryption-level capability map
    key-hierarchy.ts              accepted D-28 repository key hierarchy posture
    instance-revisit.ts           accepted D-21 one-DB shape + revisit trigger/owner
  evidence/
    licence-evidence-source.ts    LicenceEvidenceSource seam: manifests, module graph, process launch, notice/source-offer
  tenancy/
    tenant-placement.ts           resolveTenantPlacement; immutable region policy placement (D-12/D-21)
    tenant-provisioning-observer.ts  owner-only verifyTenantProvisioning
  keys/
    escrow-operations.ts          getKeyEscrowPosture, recoverEscrowKey, coordinateKeyRotation (D-17/D-25/D-28)
    key-custody-gate.ts           KeyCustodyPort adapter (getKeyRecord, releaseEscrowKey only)
  licence/
    licence-lint.ts               runLicenceLint; LicenceBuildGate (independent evidence)
    process-seam-audit.ts         auditProcessSeam (independent module-graph/process inspection)
  lifecycle/
    deletion-coordination.ts      owner-only getDeletionRotationPosture, publication-gated coordinateTenantDeletionRequest
    discovery-evidence.ts         auditDiscoveryEvidence (D-14/D-29)
  logging/
    log-schema.ts                 DeploymentLogEvent closed set + LogDetailSchemas allowlist
    redaction.ts                  redactStructuredLog; allowlist detail validation and scalar sanitisation
  authority/
    authority-gate.ts             IdentityPort adapter; owner-only checks, authorizeAction revalidation
  errors/
    refusal-mapping.ts            canonical refusal mapping, safe subject/field validation, inert results
  surface/
    deployment-licence-surface.ts DeploymentLicenceSurface composition (no new provider port; internal-only checks)
```

Imports allowed: types/ports from `../identity-tenancy/interface`, plus publication's branded `PublicationDeletionGate` type only from `../publication/interface`; publication runtime is never imported. A required injected `PublicationDeletionGateVerifier` seam (publication `verifyPublicationDeletionGate`, wired by service-api composition) validates frozen provenance-bound gates before any identity deletion call. No sibling internal module may be imported or read; backup/catalog types are not imported (posture context strings are deployment-licence-owned literals matching canonical `D-09`/`D-10`/`D-12`/`D-25`/`D-28` posture). `service-api` derives `PublicationDeletionGate` with `derivePublicationDeletionGate(status)` from the `DeletionSweepStatus` returned by `PublicationPort.requestWikiDeletion` and passes it in; deployment-licence never constructs the gate and makes no `PublicationPort` call. Accepted `D-26` cross-instance transport/public gate/tombstone seam is owned by interlink/publication/identity/service-api.

## 3. Dependencies and consumers

- **Dependencies:** `identity-tenancy` (`IdentityPort`, `KeyCustodyPort`); contract-level posture context from `backup` and `catalog` interfaces (no consumed port); publication `PublicationDeletionGate` type-only import/re-export.
- **Consumers:** `service-api` composition root (deployment/lint/log envelope composition, HTTP status mapping from canonical `refusals.json`, HTTP JSON API + non-security MCP surface under accepted `D-24`); build/release tooling (licence lint build gate); deployment operators (profile and posture inputs). Deployment/licence/operator checks are build/operator-internal only.
- **No outbound calls** to `GnosisExportPort`, `BackupRepositoryPort`, `CatalogPort`, `PublicationPort`, `DiscoveryPort`, `InterlinkPort` or `ServiceSurfacePort`.

## 4. Planned TypeScript-style signatures

```ts
import type {
  IdentityPort,
  KeyCustodyPort,
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
  EncryptionLevel,
  KeyRecord,
  EscrowRelease,
  SecondFactorProof,
  SecondFactorMethod,
  TenantRecord,
  RepositoryKeySource,
  WikiAction,
} from '../identity-tenancy/interface';
import type { PublicationDeletionGate } from '../publication/interface';
import type {
  Outcome,
  DeploymentRefusalName,
  DeploymentOwnedRefusalName,
  SafeLogicalId,
  SafeLogicalRef,
  SafeRegion,
  DeploymentMode,
  BackupBackendPosture,
  P1Feature,
  GnosisProcessDeclaration,
  RestorePostureDeclaration,
  DiscoveryGatingPosture,
  ParityManifestEntry,
  RegionPolicy,
  InstanceRevisitPolicy,
  EncryptionLevelCapabilityPosture,
  RepositoryKeyHierarchyPosture,
  DeploymentProfileInput,
  ValidatedDeploymentProfile,
  ValidateDeploymentProfileInput,
  DependencyManifestRecord,
  ModuleGraphInspection,
  ProcessLaunchInspection,
  NoticeSourceOfferEvidence,
  LicenceEvidenceSource,
  LicenceCensusEvidence,
  RunLicenceLintInput,
  LicenceLintReport,
  AuditProcessSeamInput,
  ProcessSeamAudit,
  TenantPlacement,
  ResolveTenantPlacementInput,
  VerifyTenantProvisioningInput,
  TenantProvisioningObservation,
  DatabaseIsolationShape,
  GetKeyEscrowPostureInput,
  KeyEscrowPosture,
  RecoverEscrowKeyInput,
  CoordinateKeyRotationInput,
  KeyRotationCoordination,
  GetDeletionRotationPostureInput,
  CoordinateTenantDeletionRequestInput,
  DeletionRotationPosture,
  TenantDeletionCoordination,
  DeletionSweepTarget,
  PublicationEvidenceState,
  DiscoveryWithdrawalEvidence,
  AuditDiscoveryEvidenceInput,
  DiscoveryEvidenceVerdict,
  DeploymentLogEvent,
  LogDetailSchemas,
  LogLevel,
  RedactedDetail,
  StructuredLogInput,
  StructuredLogRecord,
  RedactStructuredLogInput,
  DeploymentLicenceSurface,
} from '../interface';
```

### 4.1 Evidence-source seam

```ts
export interface LicenceEvidenceSource {
  enumerateDependencyManifests(ctx: OperationContext): Promise<Outcome<readonly DependencyManifestRecord[]>>;
  inspectModuleGraph(ctx: OperationContext): Promise<Outcome<ModuleGraphInspection>>;
  inspectProcessLaunch(ctx: OperationContext): Promise<Outcome<ProcessLaunchInspection>>;
  verifyNoticeAndSourceOffer(
    ctx: OperationContext,
    input: { readonly noticeRef?: string; readonly sourceOfferRef?: string },
  ): Promise<Outcome<NoticeSourceOfferEvidence>>;
}
```
Implementations enumerate actual manifest/lockfile graphs, actual module graph and actual process launch; they never return caller-provided declarations. Evidence is branded so plain objects cannot impersonate it.

### 4.2 Profile modules

```ts
export class ParityManifestEvaluator {
  static readonly REQUIRED_FEATURES: readonly P1Feature[] = [
    'backup', 'remote_search', 'cross_wiki_interlinking', 'publication', 'discovery',
  ];
  evaluate(ctx: OperationContext, parity: readonly ParityManifestEntry[] | undefined): Outcome<readonly ParityManifestEntry[]>;
  // Unknown features (including embedding_comparison under D-20/EX-05) refused.
}

export class RestorePostureValidator {
  validate(ctx: OperationContext, posture: RestorePostureDeclaration | undefined): Outcome<RestorePostureDeclaration>;
}

export class SourceOfferValidator {
  validateRef(ctx: OperationContext, ref: string | undefined, validatedProfileId?: SafeLogicalId): Outcome<SafeLogicalRef | undefined>;
}

export class EncryptionPostureProvider {
  accepted(): EncryptionLevelCapabilityPosture; // D-25 map
}

export class KeyHierarchyPostureProvider {
  accepted(): RepositoryKeyHierarchyPosture; // D-28 posture
}

export class InstanceRevisitPolicyProvider {
  accepted(): InstanceRevisitPolicy; // D-21 trigger/owner
}

export interface DeploymentProfileValidatorDeps {
  readonly evidence: LicenceEvidenceSource;
  readonly parity: ParityManifestEvaluator;
  readonly restore: RestorePostureValidator;
  readonly sourceOffer: SourceOfferValidator;
  readonly encryptionPosture: EncryptionPostureProvider;
  readonly keyHierarchy: KeyHierarchyPostureProvider;
  readonly instanceRevisit: InstanceRevisitPolicyProvider;
}

export class DeploymentProfileValidator {
  constructor(private readonly deps: DeploymentProfileValidatorDeps) {}
  validate(input: ValidateDeploymentProfileInput): Promise<Outcome<ValidatedDeploymentProfile>>;
}
```

### 4.3 Tenant placement and provisioning observer

```ts
export class TenantPlacementResolver {
  resolve(input: ResolveTenantPlacementInput): Promise<Outcome<TenantPlacement>>;
  // Uses only input.profile.regionPolicy; returns branded TenantPlacement with
  // regionPolicyDigest, databaseIsolation, accepted D-21 instanceRevisitPolicy.
}

export interface TenantProvisioningObserverDeps {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
}

export class TenantProvisioningObserver {
  constructor(private readonly deps: TenantProvisioningObserverDeps) {}
  verify(input: VerifyTenantProvisioningInput): Promise<Outcome<TenantProvisioningObservation>>;
  // Owner-only; revalidate authorizeAction(wiki.read); binds safe tenantId;
  // requires branded profile + immutable placement from regionPolicy; reads
  // getTenantRecord + KeyCustodyPort.getKeyRecord; refuses non-active tenant/
  // region mismatch/placement digest mismatch; returns accepted D-21 policy,
  // backupOnly/publicationEligible per D-25; never returns databaseId.
}
```

### 4.4 Key and escrow operations

```ts
export class KeyCustodyGate {
  constructor(private readonly keyCustody: KeyCustodyPort) {}
  getKeyRecord(ctx: OperationContext, authority: ResolvedAuthority): Promise<Outcome<KeyRecord>>;
  releaseEscrowKey(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    secondFactor?: SecondFactorProof,
  ): Promise<Outcome<EscrowRelease>>;
  // Propagates exact identity refusals; fault.identity.key_unwrap yields exact
  // 'key_unavailable' (no alternative in this component contract). Scoped
  // repository-key capability issue/redeem stays identity/backup-owned (D-28);
  // deployment-licence observes KeyRecord metadata only and never sees raw keys.
}

export interface EscrowOperationsDeps {
  readonly identity: IdentityPort;
  readonly keys: KeyCustodyGate;
}

export class EscrowOperations {
  constructor(private readonly deps: EscrowOperationsDeps) {}
  getPosture(input: GetKeyEscrowPostureInput): Promise<Outcome<KeyEscrowPosture>>;
  recover(input: RecoverEscrowKeyInput): Promise<Outcome<EscrowRelease>>;
  coordinateRotation(input: CoordinateKeyRotationInput): Promise<Outcome<KeyRotationCoordination>>;
  // All owner-only (forbidden field authority.role for editor/viewer) and
  // revalidate authorizeAction (wiki.read / key.recover / wiki.read).
  // getPosture: read-only; returns D-28 keyHierarchy + repositoryKeySource/id/
  // generation, D-25 backupOnly/publicationEligible/lift flags, D-17 retention
  // window 30/configurable and after-window rotation booleans; EX-01 hazard iff
  // client_no_escrow.
  // recover: validates proof shape (oversize -> payload_too_large); delegates
  // releaseEscrowKey; returns EscrowRelease unchanged; never logs wrappedKey/
  // proof/raw key material.
  // coordinateRotation: read-only; rotationTiming 'after_retention_window',
  // rotationSequence ['hard_delete','key_rotation','repository_rotation'];
  // destroyRequested false; no destroy call.
}
```

### 4.5 Licence lint and process-seam audit

```ts
export interface LicenceLintDeps { readonly evidence: LicenceEvidenceSource; }

export class LicenceLint {
  constructor(private readonly deps: LicenceLintDeps) {}
  run(input: RunLicenceLintInput): Promise<Outcome<LicenceLintReport>>;
}

export interface LicenceBuildGateResult {
  readonly exitCode: 0 | 2;
  readonly report?: LicenceLintReport;
  readonly refusal?: DeploymentRefusalName;
}

export class LicenceBuildGate {
  constructor(private readonly lint: LicenceLint) {}
  run(input: RunLicenceLintInput): Promise<LicenceBuildGateResult>;
  // exitCode 0 iff ok && status 'passed'; any refusal/fault -> 2; never throws.
}

export interface ProcessSeamAuditDeps { readonly evidence: LicenceEvidenceSource; }

export class ProcessSeamAuditor {
  constructor(private readonly deps: ProcessSeamAuditDeps) {}
  audit(input: AuditProcessSeamInput): Promise<Outcome<ProcessSeamAudit>>;
}
```

### 4.6 Deletion/rotation coordination and discovery evidence

```ts
export interface DeletionCoordinationDeps { readonly identity: IdentityPort; }

export class DeletionCoordinator {
  constructor(private readonly deps: DeletionCoordinationDeps) {}
  getPosture(input: GetDeletionRotationPostureInput): Promise<Outcome<DeletionRotationPosture>>;
  coordinateRequest(input: CoordinateTenantDeletionRequestInput): Promise<Outcome<TenantDeletionCoordination>>;
  // Owner-only + authorizeAction (wiki.read posture / wiki.delete request);
  // safe tenantId === authority.tenantId.
  // getPosture: reads getTenantRecord; databaseDropProvable === (state === 'deleted');
  // accepted D-17 retentionWindowDays 30 configurable, after-window hard-delete/
  // key/backup-generation/repository rotation, rotationSequence; accepted D-29
  // sweepCompletionSemantics 'publication_owned_tombstone_propagation' and
  // tombstoneEvidence 'publication_owned'; accepted D-28 keyHierarchy; six targets.
  // coordinateRequest: validates publication's branded PublicationDeletionGate
  // from derivePublicationDeletionGate(PublicationPort.requestWikiDeletion status):
  // __brand, source, wikiId/tenantId match, publicationState 'deletion_pending',
  // gateClosed true, sweepInitialized true, optional safe sweepId; exact
  // validation_error fields otherwise, NO requestTenantDeletion call, no mutation.
  // Only after gate passes calls identity.requestTenantDeletion once. Never
  // finalize/destroy/owner-port call.
}

export class DiscoveryEvidenceAuditor {
  audit(input: AuditDiscoveryEvidenceInput): Promise<Outcome<DiscoveryEvidenceVerdict>>;
  // Validates safe wikiId/evidenceRef; refuses private/deleted advertisement,
  // deleted missing withdrawal, missing flag consultation, advertised local
  // opt-out; pure; no transport call.
}
```

### 4.7 Observability baseline (allowlist)

```ts
export const DEPLOYMENT_LOG_EVENTS: readonly DeploymentLogEvent[] = [/* closed set from interface.md 5.8 */];
export const DEPLOYMENT_OPERATIONS: readonly string[] = [
  'validateDeploymentProfile', 'resolveTenantPlacement', 'verifyTenantProvisioning',
  'getKeyEscrowPosture', 'recoverEscrowKey', 'coordinateKeyRotation',
  'runLicenceLint', 'auditProcessSeam', 'getDeletionRotationPosture',
  'coordinateTenantDeletionRequest', 'auditDiscoveryEvidence', 'redactStructuredLog',
];
export const LOG_DETAIL_SCHEMAS: LogDetailSchemas = {/* interface.md 5.8 allowlist */};

export interface LogRedactorLimits {
  readonly maxDetailBytes: 4096; // canonical log_detail_bytes_max
  readonly maxCorrelationIdBytes: 128; // canonical correlation_id_bytes_max
}

export class LogRedactor {
  constructor(private readonly limits: LogRedactorLimits) {}
  redact(input: RedactStructuredLogInput): Promise<Outcome<StructuredLogRecord>>;
  // internal surface only; closed schema; size check first (>4096 payload_too_large);
  // allowlisted per-event detail keys/value rules; unknown/encoded/path-like
  // rejected validation_error field detail without echo; fresh object; no throw.
}

export function safeSubject(value: unknown): SafeLogicalId | undefined;
export function safeField(field: string): boolean;
```

### 4.8 Surface composition

```ts
export interface DeploymentLicenceDeps {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly evidence: LicenceEvidenceSource;
  readonly clock: () => string;
  readonly logSink: (record: StructuredLogRecord) => void;
}

export class DeploymentLicenceSurfaceImpl implements DeploymentLicenceSurface {
  constructor(private readonly deps: DeploymentLicenceDeps) {}
  // Implements all 12 operations from interface.md 5.9.
  // No external HTTP/MCP adapter; build/operator checks reject non-internal
  // ctx.surface with forbidden field 'ctx.surface'; service-api composes the
  // accepted D-24 HTTP JSON + non-security MCP surfaces externally after auth.
}
```

## 5. Validation order, refusal and log contract

Every operation validates in fixed order; first failure returns one `Outcome` refusal with canonical `DeploymentRefusalName`, emits one allowlist-redacted structured log, mutates nothing and never throws. Owned refusals: `validation_error`, `forbidden`, `licence_boundary_violation`, `payload_too_large`, `rate_limited` (owned for external route baseline; not originated by internal build checks), `internal_error`. Propagated `IdentityRefusalName` values (including `encryption_lift_required` where raised through consumed ports) keep exact canonical name/field/subject; deployment-licence never originates names it does not own. P3 names never emitted. `fault.identity.key_unwrap` always yields exact `key_unavailable`.

### 5.1 `validateDeploymentProfile`

1. `ctx` shape/ids: `surface === 'internal'` else `forbidden` field `ctx.surface`, event `operator_surface_rejected`; ids non-empty ≤ `correlation_id_bytes_max`; malformed `validation_error` field `ctx`.
2. `profile` shape: object, required keys, no unknown keys, correct types; `profileId` `SafeLogicalId`; `noticeRef`/`sourceOfferRef` `SafeLogicalRef`; malformed → `validation_error` exact field (raw caller value omitted from subject/log).
3. `mode` ∈ `{managed, self_instantiated}`; `licence === 'AGPL-3.0-only'` else `licence_boundary_violation` field `licence` subject safe profileId.
4. Parity exact feature set/availability; unknown feature (including `embedding_comparison`, D-20/EX-05) refused; else `validation_error` field `parity`/`parity[i].<field>` subject feature enum.
5. `backupBackend` accepted; else `validation_error` field `backupBackend`.
6. Region policy: safe `SafeRegion` grammar, non-empty unique allowed list, default in list; else `validation_error` field `regionPolicy.defaultRegion`/`regionPolicy.allowedRegions` (no raw region subject).
7. Restore posture exact; else `validation_error` field `restorePosture.<field>`.
8. Discovery posture exact; else `validation_error` field `discoveryPosture.<field>`.
9. Independent notice/source-offer evidence via `LicenceEvidenceSource.verifyNoticeAndSourceOffer`; source faults fail closed; missing notice/source-offer/wrong licence → `licence_boundary_violation` field `notice`/`sourceOffer`/`licence`; `sourceOfferRef` mismatch → `licence_boundary_violation` field `sourceOfferRef`; malformed evidence → `validation_error` field `evidence`.
10. Independent module graph/process inspection; linked import/imported module ids/non-separate/modified/non-wire/mismatch → `licence_boundary_violation` field `gnosisProcess`/`gnosisProcess.linkedImport` subject `'gnosis'`.
11. Build branded `ValidatedDeploymentProfile` retaining notice/sourceOffer/gnosisProcess/moduleGraph/processLaunch/regionPolicy/evidence digests plus accepted D-21 `instanceRevisitPolicy`, D-25 `encryptionCapability`, D-28 `repositoryKeyHierarchy`.

Log: `level:'error'`, `event:'deployment_profile_rejected'`, `operation:'validateDeploymentProfile'`, canonical refusal, safe `field`/`subject`, ids, allowlisted detail `{ stage }` only. Success optional `deployment_profile_validated` `{ stage:'profile', parity:'verified' }`.

### 5.2 `resolveTenantPlacement`

1. `ctx.surface === 'internal'` else `forbidden` field `ctx.surface`; ids bounded.
2. Branded `profile` shape/evidence required; malformed/invalid → `validation_error` field `profile`.
3. If `requestedRegion` present: must match `SafeRegion` and be member of `profile.regionPolicy.allowedRegions`; malformed/path-like/encoded/overlong → `validation_error` field `requestedRegion` with subject omitted; not-allowed valid region → `validation_error` field `region` subject omitted.
4. Region = requested (allowed) else `defaultRegion` if configured else absent; return branded `TenantPlacement` with `regionPolicyDigest`, accepted D-21 `instanceRevisitPolicy`, `databaseIsolation:'one_database_per_tenant_shared_cluster'`.
Refusal log `event:'tenant_placement_rejected'`, `operation:'resolveTenantPlacement'`, canonical refusal, safe field, ids, allowlisted detail `{ stage }`.

### 5.3 `verifyTenantProvisioning`

1. `ctx` and branded `profile`, `authority`, `placement`, `tenantId` shape; safe `tenantId` grammar or `validation_error` field `tenantId` (no raw subject); branded `placement.regionPolicyDigest` must equal `profile.regionPolicy.policyDigest` else `validation_error` field `placement`.
2. Owner-only: `authority.role !== 'owner'` → `forbidden` field `authority.role` subject safe `tenantId` if valid; editor/viewer refused before identity calls.
3. Revalidate `IdentityPort.authorizeAction(ctx, authority, 'wiki.read')`; propagate canonical refusals (`fault.identity.grant_lookup` included).
4. `tenantId` must equal `authority.tenantId`; safe mismatch/invisible propagates `wiki_not_found` from identity.
5. `IdentityPort.getTenantRecord`; state must be `active` else `validation_error` field `tenantState` subject safe tenantId; region must equal `placement.region` else `validation_error` field `region` subject safe tenantId.
6. `KeyCustodyPort.getKeyRecord`; missing/non-active for client-encrypted → propagate `key_unavailable` (subject safe keyId/tenantId).
7. Return observation without `databaseId`; includes accepted D-21 `instanceRevisitPolicy`, D-25 `backupOnly` (`level !== 'public'`) and `publicationEligible` (`level === 'public'`). Log `event:'tenant_provisioning_rejected'`, `operation:'verifyTenantProvisioning'`, canonical refusal, safe field/subject, ids, allowlisted detail `{ stage }`.

### 5.4 `getKeyEscrowPosture`, `recoverEscrowKey`, `coordinateKeyRotation`

All owner-only: `authority.role !== 'owner'` → `forbidden` field `authority.role`, subject safe wikiId/tenantId; then revalidate `authorizeAction` (`wiki.read` posture/rotation, `key.recover` recovery).

- **`getKeyEscrowPosture`:** validate `ctx`/branded `profile`/`authority` shape; call `KeyCustodyPort.getKeyRecord`; propagate refusals; return `KeyEscrowPosture` with `repositoryKeyId`/`repositoryKeySource`/`repositoryKeyGeneration` and accepted D-28 `keyHierarchy`; D-25 `backupOnly:level !== 'public'`, `publicationEligible:level === 'public'`, `requiresEncryptionLiftForPublication:level !== 'public'`, `clientOwnsVectorIndexing:level !== 'public'`; `secondFactorRequiredForRecovery` only for `client_escrow_wrapped`; `noEscrowHazard:'EX-01'` only for `client_no_escrow`; accepted D-17 `retentionWindowDays:30`, `retentionWindowConfigurable:true`, `rotationTiming:'after_retention_window'`, `hardDeleteAfterWindow:true`, `keyRotationAfterWindow:true`, `repositoryRotationAfterWindow:true`. Log `event:'key_posture_rejected'`, `operation:'getKeyEscrowPosture'`, allowlisted detail `{ stage }`.
- **`recoverEscrowKey`:** 1) validate `ctx`/profile/authority; owner check + `authorizeAction('key.recover')`; 2) if `secondFactor` present validate `method` ∈ `{totp,webauthn,recovery_code}` and `proof` non-empty bounded by `json_request_body_bytes_max`; malformed `validation_error` field `secondFactor.method`/`secondFactor.proof`; oversize `payload_too_large` field `secondFactor.proof`; 3) call `KeyCustodyPort.releaseEscrowKey`; propagate exact refusals — **`fault.identity.key_unwrap` → exact `key_unavailable`**, missing/invalid factor → `escrow_factor_required`, no-escrow loss → `key_unavailable`; 4) return imported `EscrowRelease` unchanged; never log wrappedKey/proof/raw key material. Log `event:'escrow_recovery_rejected'`, `operation:'recoverEscrowKey'`, canonical refusal, safe subject, ids, detail `{ stage }`.
- **`coordinateKeyRotation`:** validate shapes/safe `tenantId === authority.tenantId`; owner-only + `authorizeAction('wiki.read')`; read key metadata; return `KeyRotationCoordination` with `repositoryKeyId`/`repositoryKeySource`, accepted D-28 `keyHierarchy`, D-17 `retentionWindowDays:30`, `retentionWindowConfigurable:true`, `rotationTiming:'after_retention_window'`, `rotationSequence:['hard_delete','key_rotation','repository_rotation']`, `destroyRequested:false`; never call `destroyWikiKey`. Log `event:'key_rotation_rejected'`, `operation:'coordinateKeyRotation'`, allowlisted detail `{ stage }`.

### 5.5 `runLicenceLint`

1. `ctx.surface === 'internal'` else `forbidden` field `ctx.surface`; input shape strict (only `ctx`; extra key such as caller `census` → `validation_error` field naming that key); ids bounded.
2. Enumerate independent evidence via `LicenceEvidenceSource`: manifests → module graph → process launch → notice/source-offer evidence (source faults fail closed; timeout bounded by `request_timeout_seconds`).
3. Validate evidence shape: safe dependency ids/versions/licence ids/classes, no duplicates `(dependencyId, version)`, safe imported module ids, boolean inspection facts; malformed evidence `validation_error` field `evidence.<...>`; oversize `payload_too_large`.
4. Sort dependencies by `(dependencyId, version)`; compute deterministic `censusDigest`; product licence mismatch → `licence_boundary_violation` field `licence`; first dependency with `licenceClass !== 'open'` → `licence_boundary_violation` field `dependencies[<index>].licenceClass` subject safe `dependencyId`.
5. Engine/module graph/process launch: linked import, non-empty imported module ids, non-separate, modified or non-wire-contract-only → `licence_boundary_violation` field `engine.linkedImport`/`engine.importedModuleIds`/`engine.separateProcess`/`engine.unmodified`/`engine.wireContractOnly`, subject `'gnosis'`.
6. Notice/source-offer evidence: missing/wrong licence → `licence_boundary_violation` field `notice`/`sourceOffer`; malformed → `validation_error`.
7. `fault.deployment.licence_lint` → `internal_error` fail-closed; build gate non-zero.
8. Success `LicenceLintReport` with digests and counts; optional `licence_lint_passed` detail `{ stage:'lint', checkedDependencies }`. Failure log `event:'licence_lint_failed'`, `operation:'runLicenceLint'`, canonical refusal, safe field/subject, ids, allowlisted detail `{ stage, dependencyId?, licenceClass? }`.

### 5.6 `auditProcessSeam`

1. `ctx.surface === 'internal'` else `forbidden` field `ctx.surface`; input shape strict (only `ctx` and `profile`; extra `launch` → `validation_error` field `launch`).
2. Validate branded `profile` with retained process/module-graph evidence; malformed `validation_error` field `profile`.
3. Independently call `inspectModuleGraph` + `inspectProcessLaunch`; source fault fails closed; evidence shape/safe module ids validated.
4. Require separate/unmodified/no linked import/no imported module ids/wire-only and digest match with profile retained evidence; violation → `licence_boundary_violation` field `launch.linkedImport`/`launch.importedModuleIds`/`launch.separateProcess`/`launch.unmodified`/`launch.wireContractOnly`/`launch.engine`, subject `'gnosis'`.
5. Return `ProcessSeamAudit`. Log `event:'process_seam_rejected'`, `operation:'auditProcessSeam'`, canonical refusal, safe field, subject `'gnosis'`, ids, allowlisted detail `{ stage, field? }`.

### 5.7 `getDeletionRotationPosture`, `coordinateTenantDeletionRequest`

- **`getDeletionRotationPosture`:** validate branded profile/safe tenantId/authority shape (`validation_error` exact field; raw invalid tenantId not echoed); owner-only (`forbidden` field `authority.role`), revalidate `authorizeAction('wiki.read')`, `getTenantRecord`; propagate `wiki_not_found`/`forbidden`; `databaseDropProvable = state === 'deleted'`; accepted D-17 `retentionWindowDays:30`, `retentionWindowConfigurable:true`, `softDeleteWindow:'retention_window_days'`, `hardDeleteTiming/keyRotationTiming/backupGenerationSweepTiming/repositoryRotationTiming:'after_retention_window'`, `rotationSequence:['hard_delete','key_rotation','repository_rotation']`; accepted D-28 `keyHierarchy`; accepted D-29 `sweepCompletionSemantics:'publication_owned_tombstone_propagation'`, `tombstoneEvidence:'publication_owned'`; six sweep targets. Log `event:'deletion_posture_rejected'`, `operation:'getDeletionRotationPosture'`, allowlisted detail `{ stage }`.
- **`coordinateTenantDeletionRequest`:** validate branded profile/safe tenantId/authority and `deletionGate` as publication's branded `PublicationDeletionGate` (imported/re-exported from publication; produced only by `derivePublicationDeletionGate` on the `PublicationPort.requestWikiDeletion` status). Owner-only; revalidate `authorizeAction('wiki.delete')`. Gate check order: missing/malformed object → `validation_error` field `deletionGate`; `deletionGate.__brand !== 'PublicationDeletionGate'` → field `deletionGate.__brand`; `deletionGate.source !== 'publication_deletion_sweep'` → field `deletionGate.source`; `deletionGate.wikiId !== authority.wikiId` → field `deletionGate.wikiId`; `deletionGate.tenantId !== authority.tenantId` → field `deletionGate.tenantId`; `deletionGate.publicationState !== 'deletion_pending'` → field `deletionGate.publicationState`; `deletionGate.gateClosed !== true` → field `deletionGate.gateClosed`; `deletionGate.sweepInitialized !== true` → field `deletionGate.sweepInitialized`; optional `sweepId` unsafe → field `deletionGate.sweepId`. No `IdentityPort.requestTenantDeletion` call on any refusal and no mutation. Only after gate passes call `IdentityPort.requestTenantDeletion` once; propagate refusal unchanged; success returns `TenantDeletionCoordination` with accepted posture. Never finalize/destroy/owner-port call; accepted `D-17` finalize/rotation and `D-29` tombstone/sweep completion run through publication/identity owner surfaces. Log `event:'deletion_request_rejected'`, `operation:'coordinateTenantDeletionRequest'`, allowlisted detail `{ stage }`.

### 5.8 `auditDiscoveryEvidence`

1. Validate `ctx`/branded `profile`/evidence shape; `wikiId` `SafeLogicalId`, `evidenceRef` `SafeLogicalRef`, state enum, booleans; malformed/path-like/encoded/overlong → `validation_error` exact field, raw value never echoed.
2. Private/deleted advertised → `validation_error` field `evidence.advertised` subject safe wikiId.
3. Deleted not withdrawn → `evidence.withdrawn`.
4. Advertised with flag not consulted → `evidence.publicationFlagConsulted`.
5. Local opt-out advertised → `evidence.localOptOut`.
6. Return verdict; pure; no transport call. Log `event:'discovery_evidence_rejected'`, `operation:'auditDiscoveryEvidence'`, allowlisted detail `{ stage }`.

### 5.9 `redactStructuredLog`

1. `ctx.surface === 'internal'` else `forbidden` field `ctx.surface`; ids non-empty safe logical ≤ `correlation_id_bytes_max`; schema: `level` valid, `event` in closed set, `operation` in closed deployment operation set, `refusal` canonical `DeploymentRefusalName`, `subject` safe logical/enum, `field` safe field path; failure → `validation_error` exact field; no echo.
2. Size bound first: serialised detail > `log_detail_bytes_max` (4096) → `payload_too_large` field `detail`; rejection log `event:'log_record_rejected'` detail allowlisted `{ stage:'size' }`.
3. `LogDetailSchemas[event]` allowlist: plain object; only keys defined for that event; values exact enum literal, `SafeLogicalId`, or bounded integer; unknown key/value, free-form/encoded/path-like string, nested/array, non-finite, function/symbol/prototype → `validation_error` field `detail`, no echo; rejection detail `{ stage:'detail' }`.
4. Fresh object with only validated keys/values; scalar sanitisation only from validated enums/ids/integers; never copy arbitrary caller strings.
5. Return `StructuredLogRecord`; no throw.

## 6. State transitions and invariants

- Profile validation: pure + independent evidence; returns branded immutable value retaining accepted D-21/D-25/D-28 posture; no persistent mutation.
- Placement: pure from branded profile region policy; accepted D-21 one-DB shape and recorded revisit trigger/owner; no duplicate allowlist.
- Provisioning observation: read-only owner-only projection of tenant/key state; no transitions; reports D-25 backup-only/publication eligibility.
- Key/escrow posture: read-only owner-only projection of key/repository-key metadata; recovery delegates to `KeyCustodyPort` returning its `EscrowRelease`; `key_unwrap` fault exact `key_unavailable`; rotation/coordination never transitions key state; accepted D-17 rotation after retention window and D-28 key hierarchy.
- Deletion coordination: owner-only; publication-gate validated from publication-derived `PublicationDeletionGate`; only after gate check calls `IdentityPort.requestTenantDeletion` once; never advances to `deleted`, never claims proof before `deleted`, never assigns/claims publication tombstone/sweep completion beyond publication status; accepted D-17 retention 30 days default configurable and after-window hard-delete/key/repository rotation.
- Licence lint/build gate: deterministic over independent enumeration; fail-closed; no caller census/launch claims; no mutation.
- Log redaction: allowlist-only fresh immutable record; rejects unknown keys/values; no denylist pass-through; bound `log_detail_bytes_max`/`correlation_id_bytes_max`.
- Invariants: parity both modes D-01; no hosted-only; one DB/tenant shared cluster D-12/D-21 with revisit trigger/owner; single validated region policy; no caller locator; owner-only identity operations; build/operator-internal checks under accepted D-24; server never decrypts client levels/no key material in logs; EX-01 no-escrow only; accepted D-25 backup-only client levels/client vector indexing/no publication until lift; accepted D-28 per-wiki repository key hierarchy/scoped capability/no raw keys; accepted D-17 retention 30 days default configurable then hard-delete/key/repository rotation; accepted D-29 publication-owned tombstone/sweep completion; restore whole-store/quarantine/missing-ACL private D-08/D-16/D-27 context/EX-06; discovery D-14; embedding comparison absent EX-05/D-20; canonical refusal only; `licence_boundary_violation` for licence/process seam; `payload_too_large` for oversize; safe subjects; refusal inert; no secrets/tokens/cookies/capabilities/keys/escrow/proofs/raw host paths/bodies/stack traces in logs; no sibling internals.

## 7. Happy-path and malformed behaviour, no mutation on refusal

- Happy path: valid profile + independent evidence returns branded validated profile retaining checked notice/sourceOffer/process/region facts and accepted D-21/D-25/D-28 posture; placement resolves from profile region policy to immutable placement with accepted revisit policy; owner verification reads active tenant/key with opaque presence only and D-25 eligibility; owner key posture returns level/escrow/EX-01/repository key source/hierarchy/D-25 flags/D-17 retention-rotation facts; owner escrow recovery returns opaque `EscrowRelease` with no logging; owner rotation coordination returns accepted post-window rotation sequence without destroy; independent evidence lint returns deterministic passed report/digest and build gate exits 0; independent process seam audit returns separate-unmodified seam; owner deletion posture returns DB-drop proof only when deleted with accepted D-17/D-28/D-29 facts; publication-gated deletion request delegates once after `PublicationDeletionGate` validation; discovery evidence audit returns publication-flag verdict; log redaction returns allowlist-only structured record.
- Malformed/invalid: every operation refuses with one canonical refusal, exact safe `field`/`subject` (or omitted), one allowlist-redacted structured log with canonical fields, zero state mutation, no uncaught throw/unhandled rejection. Oversize body/detail/proof uses `payload_too_large`; licence/process-seam violations use `licence_boundary_violation`; editor/viewer and non-internal surface use `forbidden`; malformed identifiers/detail/shape use `validation_error`.
- Never-log list: secrets, passwords, device/capability tokens, cookies, authorization/capability material, plaintext/wrapped keys, scoped repository key material/capabilities, escrow material, second-factor proofs, OIDC codes/assertions, raw host/FS paths, DSNs, database locators, request/response/snapshot bodies, stack traces to clients. Enforced by closed event/detail allowlist and safe grammars.

## 8. Attack-vector mapping (summary)

| Local surface | Canonical AV | Control / tests |
| --- | --- | --- |
| Logs/refusal detail/escrow recovery | `AV-01` | closed event + allowlist typed detail, safe scalar grammar, `log_detail_bytes_max`, no proof/wrapped/scoped key material; `DEP-UT-06/07/14/28/29/30/31/32/33/50/51/52/53`; `DEP-IT-05/06/13/14/15/17/20/28` |
| Tenant provisioning/region/locator | `AV-02` | owner-only + authority-bound safe tenantId, missing ACL `wiki_not_found`, single region policy/immutable placement, accepted D-21 revisit policy, no locator; `DEP-UT-04/05/21/23/24/25/26/27/35/43/44/45/54/62/64`; `DEP-IT-04/16/19/24/30` |
| Deletion proof/rotation/publication gate/tombstone | `AV-07` | publication-derived `PublicationDeletionGate` validation before identity request, accepted D-17 30-day retention + hard-delete/key/repo rotation, D-28 key hierarchy, D-29 publication-owned tombstone/sweep completion, no finalize/destroy/owner port; `DEP-UT-11/12/43/44/45/46/55/63/70`; `DEP-IT-07/23/26/29` |
| Discovery gating/withdrawal evidence | `AV-08` | publication-flag consult, no private/deleted advertisement, deleted withdrawal, local opt-out, safe refs, D-29 publication-owned withdrawal/tombstone; `DEP-UT-13/47/48/49/56/64`; `DEP-IT-08/22` |
| Backup-generation/key-hierarchy rotation coordination | `AV-13` | posture sweep target + accepted D-17/D-28 facts only, no backup port call, scoped capability/no raw keys; `DEP-UT-11/57/70`; `DEP-IT-07/23/26` |
| Licence/process-seam/parity | `AV-14` | independent manifest/module-graph/process/notice enumeration; deterministic lint build gate; `licence_boundary_violation`; parity enforcement; embedding comparison absent; `DEP-UT-01/02/03/09/15/16/17/18/19/20/36/37/38/39/40/58/65/68`; `DEP-IT-01/02/03/10/11/12/18/21/25/27` |
| Gnosis separate-process launch seam | `AV-15` | independent `auditProcessSeam` refuses linked import/imported ids/library posture; no library import; `DEP-UT-10/19/38/41/42/59/65`; `DEP-IT-18/27` |
| Deployment/security config MCP absence / D-24 surface | `AV-17` | internal-only checks reject http/mcp; accepted D-24 external adapters derive surface/reject internal; security config `mcp_not_available` owned service-api/identity; `DEP-UT-17/20/60/66`; `DEP-IT-25/31` |
| Client-encrypted publication/indexing bypass | `AV-06`, `AV-08` | accepted D-25 backup-only posture in profile/key observation; client owns vector indexing; no publication/index/reference/citation/discovery/vector egress until lift; `encryption_lift_required` owned by identity/catalog/publication/interlink/service-api; `DEP-UT-01/06/32/70`; `DEP-IT-01/05/15` |
| Malformed/oversize input (cross-component participation) | `AV-10` | shape/size/safe-subject validation, `payload_too_large`, canonical refusal, allowlist log, no mutation/no throw; `DEP-UT-15..22/27/28/31/34/39/42/43/46/49/50/51/52/61/64/67/69`; `DEP-IT-10/13/17/24/28` |

Full mapping and battery links in `L3/attack-surface.md`.

## 9. Accepted decisions and canonical references

- **Accepted decisions applied:** `D-17` (retention_window_days=30 default/configurable; soft-delete then hard-delete/key/repository rotation), `D-20` (embedding comparison research gate; absent per `EX-05`), `D-21` (one DB per tenant on shared cluster; revisit trigger own region + own blast radius recorded with owner), `D-24` (HTTP JSON API canonical + non-security MCP; security carve-out; deployment checks internal-only/unexposed; external adapters derive http/mcp and reject caller internal), `D-25` (client-encrypted wikis backup-only; client owns vector indexing; cannot publish until encryption lifted; `encryption_lift_required` owner-defined), `D-26` (cross-instance transport/authority-free gate/tombstone seam accepted; owned interlink/publication/identity/service-api), `D-27` (system/operator restore authority + atomic fail-closed quarantine owned identity/backup/publication/catalog), `D-28` (per-wiki repository key hierarchy; deployment/repository master + per-wiki data key; client-owned client levels; escrow second factor; explicit public_managed; scoped capability; no raw key logging), `D-29` (publication-owned tombstone/sweep completion).
- **Fault points (canonical only):** `fault.deployment.licence_lint` (fail-closed `internal_error`), `fault.identity.key_unwrap` (exact propagated `key_unavailable`), `fault.identity.grant_lookup` (propagated authority refusal).
- **Limits:** `log_detail_bytes_max` (4096), `correlation_id_bytes_max` (128), `json_request_body_bytes_max` (65536), `request_timeout_seconds` (30), `rate_limit_requests_per_minute` (600), `retention_window_days` (30 default/configurable). No stale markers or invented names/limits.
