# L2 — `deployment-licence` interface contract

**Component:** `deployment-licence` (prefix `DEP`, wave 5)
**Provides:** no canonical provider port (`provides: []` in `strata/canonical/registry.json`)
**Consumes:** `IdentityPort`, `KeyCustodyPort` (owner `identity-tenancy`), only through its declared interface
**Contract-level dependencies:** `backup`, `catalog` (posture context only; no port is consumed or called) and publication's branded `PublicationDeletionGate` type for the deletion-gate boundary
**Authority:** Canonical facts live in `strata/canonical/contracts.json`, `refusals.json`, `limits.json`, `registry.json` and `decisions.json`; binding rulings live in `strata/L1/decisions.md` (all decisions `D-17`–`D-30` accepted on 2026-12-23). This document defines the deployment and licence posture boundary within those facts and does not restate canonical censuses.

## 1. Boundary and goals

`deployment-licence` is the cross-cutting deployment, licence and operational-baseline boundary for Zodiac. It does not own tenant identity, key custody, backup repositories, catalog rows, publication state or discovery transport; it validates and supplies the deployment posture those components run under.

- **Managed service + self-instantiated parity.** Managed service is the product; a self-instantiated deployment exposes every feature (`D-01`). The managed tier may differ only in operational defaults (for example region or backup backend), never in capability. A profile that marks any P1 feature unavailable on either mode, or adds a hosted-only capability, is refused.
- **One database per tenant, per-tenant data keys, optional region.** Per-tenant database provisioning shape and placement follow `D-12` and accepted `D-21`: one database per tenant on a shared Postgres cluster, per-tenant data keys, optional deployment-configured region, deletion proof by dropping the tenant database. Per-tenant instance provisioning is not active in P1; the recorded revisit trigger is a tenant requiring its own region and its own blast radius, with `deployment-licence` as owner. The validated profile's immutable **region policy** is the single source of allowed/default regions for placement and provisioning observation; no second allowlist or caller-supplied expected region is accepted.
- **Key/escrow operational boundary.** Deployment posture exposes the canonical encryption levels (`client_no_escrow`, `client_escrow_wrapped` default, `public`) from `D-02`. The server never decrypts client-encrypted levels; no-escrow key loss is the accepted hazard `EX-01`; escrow recovery requires the owner's second factor (`escrow_factor_required`); `public` is unencrypted and indexed. `deployment-licence` observes and coordinates the boundary through `KeyCustodyPort`; it never holds plaintext keys or escrow material in logs. Under accepted `D-25`, `client_no_escrow` and `client_escrow_wrapped` wikis are **backup/restore-only**: the client owns vector indexing and Zodiac does not index them privately or externally, publish, reference, cite, discover or egress vectors until the owner lifts encryption to `public` through identity's explicit irreversible lift operation (`encryption_lift_required` is owned by identity/catalog/publication/interlink/service-api and is not originated by deployment-licence).
- **Backup key hierarchy (accepted `D-28`).** Per-wiki repository key hierarchy: deployment/repository master key plus per-wiki data key; client-side levels are client-generated/client-owned; escrow-wrapped release requires the owner's second factor; `public` uses explicit documented `public_managed` handling; backup obtains an opaque operation-scoped capability from `KeyCustodyPort`; raw keys are never logged or placed in API envelopes.
- **AGPL-3.0-only and process seam.** The product licence is `AGPL-3.0-only`; `LICENSE`/`NOTICE` and a written source offer are required; Gnosis is consumed as a separate unmodified process and never linked as a library; a deterministic dependency-licence census/lint fails the build on any non-open dependency or linked-engine import (`D-07`). The licence lint and process-seam audit use **independent enumeration from actual dependency manifests, the module graph, licence/notice/source-offer evidence and process-launch inspection**, never caller-supplied census or launch claims. Licence-boundary and process-seam failures return canonical `licence_boundary_violation`.
- **Backup substrate posture.** Deployment configuration accepts only the reference S3 posture from `D-09`: Garage (AGPL), SeaweedFS (Apache-2.0) or managed S3 as an option. Ruled-out substrates/backends are not accepted; repository writing, encryption and restore remain with `backup`.
- **Provable deletion and accepted retention/rotation timing.** Under accepted `D-17`, `retention_window_days = 30` by default and is configurable/documented (managed and self-instantiated identical capability): a truthful soft-delete window lasts `retention_window_days`, then hard-delete and key/repository rotation occur across projections, indexes, caches, Solomon advertisements, interlinks and backup generations; deletion proof remains dropping the tenant database after the window. Publication owns the durable deletion tombstone and sweep completion (`D-29`): completion requires gate closure, local fence and tombstone propagation (or explicitly recorded lazy-revalidation audit state). A published wiki cannot enter tenant deletion without the publication-owned `PublicationDeletionGate` derived by `derivePublicationDeletionGate` from `PublicationPort.requestWikiDeletion` proving gate closure and sweep initialisation; deployment-licence never bypasses the publication gate.
- **Restore posture.** After any restore, affected wiki catalog rows are quarantined until reconciled and a missing ACL row reads private (`D-08`). Whole-store restore is the only restore until Gnosis import lands (`D-16`, `EX-06`); no per-wiki import claim is allowed. Under accepted `D-27`, identity exposes a system/operator restore authority covering every affected wiki; backup/publication/catalog close public gates and apply durable quarantine before visibility. Deployment-licence only validates the profile's restore-posture declaration.
- **Discovery gating and withdrawal evidence.** Solomon is peer discovery only, must consult the publication flag, and must withdraw on deletion; a local instance that does not want vectors read does not advertise them (`D-14`). `deployment-licence` audits the declared gating posture and withdrawal evidence; it does not own the `DiscoveryPort` or publish/withdraw advertisements.
- **Embedding comparison absent (accepted `D-20`).** The research gate accepted that the compacted-embedding comparison remains absent in P1 (`EX-05`); no comparison oracle, API, design, profile or parity entry exists. Ordinary within-wiki stored-vector search remains distinct and bounded; tests assert absence only.
- **Observability/log-redaction baseline.** Every refusal emits one structured log with canonical fields (`level`, `subsystem`, `event`, `operation`, `refusal`, `correlationId`/`requestId`, `subject`/`field`, `detail`). Log detail is an **allowlist/typed per-event schema** keyed by the closed deployment log-event set: unknown keys and values outside the typed schema are rejected as malformed detail, scalar values match safe enums/logical grammars, and `log_detail_bytes_max` bounds serialised detail. Secrets, tokens, cookies, capability material, keys/escrow material, second-factor proofs, raw host paths/DSNs/locators, request bodies and stack traces to clients are never logged.
- **Accepted external surface (`D-24`).** The P1 external surface is the HTTP JSON API plus non-security MCP operations; security configuration and security-configuration carve-out operations return `mcp_not_available` (owned by service-api/identity). Deployment/licence/operator checks are build/operator-internal only and unexposed over HTTP/MCP; external adapters derive `http`/`mcp` surface and reject caller-supplied `internal`, so deployment checks refuse non-internal calls fail-closed.
- **Safe logical identifiers and subjects.** All refusal `subject`/`field` values, `profileId`, `requestedRegion`, `tenantId`, `keyId`, `wikiId`, `sourceOfferRef` and evidence references are validated against safe logical grammars; path-like, encoded, control, overlong or malformed caller values are refused with no raw value echoed. Unvalidated caller values are never copied into refusal subjects or log details.

Out of scope: identity authority, ACL rows, tenant record ownership, per-wiki key custody/escrow storage/key hierarchy implementation (`identity-tenancy`); backup repository format, client-side encryption, snapshot provenance and restore execution (`backup`); catalog schema/RLS/query tiers (`catalog`); publication state machine, deletion sweep orchestration, `PublicationPort.requestWikiDeletion`/`finalizeWikiDeletion` and Solomon withdrawal transport (`publication`); Gnosis wire-contract client and export/change-feed discipline (`gnosis-sync`); external HTTP/MCP route enumeration (`service-api`, accepted `D-24`).

## 2. Use cases

