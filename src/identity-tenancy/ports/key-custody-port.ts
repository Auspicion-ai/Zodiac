import type {
  EncryptionLevel,
  OperationContext,
  Outcome,
  RepositoryKeyOperation,
  ResolvedAuthority,
  SecondFactorProof,
} from './identity-port.ts';

export type RepositoryKeySource = 'client_owned' | 'public_managed';

export interface KeyRecord {
  readonly keyId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly level: EncryptionLevel;
  readonly state: 'active' | 'pending_destroy' | 'destroyed';
  readonly escrowPresent: boolean;
  readonly repositoryKeyId: string;
  readonly repositoryKeySource: RepositoryKeySource;
  readonly repositoryKeyGeneration: number;
  readonly createdAt: string;
  readonly destroyRequestedAt?: string;
  readonly destroyedAt?: string;
}

export interface EscrowRelease {
  readonly keyId: string;
  readonly wikiId: string;
  readonly level: 'client_escrow_wrapped';
  readonly wrappedKey: string;
  readonly releasedAt: string;
}

export interface ScopedRepositoryKeyCapability {
  readonly capabilityId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly level: EncryptionLevel;
  readonly operation: RepositoryKeyOperation;
  readonly keyId: string;
  readonly repositoryKeyId: string;
  readonly repositoryKeySource: RepositoryKeySource;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface RepositoryKeyMaterial {
  readonly capabilityId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly level: EncryptionLevel;
  readonly operation: RepositoryKeyOperation;
  readonly keyId: string;
  readonly repositoryKeyId: string;
  readonly keyMaterial: string;
}

export interface InitializeWikiKeyInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly tenantId: string;
  readonly wikiId: string;
  readonly encryptionLevel: EncryptionLevel;
  readonly acknowledgeNoEscrowHazard?: boolean;
  readonly escrowWrappedKey?: string;
}

export interface GetKeyRecordInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
}

export interface ReleaseEscrowKeyInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly secondFactor?: SecondFactorProof;
}

export interface IssueRepositoryKeyCapabilityInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly operation: RepositoryKeyOperation;
  readonly expiresAt?: string;
  readonly secondFactor?: SecondFactorProof;
}

export interface RedeemRepositoryKeyCapabilityInput {
  readonly ctx: OperationContext;
  readonly capabilityId: string;
  readonly wikiId: string;
  readonly operation: RepositoryKeyOperation;
}

export interface DestroyWikiKeyInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface KeyCustodyPort {
  initializeWikiKey(input: InitializeWikiKeyInput): Promise<Outcome<KeyRecord>>;
  getKeyRecord(input: GetKeyRecordInput): Promise<Outcome<KeyRecord>>;
  releaseEscrowKey(input: ReleaseEscrowKeyInput): Promise<Outcome<EscrowRelease>>;
  issueRepositoryKeyCapability(
    input: IssueRepositoryKeyCapabilityInput,
  ): Promise<Outcome<ScopedRepositoryKeyCapability>>;
  redeemRepositoryKeyCapability(
    input: RedeemRepositoryKeyCapabilityInput,
  ): Promise<Outcome<RepositoryKeyMaterial>>;
  destroyWikiKey(input: DestroyWikiKeyInput): Promise<Outcome<KeyRecord>>;
}
