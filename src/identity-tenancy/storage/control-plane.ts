import { freezeClone } from '../clone.ts';
import {
  SECOND_FACTOR_PROOF_CACHE_MAX_PER_ACCOUNT,
  SECOND_FACTOR_PROOF_CACHE_TTL_MS,
} from '../constants.ts';
import { assertOperationActive } from '../operation-scope.ts';
import type {
  AccountRecord,
  AuthMethod,
  CapabilityGrantRecord,
  CrossTenantCapabilityBindingRecord,
  DeviceRecord,
  EncryptionLevel,
  OidcAuthorizationPurpose,
  OidcLinkRecord,
  RepositoryKeyOperation,
  RestoreAuthorization,
  Role,
  SecondFactorRecord,
  TenantRecord,
} from '../ports/identity-port.ts';
import type { KeyRecord, RepositoryKeySource } from '../ports/key-custody-port.ts';

export interface StoredAccount extends AccountRecord {
  readonly passwordHash: string;
}

export interface StoredSession {
  readonly sessionRef: string;
  readonly accountId: string;
  readonly authMethod: AuthMethod;
  readonly deviceId?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt?: string;
}

export interface StoredDevice extends DeviceRecord {
  readonly tokenHash: string;
}

export interface StoredSecondFactor extends SecondFactorRecord {
  readonly verifier: string;
}

export interface StoredOidcAuthorization {
  readonly authorizationId: string;
  readonly providerId: string;
  readonly purpose: OidcAuthorizationPurpose;
  readonly sessionRef?: string;
  readonly accountId?: string;
  readonly browserBindingHash: string;
  readonly stateHash: string;
  readonly nonceHash: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly consumedAt?: string;
}

export interface StoredTenantRecord extends TenantRecord {
  readonly databaseId: string;
}

export interface StoredWiki {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly name: string;
  readonly ownerAccountId: string;
  readonly encryptionLevel: EncryptionLevel;
  readonly region?: string;
  readonly keyId: string;
  readonly state: 'provisioning' | 'active' | 'deleted';
  readonly createdAt: string;
  readonly noEscrowHazardAcknowledged?: boolean;
}

export interface StoredAuthority {
  readonly authorityRef: string;
  readonly accountId: string;
  readonly authMethod: AuthMethod;
  readonly deviceId?: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly role: Role;
  readonly capabilityGrantId?: string;
  readonly bindingId?: string;
  readonly sessionRef?: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revokedAt?: string;
}

export interface StoredCapabilityGrant extends CapabilityGrantRecord {
  readonly tokenHash: string;
  readonly authMethod: AuthMethod;
}

export interface StoredRepositoryKeyCapability {
  readonly capabilityId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly level: EncryptionLevel;
  readonly operation: RepositoryKeyOperation;
  readonly keyId: string;
  readonly repositoryKeyId: string;
  readonly repositoryKeySource: RepositoryKeySource;
  readonly state: 'active' | 'revoked';
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly redeemedAt?: string;
  readonly revokedAt?: string;
}

export interface StoredCrossTenantBinding extends CrossTenantCapabilityBindingRecord {
  readonly tokenHash: string;
  // Issuing authority auth method captured for target-authority resolution;
  // legacy rows without it fall back to 'local_password'.
  readonly authMethod?: AuthMethod;
}

export interface StoredRestoreAuthority {
  readonly restoreAuthorityId: string;
  readonly restoreId: string;
  readonly operatorAccountId: string;
  readonly affectedWikiIds: readonly string[];
  readonly authorityKind: 'system_operator';
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly state: 'active' | 'revoked';
  readonly revokedAt?: string;
}

export interface StoredFinalizationFence {
  readonly tenantId: string;
  readonly startedAt: string;
  readonly authorizedAccountId: string;
}

export interface StoredDeletionActor {
  readonly tenantId: string;
  readonly accountId: string;
  readonly recordedAt: string;
}

export interface StoredUsedSecondFactorProof {
  readonly accountId: string;
  readonly expiresAt: number;
}

function sortedEntries<T>(map: Map<string, T>): [string, T][] {
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => [k, freezeClone(v)]);
}

