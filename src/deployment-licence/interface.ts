import type { Outcome as SharedOutcome } from '../shared/outcome.ts';
import type {
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
  EncryptionLevel,
  SecondFactorProof,
  SecondFactorMethod,
  TenantRecord,
  WikiAction,
  AuthorizationDecision,
} from '../identity-tenancy/ports/identity-port.ts';
import type {
  KeyCustodyPort,
  KeyRecord,
  EscrowRelease,
  RepositoryKeySource,
} from '../identity-tenancy/ports/key-custody-port.ts';
import type { PublicationDeletionGate } from '../publication/ports/publication-port.ts';

export type { PublicationDeletionGate } from '../publication/ports/publication-port.ts';

export type PublicationDeletionGateVerifier = (
  gate: PublicationDeletionGate,
) =>
  | boolean
  | { readonly ok: boolean; readonly value?: unknown; readonly refusal?: string };

export type {
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
  EncryptionLevel,
  SecondFactorProof,
  SecondFactorMethod,
  TenantRecord,
  WikiAction,
  AuthorizationDecision,
  KeyCustodyPort,
  KeyRecord,
  EscrowRelease,
  RepositoryKeySource,
};

export type DeploymentOwnedRefusalName =
  | 'validation_error'
  | 'forbidden'
  | 'licence_boundary_violation'
  | 'rate_limited'
  | 'payload_too_large'
  | 'internal_error';

export type DeploymentRefusalName =
  | DeploymentOwnedRefusalName
  | IdentityRefusalName;

export type Outcome<T> = SharedOutcome<T, DeploymentRefusalName>;

export type SafeLogicalId = string & { readonly __brand: 'SafeLogicalId' };
export type SafeLogicalRef = string & { readonly __brand: 'SafeLogicalRef' };
export type SafeRegion = string & { readonly __brand: 'SafeRegion' };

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
  readonly profileId: string;
  readonly mode: DeploymentMode;
  readonly licence: string;
  readonly noticeRef?: string;
  readonly sourceOfferRef?: string;
  readonly gnosisProcess: GnosisProcessDeclaration;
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
  readonly __brand: 'ValidatedDeploymentProfile';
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

export interface DependencyManifestRecord {
  readonly dependencyId: SafeLogicalId;
  readonly version: string;
  readonly licenceId: string;
  readonly licenceClass: 'open' | 'non_open';
  readonly manifestId: SafeLogicalId;
}

export interface ModuleGraphInspection {
  readonly __brand: 'ModuleGraphInspection';
  readonly enginePackage: 'gnosis';
  readonly linkedImport: boolean;
  readonly importedModuleIds: readonly SafeLogicalId[];
  readonly inspectedModuleCount: number;
  readonly graphDigest: string;
}

export interface ProcessLaunchInspection {
  readonly __brand: 'ProcessLaunchInspection';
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
  readonly requestedRegion?: string;
}

export interface VerifyTenantProvisioningInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly profile: ValidatedDeploymentProfile;
  readonly placement: TenantPlacement;
  readonly tenantId: string;
}

export interface TenantProvisioningObservation {
  readonly tenantId: SafeLogicalId;
  readonly wikiId: SafeLogicalId;
  readonly tenantState: TenantRecord['state'];
  readonly region?: SafeRegion;
  readonly regionPolicyDigest: string;
  readonly databaseLocatorPresent: boolean;
  readonly encryptionLevel: EncryptionLevel;
  readonly keyState: KeyRecord['state'];
  readonly escrowPresent: boolean;
  readonly deletionProof: 'drop_tenant_database';
  readonly instanceRevisitPolicy: InstanceRevisitPolicy;
  readonly backupOnly: boolean;
  readonly publicationEligible: boolean;
}

export interface GetKeyEscrowPostureInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly profile: ValidatedDeploymentProfile;
}

