import type {
  OperationContext,
  Principal,
  ResolvedAuthority,
  AuthMethod,
  WikiAction,
  DeviceEnrollment,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  DeploymentMode,
  ParityManifestEntry,
} from '../../deployment-licence/interface.ts';

// Canonical P1 refusals owned by service-api (strata/canonical/refusals.json).
// P3 refusal names are not emitted in P1 and no P3 route exists (EX-07).
export type ServiceRefusalName =
  | 'validation_error'
  | 'unauthenticated'
  | 'forbidden'
  | 'licence_boundary_violation'
  | 'wiki_not_found'
  | 'route_not_found'
  | 'method_not_allowed'
  | 'snapshot_not_found'
  | 'snapshot_integrity_failed'
  | 'snapshot_conflict'
  | 'not_published'
  | 'encryption_lift_required'
  | 'publication_irreversible'
  | 'capability_invalid'
  | 'capability_revoked'
  | 'key_unavailable'
  | 'escrow_factor_required'
  | 'quarantined'
  | 'resync_required'
  | 'cursor_invalid'
  | 'upstream_unavailable'
  | 'rate_limited'
  | 'payload_too_large'
  | 'settings_ownership_conflict'
  | 'mcp_not_available'
  | 'internal_error';

export const SERVICE_REFUSAL_NAMES: readonly ServiceRefusalName[] = [
  'validation_error',
  'unauthenticated',
  'forbidden',
  'licence_boundary_violation',
  'wiki_not_found',
  'route_not_found',
  'method_not_allowed',
  'snapshot_not_found',
  'snapshot_integrity_failed',
  'snapshot_conflict',
  'not_published',
  'encryption_lift_required',
  'publication_irreversible',
  'capability_invalid',
  'capability_revoked',
  'key_unavailable',
  'escrow_factor_required',
  'quarantined',
  'resync_required',
  'cursor_invalid',
  'upstream_unavailable',
  'rate_limited',
  'payload_too_large',
  'settings_ownership_conflict',
  'mcp_not_available',
  'internal_error',
];

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: ServiceRefusalName;
      readonly field?: string;
      readonly subject?: string;
    };

export type ExternalSurface = 'http' | 'mcp';
export type ServiceHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ExternalOperationContext {
  readonly requestId: string;
  readonly correlationId: string;
  readonly surface: ExternalSurface;
  // Optional transport-provided caller-class key (already bounded/hashed);
  // never logged and never a request id or credential token.
  readonly clientKey?: string;
}

export type ServiceRequestContext = ExternalOperationContext;

export interface RawHttpRequest {
  readonly bytes: Uint8Array;
  readonly declaredLength?: number;
  readonly inboundCorrelationId?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly clientKey?: string;
  readonly remoteAddress?: string;
}

export interface RawMcpInvocation {
  readonly bytes: Uint8Array;
  readonly declaredLength?: number;
  readonly inboundCorrelationId?: string;
  readonly toolName?: string;
  readonly arguments?: unknown;
  readonly clientKey?: string;
  readonly remoteAddress?: string;
}

export interface RawSizeProof {
  readonly rawBytes: number;
  readonly maxBytes: number;
  readonly bounded: true;
  readonly parsed: true;
}

export type AuthCredential =
  | { readonly kind: 'device_token'; readonly token: string }
  | { readonly kind: 'session'; readonly sessionRef: string }
  | { readonly kind: 'capability_token'; readonly token: string; readonly wikiId: string };

export interface PaginationInput {
  readonly limit?: number;
  readonly cursor?: string;
}