export function toPublicTenant(record: TenantRecord): TenantRecord {
  const { tenantId, wikiId, region, databaseId, state, createdAt, deletionRequestedAt, deletedAt } = record;
  return freezeClone({
    tenantId,
    wikiId,
    ...(region !== undefined ? { region } : {}),
    ...(databaseId !== undefined ? { databaseId } : {}),
    state,
    createdAt,
    ...(deletionRequestedAt !== undefined ? { deletionRequestedAt } : {}),
    ...(deletedAt !== undefined ? { deletedAt } : {}),
  });
}

export function toPublicKeyRecord(record: KeyRecord): KeyRecord {
  return freezeClone(record);
}

export function toPublicGrant(record: StoredCapabilityGrant): CapabilityGrantRecord {
  const {
    grantId,
    wikiId,
    tenantId,
    scope,
    state,
    issuedByAccountId,
    issuedAt,
    expiresAt,
    revokedAt,
    revokedByAccountId,
  } = record;
  return freezeClone({
    grantId,
    wikiId,
    tenantId,
    scope,
    state,
    issuedByAccountId,
    issuedAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {}),
    ...(revokedByAccountId !== undefined ? { revokedByAccountId } : {}),
  });
}

export function toPublicBinding(record: StoredCrossTenantBinding): CrossTenantCapabilityBindingRecord {
  const {
    bindingId,
    sourceTenantId,
    sourceWikiId,
    targetTenantId,
    targetWikiId,
    targetReference,
    scope,
    state,
    issuedByAccountId,
    issuedAt,
    expiresAt,
    revokedAt,
    revokedByAccountId,
  } = record;
  return freezeClone({
    bindingId,
    sourceTenantId,
    sourceWikiId,
    targetTenantId,
    targetWikiId,
    targetReference,
    scope,
    state,
    issuedByAccountId,
    issuedAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {}),
    ...(revokedByAccountId !== undefined ? { revokedByAccountId } : {}),
  });
}

export function toPublicRestore(record: StoredRestoreAuthority): RestoreAuthorization {
  return freezeClone({
    restoreAuthorityId: record.restoreAuthorityId,
    restoreId: record.restoreId,
    affectedWikiIds: [...record.affectedWikiIds],
    authorityKind: record.authorityKind,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
    state: 'active' as const,
  });
}

export class InMemoryControlPlaneStore {
  readonly #accounts = new Map<string, StoredAccount>();
  readonly #accountByLogin = new Map<string, string>();
  readonly #sessions = new Map<string, StoredSession>();
  readonly #devices = new Map<string, StoredDevice>();
  readonly #deviceByTokenHash = new Map<string, string>();
  readonly #secondFactors = new Map<string, StoredSecondFactor>();
  readonly #oidcLinks = new Map<string, OidcLinkRecord>();
  readonly #oidcAuthorizations = new Map<string, StoredOidcAuthorization>();
  readonly #oidcByStateHash = new Map<string, string>();
  readonly #tenants = new Map<string, StoredTenantRecord>();
  readonly #wikis = new Map<string, StoredWiki>();
  readonly #authorities = new Map<string, StoredAuthority>();
  readonly #keyRecords = new Map<string, KeyRecord>();
  readonly #escrowBlobs = new Map<string, string>();
  readonly #repoCapabilities = new Map<string, StoredRepositoryKeyCapability>();
  readonly #bindings = new Map<string, StoredCrossTenantBinding>();
  readonly #bindingByTokenHash = new Map<string, string>();
  readonly #restoreAuthorities = new Map<string, StoredRestoreAuthority>();
  readonly #finalizationFences = new Map<string, StoredFinalizationFence>();
  readonly #deletionActors = new Map<string, StoredDeletionActor>();
  readonly #databaseIdDisclosed = new Set<string>();
  readonly #usedSecondFactorProofs = new Map<string, StoredUsedSecondFactorProof>();

  // Accounts
  putAccount(account: StoredAccount): void {
    assertOperationActive();
    const frozen = freezeClone(account);
    this.#accounts.set(frozen.accountId, frozen);
    this.#accountByLogin.set(frozen.login, frozen.accountId);
  }

  getAccountById(accountId: string): StoredAccount | undefined {
    const value = this.#accounts.get(accountId);
    return value === undefined ? undefined : freezeClone(value);
  }

  getAccountByLogin(normalizedLogin: string): StoredAccount | undefined {
    const id = this.#accountByLogin.get(normalizedLogin);
    if (id === undefined) return undefined;
    const value = this.#accounts.get(id);
    return value === undefined ? undefined : freezeClone(value);
  }

