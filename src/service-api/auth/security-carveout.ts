import type {
  ExternalSurface,
  Outcome,
  ServiceOperationId,
} from '../ports/service-surface-port.ts';

const NON_SECURITY_P1_OPERATIONS = new Set<string>([
  'getHealth',
  'getReadiness',
  'getParitySurface',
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
  'composeGetPublicationState',
  'composeTransitionPublication',
  'composeReprojectPublished',
  'composeCheckPublicationGate',
  'composePublicFactSheet',
  'composeGateCitation',
  'composeCheckPublicPublicationGate',
  'composePullPublishedChanges',
  'composeResyncPublishedFeed',
  'composePullNotificationBatches',
  'composeRequestDeletion',
  'composeRunDeletionSweep',
  'composeFinalizeWikiDeletion',
  'composeRecordTombstonePropagation',
  'composeGetDeletionSweepStatus',
  'composeInterlinkRevalidation',
  'composeCreateLiveLink',
  'composeCreateCopy',
  'composeContinueCopy',
  'composeResolveReference',
  'composeResolveCapabilityLink',
  'composePullLiveUpdate',
  'composeResyncLiveLink',
  'composeRevokeLiveLink',
  'composeListReferences',
  'composeCrossInstanceCatalogPage',
  'composeCrossInstanceChanges',
  'composeCrossInstancePublicGate',
  'composeAdvertiseWiki',
  'composeWithdrawWiki',
  'composeGetDiscoveryRecord',
]);

const KNOWN_SECURITY_OPERATIONS = new Set<string>([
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
  'composeRecoverEscrowKey',
  'composeIssueRepositoryKeyCapability',
  'composeLiftWikiEncryption',
  'composeProvisionTenantWiki',
  'composeCoordinateTenantDeletion',
  'composeReplaceSetting',
  'composeRetireSetting',
  'composeIssueCapabilityLinkGrant',
  'composeRevokeCapabilityLinkGrant',
  'composeListCapabilityLinkGrants',
  'composeFetchTargetAuthority',
  'composeIssueCrossTenantCapabilityBinding',
  'composeVerifyCrossTenantCapabilityBinding',
  'composeRevokeCrossTenantCapabilityBinding',
  'composeDeploymentChecks',
  'composeVerifyTenantProvisioning',
]);

export type SecurityClassification =
  | 'security_configuration'
  | 'non_security_p1'
  | 'unclassified';

export class SecurityCarveoutClassifier {
  classify(operation: ServiceOperationId | string, _surface?: ExternalSurface): SecurityClassification {
    if (NON_SECURITY_P1_OPERATIONS.has(operation)) return 'non_security_p1';
    if (KNOWN_SECURITY_OPERATIONS.has(operation)) return 'security_configuration';
    return 'unclassified';
  }

  check(operation: ServiceOperationId | string, surface: ExternalSurface): Outcome<true> {
    if (surface !== 'http' && surface !== 'mcp') {
      return { ok: false, refusal: 'validation_error', field: 'surface' };
    }
    if (surface === 'mcp' && this.classify(operation) !== 'non_security_p1') {
      return { ok: false, refusal: 'mcp_not_available', subject: 'mcp.security_configuration' };
    }
    return { ok: true, value: true };
  }

  rejectInternalSurface(surface: string): Outcome<true> {
    if (surface === 'http' || surface === 'mcp') {
      return { ok: true, value: true };
    }
    return { ok: false, refusal: 'validation_error', field: 'surface' };
  }

  isSecurityConfiguration(operation: ServiceOperationId | string): boolean {
    return !NON_SECURITY_P1_OPERATIONS.has(operation);
  }

  exposedOperations(): readonly string[] {
    return [...NON_SECURITY_P1_OPERATIONS];
  }
}