export type ServiceOperationId =
  | 'composeBackupSnapshot'
  | 'composeListSnapshots'
  | 'composeVerifySnapshot'
  | 'composePruneSnapshots'
  | 'composeRestoreStore'
  | 'composeGetRestoreStatus'
  | 'composeReconcileRestore'
  | 'composeQuarantineWiki'
  | 'composeRebuildCatalog'
  | 'composeSyncCatalog'
  | 'composeGetCatalogState'
  | 'composeQueryPrivate'
  | 'composeQueryPublic'
  | 'composeExportSnapshot'
  | 'composeReadSettings'
  | 'composeReplaceSetting'
  | 'composeRetireSetting'
  | 'composeGetPublicationState'
  | 'composeTransitionPublication'
  | 'composeReprojectPublished'
  | 'composeCheckPublicationGate'
  | 'composePublicFactSheet'
  | 'composeGateCitation'
  | 'composePullPublishedChanges'
  | 'composeResyncPublishedFeed'
  | 'composePullNotificationBatches'
  | 'composeCheckPublicPublicationGate'
  | 'composeRequestDeletion'
  | 'composeRunDeletionSweep'
  | 'composeFinalizeWikiDeletion'
  | 'composeRecordTombstonePropagation'
  | 'composeGetDeletionSweepStatus'
  | 'composeCoordinateTenantDeletion'
  | 'composeInterlinkRevalidation'
  | 'composeCreateLiveLink'
  | 'composeCreateCopy'
  | 'composeContinueCopy'
  | 'composeResolveReference'
  | 'composeResolveCapabilityLink'
  | 'composePullLiveUpdate'
  | 'composeResyncLiveLink'
  | 'composeRevokeLiveLink'
  | 'composeIssueCapabilityLinkGrant'
  | 'composeRevokeCapabilityLinkGrant'
  | 'composeListReferences'
  | 'composeListCapabilityLinkGrants'
  | 'composeCrossInstanceCatalogPage'
  | 'composeCrossInstanceChanges'
  | 'composeCrossInstancePublicGate'
  | 'composeFetchTargetAuthority'
  | 'composeAdvertiseWiki'
  | 'composeWithdrawWiki'
  | 'composeGetDiscoveryRecord'
  | 'composeRecoverEscrowKey'
  | 'composeProvisionTenantWiki'
  | 'composeLiftWikiEncryption'
  | 'composeIssueRepositoryKeyCapability'
  | 'composeIssueCrossTenantCapabilityBinding'
  | 'composeVerifyCrossTenantCapabilityBinding'
  | 'composeRevokeCrossTenantCapabilityBinding'
  | 'composeDeploymentChecks'
  | 'composeVerifyTenantProvisioning'
  | 'composeCreateLocalAccount'
  | 'composeAuthenticateLocalAccount'
  | 'composeAuthenticateOidcCallback'
  | 'composeLinkOidcSubject'
  | 'composeEnrollDevice'
  | 'composeRevokeDevice'
  | 'composeEnrollSecondFactor'
  | 'composeRevokeSecondFactor'
  | 'composeGetTenantRecord'
  | 'composeSetWikiAclRow'
  | 'composeRevokeWikiAclRow'
  | 'composeGetAclRow'
  | 'composeIssueCapabilityGrant'
  | 'composeRevokeCapabilityGrant'
  | 'composeGetKeyRecord';

export const SERVICE_OPERATION_IDS: readonly ServiceOperationId[] = [
  'composeBackupSnapshot',
  'composeListSnapshots',
  'composeVerifySnapshot',
  'composePruneSnapshots',
  'composeRestoreStore',
  'composeGetRestoreStatus',
  'composeReconcileRestore',
  'composeQuarantineWiki',
  'composeRebuildCatalog',
  'composeSyncCatalog',
  'composeGetCatalogState',
  'composeQueryPrivate',
  'composeQueryPublic',
  'composeExportSnapshot',
  'composeReadSettings',
  'composeReplaceSetting',
  'composeRetireSetting',
  'composeGetPublicationState',
  'composeTransitionPublication',
  'composeReprojectPublished',
  'composeCheckPublicationGate',
  'composePublicFactSheet',
  'composeGateCitation',
  'composePullPublishedChanges',
  'composeResyncPublishedFeed',
  'composePullNotificationBatches',
  'composeCheckPublicPublicationGate',
  'composeRequestDeletion',
  'composeRunDeletionSweep',
  'composeFinalizeWikiDeletion',
  'composeRecordTombstonePropagation',
  'composeGetDeletionSweepStatus',
  'composeCoordinateTenantDeletion',
  'composeInterlinkRevalidation',
  'composeCreateLiveLink',
  'composeCreateCopy',
  'composeContinueCopy',
  'composeResolveReference',
  'composeResolveCapabilityLink',
  'composePullLiveUpdate',
  'composeResyncLiveLink',
  'composeRevokeLiveLink',
  'composeIssueCapabilityLinkGrant',
  'composeRevokeCapabilityLinkGrant',
  'composeListReferences',
  'composeListCapabilityLinkGrants',
  'composeCrossInstanceCatalogPage',
  'composeCrossInstanceChanges',
  'composeCrossInstancePublicGate',
  'composeFetchTargetAuthority',
  'composeAdvertiseWiki',
  'composeWithdrawWiki',
  'composeGetDiscoveryRecord',
  'composeRecoverEscrowKey',
  'composeProvisionTenantWiki',
  'composeLiftWikiEncryption',
  'composeIssueRepositoryKeyCapability',
  'composeIssueCrossTenantCapabilityBinding',
  'composeVerifyCrossTenantCapabilityBinding',
  'composeRevokeCrossTenantCapabilityBinding',
  'composeDeploymentChecks',
  'composeVerifyTenantProvisioning',
  'composeCreateLocalAccount',
  'composeAuthenticateLocalAccount',
  'composeAuthenticateOidcCallback',
  'composeLinkOidcSubject',
  'composeEnrollDevice',
  'composeRevokeDevice',
  'composeEnrollSecondFactor',
  'composeRevokeSecondFactor',
  'composeGetTenantRecord',
  'composeSetWikiAclRow',
  'composeRevokeWikiAclRow',
  'composeGetAclRow',
  'composeIssueCapabilityGrant',
  'composeRevokeCapabilityGrant',
  'composeGetKeyRecord',
];