  // Sessions
  putSession(session: StoredSession): void {
    assertOperationActive();
    this.#sessions.set(session.sessionRef, freezeClone(session));
  }

  getSession(sessionRef: string): StoredSession | undefined {
    const value = this.#sessions.get(sessionRef);
    return value === undefined ? undefined : freezeClone(value);
  }

  // Devices
  putDevice(device: StoredDevice): void {
    assertOperationActive();
    const frozen = freezeClone(device);
    this.#devices.set(frozen.deviceId, frozen);
    this.#deviceByTokenHash.set(frozen.tokenHash, frozen.deviceId);
  }

  getDeviceById(deviceId: string): StoredDevice | undefined {
    const value = this.#devices.get(deviceId);
    return value === undefined ? undefined : freezeClone(value);
  }

  getDeviceByTokenHash(tokenHash: string): StoredDevice | undefined {
    const id = this.#deviceByTokenHash.get(tokenHash);
    if (id === undefined) return undefined;
    const value = this.#devices.get(id);
    return value === undefined ? undefined : freezeClone(value);
  }

  // Second factors
  putSecondFactor(factor: StoredSecondFactor): void {
    assertOperationActive();
    this.#secondFactors.set(factor.secondFactorId, freezeClone(factor));
  }

  getSecondFactor(secondFactorId: string): StoredSecondFactor | undefined {
    const value = this.#secondFactors.get(secondFactorId);
    return value === undefined ? undefined : freezeClone(value);
  }

  listSecondFactorsByAccount(accountId: string): StoredSecondFactor[] {
    const out: StoredSecondFactor[] = [];
    for (const factor of this.#secondFactors.values()) {
      if (factor.accountId === accountId) out.push(freezeClone(factor));
    }
    return out;
  }

  // OIDC
  putOidcLink(link: OidcLinkRecord): void {
    assertOperationActive();
    this.#oidcLinks.set(`${link.providerId}\u0000${link.subject}`, freezeClone(link));
  }

  getOidcLink(providerId: string, subject: string): OidcLinkRecord | undefined {
    const value = this.#oidcLinks.get(`${providerId}\u0000${subject}`);
    return value === undefined ? undefined : freezeClone(value);
  }

  putOidcAuthorization(record: StoredOidcAuthorization): void {
    assertOperationActive();
    const frozen = freezeClone(record);
    this.#oidcAuthorizations.set(frozen.authorizationId, frozen);
    this.#oidcByStateHash.set(frozen.stateHash, frozen.authorizationId);
  }

  getOidcAuthorizationByStateHash(stateHash: string): StoredOidcAuthorization | undefined {
    const id = this.#oidcByStateHash.get(stateHash);
    if (id === undefined) return undefined;
    const value = this.#oidcAuthorizations.get(id);
    return value === undefined ? undefined : freezeClone(value);
  }

  consumeOidcAuthorization(authorizationId: string, consumedAt: string): StoredOidcAuthorization | undefined {
    assertOperationActive();
    const existing = this.#oidcAuthorizations.get(authorizationId);
    if (!existing) return undefined;
    const updated = freezeClone<StoredOidcAuthorization>({ ...existing, consumedAt });
    this.#oidcAuthorizations.set(authorizationId, updated);
    return freezeClone(updated);
  }

  // Tenants
  putTenant(record: StoredTenantRecord): void {
    assertOperationActive();
    this.#tenants.set(record.tenantId, freezeClone(record));
  }

  getTenant(tenantId: string): StoredTenantRecord | undefined {
    const value = this.#tenants.get(tenantId);
    return value === undefined ? undefined : freezeClone(value);
  }

  deleteTenant(tenantId: string): void {
    assertOperationActive();
    this.#tenants.delete(tenantId);
  }

  // Wikis
  putWiki(wiki: StoredWiki): void {
    assertOperationActive();
    this.#wikis.set(wiki.wikiId, freezeClone(wiki));
  }

  getWiki(wikiId: string): StoredWiki | undefined {
    const value = this.#wikis.get(wikiId);
    return value === undefined ? undefined : freezeClone(value);
  }

  deleteWiki(wikiId: string): void {
    assertOperationActive();
    this.#wikis.delete(wikiId);
  }

  // Authorities
  putAuthority(authority: StoredAuthority): void {
    assertOperationActive();
    this.#authorities.set(authority.authorityRef, freezeClone(authority));
  }

  getAuthority(authorityRef: string): StoredAuthority | undefined {
    const value = this.#authorities.get(authorityRef);
    return value === undefined ? undefined : freezeClone(value);
  }

