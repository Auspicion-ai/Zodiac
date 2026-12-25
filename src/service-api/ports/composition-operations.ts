import type {
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  Principal,
  AuthMethod,
  WikiAction,
  EncryptionLevel,
  CapabilityBindingScope,
  SecondFactorProof,
  AccountRecord,
  AuthenticatedSession,
  DeviceEnrollment,
  DeviceRecord,
  SecondFactorRecord,
  OidcLinkRecord,
  TenantWikiRecord,
  TenantRecord,
  AclRow,
  AclLookup,
  AclRemoval,
  CapabilityGrantRecord,
  CapabilityGrantIssued,
  WikiEncryptionLift,
  RestoreAuthorization,
  CrossTenantCapabilityBindingRecord,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingResolved,
  RepositoryKeyOperation,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  KeyCustodyPort,
  EscrowRelease,
  KeyRecord,
  ScopedRepositoryKeyCapability,
} from '../../identity-tenancy/ports/key-custody-port.ts';
import type {
  BackupPosture,
  ExpectedProvenance,
  RestoreResult,
  RestoreStatus,
  RestoreQuarantineDirective,
  RestoreReconciliation,
  SnapshotId,
  SnapshotCursor,
  SnapshotPage,
  SnapshotVerification,
  SnapshotWriteOutcome,
  RestoreId,
  RepositoryId,
  PruneResult,
} from '../../backup/ports/backup-repository-port.ts';
import type {
  FeedCursor,
  ExportPullResult,
  WikiSettingsView,
  SettingsRecord,
  RetiredSetting,
} from '../../gnosis-sync/ports/gnosis-export-port.ts';
import type {
  CatalogQuerySpec,
  CatalogCursor,
  CatalogQueryResult,
  CatalogIndexState,
  CatalogChangeSyncResult,
  CatalogStateView,
  CatalogQuarantineState,
  RestoreQuarantineDirective as CatalogRestoreQuarantineDirective,
} from '../../catalog/ports/catalog-port.ts';
import type {
  PublicationPort,
  PublicationState,
  PublicationRecord,
  PublicationGatePath,
  PublicPublicationGatePath,
  PublicationGateDecision,
  CitationGateDecision,
  PublicFactSheet,
  PublishedChangeBatch,
  NotificationBatchPage,
  FeedBaseline,
  PublicationTransitionStep,
  DiscoveryAdvertisementRecord,
  PublicAvailabilityDecision,
  DeletionSweepStatus,
  PublicationDeletionGate,
  PublicationTombstoneRecord,
  RestoreGateClosureDirective,
  ReleaseRestorePublicGateResult,
  PublicationRefusalName,
} from '../../publication/ports/publication-port.ts';
import type { DiscoveryPort } from '../../publication/ports/discovery-port.ts';
import type {
  InterlinkPort,
  CreateLiveLinkInput,
  CreateCopyInput,
  ContinueCopyInput,
  ResolveReferenceInput,
  ResolveCapabilityLinkInput,
  PullLiveUpdateInput,
  ResyncLiveLinkInput,
  RevokeLiveLinkInput,
  RevalidateReferencesInput,
  RevalidateReferencesResult,
  IssueCapabilityLinkGrantInput,
  RevokeCapabilityLinkGrantInput,
  ListReferencesInput,
  ListReferencesResult,
  ListCapabilityLinkGrantsInput,
  ListCapabilityLinkGrantsResult,
  ReferenceRecord,
  ResolvedCapabilityLink,
  PullLiveUpdateResult,
  CapabilityLinkIssued,
  CapabilityLinkBinding,
  InterlinkCursor,
  CopyQuerySpec,
  PublishedCursor,
  TargetEndAccess,
  InterlinkRefusalName,
} from '../../interlink/ports/interlink-port.ts';
import type {
  CrossInstanceTransportPort,
  CrossInstanceCatalogPage,
  CrossInstanceChangePage,
} from '../../interlink/ports/cross-instance-transport-port.ts';
import type {
  DeploymentLicenceSurface,
  DeploymentMode,
  ValidatedDeploymentProfile,
  DeploymentProfileInput,
  ParityManifestEntry,
  InstanceRevisitPolicy,
  LicenceLintReport,
  ProcessSeamAudit,
  KeyEscrowPosture,
  DeletionRotationPosture,
  TenantDeletionCoordination,
  TenantPlacement,
  TenantProvisioningObservation,
  DiscoveryEvidenceVerdict,
  DeploymentRefusalName,
} from '../../deployment-licence/interface.ts';
import type {
  Outcome,
  ExternalOperationContext,
  ServiceOperationId,
  ServiceRefusalName,
  AuthContext,
  SessionAuthContext,
} from './service-surface-port.ts';

