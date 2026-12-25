// Internal wiring module for identity-tenancy. This module is not a public
// entry point: sibling components must integrate only through the public
// factory in composition.ts (or type-only imports from ports/).

import {
  createIdSource,
  systemClock,
  type Clock,
  type IdSource,
  type TokenSource,
} from '../shared/clock.ts';
import { InMemoryLogger, type StructuredLogger } from '../shared/logging.ts';
import { AccountService } from './auth/accounts.ts';
import { DeviceTokenService } from './auth/device-tokens.ts';
import { OidcAuthorizationStore } from './auth/oidc-authorization.ts';
import {
  OidcRelyingParty,
  type OidcCallbackVerifier,
} from './auth/oidc-relying-party.ts';
import { SecondFactorService, type SecondFactorVerifier } from './auth/second-factor.ts';
import { AclService } from './authority/acl.ts';
import { Authorizer } from './authority/authorizer.ts';
import { RestoreAuthorityService } from './authority/restore-authority.ts';
import { CrossTenantBindingService } from './capability/cross-tenant-bindings.ts';
import { CapabilityGrantService } from './capability/grants.ts';
import { systemTokenSource } from './crypto.ts';
import {
  NoFaultInjector,
  OperationGuard,
  type FaultInjector,
} from './guards.ts';
import { EscrowService } from './keys/escrow.ts';
import { KeyRecordStore } from './keys/key-records.ts';
import { RepositoryKeyService } from './keys/repository-keys.ts';
import { ComponentLogger } from './logging/redacted-events.ts';
import type { IdentityPort } from './ports/identity-port.ts';
import type { KeyCustodyPort } from './ports/key-custody-port.ts';
import { InMemoryControlPlaneStore } from './storage/control-plane.ts';
import {
  InMemoryTenantDbRouter,
  RouterProvisioningAdapter,
  type ProvisioningAdapter,
} from './storage/tenant-db.ts';
import { EncryptionLiftService } from './tenancy/encryption-lift.ts';
import { TenantProvisioner, type RegionPolicy } from './tenancy/provisioning.ts';
import { TenantRegistry } from './tenancy/tenant-registry.ts';

export interface OperatorSeed {
  readonly login: string;
  readonly password: string;
  readonly displayName?: string;
}

export interface OidcProviderConfig {
  readonly providerId: string;
  readonly verifier: OidcCallbackVerifier;
}

export interface IdentityTenancyOptions {
  readonly clock?: Clock;
  readonly idSource?: IdSource;
  readonly tokenSource?: TokenSource;
  readonly loggerSink?: StructuredLogger;
  readonly faultInjector?: FaultInjector;
  readonly rateLimitPerMinute?: number;
  readonly requestTimeoutMs?: number;
  readonly retentionWindowDays?: number;
  readonly regionPolicy?: RegionPolicy;
  readonly provisioningAdapter?: ProvisioningAdapter;
  readonly oidcVerifier?: OidcCallbackVerifier;
  readonly configuredOidcProviders?: readonly string[];
  readonly oidcProviders?: readonly OidcProviderConfig[];
  readonly secondFactorVerifier?: SecondFactorVerifier;
  readonly repositoryMasterKey?: string;
  readonly operatorAccounts?: readonly OperatorSeed[];
}

export interface IdentityTenancyTestOptions {
  readonly deviceTtlMs?: number;
  readonly provisioningFault?: (step: string) => boolean;
  readonly finalizationFault?: (step: string) => boolean;
  readonly operationDelayMs?: number | ((operation: string) => number | undefined);
  readonly controlPlaneStore?: InMemoryControlPlaneStore;
  readonly tenantDbRouter?: InMemoryTenantDbRouter;
}

export interface IdentityTenancyInternal {
  readonly identityPort: IdentityPort;
  readonly keyCustodyPort: KeyCustodyPort;
  readonly controlPlane: InMemoryControlPlaneStore;
  readonly tenantDb: InMemoryTenantDbRouter;
  readonly logger: ComponentLogger;
  readonly logSink: StructuredLogger;
  readonly clock: Clock;
  readonly authorizer: Authorizer;
  readonly accounts: AccountService;
}

