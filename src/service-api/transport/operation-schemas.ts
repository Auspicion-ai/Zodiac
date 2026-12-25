import type { Outcome, ServiceOperationId } from '../ports/service-surface-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import { isPlainObject } from '../../shared/validation.ts';

type FieldType =
  | 'string'
  | 'nonEmptyString'
  | 'boolean'
  | 'number'
  | 'integer'
  | 'positiveInteger'
  | 'nonNegativeInteger'
  | 'object'
  | 'stringOrNull'
  | 'stringArray'
  | 'nonEmptyStringArray'
  | 'authorityArray'
  | 'pageLimit'
  | 'exportLimit'
  | 'catalogQuery'
  | 'copyQuery'
  | 'secondFactor'
  | 'expectedProvenance'
  | 'targetAccess'
  | 'oidcCallback'
  | 'any';

interface FieldRule {
  readonly type: FieldType;
  readonly enum?: readonly string[];
  readonly required?: boolean;
}

interface CommandSpec {
  readonly allowed: readonly string[];
  readonly required: readonly string[];
  readonly fields?: Readonly<Record<string, FieldRule>>;
}

interface OperationSpec {
  readonly allowed: readonly string[];
  readonly required: readonly string[];
  readonly fields?: Readonly<Record<string, FieldRule>>;
  readonly command?: CommandSpec;
}

const f = (type: FieldType, extra: Omit<FieldRule, 'type'> = {}): FieldRule => ({ type, ...extra });
const req = (type: FieldType, extra: Omit<FieldRule, 'type' | 'required'> = {}): FieldRule => ({
  type,
  required: true,
  ...extra,
});

const ENCRYPTION_LEVELS = ['client_no_escrow', 'client_escrow_wrapped', 'public'];
const BINDING_SCOPES = ['interlink.reference', 'interlink.live_pull'];
const REPO_KEY_OPS = ['repository.encrypt', 'repository.decrypt', 'repository.verify'];
const ROLES = ['owner', 'editor', 'viewer'];
const CAPABILITY_SCOPES = ['read', 'write'];
const SECOND_FACTOR_METHODS = ['totp', 'webauthn', 'recovery_code'];
const PUBLICATION_GATE_PATHS = [
  'searchability',
  'discoverability',
  'citability',
  'citation',
  'vector_egress',
  'reference',
];
const PUBLIC_GATE_PATHS = ['searchability', 'reference', 'citation', 'vector_egress'];

const INTERLINK_COMMON: CommandSpec = {
  allowed: [],
  required: [],
};

const command = (
  allowed: readonly string[],
  required: readonly string[],
  fields: Readonly<Record<string, FieldRule>> = {},
): CommandSpec => ({ allowed, required, fields });