| Use case | Flow | Boundary |
| --- | --- | --- |
| UC-1 Validate deployment profile and parity | `validateDeploymentProfile` over profile + independent notice/source-offer/process evidence; returns branded validated profile retaining checked facts plus accepted D-21/D-25/D-28 posture | `D-01`, `D-07`, `D-09`, `D-12`, `D-16`/`EX-06`, `D-21`, `D-24`, `D-25`, `D-28` |
| UC-2 Resolve tenant placement and verify provisioning | `resolveTenantPlacement` from validated profile region policy, then `verifyTenantProvisioning` with that immutable placement; owner-only authority | `D-12`, `D-21` accepted one-DB shape with recorded revisit trigger/owner |
| UC-3 Inspect key/escrow posture | `getKeyEscrowPosture` through `KeyCustodyPort.getKeyRecord`; owner-only authority | `D-02`, `EX-01`, `D-17`, `D-25`, `D-28` |
| UC-4 Recover escrow-wrapped key | `recoverEscrowKey` through `KeyCustodyPort.releaseEscrowKey` with owner second factor | `D-02`; `escrow_factor_required`; `fault.identity.key_unwrap` yields exact `key_unavailable`; `D-28` scoped material boundary |
| UC-5 Coordinate key/repository rotation posture | `coordinateKeyRotation` observes key/repository key state and accepted rotation sequence after the retention window; no destroy call here | `D-17` 30-day default retention then hard-delete/key/repository rotation; `D-28` |
| UC-6 Run deterministic licence census/lint and build gate | `runLicenceLint` enumerates actual manifests/module graph/process launch/notice evidence; build gate fails on `licence_boundary_violation` | `D-07`, `AV-14`; `fault.deployment.licence_lint` seam; build/operator-internal `D-24` |
| UC-7 Audit Gnosis process seam | `auditProcessSeam` independently inspects module graph/process launch against retained profile evidence | `D-07`, `AV-14`, `AV-15`; separate unmodified process only |
| UC-8 Observe deletion/rotation posture | `getDeletionRotationPosture`; `coordinateTenantDeletionRequest` validates publication-derived `PublicationDeletionGate` then calls `IdentityPort.requestTenantDeletion`; owner-only | `D-12`, `D-17` accepted 30-day retention/hard-delete/rotation, `D-29` publication-owned tombstone/sweep completion, `D-26` accepted cross-instance gate seam |
| UC-9 Audit Solomon gating and withdrawal evidence | `auditDiscoveryEvidence` validates publication-flag consultation and withdrawal record | `D-14`, `AV-08` |
| UC-10 Redact and validate structured logs | `redactStructuredLog` enforces event allowlist, typed per-event detail, scalar grammar, `log_detail_bytes_max` | `AV-01`, `AV-10`; malformed/oversize detail refused |
| UC-11 Malformed/invalid input refusal | Any invalid input returns one canonical refusal, one allowlist-redacted structured log, no mutation, no uncaught throw | Canonical refusals; `payload_too_large`, `licence_boundary_violation` |

## 3. Provided and consumed surfaces

**Provided surface (no canonical provider port):** `strata/canonical/registry.json` records `provides: []`. `deployment-licence` exports the `DeploymentLicenceSurface` module contract and its injected evidence-source seams for the composition root (`service-api`), build/release tooling and deployment operators. It is not a new `providerPorts` ID and no sibling may import its internal modules. Deployment/licence/operator checks are build/operator-internal and unexposed over HTTP/MCP (`D-24`).

**Consumed ports (declared dependency interface only; types imported, never redefined):**

- `IdentityPort` (`strata/L2/identity-tenancy/interface.md`) — `OperationContext`, `ResolvedAuthority`, `IdentityRefusalName`, `EncryptionLevel`, `TenantRecord`, `KeyRecord`, `RepositoryKeySource`, `WikiAction`, plus `authorizeAction`, `getTenantRecord` and `requestTenantDeletion`. `deployment-licence` receives resolved authority only; it never accepts raw session refs, device tokens, capability tokens or request bodies; it revalidates authority through `IdentityPort` before observation/deletion operations.
- `KeyCustodyPort` (same interface) — `KeyRecord`, `EscrowRelease`, `SecondFactorProof`, `SecondFactorMethod`, plus `getKeyRecord` and `releaseEscrowKey`. `deployment-licence` never initializes or destroys keys, never sees plaintext per-wiki data keys or repository key material and never logs escrow wrapped material, scoped capability material or second-factor proofs. A `public` wiki uses explicit `public_managed` repository-key handling; client levels use client-owned keys.

**Publication integration (type-only + injected verifier):** publication's declared interface exports the branded `PublicationDeletionGate` type plus runtime `derivePublicationDeletionGate(status)` and validators `isPublicationDeletionGate`/`verifyPublicationDeletionGate` (frozen gate + immutable field binding). `deployment-licence` imports only the `PublicationDeletionGate` type and never imports publication runtime values. It requires an injected `PublicationDeletionGateVerifier` seam (`verifyPublicationDeletionGate` from publication, wired by `service-api` composition) and validates the gate locally, by provenance/immutable fields, and by injected verifier before `IdentityPort.requestTenantDeletion`; complete forged/frozen-tampered/cloned gates are refused with `validation_error` field `deletionGate` and zero identity calls. `service-api` obtains the status from `PublicationPort.requestWikiDeletion`, derives the gate via publication, and passes it with the verifier. Deployment-licence makes no `PublicationPort` call.

**Contract-level posture context only (not consumed ports):** the declared `backup` interface (`D-09` reference S3, client-side encryption, content-defined chunking, provenance, backup generations, whole-store restore `D-16`/`EX-06`, `D-28` scoped capability) and `catalog` interface (`D-10` two tiers, `D-12` one database per tenant, RLS provisioning, quarantine `D-08`, `D-25` backup-only client-encrypted indexing posture). `deployment-licence` does not call `BackupRepositoryPort`, `CatalogPort`, `PublicationPort`, `DiscoveryPort`, `InterlinkPort` or `GnosisExportPort`.

**Injected evidence seams (component-internal seams, not canonical provider ports):**

- `LicenceEvidenceSource` — independent enumeration over actual dependency manifests/lockfiles, module graph, process launch inspection and notice/source-offer evidence. Used by `DeploymentProfileValidator`, `LicenceLint` and `ProcessSeamAuditor`; callers never supply a trusted census/launch declaration.

**Not consumed:** any sibling internal module; no dependency cycle/back-edge is created.

## 4. Owned paths and planned modules

Design-phase owned directory: `strata/L2/deployment-licence/` and its `L3/`.
Planned implementation module layout (design only; no code is authored here):

```text
deployment-licence/
  profile/deployment-profile.ts       deployment profile validation; branded evidence-bound validated profile
  profile/parity-manifest.ts          feature-parity enforcement (D-01)
  profile/restore-posture.ts          restore posture declaration (D-08, D-16, EX-06, D-27 context)
  profile/source-offer.ts             sourceOfferRef validation rule and retained evidence
  profile/encryption-posture.ts       accepted D-25 encryption-level capability map
  profile/key-hierarchy.ts            accepted D-28 repository key hierarchy posture
  profile/instance-revisit.ts         accepted D-21 one-DB shape + revisit trigger/owner
  evidence/licence-evidence-source.ts independent manifest/module-graph/process-launch/notice enumeration seam
  tenancy/tenant-placement.ts         region-policy placement from validated profile
  tenancy/tenant-provisioning-observer.ts  owner-only tenant record/key posture verification
  keys/escrow-operations.ts           key/escrow posture, escrow recovery and accepted rotation posture
  licence/licence-lint.ts             deterministic licence lint and build-gate contract over independent evidence
  licence/process-seam-audit.ts       independent separate-process launch/import audit (D-07)
  lifecycle/deletion-coordination.ts  owner-only deletion/rotation posture and publication-gated deletion request
  lifecycle/discovery-evidence.ts     Solomon gating and withdrawal evidence audit (D-14)
  logging/log-schema.ts               closed event set and allowlisted typed per-event detail schema
  logging/redaction.ts                allowlist validation, scalar sanitisation and detail redaction
  authority/authority-gate.ts         IdentityPort adapter, owner-only checks and refusal propagation
  keys/key-custody-gate.ts            KeyCustodyPort adapter and refusal propagation
  errors/refusal-mapping.ts           canonical refusal mapping, safe subject validation and inert results
```

No sibling may read these internal modules; integration crosses only the surface below.

## 5. Public types and operations

All operations return `Outcome<T>` (resolved promises on the exported surface: `Promise<Outcome<T>>`). A refusal carries exactly one canonical refusal name; HTTP status mapping is owned by `strata/canonical/refusals.json` and applied by `service-api`.

