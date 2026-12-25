import type {
  AuthContext,
  D4ParityEntry,
  ExternalOperationContext,
  ExternalSurface,
  McpToolName,
  Outcome,
  ParsedServiceRequest,
  RouteOperationId,
  ServiceHttpMethod,
  ServiceOperationId,
  SessionAuthContext,
  SurfaceOperationId,
} from '../ports/service-surface-port.ts';
import type { ServiceComposition } from '../ports/composition-operations.ts';
import type { ValidatedDeploymentProfile } from '../../deployment-licence/interface.ts';
import type { WikiAction } from '../../identity-tenancy/ports/identity-port.ts';
import { executeCompositionRequest } from './operation-dispatch.ts';

export interface CompositionHandler {
  run(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth?: AuthContext;
    readonly sessionAuth?: SessionAuthContext;
    readonly request: ParsedServiceRequest;
  }): Promise<Outcome<unknown>>;
}

export interface RouteBinding {
  readonly operation: RouteOperationId;
  readonly surface: ExternalSurface;
  readonly httpMethod?: ServiceHttpMethod;
  readonly httpRoute?: string;
  readonly mcpTool?: McpToolName;
  readonly toolInputType?: string;
  readonly handler: CompositionHandler;
  readonly requiredAction?: WikiAction;
  readonly ownerOnlyRead?: boolean;
  readonly ownerRoleRequired?: boolean;
  readonly preAuth: boolean;
  readonly optionalAuth?: boolean;
  readonly sessionOnly?: boolean;
  readonly operatorSessionRequired?: boolean;
  readonly internalOnly?: boolean;
  readonly securityConfiguration: boolean;
  readonly requiresPublicLevel?: boolean;
  readonly targetIsRemote?: boolean;
  readonly pathParamNames?: readonly string[];
  readonly pathParams?: Readonly<Record<string, string>>;
}

interface RouteDefinition {
  readonly operation: RouteOperationId;
  readonly httpMethod?: ServiceHttpMethod;
  readonly httpRoute?: string;
  readonly mcpTool?: McpToolName;
  readonly toolInputType?: string;
  readonly requiredAction?: WikiAction;
  readonly ownerOnlyRead?: boolean;
  readonly ownerRoleRequired?: boolean;
  readonly preAuth?: boolean;
  readonly optionalAuth?: boolean;
  readonly sessionOnly?: boolean;
  readonly operatorSessionRequired?: boolean;
  readonly internalOnly?: boolean;
  readonly securityConfiguration: boolean;
  readonly requiresPublicLevel?: boolean;
  readonly targetIsRemote?: boolean;
}

export interface RouteRegistryDeps {
  readonly composition?: ServiceComposition;
  readonly profile?: ValidatedDeploymentProfile;
  readonly surfaceHandlers?: Partial<
    Record<
      SurfaceOperationId,
      (ctx: ExternalOperationContext) => Promise<Outcome<unknown>> | Outcome<unknown>
    >
  >;
}

function route(
  operation: RouteOperationId,
  httpMethod: ServiceHttpMethod | undefined,
  httpRoute: string | undefined,
  mcpTool: McpToolName | undefined,
  toolInputType: string | undefined,
  options: Omit<RouteDefinition, 'operation' | 'httpMethod' | 'httpRoute' | 'mcpTool' | 'toolInputType'>,
): RouteDefinition {
  return {
    operation,
    ...(httpMethod !== undefined ? { httpMethod } : {}),
    ...(httpRoute !== undefined ? { httpRoute } : {}),
    ...(mcpTool !== undefined ? { mcpTool } : {}),
    ...(toolInputType !== undefined ? { toolInputType } : {}),
    ...options,
  };
}

const SECURITY = true;
const EXPOSED = false;