const OPERATION_SPECS: Record<ServiceOperationId, OperationSpec> = {
  composeBackupSnapshot: {
    allowed: ['wikiId', 'repositoryId', 'posture', 'expectedPreviousSnapshotId', 'secondFactor'],
    required: ['wikiId', 'posture'],
    fields: {
      wikiId: req('nonEmptyString'),
      repositoryId: f('nonEmptyString'),
      posture: req('string', { enum: ['direct', 'additive'] }),
      expectedPreviousSnapshotId: f('stringOrNull'),
      secondFactor: f('secondFactor'),
    },
  },
  composeListSnapshots: {
    allowed: ['wikiId', 'repositoryId', 'cursor', 'limit'],
    required: ['wikiId'],
    fields: {
      wikiId: req('nonEmptyString'),
      repositoryId: f('nonEmptyString'),
      cursor: f('nonEmptyString'),
      limit: f('pageLimit'),
    },
  },
  composeVerifySnapshot: {
    allowed: ['wikiId', 'repositoryId', 'snapshotId', 'expectedProvenance', 'secondFactor'],
    required: ['wikiId', 'snapshotId'],
    fields: {
      wikiId: req('nonEmptyString'),
      repositoryId: f('nonEmptyString'),
      snapshotId: req('nonEmptyString'),
      expectedProvenance: f('expectedProvenance'),
      secondFactor: f('secondFactor'),
    },
  },
  composePruneSnapshots: {
    allowed: ['wikiId', 'repositoryId', 'snapshotIds', 'expectedLatestSnapshotId', 'secondFactor'],
    required: ['wikiId', 'snapshotIds'],
    fields: {
      wikiId: req('nonEmptyString'),
      repositoryId: f('nonEmptyString'),
      snapshotIds: req('nonEmptyStringArray'),
      expectedLatestSnapshotId: f('stringOrNull'),
      secondFactor: f('secondFactor'),
    },
  },
  composeRestoreStore: {
    allowed: ['wikiId', 'repositoryId', 'restoreId', 'snapshotId', 'scope', 'keyAuthorities', 'secondFactor'],
    required: ['wikiId', 'restoreId', 'snapshotId', 'scope'],
    fields: {
      wikiId: req('nonEmptyString'),
      repositoryId: f('nonEmptyString'),
      restoreId: req('nonEmptyString'),
      snapshotId: req('nonEmptyString'),
      scope: req('string', { enum: ['whole_store'] }),
      keyAuthorities: f('authorityArray'),
      secondFactor: f('secondFactor'),
    },
  },
  composeGetRestoreStatus: {
    allowed: ['wikiId', 'restoreId'],
    required: ['wikiId', 'restoreId'],
    fields: { wikiId: req('nonEmptyString'), restoreId: req('nonEmptyString') },
  },
  composeReconcileRestore: {
    allowed: ['wikiId', 'restoreId'],
    required: ['wikiId', 'restoreId'],
    fields: { wikiId: req('nonEmptyString'), restoreId: req('nonEmptyString') },
  },
  composeQuarantineWiki: {
    allowed: ['wikiId', 'restoreRef'],
    required: ['wikiId', 'restoreRef'],
    fields: {
      wikiId: req('nonEmptyString'),
      restoreRef: req('nonEmptyString'),
    },
  },
  composeRebuildCatalog: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composeSyncCatalog: {
    allowed: ['wikiId', 'since'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString'), since: f('nonEmptyString') },
  },
  composeGetCatalogState: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composeQueryPrivate: {
    allowed: ['wikiId', 'query', 'limit', 'cursor'],
    required: ['wikiId', 'query'],
    fields: {
      wikiId: req('nonEmptyString'),
      query: req('catalogQuery'),
      limit: f('pageLimit'),
      cursor: f('nonEmptyString'),
    },
  },
  composeQueryPublic: {
    allowed: ['wikiId', 'query', 'limit', 'cursor', 'includeVectors'],
    required: ['wikiId', 'query'],
    fields: {
      wikiId: req('nonEmptyString'),
      query: req('catalogQuery'),
      limit: f('pageLimit'),
      cursor: f('nonEmptyString'),
      includeVectors: f('boolean'),
    },
  },
  composeExportSnapshot: {
    allowed: ['wikiId', 'limit'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString'), limit: f('exportLimit') },
  },
  composeReadSettings: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composeReplaceSetting: {
    allowed: ['wikiId', 'settingKey', 'schemaId', 'version', 'value'],
    required: ['wikiId', 'settingKey', 'schemaId', 'version', 'value'],
    fields: {
      wikiId: req('nonEmptyString'),
      settingKey: req('nonEmptyString'),
      schemaId: req('nonEmptyString'),
      version: req('positiveInteger'),
      value: req('object'),
    },
  },
  composeRetireSetting: {
    allowed: ['wikiId', 'settingKey', 'schemaId'],
    required: ['wikiId', 'settingKey', 'schemaId'],
    fields: {
      wikiId: req('nonEmptyString'),
      settingKey: req('nonEmptyString'),
      schemaId: req('nonEmptyString'),
    },
  },
  composeGetPublicationState: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composeTransitionPublication: {
    allowed: ['wikiId', 'to', 'step', 'transitionId'],
    required: ['wikiId', 'to', 'step'],
    fields: {
      wikiId: req('nonEmptyString'),
      to: req('string', { enum: ['private', 'published'] }),
      step: req('string', { enum: ['request', 'confirm', 'cancel', 'complete'] }),
      transitionId: f('nonEmptyString'),
    },
  },
  composeReprojectPublished: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composeCheckPublicationGate: {
    allowed: ['wikiId', 'path'],
    required: ['wikiId', 'path'],
    fields: {
      wikiId: req('nonEmptyString'),
      path: req('string', { enum: PUBLICATION_GATE_PATHS }),
    },
  },
  composePublicFactSheet: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composeGateCitation: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composePullPublishedChanges: {
    allowed: ['wikiId', 'since', 'limit'],
    required: ['wikiId'],
    fields: {
      wikiId: req('nonEmptyString'),
      since: f('nonEmptyString'),
      limit: f('pageLimit'),
    },
  },
  composeResyncPublishedFeed: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composePullNotificationBatches: {
    allowed: ['wikiId', 'limit'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString'), limit: f('pageLimit') },
  },
  composeCheckPublicPublicationGate: {
    allowed: ['wikiId', 'path'],
    required: ['wikiId', 'path'],
    fields: {
      wikiId: req('nonEmptyString'),
      path: req('string', { enum: PUBLIC_GATE_PATHS }),
    },
  },
  composeRequestDeletion: {
    allowed: ['wikiId', 'interlinkLimit'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString'), interlinkLimit: f('pageLimit') },
  },
  composeRunDeletionSweep: {
    allowed: ['wikiId', 'interlinkCursor', 'interlinkLimit'],
    required: ['wikiId'],
    fields: {
      wikiId: req('nonEmptyString'),
      interlinkCursor: f('nonEmptyString'),
      interlinkLimit: f('pageLimit'),
    },
  },
  composeFinalizeWikiDeletion: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composeRecordTombstonePropagation: {
    allowed: ['wikiId', 'propagation', 'auditRef'],
    required: ['wikiId', 'propagation'],
    fields: {
      wikiId: req('nonEmptyString'),
      propagation: req('string', { enum: ['propagated', 'recorded_lazy'] }),
      auditRef: f('nonEmptyString'),
    },
  },
  composeGetDeletionSweepStatus: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composeCoordinateTenantDeletion: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composeInterlinkRevalidation: {
    allowed: ['wikiId', 'limit', 'cursor'],
    required: ['wikiId'],
    fields: {
      wikiId: req('nonEmptyString'),
      limit: f('pageLimit'),
      cursor: f('nonEmptyString'),
    },
  },
  composeCreateLiveLink: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
    command: command(
      ['sourceWikiId', 'targetWikiId', 'targetTenantId', 'direction', 'targetAccess'],
      ['sourceWikiId', 'targetWikiId', 'direction'],
      {
        sourceWikiId: req('nonEmptyString'),
        targetWikiId: req('nonEmptyString'),
        targetTenantId: f('nonEmptyString'),
        direction: req('string', { enum: ['local_to_remote'] }),
        targetAccess: f('targetAccess'),
      },
    ),
  },
  composeCreateCopy: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
    command: command(
      ['sourceWikiId', 'targetWikiId', 'targetTenantId', 'direction', 'query', 'limit', 'targetAccess'],
      ['sourceWikiId', 'targetWikiId', 'direction', 'query'],
      {
        sourceWikiId: req('nonEmptyString'),
        targetWikiId: req('nonEmptyString'),
        targetTenantId: f('nonEmptyString'),
        direction: req('string', { enum: ['local_to_remote'] }),
        query: req('copyQuery'),
        limit: f('pageLimit'),
        targetAccess: f('targetAccess'),
      },
    ),
  },
  composeContinueCopy: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
    command: command(['referenceId', 'limit', 'targetAccess'], ['referenceId'], {
      referenceId: req('nonEmptyString'),
      limit: f('pageLimit'),
      targetAccess: f('targetAccess'),
    }),
  },
  composeResolveReference: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
    command: command(['referenceId', 'targetAccess'], ['referenceId'], {
      referenceId: req('nonEmptyString'),
      targetAccess: f('targetAccess'),
    }),
  },
  composeResolveCapabilityLink: {
    allowed: ['sharedWikiId', 'referenceId', 'capabilityToken'],
    required: ['sharedWikiId', 'referenceId', 'capabilityToken'],
    fields: {
      sharedWikiId: req('nonEmptyString'),
      referenceId: req('nonEmptyString'),
      capabilityToken: req('nonEmptyString'),
    },
  },
  composePullLiveUpdate: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
    command: command(
      ['referenceId', 'end', 'targetAccess', 'targetTenantId', 'bindingScope', 'limit'],
      ['referenceId', 'end'],
      {
        referenceId: req('nonEmptyString'),
        end: req('string', { enum: ['source', 'target'] }),
        targetAccess: f('targetAccess'),
        targetTenantId: f('nonEmptyString'),
        bindingScope: f('string', { enum: BINDING_SCOPES }),
        limit: f('pageLimit'),
      },
    ),
  },
  composeResyncLiveLink: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
    command: command(['referenceId', 'targetAccess', 'targetTenantId', 'bindingScope'], ['referenceId'], {
      referenceId: req('nonEmptyString'),
      targetAccess: f('targetAccess'),
      targetTenantId: f('nonEmptyString'),
      bindingScope: f('string', { enum: BINDING_SCOPES }),
    }),
  },
  composeRevokeLiveLink: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
    command: command(['referenceId'], ['referenceId'], { referenceId: req('nonEmptyString') }),
  },
  composeIssueCapabilityLinkGrant: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
    command: command(
      ['referenceId', 'expiresAt', 'targetTenantId', 'targetWikiId', 'targetReference', 'bindingScope'],
      ['referenceId'],
      {
        referenceId: req('nonEmptyString'),
        expiresAt: f('nonEmptyString'),
        targetTenantId: f('nonEmptyString'),
        targetWikiId: f('nonEmptyString'),
        targetReference: f('nonEmptyString'),
        bindingScope: f('string', { enum: BINDING_SCOPES }),
      },
    ),
  },
  composeRevokeCapabilityLinkGrant: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
    command: command(['bindingId'], ['bindingId'], { bindingId: req('nonEmptyString') }),
  },
  composeListReferences: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
    command: command(['kind', 'state', 'limit', 'cursor'], [], {
      kind: f('string', { enum: ['live_link', 'copy'] }),
      state: f('string', { enum: ['active', 'revoked', 'tombstoned'] }),
      limit: f('pageLimit'),
      cursor: f('nonEmptyString'),
    }),
  },
  composeListCapabilityLinkGrants: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
    command: command(['referenceId', 'limit', 'cursor'], [], {
      referenceId: f('nonEmptyString'),
      limit: f('pageLimit'),
      cursor: f('nonEmptyString'),
    }),
  },
  composeCrossInstanceCatalogPage: {
    allowed: ['localWikiId', 'targetWikiId', 'query', 'limit', 'cursor'],
    required: ['localWikiId', 'targetWikiId', 'query'],
    fields: {
      localWikiId: req('nonEmptyString'),
      targetWikiId: req('nonEmptyString'),
      query: req('copyQuery'),
      limit: f('pageLimit'),
      cursor: f('nonEmptyString'),
    },
  },
  composeCrossInstanceChanges: {
    allowed: ['localWikiId', 'targetWikiId', 'since', 'limit', 'targetAccess', 'targetTenantId', 'bindingScope', 'targetReference'],
    required: ['localWikiId', 'targetWikiId'],
    fields: {
      localWikiId: req('nonEmptyString'),
      targetWikiId: req('nonEmptyString'),
      since: f('nonEmptyString'),
      limit: f('pageLimit'),
      targetAccess: f('targetAccess'),
      targetTenantId: f('nonEmptyString'),
      bindingScope: f('string', { enum: BINDING_SCOPES }),
      targetReference: f('nonEmptyString'),
    },
  },
  composeCrossInstancePublicGate: {
    allowed: ['localWikiId', 'targetWikiId', 'path'],
    required: ['localWikiId', 'targetWikiId', 'path'],
    fields: {
      localWikiId: req('nonEmptyString'),
      targetWikiId: req('nonEmptyString'),
      path: req('string', { enum: PUBLIC_GATE_PATHS }),
    },
  },
  composeFetchTargetAuthority: {
    allowed: ['localWikiId', 'targetWikiId', 'targetTenantId', 'targetReference', 'capabilityToken', 'bindingScope'],
    required: ['localWikiId', 'targetWikiId', 'targetTenantId', 'targetReference', 'capabilityToken', 'bindingScope'],
    fields: {
      localWikiId: req('nonEmptyString'),
      targetWikiId: req('nonEmptyString'),
      targetTenantId: req('nonEmptyString'),
      targetReference: req('nonEmptyString'),
      capabilityToken: req('nonEmptyString'),
      bindingScope: req('string', { enum: BINDING_SCOPES }),
    },
  },
  composeAdvertiseWiki: {
    allowed: ['wikiId', 'advertiseVectors'],
    required: ['wikiId', 'advertiseVectors'],
    fields: { wikiId: req('nonEmptyString'), advertiseVectors: req('boolean') },
  },
  composeWithdrawWiki: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composeGetDiscoveryRecord: {
    allowed: ['wikiId'],
    required: ['wikiId'],
    fields: { wikiId: req('nonEmptyString') },
  },
  composeRecoverEscrowKey: {
    allowed: ['secondFactor'],
    required: [],
    fields: { secondFactor: f('secondFactor') },
  },
  composeProvisionTenantWiki: {
    allowed: ['wikiName', 'encryptionLevel', 'acknowledgeNoEscrowHazard', 'requestedRegion', 'escrowWrappedKey'],
    required: ['wikiName'],
    fields: {
      wikiName: req('nonEmptyString'),
      encryptionLevel: f('string', { enum: ENCRYPTION_LEVELS }),
      acknowledgeNoEscrowHazard: f('boolean'),
      requestedRegion: f('nonEmptyString'),
      escrowWrappedKey: f('nonEmptyString'),
    },
  },
  composeLiftWikiEncryption: {
    allowed: ['wikiId', 'confirmIrreversibleLift', 'acknowledgeLiftHazard'],
    required: ['wikiId', 'confirmIrreversibleLift', 'acknowledgeLiftHazard'],
    fields: {
      wikiId: req('nonEmptyString'),
      confirmIrreversibleLift: req('boolean'),
      acknowledgeLiftHazard: req('boolean'),
    },
  },
  composeIssueRepositoryKeyCapability: {
    allowed: ['wikiId', 'operation', 'expiresAt', 'secondFactor'],
    required: ['wikiId', 'operation'],
    fields: {
      wikiId: req('nonEmptyString'),
      operation: req('string', { enum: REPO_KEY_OPS }),
      expiresAt: f('nonEmptyString'),
      secondFactor: f('secondFactor'),
    },
  },
  composeIssueCrossTenantCapabilityBinding: {
    allowed: ['sourceWikiId', 'targetTenantId', 'targetWikiId', 'targetReference', 'scope', 'expiresAt'],
    required: ['sourceWikiId', 'targetTenantId', 'targetWikiId', 'targetReference', 'scope'],
    fields: {
      sourceWikiId: req('nonEmptyString'),
      targetTenantId: req('nonEmptyString'),
      targetWikiId: req('nonEmptyString'),
      targetReference: req('nonEmptyString'),
      scope: req('string', { enum: BINDING_SCOPES }),
      expiresAt: f('nonEmptyString'),
    },
  },
  composeVerifyCrossTenantCapabilityBinding: {
    allowed: ['token', 'targetTenantId', 'targetWikiId', 'targetReference', 'scope'],
    required: ['token', 'targetTenantId', 'targetWikiId', 'targetReference', 'scope'],
    fields: {
      token: req('nonEmptyString'),
      targetTenantId: req('nonEmptyString'),
      targetWikiId: req('nonEmptyString'),
      targetReference: req('nonEmptyString'),
      scope: req('string', { enum: BINDING_SCOPES }),
    },
  },
  composeRevokeCrossTenantCapabilityBinding: {
    allowed: ['sourceWikiId', 'bindingId'],
    required: ['sourceWikiId', 'bindingId'],
    fields: { sourceWikiId: req('nonEmptyString'), bindingId: req('nonEmptyString') },
  },
  composeDeploymentChecks: {
    allowed: ['profile'],
    required: ['profile'],
    fields: { profile: req('object') },
  },
  composeVerifyTenantProvisioning: {
    allowed: ['profile', 'placement', 'tenantId'],
    required: ['profile', 'placement', 'tenantId'],
    fields: { profile: req('object'), placement: req('object'), tenantId: req('nonEmptyString') },
  },
  composeCreateLocalAccount: {
    allowed: [],
    required: [],
    command: command(['login', 'password', 'displayName'], ['login', 'password'], {
      login: req('nonEmptyString'),
      password: req('nonEmptyString'),
      displayName: f('nonEmptyString'),
    }),
  },
  composeAuthenticateLocalAccount: {
    allowed: [],
    required: [],
    command: command(['login', 'password'], ['login', 'password'], {
      login: req('nonEmptyString'),
      password: req('nonEmptyString'),
    }),
  },
  composeAuthenticateOidcCallback: {
    allowed: [],
    required: [],
    command: command(['providerId', 'callback'], ['providerId', 'callback'], {
      providerId: req('nonEmptyString'),
      callback: req('oidcCallback'),
    }),
  },
  composeLinkOidcSubject: {
    allowed: [],
    required: [],
    command: command(['providerId', 'callback'], ['providerId', 'callback'], {
      providerId: req('nonEmptyString'),
      callback: req('oidcCallback'),
    }),
  },
  composeEnrollDevice: {
    allowed: [],
    required: [],
    command: command(['label'], [], { label: f('nonEmptyString') }),
  },
  composeRevokeDevice: {
    allowed: [],
    required: [],
    command: command(['deviceId'], ['deviceId'], { deviceId: req('nonEmptyString') }),
  },
  composeEnrollSecondFactor: {
    allowed: [],
    required: [],
    command: command(['method', 'proof'], ['method', 'proof'], {
      method: req('string', { enum: SECOND_FACTOR_METHODS }),
      proof: req('nonEmptyString'),
    }),
  },
  composeRevokeSecondFactor: {
    allowed: [],
    required: [],
    command: command(['secondFactorId'], ['secondFactorId'], { secondFactorId: req('nonEmptyString') }),
  },
  composeGetTenantRecord: {
    allowed: [],
    required: [],
    command: command(['tenantId'], ['tenantId'], { tenantId: req('nonEmptyString') }),
  },
  composeSetWikiAclRow: {
    allowed: [],
    required: [],
    command: command(['wikiId', 'accountId', 'role'], ['wikiId', 'accountId', 'role'], {
      wikiId: req('nonEmptyString'),
      accountId: req('nonEmptyString'),
      role: req('string', { enum: ROLES }),
    }),
  },
  composeRevokeWikiAclRow: {
    allowed: [],
    required: [],
    command: command(['wikiId', 'accountId'], ['wikiId', 'accountId'], {
      wikiId: req('nonEmptyString'),
      accountId: req('nonEmptyString'),
    }),
  },
  composeGetAclRow: {
    allowed: [],
    required: [],
    command: command(['wikiId', 'accountId'], ['wikiId', 'accountId'], {
      wikiId: req('nonEmptyString'),
      accountId: req('nonEmptyString'),
    }),
  },
  composeIssueCapabilityGrant: {
    allowed: [],
    required: [],
    command: command(['wikiId', 'scope', 'expiresAt'], ['wikiId', 'scope'], {
      wikiId: req('nonEmptyString'),
      scope: req('string', { enum: CAPABILITY_SCOPES }),
      expiresAt: f('nonEmptyString'),
    }),
  },
  composeRevokeCapabilityGrant: {
    allowed: [],
    required: [],
    command: command(['wikiId', 'grantId'], ['wikiId', 'grantId'], {
      wikiId: req('nonEmptyString'),
      grantId: req('nonEmptyString'),
    }),
  },
  composeGetKeyRecord: {
    allowed: [],
    required: [],
    command: command([], [], {}),
  },
};