  deleteAuthority(authorityRef: string): void {
    assertOperationActive();
    this.#authorities.delete(authorityRef);
  }

  // Keys / escrow
  putKeyRecord(record: KeyRecord, escrowBlob?: string): void {
    assertOperationActive();
    this.#keyRecords.set(record.wikiId, freezeClone(record));
    if (escrowBlob !== undefined) {
      this.#escrowBlobs.set(record.keyId, escrowBlob);
    }
  }

  getKeyRecord(wikiId: string): KeyRecord | undefined {
    const value = this.#keyRecords.get(wikiId);
    return value === undefined ? undefined : freezeClone(value);
  }

  deleteKeyRecord(wikiId: string): void {
    assertOperationActive();
    const existing = this.#keyRecords.get(wikiId);
    if (existing) this.#escrowBlobs.delete(existing.keyId);
    this.#keyRecords.delete(wikiId);
  }

  getEscrowBlob(keyId: string): string | undefined {
    return this.#escrowBlobs.get(keyId);
  }

  deleteEscrowBlob(keyId: string): void {
    assertOperationActive();
    this.#escrowBlobs.delete(keyId);
  }

  // Repository key capabilities
  putRepoCapability(record: StoredRepositoryKeyCapability): void {
    assertOperationActive();
    this.#repoCapabilities.set(record.capabilityId, freezeClone(record));
  }

  getRepoCapability(capabilityId: string): StoredRepositoryKeyCapability | undefined {
    const value = this.#repoCapabilities.get(capabilityId);
    return value === undefined ? undefined : freezeClone(value);
  }

  listRepoCapabilitiesByWiki(wikiId: string): StoredRepositoryKeyCapability[] {
    const out: StoredRepositoryKeyCapability[] = [];
    for (const record of this.#repoCapabilities.values()) {
      if (record.wikiId === wikiId) out.push(freezeClone(record));
    }
    return out;
  }

  // Cross-tenant bindings
  putBinding(binding: StoredCrossTenantBinding): void {
    assertOperationActive();
    const frozen = freezeClone(binding);
    this.#bindings.set(frozen.bindingId, frozen);
    this.#bindingByTokenHash.set(frozen.tokenHash, frozen.bindingId);
  }

  getBinding(bindingId: string): StoredCrossTenantBinding | undefined {
    const value = this.#bindings.get(bindingId);
    return value === undefined ? undefined : freezeClone(value);
  }

  getBindingByTokenHash(tokenHash: string): StoredCrossTenantBinding | undefined {
    const id = this.#bindingByTokenHash.get(tokenHash);
    if (id === undefined) return undefined;
    const value = this.#bindings.get(id);
    return value === undefined ? undefined : freezeClone(value);
  }

  listBindings(): StoredCrossTenantBinding[] {
    return [...this.#bindings.values()]
      .sort((a, b) => (a.bindingId < b.bindingId ? -1 : a.bindingId > b.bindingId ? 1 : 0))
      .map((binding) => freezeClone(binding));
  }

  // Restore authority
  putRestoreAuthority(record: StoredRestoreAuthority): void {
    assertOperationActive();
    this.#restoreAuthorities.set(record.restoreAuthorityId, freezeClone(record));
  }

  getRestoreAuthority(restoreAuthorityId: string): StoredRestoreAuthority | undefined {
    const value = this.#restoreAuthorities.get(restoreAuthorityId);
    return value === undefined ? undefined : freezeClone(value);
  }

  listRestoreAuthoritiesByRestoreId(restoreId: string): StoredRestoreAuthority[] {
    const out: StoredRestoreAuthority[] = [];
    for (const record of this.#restoreAuthorities.values()) {
      if (record.restoreId === restoreId) out.push(freezeClone(record));
    }
    return out;
  }

  // Durable one-time databaseId disclosure flag (survives API instances sharing
  // the same control-plane store; no process-local ledger in callers).
  isTenantDatabaseIdDisclosed(tenantId: string): boolean {
    return this.#databaseIdDisclosed.has(tenantId);
  }

  markTenantDatabaseIdDisclosed(tenantId: string): void {
    assertOperationActive();
    this.#databaseIdDisclosed.add(tenantId);
  }

  // Tenant finalization fence + persisted deletion actor snapshots
  markTenantFinalizing(tenantId: string, at: Date, authorizedAccountId: string): void {
    assertOperationActive();
    this.#finalizationFences.set(
      tenantId,
      freezeClone<StoredFinalizationFence>({
        tenantId,
        startedAt: at.toISOString(),
        authorizedAccountId,
      }),
    );
  }