export interface KeyEscrowPosture {
  readonly keyId: SafeLogicalId;
  readonly wikiId: SafeLogicalId;
  readonly level: EncryptionLevel;
  readonly keyState: KeyRecord['state'];
  readonly escrowPresent: boolean;
  readonly repositoryKeyId: string;
  readonly repositoryKeySource: RepositoryKeySource;
  readonly repositoryKeyGeneration: number;
  readonly keyHierarchy: RepositoryKeyHierarchyPosture;
  readonly secondFactorRequiredForRecovery: boolean;
  readonly noEscrowHazard?: 'EX-01';
  readonly backupOnly: boolean;
  readonly publicationEligible: boolean;
  readonly requiresEncryptionLiftForPublication: boolean;
  readonly clientOwnsVectorIndexing: boolean;
  readonly retentionWindowDays: 30;
  readonly retentionWindowConfigurable: true;
  readonly rotationTiming: 'after_retention_window';
  readonly hardDeleteAfterWindow: true;
  readonly keyRotationAfterWindow: true;
  readonly repositoryRotationAfterWindow: true;
}

export interface RecoverEscrowKeyInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly profile: ValidatedDeploymentProfile;
  readonly secondFactor?: SecondFactorProof;
}

export interface CoordinateKeyRotationInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly profile: ValidatedDeploymentProfile;
  readonly tenantId: string;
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

export interface LicenceCensusEvidence {
  readonly __brand: 'LicenceCensusEvidence';
  readonly schemaVersion: 1;
  readonly productLicence: 'AGPL-3.0-only';
  readonly dependencies: readonly DependencyManifestRecord[];
  readonly moduleGraph: ModuleGraphInspection;
  readonly processLaunch: ProcessLaunchInspection;
  readonly noticeAndSourceOffer: NoticeSourceOfferEvidence;
  readonly censusDigest: string;
}

export interface RunLicenceLintInput {
  readonly ctx: OperationContext;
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
  readonly ctx: OperationContext;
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

export type DeletionSweepTarget =
  | 'catalog_projections'
  | 'indexes'
  | 'caches'
  | 'solomon_advertisements'
  | 'interlinks'
  | 'backup_generations';

export interface GetDeletionRotationPostureInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly profile: ValidatedDeploymentProfile;
  readonly tenantId: string;
}

export interface CoordinateTenantDeletionRequestInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly profile: ValidatedDeploymentProfile;
  readonly tenantId: string;
  readonly deletionGate: PublicationDeletionGate;
}

export interface DeletionRotationPosture {
  readonly tenantId: SafeLogicalId;
  readonly tenantState: TenantRecord['state'];
  readonly deletionProof: 'drop_tenant_database';
  readonly databaseDropProvable: boolean;
  readonly retentionWindowDays: 30;
  readonly retentionWindowConfigurable: true;
  readonly softDeleteWindow: 'retention_window_days';
  readonly earliestFinalizeAt?: string;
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
  readonly wikiId: string;
  readonly publicationState: PublicationEvidenceState;
  readonly advertised: boolean;
  readonly publicationFlagConsulted: boolean;
  readonly localOptOut: boolean;
  readonly withdrawn: boolean;
  readonly evidenceRef: string;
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
    readonly stage:
      | 'shape'
      | 'licence'
      | 'notice'
      | 'sourceOffer'
      | 'process'
      | 'parity'
      | 'backend'
      | 'region'
      | 'restore'
      | 'discovery'
      | 'surface';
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
    readonly stage:
      | 'census'
      | 'productLicence'
      | 'dependencies'
      | 'engine'
      | 'notice'
      | 'sourceOffer'
      | 'lint';
    readonly dependencyId?: SafeLogicalId;
    readonly licenceClass?: 'open' | 'non_open';
  };
  readonly licence_lint_passed: {
    readonly stage: 'lint';
    readonly checkedDependencies: number;
  };
  readonly process_seam_rejected: {
    readonly stage: 'shape' | 'launch' | 'moduleGraph' | 'processInspection';
    readonly field?:
      | 'linkedImport'
      | 'importedModuleIds'
      | 'separateProcess'
      | 'unmodified'
      | 'wireContractOnly'
      | 'engine';
  };
  readonly deletion_posture_rejected: {
    readonly stage: 'shape' | 'authority' | 'tenant' | 'publicationGate';
  };
  readonly deletion_request_rejected: {
    readonly stage: 'shape' | 'authority' | 'publicationGate' | 'identityRequest';
  };
  readonly discovery_evidence_rejected: {
    readonly stage: 'shape' | 'advertisement' | 'withdrawal' | 'flagConsultation' | 'localOptOut';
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
  readonly operation: string;
  readonly refusal?: DeploymentRefusalName;
  readonly subject?: string;
  readonly field?: string;
  readonly detail?: unknown;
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