export const INTERLINK_COMMAND_TYPES: Readonly<Partial<Record<ServiceOperationId, string>>> = {
  composeCreateLiveLink: 'interlink.liveLink.create',
  composeCreateCopy: 'interlink.copy.create',
  composeContinueCopy: 'interlink.copy.continue',
  composeResolveReference: 'interlink.reference.resolve',
  composePullLiveUpdate: 'interlink.liveUpdate.pull',
  composeResyncLiveLink: 'interlink.liveLink.resync',
  composeRevokeLiveLink: 'interlink.liveLink.revoke',
  composeIssueCapabilityLinkGrant: 'interlink.capabilityLink.grant.issue',
  composeRevokeCapabilityLinkGrant: 'interlink.capabilityLink.grant.revoke',
  composeListReferences: 'interlink.reference.list',
  composeListCapabilityLinkGrants: 'interlink.capabilityLink.grant.list',
};

export function operationSpec(operation: ServiceOperationId): OperationSpec | undefined {
  return OPERATION_SPECS[operation];
}

export function operationPayloadAllowedKeys(operation: ServiceOperationId): readonly string[] {
  const spec = OPERATION_SPECS[operation];
  if (!spec) return [];
  const keys = new Set<string>(spec.allowed);
  if (spec.command) {
    keys.add('command');
    for (const k of spec.command.allowed) keys.add(k);
  }
  return [...keys];
}