```ts
// Imported from the declared dependency interface; NOT redefined here:
// IdentityPort, KeyCustodyPort, OperationContext, ResolvedAuthority,
// IdentityRefusalName, EncryptionLevel, KeyRecord, EscrowRelease,
// SecondFactorProof, SecondFactorMethod, TenantRecord, RepositoryKeySource,
// WikiAction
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
} from '../identity-tenancy/interface';
// publication is the single producer of PublicationDeletionGate via
// derivePublicationDeletionGate(status); deployment-licence imports/re-exports
// that publication-owned type rather than defining a local gate record.
import type { PublicationDeletionGate } from '../publication/interface';
export type { PublicationDeletionGate } from '../publication/interface';

// Canonical refusals owned by deployment-licence (strata/canonical/refusals.json).
export type DeploymentOwnedRefusalName =
  | 'validation_error'
  | 'forbidden'
  | 'licence_boundary_violation'
  | 'rate_limited'
  | 'payload_too_large'
  | 'internal_error';

// IdentityPort/KeyCustodyPort refusals are propagated unchanged; never originated here.
export type DeploymentRefusalName =
  | DeploymentOwnedRefusalName
  | IdentityRefusalName;

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: DeploymentRefusalName;
      readonly field?: string;
      readonly subject?: string; // validated safe logical value only; never raw caller text
    };
```

### 5.1 Safe logical identifier types and validation rules

```ts
export type SafeLogicalId = string & { readonly __brand: 'SafeLogicalId' };
export type SafeLogicalRef = string & { readonly __brand: 'SafeLogicalRef' };
export type SafeRegion = string & { readonly __brand: 'SafeRegion' };
```

- `SafeLogicalId`: 1..64 bytes, `^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,62}[A-Za-z0-9])?$`, no `..`, no `/`, `\`, `%`, whitespace or control characters. Used for `profileId`, `tenantId`, `keyId`, `wikiId`, `sweepId`, log subjects where logical ids apply.
- `SafeLogicalRef`: 1..128 bytes, same character set with inner length up to 126, no `..`/`/`/`\`/`%`/whitespace/control; no URL schemes or host paths. Used for optional `noticeRef`, `sourceOfferRef`, `evidenceRef`.
- `SafeRegion`: 1..32 bytes, `^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`; must also be one of the validated profile's `regionPolicy.allowedRegions`.
- Validation rule: any caller value failing its grammar is refused with `validation_error` at the exact field (`profileId`, `noticeRef`, `sourceOfferRef`, `requestedRegion`, `tenantId`, `keyId`, `wikiId`, `evidenceRef`, `subject`, `field`), with `subject` omitted or set only to an already-validated safe logical value. Raw caller values are never echoed in refusal fields/subjects/logs. Path-like, `%`-encoded, base64-like token, control, whitespace or overlong values are rejected.

### 5.2 Deployment profile, parity and accepted posture types

```ts
export type DeploymentMode = 'managed' | 'self_instantiated';
export type BackupBackendPosture = 'garage' | 'seaweedfs' | 'managed_s3';
export type P1Feature =
  | 'backup'
  | 'remote_search'
  | 'cross_wiki_interlinking'
  | 'publication'
  | 'discovery';

export interface GnosisProcessDeclaration {
  readonly posture: 'separate_unmodified_process';
  readonly wireContractOnly: true;
}

export interface RestorePostureDeclaration {
  readonly scope: 'whole_store_only';
  readonly quarantineOnRestore: true;
  readonly missingAclReads: 'private';
}

export interface DiscoveryGatingPosture {
  readonly consultPublicationFlag: true;
  readonly withdrawOnDeletion: true;
  readonly localOptOutSupported: true;
}

export interface ParityManifestEntry {
  readonly feature: P1Feature;
  readonly managed: 'available';
  readonly selfInstantiated: 'available';
}

export interface RegionPolicy {
  readonly defaultRegion?: SafeRegion;
  readonly allowedRegions: readonly SafeRegion[];
  readonly policyDigest: string;
}

export interface InstanceRevisitPolicy {
  readonly currentShape: 'one_database_per_tenant_shared_cluster';
  readonly revisitTrigger: 'tenant_requires_own_region_and_own_blast_radius';
  readonly revisitOwner: 'deployment-licence';
  readonly instanceProvisionedInP1: false;
}

export interface EncryptionLevelCapabilityPosture {
  readonly client_no_escrow: {
    readonly backupRestore: true;
    readonly clientOwnsVectorIndexing: true;
    readonly privateIndexing: false;
    readonly externalIndexing: false;
    readonly publicationAllowed: false;
    readonly referencesAllowed: false;
    readonly citationAllowed: false;
    readonly discoveryAllowed: false;
    readonly vectorEgressAllowed: false;
    readonly requiresEncryptionLiftForPublication: true;
  };
  readonly client_escrow_wrapped: {
    readonly backupRestore: true;
    readonly clientOwnsVectorIndexing: true;
    readonly privateIndexing: false;
    readonly externalIndexing: false;
    readonly publicationAllowed: false;
    readonly referencesAllowed: false;
    readonly citationAllowed: false;
    readonly discoveryAllowed: false;
    readonly vectorEgressAllowed: false;
    readonly requiresEncryptionLiftForPublication: true;
  };
  readonly public: {
    readonly backupRestore: true;
    readonly clientOwnsVectorIndexing: false;
    readonly privateIndexing: true;
    readonly externalIndexing: true;
    readonly publicationAllowed: true;
    readonly referencesAllowed: true;
    readonly citationAllowed: true;
    readonly discoveryAllowed: true;
    readonly vectorEgressAllowed: true;
    readonly requiresEncryptionLiftForPublication: false;
  };
}

export interface RepositoryKeyHierarchyPosture {
  readonly hierarchy: 'per_wiki_repository_key_hierarchy';
  readonly masterKey: 'deployment_repository_master';
  readonly perWikiDataKey: 'per_wiki_data_key';
  readonly clientLevels: 'client_owned';
  readonly escrowWrappedRelease: 'owner_second_factor';
  readonly publicLevel: 'public_managed_explicit';
  readonly backupMaterialAccess: 'scoped_key_custody_capability';
  readonly rawKeysNeverLogged: true;
}

export interface DeploymentProfileInput {
  readonly profileId: string; ///< validated SafeLogicalId
  readonly mode: DeploymentMode;
  readonly licence: string; ///< must equal canonical product licence 'AGPL-3.0-only'
  readonly noticeRef?: string; ///< optional SafeLogicalRef; notice evidence independently checked
  readonly sourceOfferRef?: string; ///< optional SafeLogicalRef; shape refusal field 'sourceOfferRef'
  readonly gnosisProcess: GnosisProcessDeclaration; ///< desired posture; independently confirmed
  readonly backupBackend: BackupBackendPosture;
  readonly regionPolicy: {
    readonly defaultRegion?: string;
    readonly allowedRegions: readonly string[];
  };
  readonly restorePosture: RestorePostureDeclaration;
  readonly discoveryPosture: DiscoveryGatingPosture;
  readonly parity: readonly ParityManifestEntry[];
}

export interface ValidatedDeploymentProfile {
  readonly __brand: 'ValidatedDeploymentProfile'; ///< constructed only by deployment-profile validator
  readonly profileId: SafeLogicalId;
  readonly mode: DeploymentMode;
  readonly licence: 'AGPL-3.0-only';
  readonly backupBackend: BackupBackendPosture;
  readonly regionPolicy: RegionPolicy;
  readonly parityManifest: readonly ParityManifestEntry[];
  readonly restorePosture: RestorePostureDeclaration;
  readonly discoveryPosture: DiscoveryGatingPosture;
  readonly instanceRevisitPolicy: InstanceRevisitPolicy;
  readonly encryptionCapability: EncryptionLevelCapabilityPosture;
  readonly repositoryKeyHierarchy: RepositoryKeyHierarchyPosture;
  // Retained checked evidence; never dropped after validation:
  readonly notice: { readonly present: true; readonly evidenceDigest: string };
  readonly sourceOffer: {
    readonly present: true;
    readonly ref?: SafeLogicalRef;
    readonly evidenceDigest: string;
  };
  readonly gnosisProcess: {
    readonly posture: 'separate_unmodified_process';
    readonly linkedImport: false;
    readonly wireContractOnly: true;
    readonly moduleGraphDigest: string;
    readonly processLaunchDigest: string;
  };
  readonly evidenceDigest: string;
}