export type {
  IdentityPort,
  KeyCustodyPort,
  OperationContext,
  ResolvedAuthority,
  Principal,
  AuthMethod,
  WikiAction,
  EncryptionLevel,
  CapabilityBindingScope,
  SecondFactorProof,
  AccountRecord,
  AuthenticatedSession,
  DeviceEnrollment,
  DeviceRecord,
  SecondFactorRecord,
  OidcLinkRecord,
  TenantWikiRecord,
  TenantRecord,
  AclRow,
  AclLookup,
  AclRemoval,
  CapabilityGrantRecord,
  CapabilityGrantIssued,
  EscrowRelease,
  KeyRecord,
  WikiEncryptionLift,
  RestoreAuthorization,
  CrossTenantCapabilityBindingRecord,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingResolved,
  RepositoryKeyOperation,
  ScopedRepositoryKeyCapability,
  BackupPosture,
  ExpectedProvenance,
  RestoreResult,
  RestoreStatus,
  RestoreQuarantineDirective,
  RestoreReconciliation,
  SnapshotId,
  SnapshotCursor,
  SnapshotPage,
  SnapshotVerification,
  SnapshotWriteOutcome,
  RestoreId,
  RepositoryId,
  PruneResult,
  FeedCursor,
  ExportPullResult,
  WikiSettingsView,
  SettingsRecord,
  RetiredSetting,
  CatalogQuerySpec,
  CatalogCursor,
  CatalogQueryResult,
  CatalogIndexState,
  CatalogChangeSyncResult,
  CatalogStateView,
  CatalogQuarantineState,
  CatalogRestoreQuarantineDirective,
  PublicationPort,
  DiscoveryPort,
  PublicationState,
  PublicationRecord,
  PublicationGatePath,
  PublicPublicationGatePath,
  PublicationGateDecision,
  CitationGateDecision,
  PublicFactSheet,
  PublishedChangeBatch,
  NotificationBatchPage,
  FeedBaseline,
  PublicationTransitionStep,
  DiscoveryAdvertisementRecord,
  PublicAvailabilityDecision,
  DeletionSweepStatus,
  PublicationDeletionGate,
  PublicationTombstoneRecord,
  RestoreGateClosureDirective,
  ReleaseRestorePublicGateResult,
  PublicationRefusalName,
  InterlinkPort,
  CrossInstanceTransportPort,
  CreateLiveLinkInput,
  CreateCopyInput,
  ContinueCopyInput,
  ResolveReferenceInput,
  ResolveCapabilityLinkInput,
  PullLiveUpdateInput,
  ResyncLiveLinkInput,
  RevokeLiveLinkInput,
  RevalidateReferencesInput,
  RevalidateReferencesResult,
  IssueCapabilityLinkGrantInput,
  RevokeCapabilityLinkGrantInput,
  ListReferencesInput,
  ListReferencesResult,
  ListCapabilityLinkGrantsInput,
  ListCapabilityLinkGrantsResult,
  ReferenceRecord,
  ResolvedCapabilityLink,
  PullLiveUpdateResult,
  CapabilityLinkIssued,
  CapabilityLinkBinding,
  InterlinkCursor,
  CopyQuerySpec,
  PublishedCursor,
  TargetEndAccess,
  CrossInstanceCatalogPage,
  CrossInstanceChangePage,
  InterlinkRefusalName,
  DeploymentLicenceSurface,
  DeploymentMode,
  ValidatedDeploymentProfile,
  DeploymentProfileInput,
  ParityManifestEntry,
  InstanceRevisitPolicy,
  LicenceLintReport,
  ProcessSeamAudit,
  KeyEscrowPosture,
  DeletionRotationPosture,
  TenantDeletionCoordination,
  TenantPlacement,
  TenantProvisioningObservation,
  DiscoveryEvidenceVerdict,
  DeploymentRefusalName,
  Outcome,
  ExternalOperationContext,
  ServiceOperationId,
  ServiceRefusalName,
  AuthContext,
  SessionAuthContext,
};

export interface ComposeBackupSnapshotInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly posture: BackupPosture;
  readonly expectedPreviousSnapshotId?: SnapshotId | null;
  readonly secondFactor?: SecondFactorProof;
}

export interface ComposeListSnapshotsInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly cursor?: SnapshotCursor;
  readonly limit?: number;
}

export interface ComposeVerifySnapshotInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly snapshotId: SnapshotId;
  readonly expectedProvenance?: ExpectedProvenance;
  readonly secondFactor?: SecondFactorProof;
}

export interface ComposePruneSnapshotsInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly snapshotIds: readonly SnapshotId[];
  readonly expectedLatestSnapshotId?: SnapshotId | null;
  readonly secondFactor?: SecondFactorProof;
}

export interface ComposeRestoreStoreInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly restoreId: RestoreId;
  readonly snapshotId: SnapshotId;
  readonly scope: 'whole_store';
  readonly operatorSessionAuth: SessionAuthContext;
  readonly keyAuthorities?: readonly ResolvedAuthority[];
  readonly secondFactor?: SecondFactorProof;
}

export interface QuarantineStepResult {
  readonly wikiId: string;
  readonly state: 'quarantined' | 'pending' | 'refused';
  readonly refusal?: ServiceRefusalName;
  readonly publicExposureBlocked: boolean;
}

export interface RestoreOrchestrationResult {
  readonly restore?: RestoreResult;
  readonly restoreAuthorization: RestoreAuthorization;
  readonly gateClosure: RestoreGateClosureDirective;
  readonly quarantine: readonly QuarantineStepResult[];
  readonly complete: boolean;
  readonly blockedWikiIds: readonly string[];
}

export interface ComposeGetRestoreStatusInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly restoreId: RestoreId;
}

// External status projection: never includes durable restoreAuthorization,
// restoreResult, provenance, or operator authority material.
export interface RestoreStatusView {
  readonly restoreId: RestoreId;
  readonly snapshotId: SnapshotId;
  readonly wikiId: string;
  readonly affectedWikiIds: readonly string[];
  readonly quarantinedWikiIds: readonly string[];
  readonly reconciledWikiIds: readonly string[];
  readonly quarantine: {
    readonly restoreId: RestoreId;
    readonly snapshotId: SnapshotId;
    readonly wikiId: string;
    readonly affectedWikiIds: readonly string[];
    readonly state: RestoreQuarantineDirective['state'];
    readonly durable: true;
    readonly persistedAt: string;
  };
  readonly createdAt: string;
  readonly reconciledAt?: string;
}

export interface ComposeReconcileRestoreInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly restoreId: RestoreId;
}

export interface ReconciliationOrchestrationResult {
  readonly restoreId: RestoreId;
  readonly wikiId: string;
  readonly state: 'reconciled' | 'partial';
  readonly backupState: 'reconciled' | 'pending';
  readonly catalogQuarantine: 'released' | 'quarantined';
  readonly publicGate: 'released' | 'closed';
  readonly lastRefusal?: ServiceRefusalName;
  readonly timedOut?: boolean;
  readonly ambiguous?: boolean;
}

export interface ComposeQuarantineWikiInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  // D-27 retry requires an opaque durable restore reference; the durable
  // backup RestoreStatus must carry restoreAuthorization/restoreResult.
  readonly restoreRef?: string;
}

export interface ComposeRebuildCatalogInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeSyncCatalogInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly since?: FeedCursor;
}

export interface ComposeGetCatalogStateInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeQueryPrivateInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly query: CatalogQuerySpec;
  readonly limit?: number;
  readonly cursor?: CatalogCursor;
}

export interface ComposeQueryPublicInput {
  readonly ctx: ExternalOperationContext;
  readonly auth?: AuthContext;
  readonly wikiId: string;
  readonly query: CatalogQuerySpec;
  readonly limit?: number;
  readonly cursor?: CatalogCursor;
  readonly includeVectors?: boolean;
}

export interface ComposeExportSnapshotInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly limit?: number;
}

export interface ComposeReadSettingsInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeReplaceSettingInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly settingKey: string;
  readonly schemaId: string;
  readonly version: number;
  readonly value: Readonly<Record<string, unknown>>;
}

export interface ComposeRetireSettingInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly settingKey: string;
  readonly schemaId: string;
}

export interface ComposeGetPublicationStateInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeTransitionPublicationInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly to: 'private' | 'published';
  readonly step: PublicationTransitionStep;
  readonly transitionId?: string;
}

export interface ComposeReprojectPublishedInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeCheckPublicationGateInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly path: PublicationGatePath;
}

export interface ComposePublicFactSheetInput {
  readonly ctx: ExternalOperationContext;
  readonly wikiId: string;
}

export interface ComposeGateCitationInput {
  readonly ctx: ExternalOperationContext;
  readonly wikiId: string;
}

export interface ComposePullPublishedChangesInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly since?: FeedCursor;
  readonly limit?: number;
}

export interface ComposeResyncPublishedFeedInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposePullNotificationBatchesInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly limit?: number;
}

export interface ComposeCheckPublicPublicationGateInput {
  readonly ctx: ExternalOperationContext;
  readonly wikiId: string;
  readonly path: PublicPublicationGatePath;
}

export interface ComposeRequestDeletionInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly interlinkLimit?: number;
}

export interface ComposeRunDeletionSweepInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly interlinkCursor?: InterlinkCursor;
  readonly interlinkLimit?: number;
}

export interface DeletionOrchestrationResult {
  readonly sweep: DeletionSweepStatus;
  readonly interlinkCleanup?: RevalidateReferencesResult;
  readonly interlinkNextCursor?: InterlinkCursor;
  readonly interlinkRefusal?: ServiceRefusalName;
  readonly timedOut?: boolean;
  readonly ambiguous?: boolean;
}

export interface ComposeFinalizeWikiDeletionInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeRecordTombstonePropagationInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly propagation: 'propagated' | 'recorded_lazy';
  readonly auditRef?: string;
}

export interface ComposeGetDeletionSweepStatusInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeCoordinateTenantDeletionInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly profile: ValidatedDeploymentProfile;
  readonly wikiId: string;
}

export interface TenantDeletionCoordinationResult {
  readonly tenant?: TenantRecord;
  readonly posture?: DeletionRotationPosture;
  readonly state: 'coordinated' | 'partial';
  readonly sweep: DeletionSweepStatus;
  readonly deletionGate?: PublicationDeletionGate;
  readonly complete: boolean;
  readonly lastRefusal?: ServiceRefusalName;
  readonly timedOut?: boolean;
  readonly ambiguous?: boolean;
}

export interface ComposeInterlinkRevalidationInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly limit?: number;
  readonly cursor?: InterlinkCursor;
}

export interface ComposeAdvertiseWikiInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly advertiseVectors: boolean;
}

export interface ComposeWithdrawWikiInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeGetDiscoveryRecordInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeRecoverEscrowKeyInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly secondFactor?: SecondFactorProof;
}