export interface OperationMcpInputSchema {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
}

export function operationMcpInputSchema(operation: ServiceOperationId): OperationMcpInputSchema | undefined {
  const spec = OPERATION_SPECS[operation];
  if (!spec) return undefined;
  const keys = new Set<string>(spec.allowed);
  if (spec.command) {
    keys.add('command');
    for (const key of spec.command.allowed) keys.add(key);
  }
  const properties: Record<string, unknown> = {};
  for (const key of keys) properties[key] = {};
  // Transport credential is extracted by the MCP adapter before operation
  // shape validation; it remains an optional closed property.
  properties.credential = { type: 'object' };
  const required = spec.required.filter((key) => keys.has(key));
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

export function operationTopAllowedKeys(operation: ServiceOperationId): readonly string[] {
  return OPERATION_SPECS[operation]?.allowed ?? [];
}

export function operationCommandAllowedKeys(operation: ServiceOperationId): readonly string[] {
  return OPERATION_SPECS[operation]?.command?.allowed ?? [];
}

export function operationDeclaresLocalWikiId(operation: ServiceOperationId): boolean {
  const spec = OPERATION_SPECS[operation];
  if (!spec) return false;
  return spec.allowed.includes('localWikiId') || Boolean(spec.command?.allowed.includes('localWikiId'));
}

export function operationHasCommand(operation: ServiceOperationId): boolean {
  return Boolean(OPERATION_SPECS[operation]?.command);
}

function fieldRefusal(field: string): Outcome<never> {
  return { ok: false, refusal: 'validation_error', field };
}

function validateStringArray(value: unknown, nonEmpty: boolean): boolean {
  if (!Array.isArray(value)) return false;
  if (nonEmpty && value.length === 0) return false;
  return value.every((v) => typeof v === 'string' && v.length > 0);
}

function validateCatalogQuery(value: unknown, copyOnly: boolean): boolean {
  if (!isPlainObject(value)) return false;
  const allowed = copyOnly ? ['text', 'kinds', 'itemId'] : ['text', 'embedding', 'kinds', 'itemId'];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return false;
  }
  if (Object.hasOwn(value, 'text') && typeof value.text !== 'string') return false;
  if (Object.hasOwn(value, 'itemId') && typeof value.itemId !== 'string') return false;
  if (Object.hasOwn(value, 'kinds')) {
    const kinds = value.kinds;
    if (
      !Array.isArray(kinds) ||
      !kinds.every((k) => k === 'document' || k === 'fact')
    ) {
      return false;
    }
  }
  if (Object.hasOwn(value, 'embedding')) {
    const emb = value.embedding;
    if (!Array.isArray(emb) || !emb.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return false;
    }
  }
  return true;
}