export interface ValidateDeploymentProfileInput {
  readonly ctx: OperationContext;
  readonly profile: DeploymentProfileInput;
}
```

`noticeRef`/`sourceOfferRef` validation: optional safe logical refs; when present must match `SafeLogicalRef` or the operation refuses `validation_error` with `field: 'noticeRef'` or `'sourceOfferRef'`, `subject` safe `profileId` if already valid, no raw value echoed. Missing notice or source offer in the independent evidence is `licence_boundary_violation` with `field: 'notice'` or `'sourceOffer'`. Retained `notice`, `sourceOffer` and `gnosisProcess` evidence digests bind the branded `ValidatedDeploymentProfile`; downstream operations require the branded value, not a plain object cast. Accepted posture blocks (`instanceRevisitPolicy`, `encryptionCapability`, `repositoryKeyHierarchy`) are derived deterministically from the accepted rulings `D-21`, `D-25`, `D-28` and retained on the validated profile.

### 5.3 Independent evidence-source types

```ts
export interface DependencyManifestRecord {
  readonly dependencyId: SafeLogicalId; ///< manifest logical id; validated no path/control/../%
  readonly version: string; ///< bounded safe version grammar
  readonly licenceId: string; ///< bounded safe licence expression
  readonly licenceClass: 'open' | 'non_open';
  readonly manifestId: SafeLogicalId; ///< which actual manifest/lockfile record was read
}

export interface ModuleGraphInspection {
  readonly __brand: 'ModuleGraphInspection'; ///< produced only by the evidence source
  readonly enginePackage: 'gnosis';
  readonly linkedImport: boolean;
  readonly importedModuleIds: readonly SafeLogicalId[]; ///< logical module ids, never raw paths
  readonly inspectedModuleCount: number;
  readonly graphDigest: string;
}

export interface ProcessLaunchInspection {
  readonly __brand: 'ProcessLaunchInspection'; ///< produced only by the process inspector
  readonly engine: 'gnosis';
  readonly separateProcess: boolean;
  readonly unmodified: boolean;
  readonly linkedImport: boolean;
  readonly importedModuleIds: readonly SafeLogicalId[];
  readonly wireContractOnly: boolean;
  readonly launchDigest: string;
}

export interface NoticeSourceOfferEvidence {
  readonly __brand: 'NoticeSourceOfferEvidence';
  readonly licence: 'AGPL-3.0-only';
  readonly noticePresent: boolean;
  readonly noticeEvidenceDigest?: string;
  readonly sourceOfferPresent: boolean;
  readonly sourceOfferRef?: SafeLogicalRef;
  readonly sourceOfferEvidenceDigest?: string;
  readonly evidenceDigest: string;
}

export interface LicenceEvidenceSource {
  enumerateDependencyManifests(
    ctx: OperationContext,
  ): Promise<Outcome<readonly DependencyManifestRecord[]>>;
  inspectModuleGraph(ctx: OperationContext): Promise<Outcome<ModuleGraphInspection>>;
  inspectProcessLaunch(ctx: OperationContext): Promise<Outcome<ProcessLaunchInspection>>;
  verifyNoticeAndSourceOffer(
    ctx: OperationContext,
    input: { readonly noticeRef?: string; readonly sourceOfferRef?: string },
  ): Promise<Outcome<NoticeSourceOfferEvidence>>;
}
```

`LicenceEvidenceSource` is a component-internal seam (not a canonical provider port); implementations enumerate actual dependency manifests/lockfiles and actual module/process inspection. Caller-supplied dependency censuses or launch booleans are not accepted as evidence.

### 5.4 Tenant placement and provisioning types

```ts
export type DatabaseIsolationShape = 'one_database_per_tenant_shared_cluster';

export interface TenantPlacement {
  readonly __brand: 'TenantPlacement';
  readonly region?: SafeRegion;
  readonly regionPolicyDigest: string;
  readonly databaseIsolation: DatabaseIsolationShape;
  readonly instanceRevisitPolicy: InstanceRevisitPolicy;
}

export interface ResolveTenantPlacementInput {
  readonly ctx: OperationContext;
  readonly profile: ValidatedDeploymentProfile;
  readonly requestedRegion?: string; ///< validated SafeRegion and member of profile.regionPolicy
}

export interface VerifyTenantProvisioningInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority; ///< owner role required for this observation
  readonly profile: ValidatedDeploymentProfile;
  readonly placement: TenantPlacement; ///< immutable placement from validated profile policy
  readonly tenantId: string; ///< must equal authority.tenantId and be SafeLogicalId
}

export interface TenantProvisioningObservation {
  readonly tenantId: SafeLogicalId;
  readonly wikiId: SafeLogicalId;
  readonly tenantState: TenantRecord['state'];
  readonly region?: SafeRegion;
  readonly regionPolicyDigest: string;
  readonly databaseLocatorPresent: boolean; ///< never the opaque locator itself
  readonly encryptionLevel: EncryptionLevel;
  readonly keyState: KeyRecord['state'];
  readonly escrowPresent: boolean;
  readonly deletionProof: 'drop_tenant_database';
  readonly instanceRevisitPolicy: InstanceRevisitPolicy;
  readonly backupOnly: boolean; ///< true for client_no_escrow/client_escrow_wrapped (D-25)
  readonly publicationEligible: boolean; ///< true only for public level (D-25)
}
```

The validated profile's `regionPolicy` is the single source of allowed/default regions; `verifyTenantProvisioning` consumes the immutable `TenantPlacement` produced by `resolveTenantPlacement` and does not accept an independent `expectedRegion` or re-declare an allowlist. Accepted `D-21` keeps the shared-cluster one-DB-per-tenant shape; the revisit trigger (`tenant_requires_own_region_and_own_blast_radius`) and owner (`deployment-licence`) are recorded on profile, placement and observation.

### 5.5 Key and escrow operational types

```ts
export interface GetKeyEscrowPostureInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority; ///< owner role required
  readonly profile: ValidatedDeploymentProfile;
}

export interface KeyEscrowPosture {
  readonly keyId: SafeLogicalId;
  readonly wikiId: SafeLogicalId;
  readonly level: EncryptionLevel;
  readonly keyState: KeyRecord['state'];
  readonly escrowPresent: boolean;
  readonly repositoryKeyId: string;
  readonly repositoryKeySource: RepositoryKeySource; // client_owned | public_managed
  readonly repositoryKeyGeneration: number;
  readonly keyHierarchy: RepositoryKeyHierarchyPosture;
  readonly secondFactorRequiredForRecovery: boolean;
  readonly noEscrowHazard?: 'EX-01'; ///< present iff level = 'client_no_escrow'
  readonly backupOnly: boolean; ///< true for client-encrypted levels (D-25)
  readonly publicationEligible: boolean; ///< true only for public level
  readonly requiresEncryptionLiftForPublication: boolean;
  readonly clientOwnsVectorIndexing: boolean;
  readonly retentionWindowDays: 30; ///< canonical retention_window_days default, configurable
  readonly retentionWindowConfigurable: true;
  readonly rotationTiming: 'after_retention_window';
  readonly hardDeleteAfterWindow: true;
  readonly keyRotationAfterWindow: true;
  readonly repositoryRotationAfterWindow: true;
}

export interface RecoverEscrowKeyInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority; ///< owner role required
  readonly profile: ValidatedDeploymentProfile;
  readonly secondFactor?: SecondFactorProof; ///< never logged
}

export interface CoordinateKeyRotationInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority; ///< owner role required
  readonly profile: ValidatedDeploymentProfile;
  readonly tenantId: string; ///< SafeLogicalId; must equal authority.tenantId
}

export interface KeyRotationCoordination {
  readonly tenantId: SafeLogicalId;
  readonly keyId: SafeLogicalId;
  readonly repositoryKeyId: string;
  readonly repositoryKeySource: RepositoryKeySource;
  readonly keyState: KeyRecord['state'];
  readonly keyHierarchy: RepositoryKeyHierarchyPosture;
  readonly retentionWindowDays: 30;
  readonly retentionWindowConfigurable: true;
  readonly rotationTiming: 'after_retention_window';
  readonly rotationSequence: readonly ['hard_delete', 'key_rotation', 'repository_rotation'];
  readonly destroyRequested: false;
}
```

### 5.6 Licence lint and process-seam types

```ts
export interface LicenceCensusEvidence {
  readonly __brand: 'LicenceCensusEvidence'; ///< assembled only by the evidence source
  readonly schemaVersion: 1;
  readonly productLicence: 'AGPL-3.0-only';
  readonly dependencies: readonly DependencyManifestRecord[];
  readonly moduleGraph: ModuleGraphInspection;
  readonly processLaunch: ProcessLaunchInspection;
  readonly noticeAndSourceOffer: NoticeSourceOfferEvidence;
  readonly censusDigest: string;
}