export const ROUTE_OPERATION_IDS: readonly RouteOperationId[] = [
  'composeBackupSnapshot',
  'composeListSnapshots',
  'composeVerifySnapshot',
  'composePruneSnapshots',
  'composeRestoreStore',
  'composeGetRestoreStatus',
  'composeReconcileRestore',
  'composeQuarantineWiki',
  'composeRebuildCatalog',
  'composeSyncCatalog',
  'composeGetCatalogState',
  'composeQueryPrivate',
  'composeQueryPublic',
  'composeExportSnapshot',
  'composeReadSettings',
  'composeReplaceSetting',
  'composeRetireSetting',
  'composeGetPublicationState',
  'composeTransitionPublication',
  'composeReprojectPublished',
  'composeCheckPublicationGate',
  'composePublicFactSheet',
  'composeGateCitation',
  'composePullPublishedChanges',
  'composeResyncPublishedFeed',
  'composePullNotificationBatches',
  'composeCheckPublicPublicationGate',
  'composeRequestDeletion',
  'composeRunDeletionSweep',
  'composeFinalizeWikiDeletion',
  'composeRecordTombstonePropagation',
  'composeGetDeletionSweepStatus',
  'composeCoordinateTenantDeletion',
  'composeInterlinkRevalidation',
  'composeCreateLiveLink',
  'composeCreateCopy',
  'composeContinueCopy',
  'composeResolveReference',
  'composeResolveCapabilityLink',
  'composePullLiveUpdate',
  'composeResyncLiveLink',
  'composeRevokeLiveLink',
  'composeIssueCapabilityLinkGrant',
  'composeRevokeCapabilityLinkGrant',
  'composeListReferences',
  'composeListCapabilityLinkGrants',
  'composeCrossInstanceCatalogPage',
  'composeCrossInstanceChanges',
  'composeCrossInstancePublicGate',
  'composeFetchTargetAuthority',
  'composeAdvertiseWiki',
  'composeWithdrawWiki',
  'composeGetDiscoveryRecord',
  'composeRecoverEscrowKey',
  'composeProvisionTenantWiki',
  'composeLiftWikiEncryption',
  'composeIssueRepositoryKeyCapability',
  'composeIssueCrossTenantCapabilityBinding',
  'composeVerifyCrossTenantCapabilityBinding',
  'composeRevokeCrossTenantCapabilityBinding',
  'composeDeploymentChecks',
  'composeVerifyTenantProvisioning',
  'composeCreateLocalAccount',
  'composeAuthenticateLocalAccount',
  'composeAuthenticateOidcCallback',
  'composeLinkOidcSubject',
  'composeEnrollDevice',
  'composeRevokeDevice',
  'composeEnrollSecondFactor',
  'composeRevokeSecondFactor',
  'composeGetTenantRecord',
  'composeSetWikiAclRow',
  'composeRevokeWikiAclRow',
  'composeGetAclRow',
  'composeIssueCapabilityGrant',
  'composeRevokeCapabilityGrant',
  'composeGetKeyRecord',
  'getHealth',
  'getReadiness',
  'getParitySurface',
];