function validateSecondFactor(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== 'method' && key !== 'proof') return false;
  }
  return (
    typeof value.method === 'string' &&
    SECOND_FACTOR_METHODS.includes(value.method) &&
    typeof value.proof === 'string' &&
    value.proof.trim().length > 0
  );
}

function validateExpectedProvenance(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!['wikiId', 'watermark', 'format', 'formatVersion'].includes(key)) return false;
  }
  if (Object.hasOwn(value, 'wikiId') && typeof value.wikiId !== 'string') return false;
  if (Object.hasOwn(value, 'watermark') && typeof value.watermark !== 'string') return false;
  if (Object.hasOwn(value, 'format') && value.format !== 'provident-graph/1') return false;
  if (Object.hasOwn(value, 'formatVersion') && value.formatVersion !== 1) return false;
  return true;
}

function validateTargetAccess(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.mode === 'authority') {
    for (const key of Object.keys(value)) {
      if (key !== 'mode' && key !== 'authority') return false;
    }
    return isPlainObject(value.authority);
  }
  if (value.mode === 'capability') {
    for (const key of Object.keys(value)) {
      if (key !== 'mode' && key !== 'capabilityToken') return false;
    }
    return typeof value.capabilityToken === 'string' && value.capabilityToken.length > 0;
  }
  return false;
}

