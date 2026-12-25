import type { Outcome as SharedOutcome } from '../../shared/outcome.ts';

export type IdentityRefusalName =
  | 'validation_error'
  | 'unauthenticated'
  | 'forbidden'
  | 'wiki_not_found'
  | 'encryption_lift_required'
  | 'capability_invalid'
  | 'capability_revoked'
  | 'key_unavailable'
  | 'escrow_factor_required'
  | 'rate_limited'
  | 'payload_too_large'
  | 'mcp_not_available'
  | 'internal_error';

export type Outcome<T> = SharedOutcome<T, IdentityRefusalName>;

export type Surface = 'http' | 'mcp' | 'internal';

export interface OperationContext {
  readonly requestId: string;
  readonly correlationId: string;
  readonly surface: Surface;
}

export type EncryptionLevel =
  | 'client_no_escrow'
  | 'client_escrow_wrapped'
  | 'public';

export type AccountKind = 'local' | 'operator';
export type Role = 'owner' | 'editor' | 'viewer';
export type AuthMethod = 'device_token' | 'local_password' | 'oidc';
export type CapabilityScope = 'read' | 'write';
export type CapabilityBindingScope = 'interlink.reference' | 'interlink.live_pull';
export type SecondFactorMethod = 'totp' | 'webauthn' | 'recovery_code';
export type RepositoryKeyOperation =
  | 'repository.encrypt'
  | 'repository.decrypt'
  | 'repository.verify';

export type WikiAction =
  | 'wiki.read'
  | 'wiki.write'
  | 'wiki.manage_acl'
  | 'wiki.manage_capabilities'
  | 'wiki.publish'
  | 'wiki.index'
  | 'wiki.reference'
  | 'wiki.cite'
  | 'wiki.vector_egress'
  | 'wiki.lift_encryption'
  | 'wiki.delete'
  | 'key.recover'
  | 'key.repository'
  | 'key.destroy';