export const TRANSPORT_LOG_OPERATIONS: readonly TransportLogOperation[] = [
  'transport.preparse',
  'route.resolve',
  'startup.compose',
];

export type TransportLogOperation = 'transport.preparse' | 'route.resolve' | 'startup.compose';

export type SurfaceOperationId = 'getHealth' | 'getReadiness' | 'getParitySurface';
export type RouteOperationId = ServiceOperationId | SurfaceOperationId;

export interface ParsedServiceRequest {
  readonly ctx: ExternalOperationContext;
  readonly operation: ServiceOperationId;
  readonly method: ServiceHttpMethod;
  readonly credential?: AuthCredential;
  readonly targetWikiId?: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly body?: unknown;
  readonly pagination?: PaginationInput;
  readonly receivedAt: string;
  // Additive transport/pipeline evidence (not accepted from external payloads).
  readonly validationErrors?: readonly string[];
}

export type ServiceRequest = ParsedServiceRequest;

export interface SuccessEnvelope<T = unknown> {
  readonly ok: true;
  readonly value: T;
  readonly correlationId: string;
  readonly requestId: string;
}

export interface RefusalEnvelope {
  readonly ok: false;
  readonly refusal: ServiceRefusalName;
  readonly httpStatus: number;
  readonly field?: string;
  readonly subject?: string;
  readonly correlationId: string;
  readonly requestId: string;
}

export type ServiceEnvelope<T = unknown> = SuccessEnvelope<T> | RefusalEnvelope;

export interface HandleServiceRequestInput {
  readonly request: ParsedServiceRequest;
  readonly rawProof: RawSizeProof;
}

export interface AuthContext {
  readonly principal: Principal;
  readonly authority: ResolvedAuthority;
  readonly authMethod: AuthMethod;
  readonly sessionRef?: string;
  readonly capabilityGrantId?: string;
}

export interface SessionAuthContext {
  readonly ctx: ExternalOperationContext;
  readonly principal: Principal;
  readonly authMethod: AuthMethod;
  readonly sessionRef: string;
  readonly expiresAt?: string;
}

export interface AuthenticateRequestInput {
  readonly ctx: ExternalOperationContext;
  readonly credential: AuthCredential;
  readonly targetWikiId?: string;
}

export interface AuthorizeOperationInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly action: WikiAction;
  readonly resource?: string;
}

export interface GetHealthInput {
  readonly ctx: ExternalOperationContext;
}

export interface ServiceHealth {
  readonly status: 'ok' | 'degraded';
  readonly checkedAt: string;
  readonly deploymentMode: DeploymentMode;
  readonly parityClass: 'P1-PARITY';
  readonly dependencies: Readonly<Record<ServiceDependencyName, DependencyHealth>>;
}

export type ServiceDependencyName =
  | 'identity-tenancy'
  | 'gnosis-sync'
  | 'backup'
  | 'catalog'
  | 'publication'
  | 'interlink'
  | 'deployment-licence';

export interface DependencyHealth {
  readonly state: 'ready' | 'degraded' | 'unavailable' | 'configured';
  readonly lastRefusal?: ServiceRefusalName;
}

export interface GetReadinessInput {
  readonly ctx: ExternalOperationContext;
}

export interface ServiceReadiness {
  readonly ready: boolean;
  readonly checkedAt: string;
  readonly profileValid: boolean;
  readonly processSeam: 'separate_unmodified_process' | 'invalid';
  readonly dependencies: Readonly<Record<ServiceDependencyName, DependencyHealth>>;
}

export interface GetParitySurfaceInput {
  readonly ctx: ExternalOperationContext;
}