export interface RunLicenceLintInput {
  readonly ctx: OperationContext; ///< surface must be 'internal' (build/operator-only; D-24)
}

export interface LicenceLintReport {
  readonly deterministic: true;
  readonly status: 'passed';
  readonly censusDigest: string;
  readonly checkedDependencies: number;
  readonly engineSeam: 'separate_unmodified_process';
  readonly noticePresent: true;
  readonly sourceOfferPresent: true;
  readonly moduleGraphDigest: string;
  readonly processLaunchDigest: string;
}

export interface AuditProcessSeamInput {
  readonly ctx: OperationContext; ///< surface must be 'internal' (build/operator-only; D-24)
  readonly profile: ValidatedDeploymentProfile;
}

export interface ProcessSeamAudit {
  readonly engine: 'gnosis';
  readonly seam: 'separate_unmodified_process';
  readonly linkedImport: false;
  readonly wireContractOnly: true;
  readonly moduleGraphDigest: string;
  readonly processLaunchDigest: string;
}
```

`runLicenceLint` takes no caller census; it invokes `LicenceEvidenceSource` enumeration. `auditProcessSeam` takes no caller launch declaration; it invokes independent module-graph and process-launch inspection and compares against the profile's retained evidence.

### 5.7 Deletion, rotation and discovery evidence types

```ts
export type DeletionSweepTarget =
  | 'catalog_projections'
  | 'indexes'
  | 'caches'
  | 'solomon_advertisements'
  | 'interlinks'
  | 'backup_generations';

export interface GetDeletionRotationPostureInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority; ///< owner role required
  readonly profile: ValidatedDeploymentProfile;
  readonly tenantId: string; ///< SafeLogicalId; must equal authority.tenantId
}

export interface CoordinateTenantDeletionRequestInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority; ///< owner role required
  readonly profile: ValidatedDeploymentProfile;
  readonly tenantId: string; ///< SafeLogicalId; must equal authority.tenantId
  readonly deletionGate: PublicationDeletionGate; ///< publication-owned gate from derivePublicationDeletionGate(PublicationPort.requestWikiDeletion status)
}

export interface DeletionRotationPosture {
  readonly tenantId: SafeLogicalId;
  readonly tenantState: TenantRecord['state'];
  readonly deletionProof: 'drop_tenant_database';
  readonly databaseDropProvable: boolean; ///< true iff tenantState === 'deleted'
  readonly retentionWindowDays: 30; ///< canonical default, configurable/documented
  readonly retentionWindowConfigurable: true;
  readonly softDeleteWindow: 'retention_window_days';
  readonly earliestFinalizeAt?: string; ///< publication-owned requestedAt + retentionWindowDays when available
  readonly hardDeleteTiming: 'after_retention_window';
  readonly keyRotationTiming: 'after_retention_window';
  readonly backupGenerationSweepTiming: 'after_retention_window';
  readonly repositoryRotationTiming: 'after_retention_window';
  readonly rotationSequence: readonly ['hard_delete', 'key_rotation', 'repository_rotation'];
  readonly sweepCompletionSemantics: 'publication_owned_tombstone_propagation';
  readonly tombstoneEvidence: 'publication_owned';
  readonly keyHierarchy: RepositoryKeyHierarchyPosture;
  readonly sweepTargets: readonly DeletionSweepTarget[];
}

export interface TenantDeletionCoordination {
  readonly tenant: TenantRecord;
  readonly posture: DeletionRotationPosture;
}

export type PublicationEvidenceState = 'published' | 'private' | 'deleted';

export interface DiscoveryWithdrawalEvidence {
  readonly wikiId: string; ///< SafeLogicalId
  readonly publicationState: PublicationEvidenceState;
  readonly advertised: boolean;
  readonly publicationFlagConsulted: boolean;
  readonly localOptOut: boolean;
  readonly withdrawn: boolean;
  readonly evidenceRef: string; ///< SafeLogicalRef opaque logical reference; never a raw host path
}

export interface AuditDiscoveryEvidenceInput {
  readonly ctx: OperationContext;
  readonly profile: ValidatedDeploymentProfile;
  readonly evidence: DiscoveryWithdrawalEvidence;
}

export interface DiscoveryEvidenceVerdict {
  readonly wikiId: SafeLogicalId;
  readonly gating: 'publication_flag';
  readonly advertised: boolean;
  readonly withdrawalRecorded: boolean;
}
```

Deletion gate rule: `PublicationDeletionGate` is publication's exported branded type, imported and re-exported here (never locally defined or constructed). `service-api` calls `derivePublicationDeletionGate(status)` on the `DeletionSweepStatus` returned by `PublicationPort.requestWikiDeletion` (which commits durable closure, closes the publication gate, allocates `sweepId`, computes `retentionWindowDays`/`earliestFinalizeAt` and initialises the sweep steps) and passes that gate to `coordinateTenantDeletionRequest` before `IdentityPort.requestTenantDeletion`. `coordinateTenantDeletionRequest` validates the gate and never calls `IdentityPort.requestTenantDeletion` on failure:
- missing/malformed gate object → `validation_error` `field: 'deletionGate'`;
- `deletionGate.__brand !== 'PublicationDeletionGate'` → `field: 'deletionGate.__brand'`;
- `deletionGate.source !== 'publication_deletion_sweep'` → `field: 'deletionGate.source'`;
- `deletionGate.wikiId !== authority.wikiId` → `field: 'deletionGate.wikiId'`;
- `deletionGate.tenantId !== authority.tenantId` → `field: 'deletionGate.tenantId'`;
- `deletionGate.publicationState !== 'deletion_pending'` → `field: 'deletionGate.publicationState'`;
- `deletionGate.gateClosed !== true` → `field: 'deletionGate.gateClosed'`;
- `deletionGate.sweepInitialized !== true` → `field: 'deletionGate.sweepInitialized'`;
- optional `sweepId` if present must be a safe logical id (`validation_error` `field: 'deletionGate.sweepId'`).
No identity call and no state mutation on any refusal. No local gate record or caller-constructed boolean pair exists.

### 5.8 Observability baseline types (closed event set + allowlisted typed detail)

```ts
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type DeploymentLogEvent =
  | 'deployment_profile_rejected'
  | 'deployment_profile_validated'
  | 'tenant_placement_rejected'
  | 'tenant_provisioning_rejected'
  | 'key_posture_rejected'
  | 'escrow_recovery_rejected'
  | 'key_rotation_rejected'
  | 'licence_lint_failed'
  | 'licence_lint_passed'
  | 'process_seam_rejected'
  | 'deletion_posture_rejected'
  | 'deletion_request_rejected'
  | 'discovery_evidence_rejected'
  | 'log_record_rejected'
  | 'operator_surface_rejected';

export interface LogDetailSchemas {
  readonly deployment_profile_rejected: {
    readonly stage: 'shape' | 'licence' | 'notice' | 'sourceOffer' | 'process'
      | 'parity' | 'backend' | 'region' | 'restore' | 'discovery' | 'surface';
  };
  readonly deployment_profile_validated: {
    readonly stage: 'profile';
    readonly parity: 'verified';
  };
  readonly tenant_placement_rejected: {
    readonly stage: 'shape' | 'region' | 'profile';
  };
  readonly tenant_provisioning_rejected: {
    readonly stage: 'shape' | 'authority' | 'tenantState' | 'region' | 'key';
  };
  readonly key_posture_rejected: {
    readonly stage: 'shape' | 'authority' | 'key';
  };
  readonly escrow_recovery_rejected: {
    readonly stage: 'shape' | 'authority' | 'factor' | 'key' | 'unwrap';
  };
  readonly key_rotation_rejected: {
    readonly stage: 'shape' | 'authority' | 'key';
  };
  readonly licence_lint_failed: {
    readonly stage: 'census' | 'productLicence' | 'dependencies' | 'engine'
      | 'notice' | 'sourceOffer' | 'lint';
    readonly dependencyId?: SafeLogicalId;
    readonly licenceClass?: 'open' | 'non_open';
  };
  readonly licence_lint_passed: {
    readonly stage: 'lint';
    readonly checkedDependencies: number; ///< non-negative integer, not a string
  };
  readonly process_seam_rejected: {
    readonly stage: 'shape' | 'launch' | 'moduleGraph' | 'processInspection';
    readonly field?: 'linkedImport' | 'importedModuleIds' | 'separateProcess'
      | 'unmodified' | 'wireContractOnly' | 'engine';
  };
  readonly deletion_posture_rejected: {
    readonly stage: 'shape' | 'authority' | 'tenant' | 'publicationGate';
  };
  readonly deletion_request_rejected: {
    readonly stage: 'shape' | 'authority' | 'publicationGate' | 'identityRequest';
  };
  readonly discovery_evidence_rejected: {
    readonly stage: 'shape' | 'advertisement' | 'withdrawal'
      | 'flagConsultation' | 'localOptOut';
  };
  readonly log_record_rejected: {
    readonly stage: 'schema' | 'detail' | 'size' | 'redaction';
  };
  readonly operator_surface_rejected: {
    readonly stage: 'surface';
  };
}