function validateOidcCallback(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!['code', 'state', 'browserBinding'].includes(key)) return false;
  }
  return (
    typeof value.code === 'string' &&
    value.code.length > 0 &&
    typeof value.state === 'string' &&
    value.state.length > 0 &&
    typeof value.browserBinding === 'string' &&
    value.browserBinding.length > 0
  );
}

function validateField(
  rule: FieldRule,
  value: unknown,
  field: string,
  limits: LimitsAdapter,
): Outcome<unknown> | undefined {
  switch (rule.type) {
    case 'string':
      if (typeof value !== 'string') return fieldRefusal(field);
      if (rule.enum && !rule.enum.includes(value)) return fieldRefusal(field);
      return undefined;
    case 'nonEmptyString':
      if (typeof value !== 'string' || value.trim().length === 0) return fieldRefusal(field);
      return undefined;
    case 'boolean':
      if (typeof value !== 'boolean') return fieldRefusal(field);
      return undefined;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return fieldRefusal(field);
      return undefined;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) return fieldRefusal(field);
      return undefined;
    case 'positiveInteger':
      if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return fieldRefusal(field);
      return undefined;
    case 'nonNegativeInteger':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return fieldRefusal(field);
      return undefined;
    case 'object':
      if (!isPlainObject(value)) return fieldRefusal(field);
      return undefined;
    case 'stringOrNull':
      if (value !== null && typeof value !== 'string') return fieldRefusal(field);
      return undefined;
    case 'stringArray':
      if (!validateStringArray(value, false)) return fieldRefusal(field);
      return undefined;
    case 'nonEmptyStringArray':
      if (!validateStringArray(value, true)) return fieldRefusal(field);
      return undefined;
    case 'authorityArray':
      if (!Array.isArray(value) || !value.every((v) => isPlainObject(v))) return fieldRefusal(field);
      return undefined;
    case 'pageLimit':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > limits.pageSizeMax()) {
        return fieldRefusal(field);
      }
      return undefined;
    case 'exportLimit':
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < limits.gnosisExportPageLimitMin() ||
        value > limits.gnosisExportPageLimitMax()
      ) {
        return fieldRefusal(field);
      }
      return undefined;
    case 'catalogQuery':
      if (!validateCatalogQuery(value, false)) return fieldRefusal(field);
      return undefined;
    case 'copyQuery':
      if (!validateCatalogQuery(value, true)) return fieldRefusal(field);
      return undefined;
    case 'secondFactor':
      if (!validateSecondFactor(value)) return fieldRefusal(field);
      return undefined;
    case 'expectedProvenance':
      if (!validateExpectedProvenance(value)) return fieldRefusal(field);
      return undefined;
    case 'targetAccess':
      if (!validateTargetAccess(value)) return fieldRefusal(field);
      return undefined;
    case 'oidcCallback':
      if (!validateOidcCallback(value)) return fieldRefusal(field);
      return undefined;
    case 'any':
      return undefined;
    default:
      return undefined;
  }
}

