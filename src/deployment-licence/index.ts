export * from './interface.ts';
export {
  DeploymentLicenceSurfaceImpl,
  createDeploymentLicenceSurface,
  createProductionDeploymentLicenceSurface,
  type DeploymentLicenceDeps,
  type DeploymentLicenceFaultsObject,
} from './surface/deployment-licence-surface.ts';
export {
  DeploymentProfileValidator,
  isValidatedDeploymentProfile,
  type DeploymentProfileValidatorDeps,
} from './profile/deployment-profile.ts';
export { ParityManifestEvaluator } from './profile/parity-manifest.ts';
export { RestorePostureValidator } from './profile/restore-posture.ts';
export { SourceOfferValidator } from './profile/source-offer.ts';
export { EncryptionPostureProvider } from './profile/encryption-posture.ts';
export { KeyHierarchyPostureProvider } from './profile/key-hierarchy.ts';
export {
  InstanceRevisitPolicyProvider,
  ACCEPTED_INSTANCE_REVISIT_POLICY,
} from './profile/instance-revisit.ts';
export {
  InjectedLicenceEvidenceSource,
  FixtureLicenceEvidenceSource,
  FilesystemProcessLicenceEvidenceSource,
  createFixtureEvidenceSource,
  createFilesystemProcessLicenceEvidenceSource,
  assertProductionEvidenceSource,
  DEFAULT_FIXTURE_MANIFESTS,
  DEFAULT_OPEN_MODULE_GRAPH,
  DEFAULT_OPEN_PROCESS_LAUNCH,
  type EvidenceSourceKind,
  type EvidenceSourceMetadata,
  type LicenceEvidenceEnumerators,
  type FixtureEvidenceConfig,
  type FilesystemProcessEvidenceSourceOptions,
} from './evidence/licence-evidence-source.ts';
export {
  TenantPlacementResolver,
  isTenantPlacement,
} from './tenancy/tenant-placement.ts';
export {
  TenantProvisioningObserver,
  type TenantProvisioningObserverDeps,
} from './tenancy/tenant-provisioning-observer.ts';
export {
  EscrowOperations,
  type EscrowOperationsDeps,
} from './keys/escrow-operations.ts';
export { KeyCustodyGate } from './keys/key-custody-gate.ts';
export { isValidKeyRecordShape } from './keys/key-record-shape.ts';
export {
  AuthorityGate,
  validateResolvedAuthority,
} from './authority/authority-gate.ts';
export {
  LicenceLint,
  LicenceBuildGate,
  type LicenceLintDeps,
  type LicenceBuildGateResult,
} from './licence/licence-lint.ts';
export {
  ProcessSeamAuditor,
  type ProcessSeamAuditDeps,
} from './licence/process-seam-audit.ts';
export {
  DeletionCoordinator,
  buildDeletionRotationPosture,
  validatePublicationDeletionGate,
  type DeletionCoordinationDeps,
} from './lifecycle/deletion-coordination.ts';
export { DiscoveryEvidenceAuditor } from './lifecycle/discovery-evidence.ts';
export {
  DEPLOYMENT_LOG_EVENTS,
  DEPLOYMENT_LOG_LEVELS,
  DEPLOYMENT_OPERATIONS,
  isDeploymentLogEvent,
  isDeploymentLogLevel,
  isDeploymentOperation,
  validateAllowlistedDetail,
} from './logging/log-schema.ts';
export {
  LogRedactor,
  emitLog,
  emitLogRecord,
  emitRefusalLog,
  emitSuccessLog,
  validateOperationContext,
  type LogSink,
} from './logging/redaction.ts';
export {
  isSafeLogicalId,
  isSafeLogicalRef,
  isSafeRegion,
  isSafeField,
  isSafeContextId,
  safeSubject,
  safeFieldName,
  isDeploymentRefusalName,
  isIdentityRefusalName,
  DEPLOYMENT_OWNED_REFUSALS,
  IDENTITY_REFUSAL_NAMES,
  DEPLOYMENT_REFUSAL_NAMES,
} from './errors/refusal-mapping.ts';
export {
  LOG_DETAIL_BYTES_MAX,
  CORRELATION_ID_BYTES_MAX,
  JSON_REQUEST_BODY_BYTES_MAX,
  REQUEST_TIMEOUT_SECONDS,
  REQUEST_TIMEOUT_MS,
  RATE_LIMIT_REQUESTS_PER_MINUTE,
  RETENTION_WINDOW_DAYS,
  MAX_EVIDENCE_ITEMS,
  OperationDeadline,
  createOperationDeadline,
} from './bounds/limits.ts';