const ROUTE_DEFINITIONS: readonly RouteDefinition[] = [
  route('getHealth', 'GET', '/v1/health', 'health.get', '{}', {
    securityConfiguration: EXPOSED,
    preAuth: true,
  }),
  route('getReadiness', 'GET', '/v1/readiness', 'readiness.get', '{}', {
    securityConfiguration: EXPOSED,
    preAuth: true,
  }),
  route('getParitySurface', 'GET', '/v1/parity', 'parity.get', '{}', {
    securityConfiguration: EXPOSED,
    preAuth: true,
  }),

  route('composeCreateLocalAccount', 'POST', '/v1/auth/local-accounts', undefined, undefined, {
    securityConfiguration: SECURITY,
    preAuth: true,
  }),
  route('composeAuthenticateLocalAccount', 'POST', '/v1/auth/local-login', undefined, undefined, {
    securityConfiguration: SECURITY,
    preAuth: true,
  }),
  route('composeAuthenticateOidcCallback', 'POST', '/v1/auth/oidc/callback', undefined, undefined, {
    securityConfiguration: SECURITY,
    preAuth: true,
  }),
  route('composeLinkOidcSubject', 'POST', '/v1/auth/oidc/link', undefined, undefined, {
    securityConfiguration: SECURITY,
    sessionOnly: true,
  }),
  route('composeEnrollDevice', 'POST', '/v1/devices/enroll', undefined, undefined, {
    securityConfiguration: SECURITY,
    sessionOnly: true,
  }),
  route('composeRevokeDevice', 'POST', '/v1/devices/{deviceId}/revoke', undefined, undefined, {
    securityConfiguration: SECURITY,
    sessionOnly: true,
  }),
  route('composeEnrollSecondFactor', 'POST', '/v1/second-factors/enroll', undefined, undefined, {
    securityConfiguration: SECURITY,
    sessionOnly: true,
  }),
  route('composeRevokeSecondFactor', 'POST', '/v1/second-factors/{secondFactorId}/revoke', undefined, undefined, {
    securityConfiguration: SECURITY,
    sessionOnly: true,
  }),
  route('composeGetTenantRecord', 'GET', '/v1/tenants/{tenantId}', undefined, undefined, {
    securityConfiguration: SECURITY,
    requiredAction: 'wiki.manage_acl',
    ownerOnlyRead: true,
    ownerRoleRequired: true,
  }),
  route('composeSetWikiAclRow', 'PUT', '/v1/wikis/{wikiId}/acl/{accountId}', undefined, undefined, {
    securityConfiguration: SECURITY,
    requiredAction: 'wiki.manage_acl',
    ownerRoleRequired: true,
  }),
  route('composeRevokeWikiAclRow', 'DELETE', '/v1/wikis/{wikiId}/acl/{accountId}', undefined, undefined, {
    securityConfiguration: SECURITY,
    requiredAction: 'wiki.manage_acl',
    ownerRoleRequired: true,
  }),
  route('composeGetAclRow', 'GET', '/v1/wikis/{wikiId}/acl/{accountId}', undefined, undefined, {
    securityConfiguration: SECURITY,
    requiredAction: 'wiki.manage_acl',
    ownerOnlyRead: true,
    ownerRoleRequired: true,
  }),
  route('composeIssueCapabilityGrant', 'POST', '/v1/wikis/{wikiId}/capability-grants', undefined, undefined, {
    securityConfiguration: SECURITY,
    requiredAction: 'wiki.manage_capabilities',
    ownerRoleRequired: true,
  }),
  route(
    'composeRevokeCapabilityGrant',
    'DELETE',
    '/v1/wikis/{wikiId}/capability-grants/{grantId}',
    undefined,
    undefined,
    {
      securityConfiguration: SECURITY,
      requiredAction: 'wiki.manage_capabilities',
      ownerRoleRequired: true,
    },
  ),
  route('composeGetKeyRecord', 'GET', '/v1/wikis/{wikiId}/key', undefined, undefined, {
    securityConfiguration: SECURITY,
    requiredAction: 'wiki.manage_acl',
    ownerOnlyRead: true,
    ownerRoleRequired: true,
  }),
  route('composeRecoverEscrowKey', 'POST', '/v1/wikis/{wikiId}/escrow/recover', undefined, undefined, {
    securityConfiguration: SECURITY,
    requiredAction: 'key.recover',
    ownerRoleRequired: true,
  }),
  route(
    'composeIssueRepositoryKeyCapability',
    'POST',
    '/v1/wikis/{wikiId}/repository-key-capabilities',
    undefined,
    undefined,
    {
      securityConfiguration: SECURITY,
      requiredAction: 'key.repository',
      ownerRoleRequired: true,
    },
  ),
  route('composeLiftWikiEncryption', 'POST', '/v1/wikis/{wikiId}/lift-encryption', undefined, undefined, {
    securityConfiguration: SECURITY,
    requiredAction: 'wiki.lift_encryption',
    ownerRoleRequired: true,
  }),
  route(
    'composeIssueCrossTenantCapabilityBinding',
    'POST',
    '/v1/wikis/{sourceWikiId}/cross-tenant-bindings',
    undefined,
    undefined,
    {
      securityConfiguration: SECURITY,
      requiredAction: 'wiki.manage_capabilities',
      ownerRoleRequired: true,
    },
  ),
  route(
    'composeVerifyCrossTenantCapabilityBinding',
    'POST',
    '/v1/cross-tenant-bindings/verify',
    undefined,
    undefined,
    { securityConfiguration: SECURITY, preAuth: true },
  ),
  route(
    'composeRevokeCrossTenantCapabilityBinding',
    'DELETE',
    '/v1/wikis/{sourceWikiId}/cross-tenant-bindings/{bindingId}',
    undefined,
    undefined,
    {
      securityConfiguration: SECURITY,
      requiredAction: 'wiki.manage_capabilities',
      ownerRoleRequired: true,
    },
  ),
  route('composeProvisionTenantWiki', 'POST', '/v1/tenants/provision', undefined, undefined, {
    securityConfiguration: SECURITY,
    sessionOnly: true,
  }),
  route('composeCoordinateTenantDeletion', 'POST', '/v1/wikis/{wikiId}/tenant-deletion', undefined, undefined, {
    securityConfiguration: SECURITY,
    requiredAction: 'wiki.delete',
    ownerRoleRequired: true,
  }),

  route('composeBackupSnapshot', 'POST', '/v1/wikis/{wikiId}/snapshots', 'backup.snapshot.write', 'ToolInput<ComposeBackupSnapshotInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'key.repository',
    ownerRoleRequired: true,
  }),
  route('composeListSnapshots', 'GET', '/v1/wikis/{wikiId}/snapshots', 'backup.snapshot.list', 'ToolInput<ComposeListSnapshotsInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.read',
  }),
  route(
    'composeVerifySnapshot',
    'POST',
    '/v1/wikis/{wikiId}/snapshots/{snapshotId}/verify',
    'backup.snapshot.verify',
    'ToolInput<ComposeVerifySnapshotInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'key.repository', ownerRoleRequired: true },
  ),
  route('composePruneSnapshots', 'DELETE', '/v1/wikis/{wikiId}/snapshots', 'backup.snapshot.prune', 'ToolInput<ComposePruneSnapshotsInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'key.repository',
    ownerRoleRequired: true,
  }),
  route('composeRestoreStore', 'POST', '/v1/wikis/{wikiId}/restores', 'restore.store', 'ToolInput<ComposeRestoreStoreInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'key.repository',
    ownerRoleRequired: true,
    operatorSessionRequired: true,
  }),
  route(
    'composeGetRestoreStatus',
    'GET',
    '/v1/wikis/{wikiId}/restores/{restoreId}',
    'restore.status',
    'ToolInput<ComposeGetRestoreStatusInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.read' },
  ),
  route(
    'composeReconcileRestore',
    'POST',
    '/v1/wikis/{wikiId}/restores/{restoreId}/reconcile',
    'restore.reconcile',
    'ToolInput<ComposeReconcileRestoreInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.write', ownerRoleRequired: true },
  ),
  route('composeQuarantineWiki', 'POST', '/v1/wikis/{wikiId}/quarantine', 'restore.quarantine', 'ToolInput<ComposeQuarantineWikiInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.write',
  }),

  route('composeRebuildCatalog', 'POST', '/v1/wikis/{wikiId}/catalog/rebuild', 'catalog.rebuild', 'ToolInput<ComposeRebuildCatalogInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.write',
  }),
  route('composeSyncCatalog', 'POST', '/v1/wikis/{wikiId}/catalog/sync', 'catalog.sync', 'ToolInput<ComposeSyncCatalogInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.write',
  }),
  route('composeGetCatalogState', 'GET', '/v1/wikis/{wikiId}/catalog/state', 'catalog.state', 'ToolInput<ComposeGetCatalogStateInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.read',
  }),
  route(
    'composeQueryPrivate',
    'POST',
    '/v1/wikis/{wikiId}/catalog/query/private',
    'catalog.query.private',
    'ToolInput<ComposeQueryPrivateInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.read' },
  ),
  route(
    'composeQueryPublic',
    'POST',
    '/v1/wikis/{wikiId}/catalog/query/public',
    'catalog.query.public',
    'ToolInput<ComposeQueryPublicInput>',
    { securityConfiguration: EXPOSED, preAuth: true, optionalAuth: true },
  ),
  route('composeExportSnapshot', 'POST', '/v1/wikis/{wikiId}/export-snapshot', 'export.snapshot', 'ToolInput<ComposeExportSnapshotInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.read',
  }),
  route('composeReadSettings', 'GET', '/v1/wikis/{wikiId}/settings', 'settings.read', 'ToolInput<ComposeReadSettingsInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.read',
  }),
  route(
    'composeReplaceSetting',
    'PUT',
    '/v1/wikis/{wikiId}/settings/{settingKey}',
    undefined,
    undefined,
    { securityConfiguration: SECURITY, requiredAction: 'wiki.write' },
  ),
  route(
    'composeRetireSetting',
    'DELETE',
    '/v1/wikis/{wikiId}/settings/{settingKey}',
    undefined,
    undefined,
    { securityConfiguration: SECURITY, requiredAction: 'wiki.write' },
  ),

  route('composeGetPublicationState', 'GET', '/v1/wikis/{wikiId}/publication', 'publication.state', 'ToolInput<ComposeGetPublicationStateInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.read',
  }),
  route(
    'composeTransitionPublication',
    'POST',
    '/v1/wikis/{wikiId}/publication/transition',
    'publication.transition',
    'ToolInput<ComposeTransitionPublicationInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.publish' },
  ),
  route(
    'composeReprojectPublished',
    'POST',
    '/v1/wikis/{wikiId}/publication/reproject',
    'publication.reproject',
    'ToolInput<ComposeReprojectPublishedInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.publish', requiresPublicLevel: true },
  ),
  route(
    'composeCheckPublicationGate',
    'POST',
    '/v1/wikis/{wikiId}/publication/gate',
    'publication.gate',
    'ToolInput<ComposeCheckPublicationGateInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.read' },
  ),
  route(
    'composePublicFactSheet',
    'POST',
    '/v1/public/wikis/{wikiId}/fact-sheet',
    'publication.public.factSheet',
    'ToolInput<ComposePublicFactSheetInput>',
    { securityConfiguration: EXPOSED, preAuth: true },
  ),
  route(
    'composeGateCitation',
    'POST',
    '/v1/public/wikis/{wikiId}/citation-gate',
    'publication.public.citationGate',
    'ToolInput<ComposeGateCitationInput>',
    { securityConfiguration: EXPOSED, preAuth: true },
  ),
  route(
    'composeCheckPublicPublicationGate',
    'POST',
    '/v1/public/wikis/{wikiId}/publication-gate',
    'publication.public.gate',
    'ToolInput<ComposeCheckPublicPublicationGateInput>',
    { securityConfiguration: EXPOSED, preAuth: true },
  ),
  route(
    'composePullPublishedChanges',
    'GET',
    '/v1/wikis/{wikiId}/publication/changes',
    'publication.changes.pull',
    'ToolInput<ComposePullPublishedChangesInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.read' },
  ),
  route(
    'composeResyncPublishedFeed',
    'POST',
    '/v1/wikis/{wikiId}/publication/changes/resync',
    'publication.changes.resync',
    'ToolInput<ComposeResyncPublishedFeedInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.read' },
  ),
  route(
    'composePullNotificationBatches',
    'GET',
    '/v1/wikis/{wikiId}/publication/notifications',
    'publication.notifications.pull',
    'ToolInput<ComposePullNotificationBatchesInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.read' },
  ),

  route('composeRequestDeletion', 'POST', '/v1/wikis/{wikiId}/deletion', 'deletion.request', 'ToolInput<ComposeRequestDeletionInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.delete',
  }),
  route('composeRunDeletionSweep', 'POST', '/v1/wikis/{wikiId}/deletion/sweep', 'deletion.sweep.run', 'ToolInput<ComposeRunDeletionSweepInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.delete',
  }),
  route('composeFinalizeWikiDeletion', 'POST', '/v1/wikis/{wikiId}/deletion/finalize', 'deletion.finalize', 'ToolInput<ComposeFinalizeWikiDeletionInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.delete',
  }),
  route(
    'composeRecordTombstonePropagation',
    'POST',
    '/v1/wikis/{wikiId}/deletion/tombstone-propagation',
    'deletion.tombstonePropagation.record',
    'ToolInput<ComposeRecordTombstonePropagationInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.delete' },
  ),
  route('composeGetDeletionSweepStatus', 'GET', '/v1/wikis/{wikiId}/deletion/status', 'deletion.status', 'ToolInput<ComposeGetDeletionSweepStatusInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.read',
  }),

  route(
    'composeInterlinkRevalidation',
    'POST',
    '/v1/wikis/{wikiId}/interlink/revalidate',
    'interlink.revalidate',
    'ToolInput<ComposeInterlinkRevalidationInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.write', requiresPublicLevel: true },
  ),
  route(
    'composeCreateLiveLink',
    'POST',
    '/v1/wikis/{wikiId}/interlink/live-links',
    'interlink.liveLink.create',
    'ToolInput<ComposeInterlinkCommand<CreateLiveLinkInput>>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.write', requiresPublicLevel: true },
  ),
  route(
    'composeCreateCopy',
    'POST',
    '/v1/wikis/{wikiId}/interlink/copies',
    'interlink.copy.create',
    'ToolInput<ComposeInterlinkCommand<CreateCopyInput>>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.write', requiresPublicLevel: true },
  ),
  route(
    'composeContinueCopy',
    'POST',
    '/v1/wikis/{wikiId}/interlink/copies/{referenceId}/continue',
    'interlink.copy.continue',
    'ToolInput<ComposeInterlinkCommand<ContinueCopyInput>>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.write', requiresPublicLevel: true },
  ),
  route(
    'composeResolveReference',
    'POST',
    '/v1/wikis/{wikiId}/interlink/references/{referenceId}/resolve',
    'interlink.reference.resolve',
    'ToolInput<ComposeInterlinkCommand<ResolveReferenceInput>>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.write', requiresPublicLevel: true },
  ),
  route(
    'composeResolveCapabilityLink',
    'POST',
    '/v1/interlink/capability-links/resolve',
    'interlink.capabilityLink.resolve',
    'ToolInput<ComposeCapabilityResolveInput>',
    { securityConfiguration: EXPOSED, preAuth: true },
  ),
  route(
    'composePullLiveUpdate',
    'POST',
    '/v1/wikis/{wikiId}/interlink/references/{referenceId}/pull',
    'interlink.liveUpdate.pull',
    'ToolInput<ComposeInterlinkCommand<PullLiveUpdateInput>>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.write', requiresPublicLevel: true },
  ),
  route(
    'composeResyncLiveLink',
    'POST',
    '/v1/wikis/{wikiId}/interlink/references/{referenceId}/resync',
    'interlink.liveLink.resync',
    'ToolInput<ComposeInterlinkCommand<ResyncLiveLinkInput>>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.write', requiresPublicLevel: true },
  ),
  route(
    'composeRevokeLiveLink',
    'POST',
    '/v1/wikis/{wikiId}/interlink/references/{referenceId}/revoke',
    'interlink.liveLink.revoke',
    'ToolInput<ComposeInterlinkCommand<RevokeLiveLinkInput>>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.write' },
  ),
  route(
    'composeIssueCapabilityLinkGrant',
    'POST',
    '/v1/wikis/{wikiId}/interlink/references/{referenceId}/capability-grants',
    undefined,
    undefined,
    {
      securityConfiguration: SECURITY,
      requiredAction: 'wiki.manage_capabilities',
      ownerRoleRequired: true,
    },
  ),
  route(
    'composeRevokeCapabilityLinkGrant',
    'DELETE',
    '/v1/wikis/{wikiId}/interlink/capability-grants/{bindingId}',
    undefined,
    undefined,
    {
      securityConfiguration: SECURITY,
      requiredAction: 'wiki.manage_capabilities',
      ownerRoleRequired: true,
    },
  ),
  route(
    'composeListReferences',
    'GET',
    '/v1/wikis/{wikiId}/interlink/references',
    'interlink.reference.list',
    'ToolInput<ComposeInterlinkCommand<ListReferencesInput>>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.read' },
  ),
  route(
    'composeListCapabilityLinkGrants',
    'GET',
    '/v1/wikis/{wikiId}/interlink/capability-grants',
    undefined,
    undefined,
    { securityConfiguration: SECURITY, requiredAction: 'wiki.read' },
  ),

  route(
    'composeCrossInstanceCatalogPage',
    'POST',
    '/v1/cross-instance/published/{targetWikiId}/catalog-page',
    'crossInstance.published.catalogPage',
    'ToolInput<ComposeCrossInstanceCatalogPageInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.read' },
  ),
  route(
    'composeCrossInstanceChanges',
    'GET',
    '/v1/cross-instance/published/{targetWikiId}/changes',
    'crossInstance.published.changes',
    'ToolInput<ComposeCrossInstanceChangesInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.read' },
  ),
  route(
    'composeCrossInstancePublicGate',
    'POST',
    '/v1/cross-instance/published/{targetWikiId}/gate',
    'crossInstance.published.gate',
    'ToolInput<ComposeCrossInstancePublicGateInput>',
    { securityConfiguration: EXPOSED, requiredAction: 'wiki.read' },
  ),
  route(
    'composeFetchTargetAuthority',
    'POST',
    '/v1/cross-instance/published/{targetWikiId}/authority',
    undefined,
    undefined,
    { securityConfiguration: SECURITY },
  ),

  route('composeAdvertiseWiki', 'POST', '/v1/wikis/{wikiId}/discovery/advertise', 'discovery.advertise', 'ToolInput<ComposeAdvertiseWikiInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.publish',
    requiresPublicLevel: true,
  }),
  route('composeWithdrawWiki', 'POST', '/v1/wikis/{wikiId}/discovery/withdraw', 'discovery.withdraw', 'ToolInput<ComposeWithdrawWikiInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.delete',
  }),
  route('composeGetDiscoveryRecord', 'GET', '/v1/wikis/{wikiId}/discovery', 'discovery.get', 'ToolInput<ComposeGetDiscoveryRecordInput>', {
    securityConfiguration: EXPOSED,
    requiredAction: 'wiki.read',
  }),

  route('composeDeploymentChecks', undefined, undefined, undefined, undefined, {
    securityConfiguration: SECURITY,
    internalOnly: true,
  }),
];