export interface ComposeProvisionTenantWikiInput {
  readonly ctx: ExternalOperationContext;
  readonly sessionAuth: SessionAuthContext;
  readonly profile: ValidatedDeploymentProfile;
  readonly wikiName: string;
  readonly encryptionLevel?: EncryptionLevel;
  readonly acknowledgeNoEscrowHazard?: boolean;
  readonly requestedRegion?: string;
  readonly escrowWrappedKey?: string;
}

export interface ComposeDeploymentChecksInput {
  readonly ctx: OperationContext;
  readonly profile: DeploymentProfileInput;
}

export interface DeploymentChecksResult {
  readonly profile: ValidatedDeploymentProfile;
  readonly processSeam: ProcessSeamAudit;
  readonly licenceLint: LicenceLintReport;
}

export interface ComposeVerifyTenantProvisioningInput {
  readonly ctx: OperationContext;
  readonly auth: AuthContext;
  readonly profile: ValidatedDeploymentProfile;
  readonly placement: TenantPlacement;
  readonly tenantId: string;
}

export interface ComposeLiftWikiEncryptionInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly confirmIrreversibleLift: boolean;
  readonly acknowledgeLiftHazard: boolean;
}

export interface ComposeIssueRepositoryKeyCapabilityInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly operation: RepositoryKeyOperation;
  readonly expiresAt?: string;
  readonly secondFactor?: SecondFactorProof;
}

export interface ComposeIssueCrossTenantCapabilityBindingInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly sourceWikiId: string;
  readonly targetTenantId: string;
  readonly targetWikiId: string;
  readonly targetReference: string;
  readonly scope: CapabilityBindingScope;
  readonly expiresAt?: string;
}

export interface ComposeVerifyCrossTenantCapabilityBindingInput {
  readonly ctx: ExternalOperationContext;
  readonly token: string;
  readonly targetTenantId: string;
  readonly targetWikiId: string;
  readonly targetReference: string;
  readonly scope: CapabilityBindingScope;
}

export interface ComposeRevokeCrossTenantCapabilityBindingInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly sourceWikiId: string;
  readonly bindingId: string;
}

export interface ComposeCrossInstanceCatalogPageInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly localWikiId: string;
  readonly targetWikiId: string;
  readonly query: CopyQuerySpec;
  readonly limit?: number;
  readonly cursor?: CatalogCursor;
}

export interface ComposeCrossInstanceChangesInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly localWikiId: string;
  readonly targetWikiId: string;
  readonly since?: PublishedCursor;
  readonly limit?: number;
  readonly targetAccess?: TargetEndAccess;
  readonly targetTenantId?: string;
  readonly bindingScope?: CapabilityBindingScope;
  readonly targetReference?: string;
}

export interface ComposeCrossInstancePublicGateInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly localWikiId: string;
  readonly targetWikiId: string;
  readonly path: PublicPublicationGatePath;
}

export interface ComposeFetchTargetAuthorityInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly localWikiId: string;
  readonly targetWikiId: string;
  readonly targetTenantId: string;
  readonly targetReference: string;
  readonly capabilityToken: string;
  readonly bindingScope: CapabilityBindingScope;
}

export interface ComposeInterlinkCommand<TPortInput> {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly command: Omit<TPortInput, 'ctx' | 'authority'>;
}

export interface ComposeCapabilityResolveInput {
  readonly ctx: ExternalOperationContext;
  readonly sharedWikiId: string;
  readonly referenceId: string;
  readonly capabilityToken: string;
}

export type ToolInput<T> = Omit<T, 'ctx' | 'auth' | 'sessionAuth' | 'operatorSessionAuth' | 'profile'>;
export type McpToolInput<T> = ToolInput<T>;

