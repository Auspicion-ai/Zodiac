import { createServiceApi, type ServiceApi } from '../../src/service-api/index.ts';
import type {
  AuthContext,
  ExternalOperationContext,
  SessionAuthContext,
  ParsedServiceRequest,
  ServiceRefusalName,
} from '../../src/service-api/index.ts';
import type { IdentityPort, ResolvedAuthority, Principal } from '../../src/identity-tenancy/ports/identity-port.ts';
import type { KeyCustodyPort } from '../../src/identity-tenancy/ports/key-custody-port.ts';
import type { GnosisExportPort } from '../../src/gnosis-sync/ports/gnosis-export-port.ts';
import type { BackupRepositoryPort } from '../../src/backup/ports/backup-repository-port.ts';
import type { CatalogPort } from '../../src/catalog/ports/catalog-port.ts';
import type { PublicationPort } from '../../src/publication/ports/publication-port.ts';
import type { DiscoveryPort } from '../../src/publication/ports/discovery-port.ts';
import type { InterlinkPort } from '../../src/interlink/ports/interlink-port.ts';
import type { CrossInstanceTransportPort } from '../../src/interlink/ports/cross-instance-transport-port.ts';
import type {
  DeploymentLicenceSurface,
  ValidatedDeploymentProfile,
  ProcessSeamAudit,
  LicenceLintReport,
} from '../../src/deployment-licence/interface.ts';
import type { StructuredLogSink, ServiceLogRecord } from '../../src/service-api/index.ts';

export const WIKI_A = 'wiki-a';
export const WIKI_B = 'wiki-b';
export const TENANT_A = 'tenant-a';
export const TENANT_B = 'tenant-b';
export const TENANT_A_SECOND = 'tenant-a2';

export const DUMMY_CANARIES = [
  'device-token-one-time-secret',
  'session-ref-one-time-secret',
  'cap-token-one-time-secret',
  'wrapped-escrow-one-time-secret',
  'db-locator-secret-one-time',
  'cap-link-token-one-time-secret',
  'cross-tenant-token-one-time-secret',
  'supersecret-password',
  'secret-session-ref',
  'secret-second-factor-proof',
  'secret-escrow-wrap',
  'secret-capability-token',
  'secret-raw-key-material',
  '/etc/zodiac/secret-host-path',
];

export type OverrideHandler = (input: unknown, harness: ServiceHarness) => unknown | Promise<unknown>;

export interface ServiceHarness {
  readonly calls: Record<string, Array<{ readonly port: string; readonly method: string; readonly input: unknown }>>;
  readonly overrides: Map<string, OverrideHandler>;
  readonly logSink: MemorySink;
  readonly tenantDatabaseIdDisclosed: Set<string>;
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly gnosis: GnosisExportPort;
  readonly backup: BackupRepositoryPort;
  readonly catalog: CatalogPort;
  readonly publication: PublicationPort;
  readonly discovery: DiscoveryPort;
  readonly interlink: InterlinkPort;
  readonly crossInstance: CrossInstanceTransportPort;
  readonly deployment: DeploymentLicenceSurface;
  readonly profile: ValidatedDeploymentProfile;
  readonly seamAudit: ProcessSeamAudit;
  override(fullMethod: string, handler: OverrideHandler): void;
  callsFor(port: string, method: string): unknown[];
  createApi(options?: { readonly production?: boolean; readonly limits?: { readonly overrides?: Record<string, number> }; readonly clock?: { now(): string }; readonly rateLimitPolicy?: { requestsPerMinute: number }; readonly peerAuthToken?: string; readonly peerAuthHeader?: string; readonly peerAuthScheme?: string; readonly allowUnauthenticatedPeer?: boolean }): ServiceApi;
  createApiAsync(options?: { readonly profileInput?: unknown; readonly production?: boolean; readonly limits?: { readonly overrides?: Record<string, number> }; readonly clock?: { now(): string }; readonly rateLimitPolicy?: { requestsPerMinute: number }; readonly peerAuthToken?: string; readonly peerAuthHeader?: string; readonly peerAuthScheme?: string; readonly allowUnauthenticatedPeer?: boolean }): Promise<ServiceApi>;
}

export class MemorySink implements StructuredLogSink {
  readonly records: ServiceLogRecord[] = [];
  emit(record: ServiceLogRecord): void {
    this.records.push(record);
  }
}

export function ownerAuthority(overrides: Partial<ResolvedAuthority> = {}): ResolvedAuthority {
  return {
    authorityRef: 'auth-ref-owner',
    principalId: 'acct-owner',
    tenantId: TENANT_A,
    wikiId: WIKI_A,
    role: 'owner',
    encryptionLevel: 'public',
    authMethod: 'local_password',
    issuedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    ...overrides,
  };
}

export function principal(accountId = 'acct-owner', accountKind: Principal['accountKind'] = 'local'): Principal {
  return { accountId, accountKind, authMethod: 'local_password' };
}

export function ownerAuth(overrides: Partial<ResolvedAuthority> = {}): AuthContext {
  const authority = ownerAuthority(overrides);
  return {
    principal: principal(authority.principalId),
    authority,
    authMethod: authority.authMethod,
    sessionRef: 'secret-session-ref',
  };
}

export function viewerAuth(overrides: Partial<ResolvedAuthority> = {}): AuthContext {
  return ownerAuth({ role: 'viewer', principalId: 'acct-viewer', authorityRef: 'auth-ref-viewer', ...overrides });
}

export function editorAuth(overrides: Partial<ResolvedAuthority> = {}): AuthContext {
  return ownerAuth({ role: 'editor', principalId: 'acct-editor', authorityRef: 'auth-ref-editor', ...overrides });
}

export function clientEncryptedAuth(): AuthContext {
  return ownerAuth({ encryptionLevel: 'client_escrow_wrapped' });
}

export function httpCtx(requestId = 'req-1', correlationId = 'corr-1'): ExternalOperationContext {
  return { requestId, correlationId, surface: 'http' };
}

export function sessionAuth(ctx: ExternalOperationContext = httpCtx()): SessionAuthContext {
  return {
    ctx,
    principal: principal(),
    authMethod: 'local_password',
    sessionRef: 'secret-session-ref',
    expiresAt: '2099-01-01T00:00:00.000Z',
  };
}