function validateCommandOrTop(
  input: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  required: readonly string[],
  fields: Readonly<Record<string, FieldRule>>,
  limits: LimitsAdapter,
): Outcome<true> {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(input)) {
    if (!allowedSet.has(key)) return fieldRefusal(key);
  }
  for (const key of required) {
    if (!Object.hasOwn(input, key) || input[key] === undefined) return fieldRefusal(key);
  }
  for (const [key, rule] of Object.entries(fields)) {
    if (!Object.hasOwn(input, key) || input[key] === undefined) continue;
    const res = validateField(rule, input[key], key, limits);
    if (res) return res as Outcome<never>;
  }
  return { ok: true, value: true };
}

export function validateOperationPayload(
  operation: ServiceOperationId,
  input: unknown,
  limits: LimitsAdapter,
): Outcome<Readonly<Record<string, unknown>>> {
  if (!isPlainObject(input)) return fieldRefusal('body');
  const spec = OPERATION_SPECS[operation];
  if (!spec) return { ok: false, refusal: 'route_not_found', field: 'operation' };
  const top = input as Readonly<Record<string, unknown>>;
  if (spec.command) {
    if (Object.hasOwn(top, 'command')) {
      const topAllowed = new Set(spec.allowed);
      for (const key of Object.keys(top)) {
        if (key === 'command') continue;
        if (!topAllowed.has(key)) return fieldRefusal(key);
      }
      for (const key of spec.required) {
        if (!Object.hasOwn(top, key) || top[key] === undefined) return fieldRefusal(key);
      }
      for (const [key, rule] of Object.entries(spec.fields ?? {})) {
        if (!Object.hasOwn(top, key) || top[key] === undefined) continue;
        const res = validateField(rule, top[key], key, limits);
        if (res) return res as Outcome<never>;
      }
      const cmd = top.command;
      if (!isPlainObject(cmd)) return fieldRefusal('command');
      const cmdRes = validateCommandOrTop(
        cmd,
        spec.command.allowed,
        spec.command.required,
        spec.command.fields ?? {},
        limits,
      );
      if (!cmdRes.ok) return cmdRes;
      const special = validateSpecial(operation, top, cmd);
      if (special) return special;
      return { ok: true, value: top };
    }
    const allowed = new Set([...spec.allowed, ...spec.command.allowed]);
    for (const key of Object.keys(top)) {
      if (!allowed.has(key)) return fieldRefusal(key);
    }
    for (const key of spec.required) {
      if (!Object.hasOwn(top, key) || top[key] === undefined) return fieldRefusal(key);
    }
    for (const [key, rule] of Object.entries(spec.fields ?? {})) {
      if (!Object.hasOwn(top, key) || top[key] === undefined) continue;
      const res = validateField(rule, top[key], key, limits);
      if (res) return res as Outcome<never>;
    }
    for (const key of spec.command.required) {
      if (!Object.hasOwn(top, key) || top[key] === undefined) return fieldRefusal(key);
    }
    for (const [key, rule] of Object.entries(spec.command.fields ?? {})) {
      if (!Object.hasOwn(top, key) || top[key] === undefined) continue;
      const res = validateField(rule, top[key], key, limits);
      if (res) return res as Outcome<never>;
    }
    const cmd: Record<string, unknown> = {};
    for (const key of spec.command.allowed) {
      if (Object.hasOwn(top, key)) cmd[key] = top[key];
    }
    const special = validateSpecial(operation, top, cmd);
    if (special) return special;
    return { ok: true, value: top };
  }
  const res = validateCommandOrTop(top, spec.allowed, spec.required, spec.fields ?? {}, limits);
  if (!res.ok) return res;
  const special = validateSpecial(operation, top, top);
  if (special) return special;
  return { ok: true, value: top };
}