export async function buildIdentityTenancy(
  options: IdentityTenancyOptions & IdentityTenancyTestOptions = {},
): Promise<IdentityTenancyInternal> {
  if (
    typeof options.repositoryMasterKey !== 'string' ||
    options.repositoryMasterKey.trim().length === 0
  ) {
    throw new Error('repositoryMasterKey is required (deployment repository master key)');
  }
  const configuredProviderIds = new Set<string>();
  const providerConfigs: OidcProviderConfig[] = [];
  for (const provider of options.oidcProviders ?? []) {
    configuredProviderIds.add(provider.providerId);
    providerConfigs.push(provider);
  }
  for (const providerId of options.configuredOidcProviders ?? []) {
    configuredProviderIds.add(providerId);
    if (
      !providerConfigs.some((p) => p.providerId === providerId) &&
      options.oidcVerifier !== undefined
    ) {
      providerConfigs.push({ providerId, verifier: options.oidcVerifier });
    }
  }
  for (const providerId of configuredProviderIds) {
    if (!providerConfigs.some((p) => p.providerId === providerId)) {
      throw new Error(`oidc verifier is required for configured provider ${providerId}`);
    }
  }

  const clock = options.clock ?? systemClock;
  const idSource = options.idSource ?? createIdSource();
  const tokenSource = options.tokenSource ?? systemTokenSource;
  const logSink = options.loggerSink ?? new InMemoryLogger();
  const logger = new ComponentLogger(logSink);
  const guard = new OperationGuard(clock, logger, {
    ...(options.rateLimitPerMinute !== undefined
      ? { rateLimitPerMinute: options.rateLimitPerMinute }
      : {}),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
    ...(options.operationDelayMs !== undefined
      ? { operationDelayMs: options.operationDelayMs }
      : {}),
  });
  const faults = options.faultInjector ?? new NoFaultInjector();
  const store = options.controlPlaneStore ?? new InMemoryControlPlaneStore();
  const router = options.tenantDbRouter ?? new InMemoryTenantDbRouter();

  const accounts = new AccountService({ store, guard, logger, clock, idSource, tokenSource });
  const devices = new DeviceTokenService({
    store,
    accounts,
    guard,
    logger,
    clock,
    idSource,
    tokenSource,
    faults,
    ...(options.deviceTtlMs !== undefined ? { deviceTtlMs: options.deviceTtlMs } : {}),
  });
  const secondFactors = new SecondFactorService({
    store,
    accounts,
    guard,
    logger,
    clock,
    idSource,
    tokenSource,
    ...(options.secondFactorVerifier !== undefined
      ? { verifier: options.secondFactorVerifier }
      : {}),
  });
  const oidcAuthStore = new OidcAuthorizationStore({ store, clock, idSource, tokenSource });
  const oidc = new OidcRelyingParty({
    store,
    accounts,
    authStore: oidcAuthStore,
    guard,
    logger,
    clock,
    tokenSource,
    providers: providerConfigs,
    configuredProviders: [...configuredProviderIds],
    ...(options.oidcVerifier !== undefined ? { verifier: options.oidcVerifier } : {}),
  });
  const authorizer = new Authorizer({ store, router, accounts, guard, logger, clock, idSource });
  const acl = new AclService({ store, router, authorizer, guard, logger, clock });
  const grants = new CapabilityGrantService({
    store,
    router,
    authorizer,
    guard,
    logger,
    clock,
    idSource,
    tokenSource,
    faults,
  });
  const bindings = new CrossTenantBindingService({
    store,
    authorizer,
    guard,
    logger,
    clock,
    idSource,
    tokenSource,
    faults,
  });
  const repositoryKeys = new RepositoryKeyService({
    store,
    authorizer,
    secondFactors,
    guard,
    logger,
    clock,
    idSource,
    faults,
    masterKey: options.repositoryMasterKey,
  });
  const keys = new KeyRecordStore({
    store,
    authorizer,
    repositoryKeys,
    grants,
    bindings,
    guard,
    logger,
    clock,
    idSource,
    ...(options.retentionWindowDays !== undefined
      ? { retentionWindowDays: options.retentionWindowDays }
      : {}),
  });
  const escrow = new EscrowService({
    store,
    authorizer,
    secondFactors,
    guard,
    logger,
    clock,
    faults,
  });
  const adapter = options.provisioningAdapter ?? new RouterProvisioningAdapter(router);
  const provisioner = new TenantProvisioner({
    store,
    router,
    adapter,
    accounts,
    keys,
    guard,
    logger,
    clock,
    idSource,
    ...(options.regionPolicy !== undefined ? { regionPolicy: options.regionPolicy } : {}),
    ...(options.provisioningFault !== undefined
      ? { provisioningFault: options.provisioningFault }
      : {}),
  });
  const tenantRegistry = new TenantRegistry({
    store,
    router,
    adapter,
    authorizer,
    keys,
    bindings,
    guard,
    logger,
    clock,
    ...(options.retentionWindowDays !== undefined
      ? { retentionWindowDays: options.retentionWindowDays }
      : {}),
    ...(options.finalizationFault !== undefined
      ? { finalizationFault: options.finalizationFault }
      : {}),
  });
  const restoreAuthority = new RestoreAuthorityService({
    store,
    accounts,
    guard,
    logger,
    clock,
    idSource,
  });
  const encryptionLift = new EncryptionLiftService({
    store,
    authorizer,
    grants,
    repositoryKeys,
    guard,
    logger,
    clock,
    idSource,
  });

  for (const seed of options.operatorAccounts ?? []) {
    await accounts.createOperatorAccountInternal(seed);
  }

  const identityPort: IdentityPort = {
    createLocalAccount: (input) => accounts.createLocalAccount(input),
    authenticateLocalAccount: (input) => accounts.authenticateLocalAccount(input),
    authenticateDeviceToken: (input) => devices.authenticateDeviceToken(input),
    beginOidcAuthorization: (input) => oidc.beginOidcAuthorization(input),
    authenticateOidcCallback: (input) => oidc.authenticateOidcCallback(input),
    linkOidcSubject: (input) => oidc.linkOidcSubject(input),
    enrollDevice: (input) => devices.enrollDevice(input),
    revokeDevice: (input) => devices.revokeDevice(input),
    enrollSecondFactor: (input) => secondFactors.enrollSecondFactor(input),
    revokeSecondFactor: (input) => secondFactors.revokeSecondFactor(input),
    provisionTenantWiki: (input) => provisioner.provisionTenantWiki(input),
    getTenantRecord: (input) => tenantRegistry.getTenantRecord(input),
    resolveAuthority: (input) => authorizer.resolveAuthority(input),
    authorizeAction: (input) => authorizer.authorizeAction(input),
    liftWikiEncryption: (input) => encryptionLift.liftWikiEncryption(input),
    authorizeSystemRestore: (input) => restoreAuthority.authorizeSystemRestore(input),
    setWikiAclRow: (input) => acl.setWikiAclRow(input),
    revokeWikiAclRow: (input) => acl.revokeWikiAclRow(input),
    getAclRow: (input) => acl.getAclRow(input),
    issueCapabilityGrant: (input) => grants.issueCapabilityGrant(input),
    verifyCapabilityGrant: (input) => grants.verifyCapabilityGrant(input),
    revokeCapabilityGrant: (input) => grants.revokeCapabilityGrant(input),
    issueCrossTenantCapabilityBinding: (input) => bindings.issueCrossTenantCapabilityBinding(input),
    verifyCrossTenantCapabilityBinding: (input) =>
      bindings.verifyCrossTenantCapabilityBinding(input),
    resolveCrossTenantTargetAuthority: (input) =>
      bindings.resolveCrossTenantTargetAuthority(input),
    revokeCrossTenantCapabilityBinding: (input) =>
      bindings.revokeCrossTenantCapabilityBinding(input),
    requestTenantDeletion: (input) => tenantRegistry.requestTenantDeletion(input),
    finalizeTenantDeletion: (input) => tenantRegistry.finalizeTenantDeletion(input),
  };

  const keyCustodyPort: KeyCustodyPort = {
    initializeWikiKey: (input) => keys.initializeWikiKey(input),
    getKeyRecord: (input) => keys.getKeyRecord(input),
    releaseEscrowKey: (input) => escrow.releaseEscrowKey(input),
    issueRepositoryKeyCapability: (input) => repositoryKeys.issueRepositoryKeyCapability(input),
    redeemRepositoryKeyCapability: (input) => repositoryKeys.redeemRepositoryKeyCapability(input),
    destroyWikiKey: (input) => keys.destroyWikiKey(input),
  };

  return {
    identityPort,
    keyCustodyPort,
    controlPlane: store,
    tenantDb: router,
    logger,
    logSink,
    clock,
    authorizer,
    accounts,
  };
}