export function validatedProfile(mode: 'managed' | 'self_instantiated' = 'managed'): ValidatedDeploymentProfile {
  return {
    __brand: 'ValidatedDeploymentProfile',
    profileId: 'profile-1' as never,
    mode,
    licence: 'AGPL-3.0-only',
    backupBackend: 'garage',
    regionPolicy: {
      defaultRegion: 'us-east' as never,
      allowedRegions: ['us-east' as never, 'eu-west' as never],
      policyDigest: 'region-digest',
    },
    parityManifest: [
      { feature: 'backup', managed: 'available', selfInstantiated: 'available' },
      { feature: 'remote_search', managed: 'available', selfInstantiated: 'available' },
      { feature: 'cross_wiki_interlinking', managed: 'available', selfInstantiated: 'available' },
      { feature: 'publication', managed: 'available', selfInstantiated: 'available' },
      { feature: 'discovery', managed: 'available', selfInstantiated: 'available' },
    ],
    restorePosture: { scope: 'whole_store_only', quarantineOnRestore: true, missingAclReads: 'private' },
    discoveryPosture: {
      consultPublicationFlag: true,
      withdrawOnDeletion: true,
      localOptOutSupported: true,
    },
    instanceRevisitPolicy: {
      currentShape: 'one_database_per_tenant_shared_cluster',
      revisitTrigger: 'tenant_requires_own_region_and_own_blast_radius',
      revisitOwner: 'deployment-licence',
      instanceProvisionedInP1: false,
    },
    encryptionCapability: {
      client_no_escrow: {
        backupRestore: true,
        clientOwnsVectorIndexing: true,
        privateIndexing: false,
        externalIndexing: false,
        publicationAllowed: false,
        referencesAllowed: false,
        citationAllowed: false,
        discoveryAllowed: false,
        vectorEgressAllowed: false,
        requiresEncryptionLiftForPublication: true,
      },
      client_escrow_wrapped: {
        backupRestore: true,
        clientOwnsVectorIndexing: true,
        privateIndexing: false,
        externalIndexing: false,
        publicationAllowed: false,
        referencesAllowed: false,
        citationAllowed: false,
        discoveryAllowed: false,
        vectorEgressAllowed: false,
        requiresEncryptionLiftForPublication: true,
      },
      public: {
        backupRestore: true,
        clientOwnsVectorIndexing: false,
        privateIndexing: true,
        externalIndexing: true,
        publicationAllowed: true,
        referencesAllowed: true,
        citationAllowed: true,
        discoveryAllowed: true,
        vectorEgressAllowed: true,
        requiresEncryptionLiftForPublication: false,
      },
    },
    repositoryKeyHierarchy: {
      hierarchy: 'per_wiki_repository_key_hierarchy',
      masterKey: 'deployment_repository_master',
      perWikiDataKey: 'per_wiki_data_key',
      clientLevels: 'client_owned',
      escrowWrappedRelease: 'owner_second_factor',
      publicLevel: 'public_managed_explicit',
      backupMaterialAccess: 'scoped_key_custody_capability',
      rawKeysNeverLogged: true,
    },
    notice: { present: true, evidenceDigest: 'notice-digest' },
    sourceOffer: { present: true, ref: 'source-offer-ref' as never, evidenceDigest: 'offer-digest' },
    gnosisProcess: {
      posture: 'separate_unmodified_process',
      linkedImport: false,
      wireContractOnly: true,
      moduleGraphDigest: 'module-digest',
      processLaunchDigest: 'launch-digest',
    },
    evidenceDigest: 'evidence-digest',
  };
}

export function processSeamAudit(): ProcessSeamAudit {
  return {
    engine: 'gnosis',
    seam: 'separate_unmodified_process',
    linkedImport: false,
    wireContractOnly: true,
    moduleGraphDigest: 'module-digest',
    processLaunchDigest: 'launch-digest',
  };
}

export function licenceLintReport(): LicenceLintReport {
  return {
    deterministic: true,
    status: 'passed',
    censusDigest: 'census-digest',
    checkedDependencies: 3,
    engineSeam: 'separate_unmodified_process',
    noticePresent: true,
    sourceOfferPresent: true,
    moduleGraphDigest: 'module-digest',
    processLaunchDigest: 'launch-digest',
  };
}

export function okOutcome<T>(value: T): { ok: true; value: T } {
  return { ok: true, value };
}

export function refusalOutcome(refusal: ServiceRefusalName, field?: string, subject?: string) {
  return {
    ok: false as const,
    refusal,
    ...(field !== undefined ? { field } : {}),
    ...(subject !== undefined ? { subject } : {}),
  };
}