export type RedactedDetail = Readonly<Record<string, string | number>>;

export interface StructuredLogInput {
  readonly level: LogLevel;
  readonly event: DeploymentLogEvent;
  readonly operation: string; ///< closed known operation name (<=64 safe id)
  readonly refusal?: DeploymentRefusalName;
  readonly subject?: string; ///< safe logical id only
  readonly field?: string; ///< safe logical field path only
  readonly detail?: unknown; ///< validated against LogDetailSchemas[event]
}

export interface StructuredLogRecord {
  readonly level: LogLevel;
  readonly subsystem: 'deployment-licence';
  readonly event: DeploymentLogEvent;
  readonly operation: string;
  readonly refusal?: DeploymentRefusalName;
  readonly correlationId: string;
  readonly requestId: string;
  readonly subject?: string;
  readonly field?: string;
  readonly detail?: RedactedDetail;
}

export interface RedactStructuredLogInput {
  readonly ctx: OperationContext;
  readonly record: StructuredLogInput;
}
```

Log detail rule: serialised detail size is checked first; if > `log_detail_bytes_max` (4096) the record is refused with `payload_too_large`, `field: 'detail'` (never echoed). The per-event schema above is the **allowlist** for the remaining detail: unknown keys, keys from another event's schema, unknown enum values, free-form strings, encoded/path-like values, nested objects/arrays and non-finite numbers are rejected as `validation_error` with `field: 'detail'` (never echoed); the only output is a fresh object containing only schema-validated keys/scalars. Forbidden categories cannot be represented because the schema has no free-form secret/token/path/body/stack keys; any attempt to smuggle them under a benign key name fails value/enum validation. The refusal log for a rejected record uses `event: 'log_record_rejected'` with allowlisted detail `{ stage: 'detail' }` or `{ stage: 'size' }`/`{ stage: 'schema' }`, never the rejected content.

### 5.9 `DeploymentLicenceSurface` operations

```ts
export interface DeploymentLicenceSurface {
  validateDeploymentProfile(
    input: ValidateDeploymentProfileInput,
  ): Promise<Outcome<ValidatedDeploymentProfile>>;

  resolveTenantPlacement(
    input: ResolveTenantPlacementInput,
  ): Promise<Outcome<TenantPlacement>>;

  verifyTenantProvisioning(
    input: VerifyTenantProvisioningInput,
  ): Promise<Outcome<TenantProvisioningObservation>>;

  getKeyEscrowPosture(
    input: GetKeyEscrowPostureInput,
  ): Promise<Outcome<KeyEscrowPosture>>;

  recoverEscrowKey(
    input: RecoverEscrowKeyInput,
  ): Promise<Outcome<EscrowRelease>>;

  coordinateKeyRotation(
    input: CoordinateKeyRotationInput,
  ): Promise<Outcome<KeyRotationCoordination>>;

  runLicenceLint(
    input: RunLicenceLintInput,
  ): Promise<Outcome<LicenceLintReport>>;

  auditProcessSeam(
    input: AuditProcessSeamInput,
  ): Promise<Outcome<ProcessSeamAudit>>;

  getDeletionRotationPosture(
    input: GetDeletionRotationPostureInput,
  ): Promise<Outcome<DeletionRotationPosture>>;

  coordinateTenantDeletionRequest(
    input: CoordinateTenantDeletionRequestInput,
  ): Promise<Outcome<TenantDeletionCoordination>>;

  auditDiscoveryEvidence(
    input: AuditDiscoveryEvidenceInput,
  ): Promise<Outcome<DiscoveryEvidenceVerdict>>;