export type PreAuthCommand<TOp extends (...args: never[]) => unknown> = Omit<Parameters<TOp>[0], 'ctx'>;
export type SessionCommand<TOp extends (...args: never[]) => unknown> = Omit<
  Parameters<TOp>[0],
  'ctx' | 'authority' | 'sessionRef'
>;
export type AuthorityCommand<TOp extends (...args: never[]) => unknown> = Omit<
  Parameters<TOp>[0],
  'ctx' | 'authority'
>;

export interface ServiceComposition {
  composeBackupSnapshot(input: ComposeBackupSnapshotInput): Promise<Outcome<SnapshotWriteOutcome>>;
  composeListSnapshots(input: ComposeListSnapshotsInput): Promise<Outcome<SnapshotPage>>;
  composeVerifySnapshot(input: ComposeVerifySnapshotInput): Promise<Outcome<SnapshotVerification>>;
  composePruneSnapshots(input: ComposePruneSnapshotsInput): Promise<Outcome<PruneResult>>;

  composeRestoreStore(input: ComposeRestoreStoreInput): Promise<Outcome<RestoreOrchestrationResult>>;
  composeGetRestoreStatus(input: ComposeGetRestoreStatusInput): Promise<Outcome<RestoreStatusView>>;
  composeReconcileRestore(input: ComposeReconcileRestoreInput): Promise<Outcome<ReconciliationOrchestrationResult>>;
  composeQuarantineWiki(input: ComposeQuarantineWikiInput): Promise<Outcome<CatalogQuarantineState>>;

  composeRebuildCatalog(input: ComposeRebuildCatalogInput): Promise<Outcome<CatalogIndexState>>;
  composeSyncCatalog(input: ComposeSyncCatalogInput): Promise<Outcome<CatalogChangeSyncResult>>;
  composeGetCatalogState(input: ComposeGetCatalogStateInput): Promise<Outcome<CatalogStateView>>;
  composeQueryPrivate(input: ComposeQueryPrivateInput): Promise<Outcome<CatalogQueryResult>>;
  composeQueryPublic(input: ComposeQueryPublicInput): Promise<Outcome<CatalogQueryResult>>;
  composeExportSnapshot(input: ComposeExportSnapshotInput): Promise<Outcome<ExportPullResult>>;

  composeReadSettings(input: ComposeReadSettingsInput): Promise<Outcome<WikiSettingsView>>;
  composeReplaceSetting(input: ComposeReplaceSettingInput): Promise<Outcome<SettingsRecord>>;
  composeRetireSetting(input: ComposeRetireSettingInput): Promise<Outcome<RetiredSetting>>;

  composeGetPublicationState(input: ComposeGetPublicationStateInput): Promise<Outcome<PublicationRecord>>;
  composeTransitionPublication(input: ComposeTransitionPublicationInput): Promise<Outcome<PublicationRecord>>;
  composeReprojectPublished(input: ComposeReprojectPublishedInput): Promise<Outcome<PublicationRecord>>;
  composeCheckPublicationGate(input: ComposeCheckPublicationGateInput): Promise<Outcome<PublicationGateDecision>>;
  composePublicFactSheet(input: ComposePublicFactSheetInput): Promise<Outcome<PublicFactSheet>>;
  composeGateCitation(input: ComposeGateCitationInput): Promise<Outcome<CitationGateDecision>>;
  composePullPublishedChanges(input: ComposePullPublishedChangesInput): Promise<Outcome<PublishedChangeBatch>>;
  composeResyncPublishedFeed(input: ComposeResyncPublishedFeedInput): Promise<Outcome<FeedBaseline>>;
  composePullNotificationBatches(input: ComposePullNotificationBatchesInput): Promise<Outcome<NotificationBatchPage>>;
  composeCheckPublicPublicationGate(input: ComposeCheckPublicPublicationGateInput): Promise<Outcome<PublicationGateDecision>>;