const DEFAULT_DELETION_STATUS = (wikiId: string, tenantId: string) => ({
  sweepId: 'sweep-1',
  wikiId,
  tenantId,
  state: 'requested',
  requestedAt: '2026-01-01T00:00:00.000Z',
  retentionWindowDays: 30,
  earliestFinalizeAt: '2026-01-31T00:00:00.000Z',
  gateClosed: true,
  sweepInitialized: true,
  steps: [
    {
      step: 'catalog_delete',
      status: 'pending',
      attempts: 0,
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  catalogPublicRowsWithdrawn: true,
  privateRowsPurged: false,
  discoveryWithdrawn: true,
  tombstonePropagation: 'pending',
  completionBlockedBy: ['retention_window', 'tombstone_propagation', 'step_pending'],
});

function authorityFromInput(input: unknown): ResolvedAuthority {
  const rec = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const authority = rec.authority as ResolvedAuthority | undefined;
  if (authority && typeof authority === 'object') return authority;
  const wikiId = typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A;
  return ownerAuthority({ wikiId, tenantId: wikiId === WIKI_B ? TENANT_B : TENANT_A });
}

function defaultHandlers(port: string, method: string, input: unknown, harness?: ServiceHarness): unknown {
  const rec = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const wikiId = typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A;
  switch (`${port}.${method}`) {
    case 'identity.authenticateDeviceToken':
      return okOutcome({
        sessionRef: 'session-ref-one-time-secret',
        principal: principal(),
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
    case 'identity.authenticateLocalAccount':
      return okOutcome({
        sessionRef: 'session-ref-one-time-secret',
        principal: principal(),
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
    case 'identity.authenticateOidcCallback':
      return okOutcome({
        sessionRef: 'session-ref-one-time-secret',
        principal: principal(),
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
    case 'identity.resolveAuthority': {
      const targetWiki = typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A;
      return okOutcome(
        ownerAuthority({
          wikiId: targetWiki,
          tenantId: targetWiki === WIKI_B ? TENANT_B : TENANT_A,
        }),
      );
    }
    case 'identity.verifyCapabilityGrant': {
      const targetWiki = typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A;
      return okOutcome({
        grantId: 'grant-1',
        wikiId: targetWiki,
        tenantId: targetWiki === WIKI_B ? TENANT_B : TENANT_A,
        scope: 'read',
        role: 'viewer',
        authority: ownerAuthority({
          wikiId: targetWiki,
          role: 'viewer',
          principalId: 'acct-cap',
          authMethod: 'local_password',
          tenantId: targetWiki === WIKI_B ? TENANT_B : TENANT_A,
        }),
      });
    }
    case 'identity.authorizeAction': {
      const authority = authorityFromInput(input);
      const action = typeof rec.action === 'string' ? rec.action : 'wiki.read';
      return okOutcome({
        allowed: true,
        action,
        tenantId: authority.tenantId,
        wikiId: authority.wikiId,
      });
    }
    case 'identity.authorizeSystemRestore': {
      const restoreId = typeof rec.restoreId === 'string' ? rec.restoreId : 'restore-1';
      const affected = Array.isArray(rec.affectedWikiIds)
        ? (rec.affectedWikiIds as string[])
        : [WIKI_A];
      return okOutcome({
        restoreAuthorityId: 'restore-authority-1',
        restoreId,
        affectedWikiIds: affected,
        authorityKind: 'system_operator',
        issuedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
        state: 'active',
      });
    }
    case 'identity.getAclRow':
      return okOutcome({
        wikiId,
        accountId: typeof rec.accountId === 'string' ? rec.accountId : 'acct-owner',
        row: {
          wikiId,
          accountId: typeof rec.accountId === 'string' ? rec.accountId : 'acct-owner',
          role: 'owner',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          grantedBy: 'acct-owner',
        },
        defaultVisibility: 'private',
      });
    case 'identity.getTenantRecord': {
      const authority = authorityFromInput(input);
      const tenantId = typeof rec.tenantId === 'string' ? rec.tenantId : TENANT_A;
      const disclosureKey = `${authority.principalId}:${authority.tenantId}:${tenantId}`;
      const alreadyDisclosed = harness?.tenantDatabaseIdDisclosed.has(disclosureKey) === true;
      if (!alreadyDisclosed) harness?.tenantDatabaseIdDisclosed.add(disclosureKey);
      return okOutcome({
        tenantId,
        wikiId,
        region: 'us-east',
        ...(alreadyDisclosed ? {} : { databaseId: 'db-locator-secret-one-time' }),
        state: 'active',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    }
    case 'identity.setWikiAclRow':
      return okOutcome({
        wikiId,
        accountId: typeof rec.accountId === 'string' ? rec.accountId : 'acct-editor',
        role: typeof rec.role === 'string' ? rec.role : 'editor',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        grantedBy: 'acct-owner',
      });
    case 'identity.revokeWikiAclRow':
      return okOutcome({
        wikiId,
        accountId: typeof rec.accountId === 'string' ? rec.accountId : 'acct-editor',
        removed: true,
      });
    case 'identity.provisionTenantWiki':
      return okOutcome({
        tenantId: TENANT_A,
        wikiId,
        ownerAccountId: 'acct-owner',
        encryptionLevel: typeof rec.encryptionLevel === 'string' ? rec.encryptionLevel : 'client_escrow_wrapped',
        region: typeof rec.region === 'string' ? rec.region : 'us-east',
        keyId: 'key-1',
        state: 'active',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    case 'identity.liftWikiEncryption':
      return okOutcome({
        wikiId,
        tenantId: authorityFromInput(input).tenantId,
        previousLevel: 'client_escrow_wrapped',
        level: 'public',
        keyId: 'key-1',
        repositoryKeyId: 'repo-key-1',
        liftId: 'lift-1',
        liftedAt: '2026-01-01T00:00:00.000Z',
        irreversible: true,
      });
    case 'identity.createLocalAccount':
      return okOutcome({
        accountId: 'acct-new',
        login: typeof rec.login === 'string' ? rec.login : 'user',
        kind: 'local',
        state: 'active',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    case 'identity.linkOidcSubject':
      return okOutcome({
        providerId: typeof rec.providerId === 'string' ? rec.providerId : 'oidc',
        subject: 'provider-subject-secret',
        accountId: 'acct-owner',
        linkedAt: '2026-01-01T00:00:00.000Z',
      });
    case 'identity.enrollDevice':
      return okOutcome({
        device: {
          deviceId: 'device-1',
          accountId: 'acct-owner',
          label: typeof rec.label === 'string' ? rec.label : 'laptop',
          state: 'active',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        deviceToken: 'device-token-one-time-secret',
      });
    case 'identity.revokeDevice':
      return okOutcome({
        deviceId: typeof rec.deviceId === 'string' ? rec.deviceId : 'device-1',
        accountId: 'acct-owner',
        state: 'revoked',
        createdAt: '2026-01-01T00:00:00.000Z',
        revokedAt: '2026-01-01T00:00:00.000Z',
      });
    case 'identity.enrollSecondFactor':
      return okOutcome({
        secondFactorId: 'sf-1',
        accountId: 'acct-owner',
        method: typeof rec.method === 'string' ? rec.method : 'totp',
        state: 'active',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    case 'identity.revokeSecondFactor':
      return okOutcome({
        secondFactorId: typeof rec.secondFactorId === 'string' ? rec.secondFactorId : 'sf-1',
        accountId: 'acct-owner',
        method: 'totp',
        state: 'revoked',
        createdAt: '2026-01-01T00:00:00.000Z',
        revokedAt: '2026-01-01T00:00:00.000Z',
      });
    case 'identity.issueCapabilityGrant':
      return okOutcome({
        grant: {
          grantId: 'grant-1',
          wikiId,
          tenantId: authorityFromInput(input).tenantId,
          scope: typeof rec.scope === 'string' ? rec.scope : 'read',
          state: 'active',
          issuedByAccountId: 'acct-owner',
          issuedAt: '2026-01-01T00:00:00.000Z',
        },
        token: 'cap-token-one-time-secret',
      });
    case 'identity.revokeCapabilityGrant':
      return okOutcome({
        grantId: typeof rec.grantId === 'string' ? rec.grantId : 'grant-1',
        wikiId,
        tenantId: authorityFromInput(input).tenantId,
        scope: 'read',
        state: 'revoked',
        issuedByAccountId: 'acct-owner',
        issuedAt: '2026-01-01T00:00:00.000Z',
        revokedAt: '2026-01-01T00:00:00.000Z',
      });
    case 'identity.issueCrossTenantCapabilityBinding': {
      const authority = authorityFromInput(input);
      return okOutcome({
        binding: {
          bindingId: 'binding-1',
          sourceTenantId: authority.tenantId,
          sourceWikiId: typeof rec.sourceWikiId === 'string' ? rec.sourceWikiId : wikiId,
          targetTenantId: typeof rec.targetTenantId === 'string' ? rec.targetTenantId : TENANT_B,
          targetWikiId: typeof rec.targetWikiId === 'string' ? rec.targetWikiId : WIKI_B,
          targetReference: typeof rec.targetReference === 'string' ? rec.targetReference : 'ref-1',
          scope: typeof rec.scope === 'string' ? rec.scope : 'interlink.reference',
          state: 'active',
          issuedByAccountId: 'acct-owner',
          issuedAt: '2026-01-01T00:00:00.000Z',
        },
        token: 'cross-tenant-token-one-time-secret',
      });
    }
    case 'identity.verifyCrossTenantCapabilityBinding':
      return okOutcome({
        binding: {
          bindingId: 'binding-1',
          sourceTenantId: TENANT_A,
          sourceWikiId: WIKI_A,
          targetTenantId: typeof rec.targetTenantId === 'string' ? rec.targetTenantId : TENANT_B,
          targetWikiId: typeof rec.targetWikiId === 'string' ? rec.targetWikiId : WIKI_B,
          targetReference: typeof rec.targetReference === 'string' ? rec.targetReference : 'ref-1',
          scope: typeof rec.scope === 'string' ? rec.scope : 'interlink.reference',
          state: 'active',
          issuedByAccountId: 'acct-owner',
          issuedAt: '2026-01-01T00:00:00.000Z',
        },
        verifiedAt: '2026-01-01T00:00:00.000Z',
      });
    case 'identity.resolveCrossTenantTargetAuthority': {
      const targetWikiId = typeof rec.targetWikiId === 'string' ? rec.targetWikiId : WIKI_B;
      const targetTenantId = typeof rec.targetTenantId === 'string' ? rec.targetTenantId : TENANT_B;
      const bindingId = 'binding-1';
      return okOutcome({
        authorityRef: `cross-tenant-binding:${bindingId}`,
        principalId: `cross-tenant:${bindingId}`,
        tenantId: targetTenantId,
        wikiId: targetWikiId,
        role: 'viewer',
        encryptionLevel: 'public',
        authMethod: 'local_password',
        capabilityGrantId: bindingId,
        issuedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
    }
    case 'identity.revokeCrossTenantCapabilityBinding': {
      const authority = authorityFromInput(input);
      return okOutcome({
        bindingId: typeof rec.bindingId === 'string' ? rec.bindingId : 'binding-1',
        sourceTenantId: authority.tenantId,
        sourceWikiId: typeof rec.sourceWikiId === 'string' ? rec.sourceWikiId : wikiId,
        targetTenantId: TENANT_B,
        targetWikiId: WIKI_B,
        targetReference: 'ref-1',
        scope: 'interlink.reference',
        state: 'revoked',
        issuedByAccountId: 'acct-owner',
        issuedAt: '2026-01-01T00:00:00.000Z',
        revokedAt: '2026-01-01T00:00:00.000Z',
        revokedByAccountId: 'acct-owner',
      });
    }
    case 'keyCustody.getKeyRecord':
      return okOutcome({
        keyId: 'key-1',
        wikiId: authorityFromInput(input).wikiId,
        tenantId: authorityFromInput(input).tenantId,
        level: authorityFromInput(input).encryptionLevel,
        state: 'active',
        escrowPresent: true,
        repositoryKeyId: 'repo-key-1',
        repositoryKeySource: 'client_owned',
        repositoryKeyGeneration: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    case 'keyCustody.releaseEscrowKey':
      return okOutcome({
        keyId: 'key-1',
        wikiId: authorityFromInput(input).wikiId,
        level: 'client_escrow_wrapped',
        wrappedKey: 'wrapped-escrow-one-time-secret',
        releasedAt: '2026-01-01T00:00:00.000Z',
      });
    case 'keyCustody.issueRepositoryKeyCapability': {
      const authority = authorityFromInput(input);
      return okOutcome({
        capabilityId: 'cap-1',
        wikiId: authority.wikiId,
        tenantId: authority.tenantId,
        level: authority.encryptionLevel,
        operation: typeof rec.operation === 'string' ? rec.operation : 'repository.encrypt',
        keyId: 'key-1',
        repositoryKeyId: 'repo-key-1',
        repositoryKeySource: authority.encryptionLevel === 'public' ? 'public_managed' : 'client_owned',
        issuedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
    }
    case 'keyCustody.initializeWikiKey':
    case 'keyCustody.redeemRepositoryKeyCapability':
    case 'keyCustody.destroyWikiKey':
      return okOutcome({});
    case 'gnosis.pullExportSnapshot':
      return okOutcome({
        status: 'ready',
        snapshot: {
          provenance: {
            wikiId: typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A,
            wikiName: 'Test Wiki',
            watermark: 'wm-1',
            format: 'provident-graph/1',
            formatVersion: 1,
            perItemRevisions: [],
            counts: { documents: 1, facts: 0, ignoredUnknown: 0 },
            capturedAt: '2026-01-01T00:00:00.000Z',
          },
          items: [
            {
              kind: 'document',
              itemId: 'doc-1',
              revision: 'r1',
              payload: { text: 'hidden-body-secret' },
            },
          ],
        },
      });
    case 'gnosis.readWikiSettings':
      return okOutcome({
        wikiId: typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A,
        bookmark: 'bookmark-1',
        liveKeyCount: 1,
        records: [],
      });
    case 'gnosis.replaceSettingRecord':
      return okOutcome({
        wikiId: typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A,
        settingKey: typeof rec.settingKey === 'string' ? rec.settingKey : 'k',
        schemaId: typeof rec.schemaId === 'string' ? rec.schemaId : 's',
        version: typeof rec.version === 'number' ? rec.version : 1,
        bookmark: 'bookmark-2',
        value: (rec.value as Record<string, unknown>) ?? {},
      });
    case 'gnosis.retireSettingKey':
      return okOutcome({
        wikiId: typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A,
        settingKey: typeof rec.settingKey === 'string' ? rec.settingKey : 'k',
        bookmark: 'bookmark-3',
      });
    case 'backup.writeSnapshot':
      return okOutcome({
        status: 'written',
        snapshot: {
          snapshotId: 'snap-1',
          repositoryId: typeof rec.repositoryId === 'string' ? rec.repositoryId : 'repo-1',
          manifest: {
            manifestVersion: 1,
            repositoryId: typeof rec.repositoryId === 'string' ? rec.repositoryId : 'repo-1',
            wikiId,
            tenantId: authorityFromInput(input).tenantId,
            provenance: {
              wikiId,
              wikiName: 'Test Wiki',
              watermark: 'wm-1',
              format: 'provident-graph/1',
              formatVersion: 1,
              perItemRevisions: [],
              counts: { documents: 1, facts: 0, ignoredUnknown: 0 },
              capturedAt: '2026-01-01T00:00:00.000Z',
            },
            previousSnapshotId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          repositoryFormat: 'restic',
          chunking: 'content-defined',
          encryption: 'client-side',
          artifactDigest: 'artifact-digest',
        },
      });
    case 'backup.listSnapshots':
      return okOutcome({ items: [], nextCursor: null });
    case 'backup.verifySnapshot':
      return okOutcome({
        snapshotId: typeof rec.snapshotId === 'string' ? rec.snapshotId : 'snap-1',
        verified: true,
        repositoryFormat: 'restic',
        manifest: {
          manifestVersion: 1,
          repositoryId: typeof rec.repositoryId === 'string' ? rec.repositoryId : 'repo-1',
          wikiId,
          tenantId: authorityFromInput(input).tenantId,
          provenance: {
            wikiId,
            wikiName: 'Test Wiki',
            watermark: 'wm-1',
            format: 'provident-graph/1',
            formatVersion: 1,
            perItemRevisions: [],
            counts: { documents: 1, facts: 0, ignoredUnknown: 0 },
            capturedAt: '2026-01-01T00:00:00.000Z',
          },
          affectedWikiIds: [wikiId],
          previousSnapshotId: null,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        checkedAt: '2026-01-01T00:00:00.000Z',
      });
    case 'backup.pruneSnapshots':
      return okOutcome({
        mode: 'explicit_snapshots',
        repositoryId: typeof rec.repositoryId === 'string' ? rec.repositoryId : 'repo-1',
        deletedSnapshotIds: Array.isArray(rec.snapshotIds) ? (rec.snapshotIds as string[]) : [],
        remainingSnapshotCount: 0,
        repacked: true,
        residueVerified: true,
        keyGenerationRotated: false,
      });
    case 'backup.restoreStore': {
      const restoreId = typeof rec.restoreId === 'string' ? rec.restoreId : 'restore-1';
      const snapshotId = typeof rec.snapshotId === 'string' ? rec.snapshotId : 'snap-1';
      const repositoryId = typeof rec.repositoryId === 'string' ? rec.repositoryId : 'repo-1';
      const affected = [wikiId];
      return okOutcome({
        restoreId,
        repositoryId,
        snapshotId,
        wikiId,
        affectedWikiIds: affected,
        scope: 'whole_store',
        state: 'quarantined',
        quarantine: {
          restoreId,
          repositoryId,
          snapshotId,
          wikiId,
          affectedWikiIds: affected,
          state: 'quarantined',
          durable: true,
          persistedAt: '2026-01-01T00:00:00.000Z',
        },
        provenance: {
          wikiId,
          wikiName: 'Test Wiki',
          watermark: 'wm-restored',
          format: 'provident-graph/1',
          formatVersion: 1,
          perItemRevisions: [],
          counts: { documents: 1, facts: 0, ignoredUnknown: 0 },
          capturedAt: '2026-01-01T00:00:00.000Z',
        },
        restoredAt: '2026-01-01T00:00:00.000Z',
      });
    }
    case 'backup.getRestoreStatus': {
      const restoreId = typeof rec.restoreId === 'string' ? rec.restoreId : 'restore-1';
      const snapshotId = 'snap-1';
      const repositoryId = 'repo-1';
      const quarantine = {
        restoreId,
        repositoryId,
        snapshotId,
        wikiId,
        affectedWikiIds: [wikiId],
        state: 'quarantined',
        durable: true,
        persistedAt: '2026-01-01T00:00:00.000Z',
      };
      const provenance = {
        wikiId,
        wikiName: 'Test Wiki',
        watermark: 'wm-restored',
        format: 'provident-graph/1',
        formatVersion: 1,
        perItemRevisions: [],
        counts: { documents: 1, facts: 0, ignoredUnknown: 0 },
        capturedAt: '2026-01-01T00:00:00.000Z',
      };
      return okOutcome({
        restoreId,
        snapshotId,
        wikiId,
        affectedWikiIds: [wikiId],
        quarantinedWikiIds: [wikiId],
        reconciledWikiIds: [],
        quarantine,
        restoreAuthorization: {
          restoreAuthorityId: 'restore-authority-1',
          restoreId,
          affectedWikiIds: [wikiId],
          authorityKind: 'system_operator',
          issuedAt: '2026-01-01T00:00:00.000Z',
          expiresAt: '2099-01-01T00:00:00.000Z',
          state: 'active',
        },
        restoreResult: {
          restoreId,
          repositoryId,
          snapshotId,
          wikiId,
          affectedWikiIds: [wikiId],
          scope: 'whole_store',
          state: 'quarantined',
          quarantine,
          provenance,
          restoredAt: '2026-01-01T00:00:00.000Z',
        },
        createdAt: '2026-01-01T00:00:00.000Z',
      });
    }
    case 'backup.reconcileRestore':
      return okOutcome({
        restoreId: typeof rec.restoreId === 'string' ? rec.restoreId : 'restore-1',
        wikiId,
        state: 'reconciled',
        reconciledAt: '2026-01-01T00:00:00.000Z',
      });
    case 'catalog.rebuildCatalog':
      return okOutcome({
        wikiId,
        tenantId: authorityFromInput(input).tenantId,
        watermark: 'wm-1',
        format: 'provident-graph/1',
        formatVersion: 1,
        generation: 2,
        indexedDocuments: 1,
        indexedFacts: 0,
        ignoredUnknown: 0,
        quarantine: { wikiId, state: 'active' },
      });
    case 'catalog.syncCatalogChanges':
      return okOutcome({
        wikiId,
        feedCursor: 'cursor-2',
        changed: true,
        state: {
          wikiId,
          tenantId: authorityFromInput(input).tenantId,
          watermark: 'wm-1',
          format: 'provident-graph/1',
          formatVersion: 1,
          generation: 2,
          indexedDocuments: 1,
          indexedFacts: 0,
          ignoredUnknown: 0,
          quarantine: { wikiId, state: 'active' },
        },
      });
    case 'catalog.getCatalogState':
      return okOutcome({
        wikiId,
        tenantId: authorityFromInput(input).tenantId,
        watermark: 'wm-1',
        format: 'provident-graph/1',
        formatVersion: 1,
        generation: 2,
        quarantine: { wikiId, state: 'active' },
        publicProjection: { projected: false },
      });
    case 'catalog.queryCatalogPrivate':
      return okOutcome({
        wikiId,
        tier: 'private',
        watermark: 'wm-1',
        items: [
          {
            kind: 'document',
            itemId: 'doc-1',
            revision: 'r1',
            watermark: 'wm-1',
            payload: { text: 'private-body-secret' },
            embedding: [0.1, 0.2],
          },
        ],
        total: 1,
      });
    case 'catalog.queryCatalogPublic':
      return okOutcome({
        wikiId,
        tier: 'public',
        watermark: 'wm-1',
        items: [
          {
            kind: 'document',
            itemId: 'doc-1',
            revision: 'r1',
            watermark: 'wm-1',
            payload: { text: 'public body' },
            ...(rec.includeVectors === true ? { embedding: [0.1, 0.2] } : {}),
          },
        ],
        total: 1,
      });
    case 'catalog.applyRestoreQuarantineDirective': {
      const directive = rec.directive as Record<string, unknown> | undefined;
      const affected = Array.isArray(directive?.affectedWikiIds)
        ? (directive?.affectedWikiIds as string[])
        : [wikiId];
      return okOutcome(
        affected.map((w) => ({
          wikiId: w,
          state: 'quarantined',
          since: '2026-01-01T00:00:00.000Z',
        })),
      );
    }
    case 'catalog.quarantineWikiCatalog':
      return okOutcome({ wikiId, state: 'quarantined', since: '2026-01-01T00:00:00.000Z' });
    case 'catalog.reconcileWikiQuarantine':
      return okOutcome({ wikiId, state: 'active' });
    case 'publication.getPublicationState':
    case 'publication.transitionPublication':
    case 'publication.reprojectPublishedWiki': {
      const toPublished = rec.to === 'published';
      return okOutcome({
        wikiId,
        tenantId: authorityFromInput(input).tenantId,
        state: toPublished && rec.step === 'complete' ? 'published' : 'private',
        encryptionLevel: authorityFromInput(input).encryptionLevel,
        revision: 1,
        pendingTransition: null,
        closure: { state: 'open', tombstoned: false, publicationRevision: 1 },
        publicProjection: { state: 'none' },
        factSheet: { state: 'none' },
        deletion: null,
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    }
    case 'publication.checkPublicationGate':
      return okOutcome({
        allowed: true,
        wikiId,
        path: typeof rec.path === 'string' ? rec.path : 'searchability',
        publicationRevision: 1,
      });
    case 'publication.checkPublicPublicationGate':
      return okOutcome({
        allowed: true,
        wikiId,
        path: typeof rec.path === 'string' ? rec.path : 'vector_egress',
        publicationRevision: 1,
      });
    case 'publication.checkPublicAvailability':
      return okOutcome({ publiclyAvailable: true, wikiId, publicationRevision: 1 });
    case 'publication.getPublicationTombstone':
      return okOutcome({
        wikiId,
        tenantId: wikiId === WIKI_B ? TENANT_B : TENANT_A,
        tombstoned: false,
        publicationRevision: 1,
      });
    case 'publication.gateCitation':
      return okOutcome({
        wikiId,
        factSheetRef: 'fs-1',
        factSheetState: 'ready',
        citable: true,
        publicationRevision: 1,
      });
    case 'publication.getPublicFactSheet':
      return okOutcome({
        wikiId,
        factSheetRef: 'fs-1',
        state: 'ready',
        citable: true,
        watermark: 'wm-1',
        projectedAt: '2026-01-01T00:00:00.000Z',
        publicationRevision: 1,
      });
    case 'publication.pullPublishedChanges':
    case 'publication.pullPublicPublishedChanges':
      return okOutcome({
        wikiId,
        events: [
          {
            wikiId,
            cursor: 'cursor-1',
            sequence: 1,
            kind: 'document.updated',
            revision: 'r2',
            enqueuedAt: '2026-01-01T00:00:00.000Z',
            releasedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        nextCursor: 'cursor-1',
        hasMore: false,
      });
    case 'publication.resyncPublishedFeed':
      return okOutcome({ wikiId, headCursor: 'head-1', sequence: 1 });
    case 'publication.getPublicPublishedFeedBaseline':
      return okOutcome({ wikiId, headCursor: null, sequence: 0 });
    case 'publication.pullNotificationBatches':
      return okOutcome({
        batches: [
          {
            batchId: 'batch-1',
            wikiId,
            events: [],
            createdAt: '2026-01-01T00:00:00.000Z',
            deliverAfter: '2026-01-01T00:05:00.000Z',
          },
        ],
      });
    case 'publication.requestWikiDeletion':
    case 'publication.runDeletionSweep':
    case 'publication.finalizeWikiDeletion':
    case 'publication.getDeletionSweepStatus':
      return okOutcome(DEFAULT_DELETION_STATUS(wikiId, authorityFromInput(input).tenantId));
    case 'publication.recordTombstonePropagation': {
      const status = DEFAULT_DELETION_STATUS(wikiId, authorityFromInput(input).tenantId);
      return okOutcome({
        ...status,
        tombstonePropagation: typeof rec.propagation === 'string' ? rec.propagation : 'propagated',
        ...(typeof rec.auditRef === 'string' ? { tombstoneAuditRef: rec.auditRef } : {}),
      });
    }
    case 'publication.closePublicGatesForRestore': {
      const affected = Array.isArray(rec.affectedWikiIds)
        ? (rec.affectedWikiIds as string[])
        : [WIKI_A];
      return okOutcome({
        directiveId: 'gate-directive-1',
        restoreId: typeof rec.restoreId === 'string' ? rec.restoreId : 'restore-1',
        affectedWikiIds: affected,
        closedWikiIds: affected,
        pendingWikiIds: [],
        complete: true,
        persistedAt: '2026-01-01T00:00:00.000Z',
      });
    }
    case 'publication.releaseRestorePublicGate':
      return okOutcome({
        restoreId: typeof rec.restoreId === 'string' ? rec.restoreId : 'restore-1',
        wikiId,
        closureState: 'open',
        released: true,
      });
    case 'discovery.advertiseWiki':
    case 'discovery.withdrawWiki':
    case 'discovery.getDiscoveryRecord':
      return okOutcome({
        wikiId,
        tenantId: authorityFromInput(input).tenantId,
        state:
          method === 'advertiseWiki'
            ? 'advertised'
            : method === 'withdrawWiki'
              ? 'withdrawn'
              : 'not_advertised',
        advertiseVectors: method === 'advertiseWiki' ? rec.advertiseVectors === true : false,
        publicationRevision: 1,
      });
    case 'interlink.revalidateReferences':
      return okOutcome({ wikiId, items: [] });
    case 'interlink.createLiveLink':
    case 'interlink.createCopy':
    case 'interlink.continueCopy':
    case 'interlink.resolveReference':
    case 'interlink.resyncLiveLink':
    case 'interlink.revokeLiveLink':
      return okOutcome(referenceRecord(rec, method));
    case 'interlink.resolveCapabilityLink':
      return okOutcome({
        ownership: 'source_owned',
        reference: referenceRecord(rec, 'resolveCapabilityLink'),
        grantId: 'grant-1',
        sharedWikiId: typeof rec.sharedWikiId === 'string' ? rec.sharedWikiId : WIKI_A,
        scope: 'read',
        role: 'viewer',
        leakDisclosure: liveLinkDisclosure(),
      });
    case 'interlink.pullLiveUpdate':
      return okOutcome({
        referenceId: typeof rec.referenceId === 'string' ? rec.referenceId : 'ref-1',
        end: rec.end === 'target' ? 'target' : 'source',
        deliveries: [],
        nextCursor: null,
        hasMore: false,
        delivery: { state: 'idle', attempts: 0 },
        liveLink: {
          subscriptionId: 'sub-1',
          changeTriggers: 'either_end',
          source: { end: 'source', cursor: null, lastDeliveredSequence: 0, delivery: { state: 'idle', attempts: 0 } },
          target: { end: 'target', cursor: null, lastDeliveredSequence: 0, delivery: { state: 'idle', attempts: 0 } },
        },
      });
    case 'interlink.issueCapabilityLinkGrant':
      return okOutcome({
        ownership: 'source_owned',
        binding: {
          ownership: 'source_owned',
          bindingId: 'binding-link-1',
          referenceId: typeof rec.referenceId === 'string' ? rec.referenceId : 'ref-1',
          sharedWikiId: wikiId,
          grantId: 'grant-1',
          scope: 'read',
          state: 'active',
          issuedByAccountId: 'acct-owner',
          issuedAt: '2026-01-01T00:00:00.000Z',
        },
        token: 'cap-link-token-one-time-secret',
      });
    case 'interlink.revokeCapabilityLinkGrant':
      return okOutcome({
        ownership: 'source_owned',
        bindingId: typeof rec.bindingId === 'string' ? rec.bindingId : 'binding-link-1',
        referenceId: 'ref-1',
        sharedWikiId: wikiId,
        grantId: 'grant-1',
        scope: 'read',
        state: 'revoked',
        issuedByAccountId: 'acct-owner',
        issuedAt: '2026-01-01T00:00:00.000Z',
        revokedAt: '2026-01-01T00:00:00.000Z',
        revokedByAccountId: 'acct-owner',
      });
    case 'interlink.listReferences':
      return okOutcome({ wikiId, items: [] });
    case 'interlink.listCapabilityLinkGrants':
      return okOutcome({ wikiId, items: [] });
    case 'crossInstance.fetchPublishedCatalogPage':
      return okOutcome({
        targetWikiId: typeof rec.targetWikiId === 'string' ? rec.targetWikiId : WIKI_B,
        items: [],
        nextCursor: null,
        hasMore: false,
      });
    case 'crossInstance.fetchPublishedChanges':
      return okOutcome({
        targetWikiId: typeof rec.targetWikiId === 'string' ? rec.targetWikiId : WIKI_B,
        events: [],
        nextCursor: null,
        hasMore: false,
      });
    case 'crossInstance.checkPublicGate':
      return okOutcome({
        allowed: true,
        wikiId: typeof rec.targetWikiId === 'string' ? rec.targetWikiId : WIKI_B,
        path: typeof rec.path === 'string' ? rec.path : 'searchability',
        publicationRevision: 1,
      });
    case 'crossInstance.fetchTargetAuthority':
      return okOutcome(
        ownerAuthority({
          wikiId: typeof rec.targetWikiId === 'string' ? rec.targetWikiId : WIKI_B,
          tenantId: typeof rec.targetTenantId === 'string' ? rec.targetTenantId : TENANT_B,
          authorityRef: 'remote-auth-ref',
          role: 'viewer',
        }),
      );
    case 'crossInstance.getRemoteAvailability':
      return okOutcome({
        targetWikiId: typeof rec.targetWikiId === 'string' ? rec.targetWikiId : WIKI_B,
        targetTenantId: typeof rec.targetTenantId === 'string' ? rec.targetTenantId : TENANT_B,
        publiclyAvailable: true,
        tombstoned: false,
        publicationRevision: 1,
      });
    case 'deployment.validateDeploymentProfile':
      return okOutcome(validatedProfile(typeof rec.mode === 'string' ? (rec.mode as 'managed' | 'self_instantiated') : 'managed'));
    case 'deployment.auditProcessSeam':
      return okOutcome(processSeamAudit());
    case 'deployment.runLicenceLint':
      return okOutcome(licenceLintReport());
    case 'deployment.resolveTenantPlacement': {
      const profile = (rec.profile as ValidatedDeploymentProfile | undefined) ?? validatedProfile();
      const requested = typeof rec.requestedRegion === 'string' ? rec.requestedRegion : undefined;
      return okOutcome({
        __brand: 'TenantPlacement',
        region: requested ?? profile.regionPolicy.defaultRegion ?? 'us-east',
        regionPolicyDigest: profile.regionPolicy.policyDigest,
        databaseIsolation: 'one_database_per_tenant_shared_cluster',
        instanceRevisitPolicy: profile.instanceRevisitPolicy,
      });
    }
    case 'deployment.coordinateTenantDeletionRequest':
      return okOutcome({
        tenant: {
          tenantId: typeof rec.tenantId === 'string' ? rec.tenantId : TENANT_A,
          wikiId,
          region: 'us-east',
          databaseId: 'db-locator-secret-one-time',
          state: 'deletion_requested',
          createdAt: '2026-01-01T00:00:00.000Z',
          deletionRequestedAt: '2026-01-01T00:00:00.000Z',
        },
        posture: {
          tenantId: typeof rec.tenantId === 'string' ? rec.tenantId : TENANT_A,
          tenantState: 'deletion_requested',
          deletionProof: 'drop_tenant_database',
          databaseDropProvable: true,
          retentionWindowDays: 30,
          retentionWindowConfigurable: true,
          softDeleteWindow: 'retention_window_days',
          earliestFinalizeAt: '2026-01-31T00:00:00.000Z',
          hardDeleteTiming: 'after_retention_window',
          keyRotationTiming: 'after_retention_window',
          backupGenerationSweepTiming: 'after_retention_window',
          repositoryRotationTiming: 'after_retention_window',
          rotationSequence: ['hard_delete', 'key_rotation', 'repository_rotation'],
          sweepCompletionSemantics: 'publication_owned_tombstone_propagation',
          tombstoneEvidence: 'publication_owned',
          keyHierarchy: validatedProfile().repositoryKeyHierarchy,
          sweepTargets: ['catalog_projections', 'backup_generations'],
        },
      });
    case 'deployment.verifyTenantProvisioning':
      return okOutcome({
        tenantId: typeof rec.tenantId === 'string' ? rec.tenantId : TENANT_A,
        wikiId: typeof rec.wikiId === 'string' ? rec.wikiId : WIKI_A,
        tenantState: 'active',
        region: 'us-east',
        regionPolicyDigest: 'region-digest',
        databaseLocatorPresent: true,
        encryptionLevel: 'client_escrow_wrapped',
        keyState: 'active',
        escrowPresent: true,
        deletionProof: 'drop_tenant_database',
        instanceRevisitPolicy: validatedProfile().instanceRevisitPolicy,
        backupOnly: false,
        publicationEligible: false,
      });
    case 'deployment.getKeyEscrowPosture':
    case 'deployment.recoverEscrowKey':
    case 'deployment.coordinateKeyRotation':
    case 'deployment.getDeletionRotationPosture':
    case 'deployment.auditDiscoveryEvidence':
    case 'deployment.redactStructuredLog':
      return okOutcome({});
    default:
      return okOutcome({});
  }
}

function liveLinkDisclosure() {
  return {
    kind: 'live_link',
    existenceLeak: 'disclosed',
    livenessLeak: 'disclosed',
    eventDelivery: 'real_time_outbox',
    changeEventMaxDelaySeconds: 0,
    notificationDelivery: 'batched',
    notificationBatchDelaySeconds: 300,
    exceptionRef: 'EX-04',
  };
}

function referenceRecord(rec: Record<string, unknown>, method: string) {
  const isCopy = method === 'createCopy' || method === 'continueCopy' || method === 'createLiveLink' && rec.kind === 'copy';
  const referenceId = typeof rec.referenceId === 'string' ? rec.referenceId : 'ref-1';
  const sourceWikiId = typeof rec.sourceWikiId === 'string' ? rec.sourceWikiId : WIKI_A;
  const targetWikiId = typeof rec.targetWikiId === 'string' ? rec.targetWikiId : WIKI_B;
  return {
    referenceId,
    tenantId: TENANT_A,
    sourceWikiId,
    targetWikiId,
    kind: isCopy ? 'copy' : 'live_link',
    direction: 'local_to_remote',
    state: 'active',
    createdByAccountId: 'acct-owner',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    leakDisclosure: isCopy
      ? {
          kind: 'copy',
          existenceLeak: 'none_beyond_publication',
          livenessLeak: 'none',
          livenessChannel: 'none',
          eventDelivery: 'none',
          notificationDelivery: 'not_applicable',
        }
      : liveLinkDisclosure(),
    ...(isCopy
      ? {
          copy: {
            copiedWikiId: WIKI_A,
            query: (rec.query as Record<string, unknown>) ?? {},
            items: [],
            capturedAt: '2026-01-01T00:00:00.000Z',
            hasMore: false,
            nextSourceCursor: null,
            complete: true,
            livenessChannel: 'none',
            notificationDelivery: 'not_applicable',
          },
        }
      : {
          liveLink: {
            subscriptionId: 'sub-1',
            changeTriggers: 'either_end',
            source: { end: 'source', cursor: null, lastDeliveredSequence: 0, delivery: { state: 'idle', attempts: 0 } },
            target: { end: 'target', cursor: null, lastDeliveredSequence: 0, delivery: { state: 'idle', attempts: 0 } },
          },
        }),
  };
}

function makePort(port: string, methods: readonly string[], harnessRef: { current?: ServiceHarness }): Record<string, Function> {
  const out: Record<string, Function> = {};
  for (const method of methods) {
    out[method] = async (input: unknown) => {
      const h = harnessRef.current;
      if (h) {
        h.calls[port]?.push({ port, method, input });
        const override = h.overrides.get(`${port}.${method}`);
        if (override) return override(input, h);
      }
      return defaultHandlers(port, method, input, harnessRef.current);
    };
  }
  return out;
}

export function createServiceHarness(): ServiceHarness {
  const harnessRef: { current?: ServiceHarness } = {};
  const calls: Record<string, Array<{ port: string; method: string; input: unknown }>> = {};
  const overrides = new Map<string, OverrideHandler>();
  const logSink = new MemorySink();
  const tenantDatabaseIdDisclosed = new Set<string>();
  const profile = validatedProfile();
  const seamAudit = processSeamAudit();

  const identity = makePort('identity', [
    'createLocalAccount',
    'authenticateLocalAccount',
    'authenticateDeviceToken',
    'beginOidcAuthorization',
    'authenticateOidcCallback',
    'linkOidcSubject',
    'enrollDevice',
    'revokeDevice',
    'enrollSecondFactor',
    'revokeSecondFactor',
    'provisionTenantWiki',
    'getTenantRecord',
    'resolveAuthority',
    'authorizeAction',
    'liftWikiEncryption',
    'authorizeSystemRestore',
    'setWikiAclRow',
    'revokeWikiAclRow',
    'getAclRow',
    'issueCapabilityGrant',
    'verifyCapabilityGrant',
    'revokeCapabilityGrant',
    'issueCrossTenantCapabilityBinding',
    'verifyCrossTenantCapabilityBinding',
    'resolveCrossTenantTargetAuthority',
    'revokeCrossTenantCapabilityBinding',
    'requestTenantDeletion',
    'finalizeTenantDeletion',
  ], harnessRef) as unknown as IdentityPort;
  const keyCustody = makePort('keyCustody', [
    'initializeWikiKey',
    'getKeyRecord',
    'releaseEscrowKey',
    'issueRepositoryKeyCapability',
    'redeemRepositoryKeyCapability',
    'destroyWikiKey',
  ], harnessRef) as unknown as KeyCustodyPort;
  const gnosis = makePort('gnosis', [
    'pullExportSnapshot',
    'pullChangeBatch',
    'readWikiSettings',
    'replaceSettingRecord',
    'retireSettingKey',
  ], harnessRef) as unknown as GnosisExportPort;
  const backup = makePort('backup', [
    'writeSnapshot',
    'verifySnapshot',
    'listSnapshots',
    'pruneSnapshots',
    'restoreStore',
    'getRestoreStatus',
    'reconcileRestore',
  ], harnessRef) as unknown as BackupRepositoryPort;
  const catalog = makePort('catalog', [
    'indexCatalogItems',
    'rebuildCatalog',
    'syncCatalogChanges',
    'projectPublicCatalog',
    'queryCatalogPrivate',
    'queryCatalogPublic',
    'quarantineWikiCatalog',
    'applyRestoreQuarantineDirective',
    'reconcileWikiQuarantine',
    'markWikiDeleting',
    'deleteWikiCatalog',
    'finalizeWikiCatalogDeletion',
    'getCatalogState',
  ], harnessRef) as unknown as CatalogPort;
  const publication = makePort('publication', [
    'getPublicationState',
    'transitionPublication',
    'checkPublicationGate',
    'checkPublicPublicationGate',
    'checkPublicAvailability',
    'getPublicationTombstone',
    'recordTombstonePropagation',
    'reprojectPublishedWiki',
    'gateCitation',
    'getPublicFactSheet',
    'pullPublishedChanges',
    'pullPublicPublishedChanges',
    'getPublicPublishedFeedBaseline',
    'resyncPublishedFeed',
    'pullNotificationBatches',
    'requestWikiDeletion',
    'runDeletionSweep',
    'finalizeWikiDeletion',
    'getDeletionSweepStatus',
    'closePublicGatesForRestore',
    'releaseRestorePublicGate',
  ], harnessRef) as unknown as PublicationPort;
  const discovery = makePort('discovery', [
    'advertiseWiki',
    'withdrawWiki',
    'getDiscoveryRecord',
  ], harnessRef) as unknown as DiscoveryPort;
  const interlink = makePort('interlink', [
    'createLiveLink',
    'createCopy',
    'continueCopy',
    'resolveReference',
    'resolveCapabilityLink',
    'pullLiveUpdate',
    'resyncLiveLink',
    'revokeLiveLink',
    'revalidateReferences',
    'issueCapabilityLinkGrant',
    'revokeCapabilityLinkGrant',
    'listReferences',
    'listCapabilityLinkGrants',
  ], harnessRef) as unknown as InterlinkPort;
  const crossInstance = makePort('crossInstance', [
    'fetchPublishedCatalogPage',
    'fetchPublishedChanges',
    'checkPublicGate',
    'fetchTargetAuthority',
    'getRemoteAvailability',
  ], harnessRef) as unknown as CrossInstanceTransportPort;
  const deployment = makePort('deployment', [
    'validateDeploymentProfile',
    'resolveTenantPlacement',
    'verifyTenantProvisioning',
    'getKeyEscrowPosture',
    'recoverEscrowKey',
    'coordinateKeyRotation',
    'runLicenceLint',
    'auditProcessSeam',
    'getDeletionRotationPosture',
    'coordinateTenantDeletionRequest',
    'auditDiscoveryEvidence',
    'redactStructuredLog',
  ], harnessRef) as unknown as DeploymentLicenceSurface;

  for (const port of [
    'identity',
    'keyCustody',
    'gnosis',
    'backup',
    'catalog',
    'publication',
    'discovery',
    'interlink',
    'crossInstance',
    'deployment',
  ]) {
    calls[port] = [];
  }

  const harness: ServiceHarness = {
    calls,
    overrides,
    logSink,
    tenantDatabaseIdDisclosed,
    identity,
    keyCustody,
    gnosis,
    backup,
    catalog,
    publication,
    discovery,
    interlink,
    crossInstance,
    deployment,
    profile,
    seamAudit,
    override(fullMethod, handler) {
      overrides.set(fullMethod, handler);
    },
    callsFor(port, method) {
      return (calls[port] ?? []).filter((c) => c.method === method).map((c) => c.input);
    },
    createApi(options = {}) {
      return createServiceApi({
        identity,
        keyCustody,
        gnosis,
        backup,
        catalog,
        publication,
        discovery,
        interlink,
        crossInstance,
        deployment,
        profile,
        seamAudit,
        logSink,
        clock: options.clock ?? { now: () => '2026-01-01T00:00:00.000Z' },
        ...(options.limits ? { limits: options.limits as never } : {}),
        ...(options.rateLimitPolicy ? { rateLimitPolicy: options.rateLimitPolicy } : {}),
        ...(options.production !== undefined ? { production: options.production } : {}),
        ...(options.peerAuthToken !== undefined ? { peerAuthToken: options.peerAuthToken } : {}),
        ...(options.peerAuthHeader !== undefined ? { peerAuthHeader: options.peerAuthHeader } : {}),
        ...(options.peerAuthScheme !== undefined ? { peerAuthScheme: options.peerAuthScheme } : {}),
        ...(options.allowUnauthenticatedPeer !== undefined ? { allowUnauthenticatedPeer: options.allowUnauthenticatedPeer } : {}),
      });
    },
    async createApiAsync(options = {}) {
      if (options.profileInput !== undefined) {
        return createServiceApi({
          identity,
          keyCustody,
          gnosis,
          backup,
          catalog,
          publication,
          discovery,
          interlink,
          crossInstance,
          deployment,
          logSink,
          clock: options.clock ?? { now: () => '2026-01-01T00:00:00.000Z' },
          profileInput: options.profileInput as never,
          ...(options.limits ? { limits: options.limits as never } : {}),
          ...(options.rateLimitPolicy ? { rateLimitPolicy: options.rateLimitPolicy } : {}),
          ...(options.production !== undefined ? { production: options.production } : {}),
          ...(options.peerAuthToken !== undefined ? { peerAuthToken: options.peerAuthToken } : {}),
          ...(options.peerAuthHeader !== undefined ? { peerAuthHeader: options.peerAuthHeader } : {}),
          ...(options.peerAuthScheme !== undefined ? { peerAuthScheme: options.peerAuthScheme } : {}),
          ...(options.allowUnauthenticatedPeer !== undefined ? { allowUnauthenticatedPeer: options.allowUnauthenticatedPeer } : {}),
        });
      }
      return createServiceApi({
        identity,
        keyCustody,
        gnosis,
        backup,
        catalog,
        publication,
        discovery,
        interlink,
        crossInstance,
        deployment,
        profile,
        seamAudit,
        logSink,
        clock: options.clock ?? { now: () => '2026-01-01T00:00:00.000Z' },
        ...(options.limits ? { limits: options.limits as never } : {}),
        ...(options.rateLimitPolicy ? { rateLimitPolicy: options.rateLimitPolicy } : {}),
        ...(options.production !== undefined ? { production: options.production } : {}),
        ...(options.peerAuthToken !== undefined ? { peerAuthToken: options.peerAuthToken } : {}),
        ...(options.peerAuthHeader !== undefined ? { peerAuthHeader: options.peerAuthHeader } : {}),
        ...(options.peerAuthScheme !== undefined ? { peerAuthScheme: options.peerAuthScheme } : {}),
        ...(options.allowUnauthenticatedPeer !== undefined ? { allowUnauthenticatedPeer: options.allowUnauthenticatedPeer } : {}),
      });
    },
  };
  harnessRef.current = harness;
  return harness;
}

export function parsedRequest(input: {
  readonly operation: ParsedServiceRequest['operation'];
  readonly surface?: 'http' | 'mcp';
  readonly method?: ParsedServiceRequest['method'];
  readonly params?: Record<string, unknown>;
  readonly credential?: ParsedServiceRequest['credential'];
  readonly targetWikiId?: string;
}): ParsedServiceRequest {
  return {
    ctx: {
      requestId: 'req-1',
      correlationId: 'corr-1',
      surface: input.surface ?? 'http',
    },
    operation: input.operation,
    method: input.method ?? 'POST',
    ...(input.credential !== undefined ? { credential: input.credential } : {}),
    ...(input.targetWikiId !== undefined ? { targetWikiId: input.targetWikiId } : {}),
    params: input.params ?? {},
    body: input.params ?? {},
    receivedAt: '2026-01-01T00:00:00.000Z',
  };
}