export interface IdentityTenancyConfigDiagnostics {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export function validateIdentityTenancyConfig(
  options: IdentityTenancyOptions,
): IdentityTenancyConfigDiagnostics {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (typeof options.repositoryMasterKey !== 'string' || options.repositoryMasterKey.trim().length === 0) {
    errors.push('repositoryMasterKey: persistent deployment repository master key is required');
  }
  if (options.regionPolicy === undefined) {
    errors.push('regionPolicy: validated deployment-licence region policy is required (provisioning fails closed)');
  }
  if (options.secondFactorVerifier === undefined) {
    errors.push('secondFactorVerifier: method-specific second-factor verifier is required (enrollment fails closed)');
  }
  const providerIds = new Set<string>();
  for (const provider of options.oidcProviders ?? []) {
    providerIds.add(provider.providerId);
    if (!provider.verifier || typeof provider.verifier.verify !== 'function') {
      errors.push(`oidcProviders.${provider.providerId}: verifier is required`);
    }
  }
  for (const providerId of options.configuredOidcProviders ?? []) {
    providerIds.add(providerId);
    const explicitlyConfigured = (options.oidcProviders ?? []).some(
      (provider) => provider.providerId === providerId && provider.verifier !== undefined,
    );
    if (!explicitlyConfigured && options.oidcVerifier === undefined) {
      errors.push(`configuredOidcProviders.${providerId}: injected verifier is required`);
    }
  }
  if (providerIds.size === 0) {
    warnings.push('oidcProviders: no OIDC relying-party providers configured; OIDC authorization start will refuse');
  }
  return { ok: errors.length === 0, errors, warnings };
}