const DEFINITION_BY_OPERATION = new Map<string, RouteDefinition>();
const DEFINITION_BY_TOOL = new Map<string, RouteDefinition>();
const HTTP_ROUTE_DEFINITIONS: RouteDefinition[] = [];

for (const def of ROUTE_DEFINITIONS) {
  DEFINITION_BY_OPERATION.set(def.operation, def);
  if (def.mcpTool) DEFINITION_BY_TOOL.set(def.mcpTool, def);
  if (def.httpRoute) HTTP_ROUTE_DEFINITIONS.push(def);
}

interface PathMatch {
  readonly def: RouteDefinition;
  readonly params: Readonly<Record<string, string>>;
}

function matchPath(pattern: string, path: string): Readonly<Record<string, string>> | undefined {
  const patternParts = pattern.split('/').filter((p) => p.length > 0);
  const pathParts = path.split('/').filter((p) => p.length > 0);
  if (patternParts.length !== pathParts.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const patternPart = patternParts[i] as string;
    const pathPart = pathParts[i] as string;
    if (patternPart.startsWith('{') && patternPart.endsWith('}')) {
      const name = patternPart.slice(1, -1);
      if (name.length === 0 || pathPart.length === 0) return undefined;
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        return undefined;
      }
      params[name] = decoded;
    } else if (patternPart !== pathPart) {
      return undefined;
    }
  }
  return params;
}