  composeRequestDeletion(input: ComposeRequestDeletionInput): Promise<Outcome<DeletionOrchestrationResult>>;
  composeRunDeletionSweep(input: ComposeRunDeletionSweepInput): Promise<Outcome<DeletionOrchestrationResult>>;
  composeFinalizeWikiDeletion(input: ComposeFinalizeWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>>;
  composeRecordTombstonePropagation(input: ComposeRecordTombstonePropagationInput): Promise<Outcome<DeletionSweepStatus>>;
  composeGetDeletionSweepStatus(input: ComposeGetDeletionSweepStatusInput): Promise<Outcome<DeletionSweepStatus>>;
  composeCoordinateTenantDeletion(input: ComposeCoordinateTenantDeletionInput): Promise<Outcome<TenantDeletionCoordinationResult>>;

  composeInterlinkRevalidation(input: ComposeInterlinkRevalidationInput): Promise<Outcome<RevalidateReferencesResult>>;
  composeCreateLiveLink(input: ComposeInterlinkCommand<CreateLiveLinkInput>): Promise<Outcome<ReferenceRecord>>;
  composeCreateCopy(input: ComposeInterlinkCommand<CreateCopyInput>): Promise<Outcome<ReferenceRecord>>;
  composeContinueCopy(input: ComposeInterlinkCommand<ContinueCopyInput>): Promise<Outcome<ReferenceRecord>>;
  composeResolveReference(input: ComposeInterlinkCommand<ResolveReferenceInput>): Promise<Outcome<ReferenceRecord>>;
  composeResolveCapabilityLink(input: ComposeCapabilityResolveInput): Promise<Outcome<ResolvedCapabilityLink>>;
  composePullLiveUpdate(input: ComposeInterlinkCommand<PullLiveUpdateInput>): Promise<Outcome<PullLiveUpdateResult>>;
  composeResyncLiveLink(input: ComposeInterlinkCommand<ResyncLiveLinkInput>): Promise<Outcome<ReferenceRecord>>;
  composeRevokeLiveLink(input: ComposeInterlinkCommand<RevokeLiveLinkInput>): Promise<Outcome<ReferenceRecord>>;
  composeIssueCapabilityLinkGrant(input: ComposeInterlinkCommand<IssueCapabilityLinkGrantInput>): Promise<Outcome<CapabilityLinkIssued>>;
  composeRevokeCapabilityLinkGrant(input: ComposeInterlinkCommand<RevokeCapabilityLinkGrantInput>): Promise<Outcome<CapabilityLinkBinding>>;
  composeListReferences(input: ComposeInterlinkCommand<ListReferencesInput>): Promise<Outcome<ListReferencesResult>>;
  composeListCapabilityLinkGrants(input: ComposeInterlinkCommand<ListCapabilityLinkGrantsInput>): Promise<Outcome<ListCapabilityLinkGrantsResult>>;
  composeCrossInstanceCatalogPage(input: ComposeCrossInstanceCatalogPageInput): Promise<Outcome<CrossInstanceCatalogPage>>;
  composeCrossInstanceChanges(input: ComposeCrossInstanceChangesInput): Promise<Outcome<CrossInstanceChangePage>>;
  composeCrossInstancePublicGate(input: ComposeCrossInstancePublicGateInput): Promise<Outcome<PublicationGateDecision>>;
  composeFetchTargetAuthority(input: ComposeFetchTargetAuthorityInput): Promise<Outcome<ResolvedAuthority>>;
  composeIssueCrossTenantCapabilityBinding(input: ComposeIssueCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingIssued>>;
  composeVerifyCrossTenantCapabilityBinding(input: ComposeVerifyCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingResolved>>;
  composeRevokeCrossTenantCapabilityBinding(input: ComposeRevokeCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingRecord>>;

  composeAdvertiseWiki(input: ComposeAdvertiseWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  composeWithdrawWiki(input: ComposeWithdrawWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  composeGetDiscoveryRecord(input: ComposeGetDiscoveryRecordInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;

  composeRecoverEscrowKey(input: ComposeRecoverEscrowKeyInput): Promise<Outcome<EscrowRelease>>;
  composeProvisionTenantWiki(input: ComposeProvisionTenantWikiInput): Promise<Outcome<TenantWikiRecord>>;
  composeLiftWikiEncryption(input: ComposeLiftWikiEncryptionInput): Promise<Outcome<WikiEncryptionLift>>;
  composeIssueRepositoryKeyCapability(input: ComposeIssueRepositoryKeyCapabilityInput): Promise<Outcome<ScopedRepositoryKeyCapability>>;
  composeDeploymentChecks(input: ComposeDeploymentChecksInput): Promise<Outcome<DeploymentChecksResult>>;
  composeVerifyTenantProvisioning(input: ComposeVerifyTenantProvisioningInput): Promise<Outcome<TenantProvisioningObservation>>;

  composeCreateLocalAccount(input: {
    readonly ctx: ExternalOperationContext;
    readonly command: PreAuthCommand<IdentityPort['createLocalAccount']>;
  }): Promise<Outcome<AccountRecord>>;
  composeAuthenticateLocalAccount(input: {
    readonly ctx: ExternalOperationContext;
    readonly command: PreAuthCommand<IdentityPort['authenticateLocalAccount']>;
  }): Promise<Outcome<AuthenticatedSession>>;
  composeAuthenticateOidcCallback(input: {
    readonly ctx: ExternalOperationContext;
    readonly command: PreAuthCommand<IdentityPort['authenticateOidcCallback']>;
  }): Promise<Outcome<AuthenticatedSession>>;
  composeLinkOidcSubject(input: {
    readonly ctx: ExternalOperationContext;
    readonly sessionAuth: SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['linkOidcSubject']>;
  }): Promise<Outcome<OidcLinkRecord>>;
  composeEnrollDevice(input: {
    readonly ctx: ExternalOperationContext;
    readonly sessionAuth: SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['enrollDevice']>;
  }): Promise<Outcome<DeviceEnrollment>>;
  composeRevokeDevice(input: {
    readonly ctx: ExternalOperationContext;
    readonly sessionAuth: SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['revokeDevice']>;
  }): Promise<Outcome<DeviceRecord>>;
  composeEnrollSecondFactor(input: {
    readonly ctx: ExternalOperationContext;
    readonly sessionAuth: SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['enrollSecondFactor']>;
  }): Promise<Outcome<SecondFactorRecord>>;
  composeRevokeSecondFactor(input: {
    readonly ctx: ExternalOperationContext;
    readonly sessionAuth: SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['revokeSecondFactor']>;
  }): Promise<Outcome<SecondFactorRecord>>;
  composeGetTenantRecord(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: AuthContext;
    readonly command: AuthorityCommand<IdentityPort['getTenantRecord']>;
    readonly localWikiId?: string;
  }): Promise<Outcome<TenantRecord>>;
  composeSetWikiAclRow(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: AuthContext;
    readonly command: AuthorityCommand<IdentityPort['setWikiAclRow']>;
  }): Promise<Outcome<AclRow>>;
  composeRevokeWikiAclRow(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: AuthContext;
    readonly command: AuthorityCommand<IdentityPort['revokeWikiAclRow']>;
  }): Promise<Outcome<AclRemoval>>;
  composeGetAclRow(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: AuthContext;
    readonly command: AuthorityCommand<IdentityPort['getAclRow']>;
  }): Promise<Outcome<AclLookup>>;
  composeIssueCapabilityGrant(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: AuthContext;
    readonly command: AuthorityCommand<IdentityPort['issueCapabilityGrant']>;
  }): Promise<Outcome<CapabilityGrantIssued>>;
  composeRevokeCapabilityGrant(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: AuthContext;
    readonly command: AuthorityCommand<IdentityPort['revokeCapabilityGrant']>;
  }): Promise<Outcome<CapabilityGrantRecord>>;
  composeGetKeyRecord(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: AuthContext;
    readonly command: AuthorityCommand<KeyCustodyPort['getKeyRecord']>;
  }): Promise<Outcome<KeyRecord>>;
}