function validateSpecial(
  operation: ServiceOperationId,
  top: Readonly<Record<string, unknown>>,
  cmd: Readonly<Record<string, unknown>>,
): Outcome<never> | undefined {
  if (operation === 'composeTransitionPublication') {
    const step = top.step;
    if (typeof step === 'string' && step !== 'request') {
      const tid = top.transitionId;
      if (typeof tid !== 'string' || tid.trim().length === 0) return fieldRefusal('transitionId');
    }
  }
  if (operation === 'composeRecordTombstonePropagation') {
    if (top.propagation === 'recorded_lazy') {
      if (typeof top.auditRef !== 'string' || top.auditRef.trim().length === 0) {
        return fieldRefusal('auditRef');
      }
    }
  }
  if (operation === 'composeCreateLiveLink' || operation === 'composeCreateCopy') {
    if (cmd.sourceWikiId !== undefined && cmd.targetWikiId !== undefined && cmd.sourceWikiId === cmd.targetWikiId) {
      return fieldRefusal('targetWikiId');
    }
  }
  if (
    operation === 'composeIssueCrossTenantCapabilityBinding' ||
    operation === 'composeVerifyCrossTenantCapabilityBinding'
  ) {
    const ref = top.targetReference;
    if (typeof ref === 'string' && (ref.trim().length === 0 || ref.includes('*'))) {
      return fieldRefusal('targetReference');
    }
  }
  return undefined;
}

export function hasCommandObject(operation: ServiceOperationId, payload: Readonly<Record<string, unknown>>): boolean {
  const spec = OPERATION_SPECS[operation];
  return Boolean(spec?.command && Object.hasOwn(payload, 'command'));
}