export interface AccountRecord {
  readonly accountId: string;
  readonly login: string;
  readonly displayName?: string;
  readonly kind: AccountKind;
  readonly state: 'active' | 'disabled';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface Principal {
  readonly accountId: string;
  readonly accountKind: AccountKind;
  readonly authMethod: AuthMethod;
  readonly deviceId?: string;
}

export interface AuthenticatedSession {
  readonly sessionRef: string;
  readonly principal: Principal;
  readonly expiresAt: string;
}

export interface DeviceRecord {
  readonly deviceId: string;
  readonly accountId: string;
  readonly label?: string;
  readonly state: 'active' | 'revoked';
  readonly createdAt: string;
  readonly lastUsedAt?: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
}

export interface DeviceEnrollment {
  readonly device: DeviceRecord;
  readonly deviceToken: string;
}

export interface SecondFactorRecord {
  readonly secondFactorId: string;
  readonly accountId: string;
  readonly method: SecondFactorMethod;
  readonly state: 'active' | 'revoked';
  readonly createdAt: string;
  readonly revokedAt?: string;
}

export interface SecondFactorProof {
  readonly method: SecondFactorMethod;
  readonly proof: string;
}

export interface OidcLinkRecord {
  readonly providerId: string;
  readonly subject: string;
  readonly accountId: string;
  readonly linkedAt: string;
}

export type OidcAuthorizationPurpose = 'login' | 'link';

export interface OidcCallbackPayload {
  readonly code: string;
  readonly state: string;
  readonly browserBinding: string;
}

export interface OidcAuthorizationStart {
  readonly authorizationId: string;
  readonly providerId: string;
  readonly purpose: OidcAuthorizationPurpose;
  readonly state: string;
  readonly nonce: string;
  readonly expiresAt: string;
}

export interface TenantWikiRecord {
  readonly tenantId: string;
  readonly wikiId: string;
  readonly ownerAccountId: string;
  readonly encryptionLevel: EncryptionLevel;
  readonly region?: string;
  readonly keyId: string;
  readonly state: 'active';
  readonly createdAt: string;
}

export interface TenantRecord {
  readonly tenantId: string;
  readonly wikiId: string;
  readonly region?: string;
  readonly databaseId?: string;
  readonly state: 'provisioning' | 'active' | 'deletion_requested' | 'deleted';
  readonly createdAt: string;
  readonly deletionRequestedAt?: string;
  readonly deletedAt?: string;
}

export interface WikiEncryptionLift {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly previousLevel: 'client_no_escrow' | 'client_escrow_wrapped';
  readonly level: 'public';
  readonly keyId: string;
  readonly repositoryKeyId: string;
  readonly liftId: string;
  readonly liftedAt: string;
  readonly irreversible: true;
}

export interface RestoreAuthorization {
  readonly restoreAuthorityId: string;
  readonly restoreId: string;
  readonly affectedWikiIds: readonly string[];
  readonly authorityKind: 'system_operator';
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly state: 'active';
}

export interface ResolvedAuthority {
  readonly authorityRef: string;
  readonly principalId: string;
  readonly tenantId: string;
  readonly wikiId: string;
  readonly role: Role;
  readonly encryptionLevel: EncryptionLevel;
  readonly authMethod: AuthMethod;
  readonly capabilityGrantId?: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface AuthorizationDecision {
  readonly allowed: true;
  readonly action: WikiAction;
  readonly tenantId: string;
  readonly wikiId: string;
}

export interface AclRow {
  readonly wikiId: string;
  readonly accountId: string;
  readonly role: Role;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly grantedBy: string;
}

export interface AclLookup {
  readonly wikiId: string;
  readonly accountId: string;
  readonly row: AclRow | null;
  readonly defaultVisibility: 'private';
}

export interface AclRemoval {
  readonly wikiId: string;
  readonly accountId: string;
  readonly removed: boolean;
}

export interface CapabilityGrantRecord {
  readonly grantId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly scope: CapabilityScope;
  readonly state: 'active' | 'revoked';
  readonly issuedByAccountId: string;
  readonly issuedAt: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
  readonly revokedByAccountId?: string;
}

export interface CapabilityGrantIssued {
  readonly grant: CapabilityGrantRecord;
  readonly token: string;
}

export interface CapabilityGrantResolved {
  readonly grantId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly scope: CapabilityScope;
  readonly role: 'viewer' | 'editor';
  readonly authority: ResolvedAuthority;
}

export interface CrossTenantCapabilityBindingRecord {
  readonly bindingId: string;
  readonly sourceTenantId: string;
  readonly sourceWikiId: string;
  readonly targetTenantId: string;
  readonly targetWikiId: string;
  readonly targetReference: string;
  readonly scope: CapabilityBindingScope;
  readonly state: 'active' | 'revoked';
  readonly issuedByAccountId: string;
  readonly issuedAt: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
  readonly revokedByAccountId?: string;
}

export interface CrossTenantCapabilityBindingIssued {
  readonly binding: CrossTenantCapabilityBindingRecord;
  readonly token: string;
}

export interface CrossTenantCapabilityBindingResolved {
  readonly binding: CrossTenantCapabilityBindingRecord;
  readonly verifiedAt: string;
}

export interface CreateLocalAccountInput {
  readonly ctx: OperationContext;
  readonly login: string;
  readonly password: string;
  readonly displayName?: string;
}

export interface LocalAccountAuthInput {
  readonly ctx: OperationContext;
  readonly login: string;
  readonly password: string;
}

export interface AuthenticateDeviceTokenInput {
  readonly ctx: OperationContext;
  readonly token: string;
}

export interface BeginOidcAuthorizationInput {
  readonly ctx: OperationContext;
  readonly providerId: string;
  readonly purpose: OidcAuthorizationPurpose;
  readonly browserBinding: string;
  readonly sessionRef?: string;
}

export interface OidcAuthInput {
  readonly ctx: OperationContext;
  readonly providerId: string;
  readonly callback: OidcCallbackPayload;
}

export interface LinkOidcInput {
  readonly ctx: OperationContext;
  readonly sessionRef: string;
  readonly providerId: string;
  readonly callback: OidcCallbackPayload;
}

export interface EnrollDeviceInput {
  readonly ctx: OperationContext;
  readonly sessionRef: string;
  readonly label?: string;
}

export interface RevokeDeviceInput {
  readonly ctx: OperationContext;
  readonly sessionRef: string;
  readonly deviceId: string;
}

export interface EnrollSecondFactorInput {
  readonly ctx: OperationContext;
  readonly sessionRef: string;
  readonly method: SecondFactorMethod;
  readonly proof: string;
}

export interface RevokeSecondFactorInput {
  readonly ctx: OperationContext;
  readonly sessionRef: string;
  readonly secondFactorId: string;
}

export interface ProvisionTenantWikiInput {
  readonly ctx: OperationContext;
  readonly sessionRef: string;
  readonly wikiName: string;
  readonly encryptionLevel?: EncryptionLevel;
  readonly acknowledgeNoEscrowHazard?: boolean;
  readonly escrowWrappedKey?: string;
  readonly region?: string;
}

export interface GetTenantRecordInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly tenantId: string;
}

export interface ResolveAuthorityInput {
  readonly ctx: OperationContext;
  readonly sessionRef: string;
  readonly wikiId: string;
}

export interface AuthorizeActionInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly action: WikiAction;
  readonly resource?: string;
}

export interface LiftWikiEncryptionInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly confirmIrreversibleLift: boolean;
  readonly acknowledgeLiftHazard: boolean;
}

export interface AuthorizeSystemRestoreInput {
  readonly ctx: OperationContext;
  readonly sessionRef: string;
  readonly restoreId: string;
  readonly affectedWikiIds: string[];
}

export interface SetWikiAclRowInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly accountId: string;
  readonly role: Role;
}

export interface RevokeWikiAclRowInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly accountId: string;
}

export interface GetAclRowInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly accountId: string;
}