function pathParamNames(pattern: string | undefined): readonly string[] {
  if (!pattern) return [];
  const names: string[] = [];
  for (const part of pattern.split('/')) {
    if (part.startsWith('{') && part.endsWith('}')) names.push(part.slice(1, -1));
  }
  return names;
}

export class RouteRegistry {
  readonly #deps: RouteRegistryDeps;

  constructor(deps: RouteRegistryDeps = {}) {
    this.#deps = deps;
  }

  entries(): readonly D4ParityEntry[] {
    return ROUTE_DEFINITIONS.map((def) => {
      const exposed = def.mcpTool !== undefined;
      return {
        operationClass: def.operation,
        availability: 'managed_and_self_instantiated' as const,
        parityClass: 'P1-PARITY' as const,
        externalBinding: def.internalOnly ? ('internal_build_operator' as const) : ('http_json' as const),
        ...(def.httpMethod !== undefined ? { httpMethod: def.httpMethod } : {}),
        ...(def.httpRoute !== undefined ? { httpRoute: def.httpRoute } : {}),
        mcpForm: exposed ? ('exposed' as const) : ('not_available_security_carve_out' as const),
        ...(def.mcpTool !== undefined ? { mcpTool: def.mcpTool } : {}),
        ...(exposed ? {} : { refusal: 'mcp_not_available' as const }),
      };
    });
  }

