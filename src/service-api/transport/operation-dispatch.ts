import { isPlainObject } from '../../shared/validation.ts';
import type {
  AuthContext,
  Outcome,
  ParsedServiceRequest,
  ServiceOperationId,
  SessionAuthContext,
} from '../ports/service-surface-port.ts';
import type { ServiceComposition } from '../ports/composition-operations.ts';
import type { ValidatedDeploymentProfile } from '../../deployment-licence/interface.ts';
import { operationSpec } from './operation-schemas.ts';

const OPS_WITH_AUTH = new Set<string>([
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
  'composePullPublishedChanges',
  'composeResyncPublishedFeed',
  'composePullNotificationBatches',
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
  'composeIssueCrossTenantCapabilityBinding',
  'composeRevokeCrossTenantCapabilityBinding',
  'composeAdvertiseWiki',
  'composeWithdrawWiki',
  'composeGetDiscoveryRecord',
  'composeRecoverEscrowKey',
  'composeLiftWikiEncryption',
  'composeIssueRepositoryKeyCapability',
  'composeGetTenantRecord',
  'composeSetWikiAclRow',
  'composeRevokeWikiAclRow',
  'composeGetAclRow',
  'composeIssueCapabilityGrant',
  'composeRevokeCapabilityGrant',
  'composeGetKeyRecord',
  'composeVerifyTenantProvisioning',
]);

const OPS_WITH_SESSION_AUTH = new Set<string>([
  'composeLinkOidcSubject',
  'composeEnrollDevice',
  'composeRevokeDevice',
  'composeEnrollSecondFactor',
  'composeRevokeSecondFactor',
  'composeProvisionTenantWiki',
]);

const OPS_WITH_PROFILE = new Set<string>(['composeProvisionTenantWiki', 'composeCoordinateTenantDeletion']);

function safeCopyRecord(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainObject(value)) return out;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    throw new Error('hostile input');
  }
  for (const key of keys) {
    out[key] = (value as Record<string, unknown>)[key];
  }
  return out;
}

export async function executeCompositionRequest(
  composition: ServiceComposition,
  operation: ServiceOperationId,
  request: ParsedServiceRequest,
  auth: AuthContext | undefined,
  sessionAuth: SessionAuthContext | undefined,
  profile: ValidatedDeploymentProfile | undefined,
): Promise<Outcome<unknown>> {
  try {
    const spec = operationSpec(operation);
    if (!spec) return { ok: false, refusal: 'route_not_found', field: 'operation' };
    const merged = safeCopyRecord(request.body);
    Object.assign(merged, safeCopyRecord(request.params));
    if (
      merged.wikiId === undefined &&
      request.targetWikiId !== undefined &&
      (spec.allowed.includes('wikiId') || spec.command?.allowed.includes('wikiId'))
    ) {
      merged.wikiId = request.targetWikiId;
    }
    if (
      merged.targetWikiId === undefined &&
      request.targetWikiId !== undefined &&
      (spec.allowed.includes('targetWikiId') || spec.command?.allowed.includes('targetWikiId')) &&
      !spec.allowed.includes('localWikiId') &&
      !spec.command?.allowed.includes('localWikiId')
    ) {
      merged.targetWikiId = request.targetWikiId;
    }

    let input: Record<string, unknown>;
    if (spec.command) {
      const cmdSource = isPlainObject(merged.command) ? safeCopyRecord(merged.command) : merged;
      const command: Record<string, unknown> = {};
      for (const key of spec.command.allowed) {
        if (Object.hasOwn(cmdSource, key) && cmdSource[key] !== undefined) {
          command[key] = cmdSource[key];
        }
      }
      const top: Record<string, unknown> = { ctx: request.ctx };
      for (const key of spec.allowed) {
        if (Object.hasOwn(merged, key) && merged[key] !== undefined) {
          top[key] = merged[key];
        }
      }
      if (OPS_WITH_AUTH.has(operation) && auth !== undefined) top.auth = auth;
      if (OPS_WITH_SESSION_AUTH.has(operation) && sessionAuth !== undefined) top.sessionAuth = sessionAuth;
      top.command = command;
      input = top;
    } else {
      const value: Record<string, unknown> = { ctx: request.ctx };
      for (const key of spec.allowed) {
        if (Object.hasOwn(merged, key) && merged[key] !== undefined) {
          value[key] = merged[key];
        }
      }
      if (OPS_WITH_AUTH.has(operation) && auth !== undefined) value.auth = auth;
      if (OPS_WITH_SESSION_AUTH.has(operation) && sessionAuth !== undefined) {
        value.sessionAuth = sessionAuth;
      }
      if (operation === 'composeRestoreStore' && sessionAuth !== undefined) {
        value.operatorSessionAuth = sessionAuth;
      }
      if (OPS_WITH_PROFILE.has(operation) && profile !== undefined) {
        value.profile = profile;
      }
      input = value;
    }

    const fn = (composition as unknown as Record<string, unknown>)[operation];
    if (typeof fn !== 'function') {
      return { ok: false, refusal: 'route_not_found', field: 'operation' };
    }
    const outcome = await (fn as (arg: unknown) => Promise<Outcome<unknown>>).call(composition, input);
    return outcome;
  } catch {
    return { ok: false, refusal: 'internal_error' };
  }
}