  getTenantFinalizing(tenantId: string): StoredFinalizationFence | undefined {
    const value = this.#finalizationFences.get(tenantId);
    return value === undefined ? undefined : freezeClone(value);
  }

  clearTenantFinalizing(tenantId: string): void {
    assertOperationActive();
    this.#finalizationFences.delete(tenantId);
  }

  setTenantDeletionAuthorizedActor(tenantId: string, accountId: string, at: Date): void {
    assertOperationActive();
    this.#deletionActors.set(
      tenantId,
      freezeClone<StoredDeletionActor>({
        tenantId,
        accountId,
        recordedAt: at.toISOString(),
      }),
    );
  }

  getTenantDeletionAuthorizedActor(tenantId: string): StoredDeletionActor | undefined {
    const value = this.#deletionActors.get(tenantId);
    return value === undefined ? undefined : freezeClone(value);
  }

  // Second-factor one-time proof replay cache keyed by account + method + proof
  // digest (only digests, never raw proofs), bounded by per-account limit and TTL.
  #proofCacheKey(accountId: string, method: string, proofDigest: string): string {
    return `${accountId}\u0000${method}\u0000${proofDigest}`;
  }

  #pruneExpiredProofs(nowMs: number): void {
    for (const [key, entry] of this.#usedSecondFactorProofs.entries()) {
      if (entry.expiresAt <= nowMs) this.#usedSecondFactorProofs.delete(key);
    }
  }

  isSecondFactorProofUsed(
    accountId: string,
    method: string,
    proofDigest: string,
    now: Date,
  ): boolean {
    const entry = this.#usedSecondFactorProofs.get(
      this.#proofCacheKey(accountId, method, proofDigest),
    );
    return entry !== undefined && entry.expiresAt > now.getTime();
  }

  consumeSecondFactorProof(
    accountId: string,
    method: string,
    proofDigest: string,
    now: Date,
  ): boolean {
    assertOperationActive();
    const nowMs = now.getTime();
    this.#pruneExpiredProofs(nowMs);
    const key = this.#proofCacheKey(accountId, method, proofDigest);
    const existing = this.#usedSecondFactorProofs.get(key);
    if (existing !== undefined && existing.expiresAt > nowMs) return false;
    this.#usedSecondFactorProofs.set(
      key,
      freezeClone<StoredUsedSecondFactorProof>({
        accountId,
        expiresAt: nowMs + SECOND_FACTOR_PROOF_CACHE_TTL_MS,
      }),
    );
    const accountKeys: string[] = [];
    for (const [entryKey, entry] of this.#usedSecondFactorProofs.entries()) {
      if (entry.accountId === accountId) accountKeys.push(entryKey);
    }
    while (accountKeys.length > SECOND_FACTOR_PROOF_CACHE_MAX_PER_ACCOUNT) {
      const oldest = accountKeys.shift();
      if (oldest !== undefined) this.#usedSecondFactorProofs.delete(oldest);
    }
    return true;
  }

  snapshot(): unknown {
    return {
      accounts: sortedEntries(this.#accounts),
      sessions: sortedEntries(this.#sessions),
      devices: sortedEntries(this.#devices),
      secondFactors: sortedEntries(this.#secondFactors),
      oidcLinks: sortedEntries(this.#oidcLinks),
      oidcAuthorizations: sortedEntries(this.#oidcAuthorizations),
      tenants: sortedEntries(this.#tenants),
      wikis: sortedEntries(this.#wikis),
      authorities: sortedEntries(this.#authorities),
      keyRecords: sortedEntries(this.#keyRecords),
      escrowBlobs: sortedEntries(this.#escrowBlobs),
      repoCapabilities: sortedEntries(this.#repoCapabilities),
      bindings: sortedEntries(this.#bindings),
      restoreAuthorities: sortedEntries(this.#restoreAuthorities),
      finalizationFences: sortedEntries(this.#finalizationFences),
      deletionActors: sortedEntries(this.#deletionActors),
      databaseIdDisclosed: [...this.#databaseIdDisclosed].sort(),
      secondFactorUsedProofs: sortedEntries(this.#usedSecondFactorProofs),
    };
  }
}