export interface IssueCapabilityGrantInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly scope: CapabilityScope;
  readonly expiresAt?: string;
}

export interface VerifyCapabilityGrantInput {
  readonly ctx: OperationContext;
  readonly wikiId: string;
  readonly token: string;
}

export interface RevokeCapabilityGrantInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly grantId: string;
}

export interface IssueCrossTenantBindingInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly sourceWikiId: string;
  readonly targetTenantId: string;
  readonly targetWikiId: string;
  readonly targetReference: string;
  readonly scope: CapabilityBindingScope;
  readonly expiresAt?: string;
}

export interface VerifyCrossTenantBindingInput {
  readonly ctx: OperationContext;
  readonly token: string;
  readonly targetTenantId: string;
  readonly targetWikiId: string;
  readonly targetReference: string;
  readonly scope: CapabilityBindingScope;
}

export interface ResolveCrossTenantTargetAuthorityInput {
  readonly ctx: OperationContext;
  readonly token: string;
  readonly targetTenantId: string;
  readonly targetWikiId: string;
  readonly targetReference: string;
  readonly scope: CapabilityBindingScope;
}

export interface RevokeCrossTenantBindingInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly sourceWikiId: string;
  readonly bindingId: string;
}

export interface RequestTenantDeletionInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly tenantId: string;
}

export interface FinalizeTenantDeletionInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly tenantId: string;
}

export interface IdentityPort {
  createLocalAccount(input: CreateLocalAccountInput): Promise<Outcome<AccountRecord>>;
  authenticateLocalAccount(input: LocalAccountAuthInput): Promise<Outcome<AuthenticatedSession>>;
  authenticateDeviceToken(input: AuthenticateDeviceTokenInput): Promise<Outcome<AuthenticatedSession>>;
  beginOidcAuthorization(input: BeginOidcAuthorizationInput): Promise<Outcome<OidcAuthorizationStart>>;
  authenticateOidcCallback(input: OidcAuthInput): Promise<Outcome<AuthenticatedSession>>;
  linkOidcSubject(input: LinkOidcInput): Promise<Outcome<OidcLinkRecord>>;
  enrollDevice(input: EnrollDeviceInput): Promise<Outcome<DeviceEnrollment>>;
  revokeDevice(input: RevokeDeviceInput): Promise<Outcome<DeviceRecord>>;
  enrollSecondFactor(input: EnrollSecondFactorInput): Promise<Outcome<SecondFactorRecord>>;
  revokeSecondFactor(input: RevokeSecondFactorInput): Promise<Outcome<SecondFactorRecord>>;
  provisionTenantWiki(input: ProvisionTenantWikiInput): Promise<Outcome<TenantWikiRecord>>;
  getTenantRecord(input: GetTenantRecordInput): Promise<Outcome<TenantRecord>>;
  resolveAuthority(input: ResolveAuthorityInput): Promise<Outcome<ResolvedAuthority>>;
  authorizeAction(input: AuthorizeActionInput): Promise<Outcome<AuthorizationDecision>>;
  liftWikiEncryption(input: LiftWikiEncryptionInput): Promise<Outcome<WikiEncryptionLift>>;
  authorizeSystemRestore(input: AuthorizeSystemRestoreInput): Promise<Outcome<RestoreAuthorization>>;
  setWikiAclRow(input: SetWikiAclRowInput): Promise<Outcome<AclRow>>;
  revokeWikiAclRow(input: RevokeWikiAclRowInput): Promise<Outcome<AclRemoval>>;
  getAclRow(input: GetAclRowInput): Promise<Outcome<AclLookup>>;
  issueCapabilityGrant(input: IssueCapabilityGrantInput): Promise<Outcome<CapabilityGrantIssued>>;
  verifyCapabilityGrant(input: VerifyCapabilityGrantInput): Promise<Outcome<CapabilityGrantResolved>>;
  revokeCapabilityGrant(input: RevokeCapabilityGrantInput): Promise<Outcome<CapabilityGrantRecord>>;
  issueCrossTenantCapabilityBinding(
    input: IssueCrossTenantBindingInput,
  ): Promise<Outcome<CrossTenantCapabilityBindingIssued>>;
  verifyCrossTenantCapabilityBinding(
    input: VerifyCrossTenantBindingInput,
  ): Promise<Outcome<CrossTenantCapabilityBindingResolved>>;
  resolveCrossTenantTargetAuthority(
    input: ResolveCrossTenantTargetAuthorityInput,
  ): Promise<Outcome<ResolvedAuthority>>;
  revokeCrossTenantCapabilityBinding(
    input: RevokeCrossTenantBindingInput,
  ): Promise<Outcome<CrossTenantCapabilityBindingRecord>>;
  requestTenantDeletion(input: RequestTenantDeletionInput): Promise<Outcome<TenantRecord>>;
  finalizeTenantDeletion(input: FinalizeTenantDeletionInput): Promise<Outcome<TenantRecord>>;
}