  redactStructuredLog(
    input: RedactStructuredLogInput,
  ): Promise<Outcome<StructuredLogRecord>>;
}
```

Operation notes:

- **Build/operator-internal surface (`D-24`):** `validateDeploymentProfile`, `resolveTenantPlacement`, `runLicenceLint`, `auditProcessSeam` and `redactStructuredLog` require `ctx.surface === 'internal'`; `http`/`mcp` calls are refused `forbidden` with `field: 'ctx.surface'` and `event: 'operator_surface_rejected'`. External HTTP JSON/non-security MCP adapters are owned by `service-api` and derive `http`/`mcp` surface, rejecting caller-supplied `internal`; deployment/licence/operator checks are unexposed. Identity-bound observations/deletion require `authority.role === 'owner'` plus `IdentityPort.authorizeAction` revalidation; editor/viewer are refused `forbidden` (`field: 'authority.role'`) with no identity mutation.
- `validateDeploymentProfile` validates shape and safe identifiers, product licence, parity manifest, backup backend, region policy, restore posture and discovery posture, then independently confirms notice/source-offer/process/module-graph evidence through `LicenceEvidenceSource`. Missing notice or source offer, wrong product licence, non-open dependency, linked engine import or process-seam mismatch is `licence_boundary_violation` with exact safe `field`/`subject`. The returned branded `ValidatedDeploymentProfile` retains checked evidence digests plus accepted `D-21` revisit policy, `D-25` encryption capability map and `D-28` repository key hierarchy posture. Unknown feature entries (including any `embedding_comparison` attempt under `D-20`/`EX-05`) are refused `validation_error` field `parity[i].feature`.
- `resolveTenantPlacement` is pure and uses only `profile.regionPolicy`; `requestedRegion` must be a `SafeRegion` and member of `allowedRegions`, otherwise `validation_error` `field: 'region'` (not-allowed valid region) or `'requestedRegion'` (malformed grammar), subject omitted on region refusals. It returns branded `TenantPlacement` with `databaseIsolation:'one_database_per_tenant_shared_cluster'` and the accepted `instanceRevisitPolicy` (trigger `tenant_requires_own_region_and_own_blast_radius`, owner `deployment-licence`, no instance provisioned in P1).
- `verifyTenantProvisioning` is owner-only and read-only: binds `tenantId` to `authority.tenantId`, revalidates authority, reads `TenantRecord` and `KeyRecord`, compares region against the supplied immutable `placement`, and refuses non-active tenant/region mismatch/unusable key without creating or mutating anything. It returns accepted `instanceRevisitPolicy`, `backupOnly` and `publicationEligible` per `D-21`/`D-25`.
- `getKeyEscrowPosture` is owner-only and reads key metadata only; never unwraps a key and never treats `public` as requiring a client escrow key. It reports accepted `D-28` hierarchy/source fields (`repositoryKeyId`, `repositoryKeySource`, `repositoryKeyGeneration`, `keyHierarchy`: per-wiki repository key hierarchy; client levels `client_owned`; public `public_managed`; scoped capability; no raw keys), accepted `D-25` posture (`backupOnly`, `publicationEligible` true only for `public`, `requiresEncryptionLiftForPublication`, `clientOwnsVectorIndexing`), and accepted `D-17` timing (`retentionWindowDays: 30`, configurable, rotation after window). It does not originate `encryption_lift_required`; that refusal is owned by identity/catalog/publication/interlink/service-api.
- `recoverEscrowKey` is owner-only, validates optional proof shape, and calls `KeyCustodyPort.releaseEscrowKey`; `fault.identity.key_unwrap` yields canonical `key_unavailable` (exact, no alternative); `escrow_factor_required` is propagated for missing/invalid factor; returned wrapped material is never logged; backup material capability is the identity-owned scoped capability per `D-28`.
- `coordinateKeyRotation` is owner-only and reports key/repository-key state plus accepted `D-17`/`D-28` posture: `retentionWindowDays: 30`, configurable, `rotationTiming: 'after_retention_window'`, `rotationSequence: ['hard_delete','key_rotation','repository_rotation']`; it never calls `destroyWikiKey`.
- `runLicenceLint` enumerates actual manifests/module graph/process launch/notice evidence via `LicenceEvidenceSource`; deterministic normalisation sorts dependencies by `(dependencyId, version)` and computes a stable digest. Non-open dependency, linked engine import, missing notice/source offer, wrong product licence or process-seam violation returns `licence_boundary_violation` with exact `field`/`subject`; malformed evidence/input is `validation_error`; oversize evidence/body is `payload_too_large`; `fault.deployment.licence_lint` fails closed with `internal_error`. Build gate exits non-zero on any refusal or non-pass.
- `auditProcessSeam` independently inspects module graph and process launch via the evidence source, requires separate/unmodified/wire-contract-only with no linked import/module ids, and returns `licence_boundary_violation` on mismatch/linked posture.
- `getDeletionRotationPosture` is owner-only and reports `databaseDropProvable: true` only for `TenantRecord.state === 'deleted'`; accepted `D-17` timing (`retentionWindowDays: 30`, configurable, soft-delete window then hard-delete/key/repository rotation after window), accepted `D-28` key hierarchy, accepted `D-29` publication-owned tombstone/sweep-completion evidence, and fixed sweep targets.
- `coordinateTenantDeletionRequest` is owner-only; it validates `deletionGate` as publication's branded `PublicationDeletionGate` from `derivePublicationDeletionGate(PublicationPort.requestWikiDeletion status)`: `__brand`, `source`, matching `wikiId`/`tenantId`, `publicationState:'deletion_pending'`, `gateClosed:true`, `sweepInitialized:true`, optional safe `sweepId`. Mismatch returns `validation_error` with the exact `deletionGate.*` field listed above and no `IdentityPort.requestTenantDeletion` call; no mutation. It never finalises deletion, destroys keys or calls owner ports; accepted `D-17`/`D-29` completion belongs to publication/identity owner surfaces.
- `auditDiscoveryEvidence` validates safe `wikiId`/`evidenceRef`, publication-flag consultation, no advertisement for private/deleted, withdrawal for deleted, local opt-out not advertised; violations are `validation_error` with exact `field`/`subject`; no transport call.
- `redactStructuredLog` validates `correlationId`/`requestId` (non-empty, ≤ `correlation_id_bytes_max`), closed `event`/`operation`/`level`, canonical `refusal`, safe `subject`/`field`, and allowlisted typed `detail` per event; unknown keys/values are `validation_error` `field: 'detail'`, oversize detail is `payload_too_large` `field: 'detail'`, no rejected content echoed, no throw.

## 6. Invariants

1. **Self-instantiated parity is structural.** Every P1 feature in `P1Feature` is `available` in both managed and self-instantiated modes (`D-01`). Managed defaults differ only as `P1-MANAGED-OPS`; no hosted-only feature, capability gate or parity downgrade.
2. **One database per tenant; single region policy; accepted D-21 revisit trigger.** Tenant placement is one database per tenant on a shared cluster with per-tenant data keys (`D-12`, accepted `D-21`). The branded validated profile's immutable `regionPolicy` is the single source of allowed/default regions passed explicitly as an immutable `TenantPlacement` into provisioning observation; no duplicate allowlist or caller expected region. No caller-supplied locator/DSN is accepted. Revisit is recorded with trigger `tenant_requires_own_region_and_own_blast_radius` and owner `deployment-licence`; no per-tenant instance is provisioned in P1.
3. **AGPL-3.0-only, independent evidence and process seam.** Product licence is `AGPL-3.0-only`; `LICENSE`/`NOTICE` and written source offer are required; Gnosis is a separate unmodified process, wire-contract only, never a linked import (`D-07`). Licence/process checks enumerate actual dependency manifests, module graph, notice/source-offer evidence and process launch inspection; caller-supplied census/launch claims are never trusted. Non-open dependency, missing notice/source offer, wrong licence, linked engine or process-seam violation is `licence_boundary_violation` (owned, 409).
4. **Validated profile is evidence-bound.** `ValidatedDeploymentProfile` is branded and retains checked notice, source-offer, process, module-graph and process-launch evidence digests plus accepted D-21/D-25/D-28 posture; a plain/forged object or profile with dropped evidence is refused; downstream operations require the branded validated profile.
5. **Licence lint is deterministic and fail-closed.** Same evidence content yields identical digest/result independent of manifest ordering. `fault.deployment.licence_lint` never passes: it returns `internal_error` and the build gate exits non-zero.
6. **Backup posture bounded to canonical reference S3.** Only Garage, SeaweedFS or managed S3 (optional) are accepted (`D-09`). Repository format, client-side encryption, content-defined chunking, provenance and key hierarchy implementation remain `backup`/`identity-tenancy` under accepted `D-28`.
7. **Key/escrow boundary is opaque, hierarchy-bound and second-factor gated (accepted D-28).** `client_no_escrow` carries the `EX-01` hazard and no escrow; `client_escrow_wrapped` requires owner second factor for recovery; `public` uses explicit `public_managed` repository-key handling. Per-wiki repository key hierarchy is deployment/repository master key plus per-wiki data key; client-side levels are client-owned; backup gets only an opaque operation-scoped capability from `KeyCustodyPort`; deployment-licence never holds/decrypts raw keys, never logs wrapped material, capability material or proofs, and never converts a refusal into success.
8. **Client-encrypted wikis are backup-only (accepted D-25).** `client_no_escrow` and `client_escrow_wrapped` are backup/restore-only: client owns vector indexing; Zodiac does not index them privately/externally, publish, reference, cite, discover or egress vectors until the owner lifts encryption to `public` through identity's explicit irreversible lift. Attempts return canonical `encryption_lift_required` from the owning components; deployment-licence posture reflects eligibility and does not originate that refusal.
9. **Provable deletion, publication-gated, accepted retention/rotation/tombstone timing.** Deletion proof is dropping the tenant database after the accepted `D-17` window (`retention_window_days = 30` default, configurable/documented; then hard-delete and key/repository rotation across projections, indexes, caches, Solomon advertisements, interlinks and backup generations). A published wiki cannot enter tenant deletion unless `coordinateTenantDeletionRequest` receives the publication-owned `PublicationDeletionGate` derived by `derivePublicationDeletionGate` from `PublicationPort.requestWikiDeletion` for the same wiki/tenant with `publicationState:'deletion_pending'`, `gateClosed:true` and `sweepInitialized:true`; deployment-licence removes any direct bypass. Publication owns the durable tombstone and sweep completion under accepted `D-29` (gate closure, local fence and tombstone propagation or recorded lazy-revalidation audit state); no completion claim is made beyond publication status.
10. **Restore posture is whole-store, quarantined and private-by-default.** The profile requires `scope: 'whole_store_only'`, `quarantineOnRestore: true` and `missingAclReads: 'private'` (`D-08`, `D-16`, `EX-06`). Accepted `D-27` assigns system/operator restore authority and atomic fail-closed gate closure/quarantine to identity/backup/publication/catalog; deployment-licence only validates the profile declaration. No per-wiki import is accepted.
11. **Discovery gating and withdrawal evidence.** Discovery posture must consult the publication flag, withdraw on deletion and support local opt-out (`D-14`, `D-29`). Evidence showing an advertisement for a private/deleted wiki, missing withdrawal or an advertised local opt-out is refused; deployment-licence owns no discovery transport.
12. **Embedding comparison absent (accepted D-20).** No profile, parity entry, API or oracle may claim the compacted-embedding comparison (`EX-05`). Ordinary within-wiki stored-vector search remains distinct and bounded; tests assert absence only.
13. **Allowlist structured logging.** Every refusal emits exactly one structured log with canonical fields and allowlisted typed per-event `detail`; unknown keys/values are rejected, scalar values match safe enums/grammars, serialised detail is bounded by `log_detail_bytes_max`, `correlationId`/`requestId` by `correlation_id_bytes_max`. Secrets, tokens, cookies, capability material, keys/escrow material, second-factor proofs, raw host paths/DSNs/locators, request bodies and stack traces to clients are never logged; there is no denylist pass-through.
14. **Safe subjects and no raw caller echo.** `subject` is absent or a validated safe logical value (`SafeLogicalId`/feature enum/`'gnosis'`); `field` is a fixed schema field path. `profileId`, `requestedRegion`, `tenantId`, `keyId`, `wikiId`, `sourceOfferRef`, `evidenceRef`, `subject` and `field` failing safe grammars are refused `validation_error` with the raw value never echoed in response or log.
15. **Owner-only identity operations; internal-only deployment checks; accepted D-24 surface.** Provisioning observation, key posture/recovery/rotation, deletion posture and deletion request require `authority.role === 'owner'` plus identity revalidation; editor/viewer get `forbidden` with no mutation. Profile validation, placement resolution, licence lint, process-seam audit and log-redaction baseline require `ctx.surface === 'internal'` and are unexposed over HTTP/MCP; HTTP JSON API and non-security MCP tools are owned by `service-api` and security configuration returns `mcp_not_available`; external adapters derive `http`/`mcp` and reject caller-supplied `internal`.
16. **Refusal is inert and canonical.** Every refusal leaves state unchanged, returns exactly one canonical refusal name (`validation_error`, `forbidden`, `licence_boundary_violation`, `payload_too_large`, `rate_limited`, `internal_error` or propagated identity refusal), emits one allowlist-redacted log and never throws or leaks a stack trace. Oversize bodies/details use `payload_too_large`.
17. **Boundary integrity.** Only `IdentityPort` and `KeyCustodyPort` are consumed as operation ports; backup/catalog interfaces are posture context only; publication's branded `PublicationDeletionGate` is imported/re-exported from publication's declared interface, and `service-api` derives it via `derivePublicationDeletionGate` from `PublicationPort.requestWikiDeletion` (no `PublicationPort` call here; accepted `D-26` cross-instance transport/gate seam is owned by interlink/publication/identity/service-api). No sibling internals are read, no provider port is invented and no dependency cycle/back-edge is created.

## 7. Integration rules

- Sibling components integrate only through declared interfaces; reading `deployment-licence` internals is a defect. `deployment-licence` exports the module surface above without adding a canonical `providerPorts` entry; `service-api` composes it at the composition root and owns external HTTP/non-security-MCP surface and canonical HTTP status mapping (`D-24`).
- `deployment-licence` consumes only `IdentityPort` and `KeyCustodyPort`; every identity-bound operation receives `ResolvedAuthority` obtained from `IdentityPort`, requires owner role and revalidates with `authorizeAction` (`wiki.read` for observation/posture, `key.recover` for escrow recovery, `wiki.delete` for deletion request). It never accepts raw session refs, device tokens, capability tokens or request bodies. A mismatched/invisible tenant yields `wiki_not_found` propagated from identity (no cross-tenant oracle); editor/viewer gets `forbidden`; owner succeeds where fixture authority permits.
- `deployment-licence` owns deployment profile/parity evidence binding, accepted D-21/D-25/D-28 posture, licence evidence enumeration/lint/build gate, process-seam audit, log schema/redaction baseline, placement/region policy and operational posture hooks. It does not create tenant databases, initialise/destroy keys, issue/redeem repository key capabilities, write backup snapshots, write catalog rows, publish or lift encryption, advertise/withdraw Solomon entries, or call publication deletion finalisation.
- Deletion sweep of projections, indexes, caches, Solomon advertisements, interlinks and backup generations is coordinated by `publication`/`service-api`; deployment-licence provides the publication-gated deletion request hook (requiring publication-owned gate closure/sweep initialisation), accepted `D-17` retention/rotation posture, accepted `D-28` key hierarchy posture and accepted `D-29` tombstone/sweep-completion evidence only. It does not call `BackupRepositoryPort`, `CatalogPort`, `PublicationPort` or `DiscoveryPort`; cross-component sweep remains through declared owner surfaces (`publication` owns `finalizeWikiDeletion`, `backup_generations` prune and tombstone propagation).
- All components must emit logs conforming to the event allowlist/typed detail baseline; each component owns its per-event detail schema registration. Deployment-licence provides the baseline and reference `redactStructuredLog` validator; `service-api` applies HTTP status mapping and external log envelope.
- Deployment checks are build/operator-internal and unexposed over HTTP/MCP (`D-24`); external adapters derive `http`/`mcp` surface and reject caller-supplied `internal`. Owner-only identity operations remain composed after authentication/authority resolution.
- Accepted decisions applied: `D-17`, `D-20`, `D-21`, `D-24`, `D-25`, `D-26`, `D-27` (restore authority context), `D-28`, `D-29`.

## 8. Canonical refusal, limit, fault and vector references

- **Refusal names:** only `DeploymentRefusalName` above. `DeploymentOwnedRefusalName` is the `deployment-licence`-owned subset of `strata/canonical/refusals.json`: `validation_error`, `forbidden`, `licence_boundary_violation`, `rate_limited`, `payload_too_large`, `internal_error`; `IdentityRefusalName` values (including `encryption_lift_required` where propagated) are propagated unchanged from `IdentityPort`/`KeyCustodyPort`. Licence boundary/process seam failures use `licence_boundary_violation` (409); oversize bodies/details use `payload_too_large` (413); malformed input/safe-subject failures use `validation_error` (400); operator-only surface violations use `forbidden` (403). `rate_limited` is canonically owned but no external route exists here; external route rate limiting uses canonical `rate_limit_requests_per_minute` and is applied by `service-api` under `D-24`. No other refusal name is emitted; HTTP status mapping remains canonical and applied by `service-api`.
- **Limits used:** `log_detail_bytes_max` (4096 bytes, serialized redacted log detail), `correlation_id_bytes_max` (128 bytes, correlation/request ids), `json_request_body_bytes_max` (65536 bytes, structured record/proof baseline), `request_timeout_seconds` (30 seconds, evidence enumeration/operation deadline), `rate_limit_requests_per_minute` (600, external route baseline), `retention_window_days` (30 days default/configurable per accepted `D-17`). All values are single-sourced in `strata/canonical/limits.json`; no limit or retention/rotation value is invented.
- **Fault points:** `fault.deployment.licence_lint` (owned licence-lint/build-gate seam; fail-closed `internal_error`), `fault.identity.key_unwrap` (propagated from `KeyCustodyPort` as exact `key_unavailable`) and `fault.identity.grant_lookup` (propagated authority refusal). Failure modes are defined in `detailed-plan.md`.
- **Vectors owned or co-owned:** `AV-14` (sole owner, licence/process-seam) and co-owner of `AV-01`, `AV-08`, `AV-13` per `strata/canonical/registry.json`; relevant cross-component participation in `AV-02`, `AV-06`, `AV-07`, `AV-10`, `AV-15`, `AV-17` (mapping in `L3/attack-surface.md`). Never invent a global vector or battery ID.
- **Accepted exceptions referenced narrowly:** `EX-01` (only tests asserting `client_no_escrow` hazard/warning and `key_unavailable` on loss), `EX-05` (embedding comparison remains absent under accepted `D-20`; tests assert absence only), `EX-06` (whole-store restore only until Gnosis import lands). `EX-02` (additive remote deferral) and `EX-03` (publication irreversible/deletion only exit) belong to `backup`/`gnosis-sync`/`service-api` and `publication`/`service-api`; `deployment-licence` does not widen them.

## 9. Dependencies, consumers and accepted decisions

- **Dependencies:** `identity-tenancy` (`IdentityPort`, `KeyCustodyPort`); `backup` and `catalog` contracts for deployment/observability posture context only (no consumed port); publication's `PublicationDeletionGate` type import/re-export (no `PublicationPort` call). No cycle or back-edge.
- **Consumers:** `service-api` (composition root; owns HTTP JSON API + non-security MCP surface and HTTP refusal mapping under `D-24`); build/release tooling (licence lint/build gate); deployment operators (profiles and operational posture). No provider port is provided.
- **Accepted decisions applied:**
  - `D-17` — `retention_window_days = 30` default, configurable/documented; soft-delete window then hard-delete and key/repository rotation.
  - `D-20` — research gate accepted; compacted-embedding comparison absent (`EX-05`); tests assert absence only.
  - `D-21` — keep one database per tenant on shared cluster; revisit only when a tenant needs own region and own blast radius; trigger/owner recorded; no instance in P1.
  - `D-24` — HTTP JSON API canonical + non-security MCP; security config `mcp_not_available`; deployment/licence/operator checks build/operator-internal and unexposed; external adapters derive `http`/`mcp` and reject caller `internal`.
  - `D-25` — client-encrypted wikis backup-only; client owns vector indexing; cannot publish/index/reference/cite/discover/egress vectors until encryption lifted; `encryption_lift_required` owned by identity/catalog/publication/interlink/service-api.
  - `D-26` — cross-instance transport/authority-free public gate/tombstone seam accepted; deployment-licence assumes no cross-instance gate and uses publication's gate projection.
  - `D-27` — system/operator restore authority and atomic fail-closed quarantine owned by identity/backup/publication/catalog; deployment profile only declares restore posture.
  - `D-28` — per-wiki repository key hierarchy (deployment/repository master + per-wiki data key; client-owned client levels; owner-second-factor escrow; explicit `public_managed` public handling; scoped capability; no raw key logging).
  - `D-29` — publication-owned durable tombstone and sweep completion (gate closure, local fence, tombstone propagation or recorded lazy-revalidation audit state).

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