  definitions(): readonly RouteDefinition[] {
    return ROUTE_DEFINITIONS;
  }

  isSecurityConfiguration(operation: RouteOperationId | string): boolean {
    const def = DEFINITION_BY_OPERATION.get(operation);
    if (!def) return true;
    return def.securityConfiguration;
  }

  resolveOperation(operation: ServiceOperationId | SurfaceOperationId | string, surface: ExternalSurface): Outcome<RouteBinding> {
    const def = DEFINITION_BY_OPERATION.get(operation);
    if (!def) {
      return { ok: false, refusal: 'route_not_found', field: 'operation' };
    }
    if (surface === 'http' && (def.internalOnly || def.httpRoute === undefined)) {
      return { ok: false, refusal: 'route_not_found', field: 'operation' };
    }
    return { ok: true, value: this.#makeBinding(def, surface) };
  }

  resolveHttp(method: ServiceHttpMethod | string, path: string): Outcome<RouteBinding> {
    const normalizedMethod = typeof method === 'string' ? method.toUpperCase() : '';
    let cleanPath = typeof path === 'string' ? path : '';
    const queryIndex = cleanPath.indexOf('?');
    if (queryIndex >= 0) cleanPath = cleanPath.slice(0, queryIndex);
    if (cleanPath.length === 0) {
      return { ok: false, refusal: 'route_not_found', field: 'route' };
    }
    let matchedRoute = false;
    for (const def of HTTP_ROUTE_DEFINITIONS) {
      const params = def.httpRoute ? matchPath(def.httpRoute, cleanPath) : undefined;
      if (!params) continue;
      matchedRoute = true;
      if (def.httpMethod === normalizedMethod) {
        return { ok: true, value: this.#makeBinding(def, 'http', params) };
      }
    }
    if (matchedRoute) {
      return { ok: false, refusal: 'method_not_allowed', field: 'method' };
    }
    return { ok: false, refusal: 'route_not_found', field: 'route' };
  }

  resolveMethod(method: ServiceHttpMethod | string, path: string): Outcome<RouteBinding> {
    return this.resolveHttp(method, path);
  }

  resolveMcpTool(tool: string): Outcome<RouteBinding> {
    if (typeof tool !== 'string' || tool.length === 0) {
      return { ok: false, refusal: 'route_not_found', field: 'operation' };
    }
    const def = DEFINITION_BY_TOOL.get(tool);
    if (!def) {
      return { ok: false, refusal: 'route_not_found', field: 'operation' };
    }
    return { ok: true, value: this.#makeBinding(def, 'mcp') };
  }

  #makeBinding(
    def: RouteDefinition,
    surface: ExternalSurface,
    pathParams?: Readonly<Record<string, string>>,
  ): RouteBinding {
    const binding: RouteBinding = {
      operation: def.operation,
      surface,
      ...(def.httpMethod !== undefined ? { httpMethod: def.httpMethod } : {}),
      ...(def.httpRoute !== undefined ? { httpRoute: def.httpRoute } : {}),
      ...(def.mcpTool !== undefined ? { mcpTool: def.mcpTool } : {}),
      ...(def.toolInputType !== undefined ? { toolInputType: def.toolInputType } : {}),
      handler: this.#makeHandler(def),
      ...(def.requiredAction !== undefined ? { requiredAction: def.requiredAction } : {}),
      ...(def.ownerOnlyRead !== undefined ? { ownerOnlyRead: def.ownerOnlyRead } : {}),
      ...(def.ownerRoleRequired !== undefined ? { ownerRoleRequired: def.ownerRoleRequired } : {}),
      preAuth: def.preAuth === true,
      ...(def.optionalAuth !== undefined ? { optionalAuth: def.optionalAuth } : {}),
      ...(def.sessionOnly !== undefined ? { sessionOnly: def.sessionOnly } : {}),
      ...(def.operatorSessionRequired !== undefined
        ? { operatorSessionRequired: def.operatorSessionRequired }
        : {}),
      ...(def.internalOnly !== undefined ? { internalOnly: def.internalOnly } : {}),
      securityConfiguration: def.securityConfiguration,
      ...(def.requiresPublicLevel !== undefined ? { requiresPublicLevel: def.requiresPublicLevel } : {}),
      ...(def.targetIsRemote !== undefined ? { targetIsRemote: def.targetIsRemote } : {}),
      ...(def.httpRoute !== undefined ? { pathParamNames: pathParamNames(def.httpRoute) } : {}),
      ...(pathParams !== undefined ? { pathParams } : {}),
    };
    return binding;
  }

  #makeHandler(def: RouteDefinition): CompositionHandler {
    const deps = this.#deps;
    return {
      run: async (input) => {
        if (def.operation === 'getHealth' || def.operation === 'getReadiness' || def.operation === 'getParitySurface') {
          const surfaceHandler = deps.surfaceHandlers?.[def.operation];
          if (!surfaceHandler) {
            return { ok: false, refusal: 'internal_error' };
          }
          return surfaceHandler(input.ctx);
        }
        if (!deps.composition) {
          return { ok: false, refusal: 'internal_error' };
        }
        return executeCompositionRequest(
          deps.composition,
          def.operation as ServiceOperationId,
          input.request,
          input.auth,
          input.sessionAuth,
          deps.profile,
        );
      },
    };
  }
}