export type McpToolName =
  | 'health.get'
  | 'readiness.get'
  | 'parity.get'
  | 'backup.snapshot.write'
  | 'backup.snapshot.list'
  | 'backup.snapshot.verify'
  | 'backup.snapshot.prune'
  | 'restore.store'
  | 'restore.status'
  | 'restore.reconcile'
  | 'restore.quarantine'
  | 'catalog.rebuild'
  | 'catalog.sync'
  | 'catalog.state'
  | 'catalog.query.private'
  | 'catalog.query.public'
  | 'export.snapshot'
  | 'settings.read'
  | 'publication.state'
  | 'publication.transition'
  | 'publication.reproject'
  | 'publication.gate'
  | 'publication.public.factSheet'
  | 'publication.public.citationGate'
  | 'publication.public.gate'
  | 'publication.changes.pull'
  | 'publication.changes.resync'
  | 'publication.notifications.pull'
  | 'deletion.request'
  | 'deletion.sweep.run'
  | 'deletion.status'
  | 'deletion.finalize'
  | 'deletion.tombstonePropagation.record'
  | 'interlink.revalidate'
  | 'interlink.liveLink.create'
  | 'interlink.copy.create'
  | 'interlink.copy.continue'
  | 'interlink.reference.resolve'
  | 'interlink.capabilityLink.resolve'
  | 'interlink.liveUpdate.pull'
  | 'interlink.liveLink.resync'
  | 'interlink.liveLink.revoke'
  | 'interlink.reference.list'
  | 'crossInstance.published.catalogPage'
  | 'crossInstance.published.changes'
  | 'crossInstance.published.gate'
  | 'discovery.advertise'
  | 'discovery.withdraw'
  | 'discovery.get';

export type McpForm = 'not_available_security_carve_out' | 'exposed';
export type ExternalBindingKind = 'http_json' | 'internal_build_operator';

export interface D4ParityEntry {
  readonly operationClass: string;
  readonly availability: 'managed_and_self_instantiated';
  readonly parityClass: 'P1-PARITY' | 'P1-EXTERNAL';
  readonly externalBinding: ExternalBindingKind;
  readonly httpMethod?: ServiceHttpMethod;
  readonly httpRoute?: string;
  readonly mcpForm: McpForm;
  readonly mcpTool?: McpToolName;
  readonly refusal?: 'mcp_not_available';
}

export interface ParitySurfaceReport {
  readonly deploymentMode: DeploymentMode;
  readonly licence: 'AGPL-3.0-only';
  readonly featureParity: readonly ParityManifestEntry[];
  readonly d4: readonly D4ParityEntry[];
  readonly securityCarveOutRule: 'security_configuration_has_no_mcp_form';
  readonly securityCarveOutRefusal: 'mcp_not_available';
  readonly externalSurfaceStatus: 'enumerated_final';
}

export interface ServiceSurfacePort {
  handleRequest(input: HandleServiceRequestInput): Promise<ServiceEnvelope>;
  getHealth(input: GetHealthInput): Promise<ServiceEnvelope<ServiceHealth>>;
  getReadiness(input: GetReadinessInput): Promise<ServiceEnvelope<ServiceReadiness>>;
  getParitySurface(input: GetParitySurfaceInput): Promise<ServiceEnvelope<ParitySurfaceReport>>;
}

export interface ServiceLogRecord {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly subsystem: 'service-api';
  readonly event: string;
  readonly operation: ServiceOperationId | RouteOperationId | TransportLogOperation;
  readonly refusal?: ServiceRefusalName;
  readonly correlationId: string;
  readonly requestId: string;
  readonly field?: string;
  readonly subject?: string;
  readonly detail?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface RequestIds {
  readonly requestId: string;
  readonly correlationId: string;
}

export interface Clock {
  now(): string;
}

export interface IdGenerator {
  requestId(): string;
  correlationId(): string;
  rateLimitKey(credentialKeyMaterial: string): string;
}

export interface StructuredLogSink {
  emit(record: ServiceLogRecord): void;
}

export interface RateLimitPolicy {
  readonly requestsPerMinute: number;
  readonly enabled?: boolean;
}

export type OneTimeReturnField =
  | 'deviceToken'
  | 'token'
  | 'sessionRef'
  | 'wrappedKey'
  | 'databaseId';

export type { OperationContext, Principal, ResolvedAuthority, AuthMethod, WikiAction, DeviceEnrollment };
