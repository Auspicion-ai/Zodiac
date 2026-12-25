import type {
  BackupClock,
  BackupRefusalName,
  KeyCustodyPort,
  KeyRecord,
  OperationContext,
  Outcome,
  RepositoryKeyMaterial,
  RepositoryKeyOperation,
  RepositoryKeySource,
  ResolvedAuthority,
  ScopedRepositoryKeyCapability,
  SecondFactorProof,
} from '../ports/backup-repository-port.ts';
import { okOutcome, refuseBackup } from '../errors/refusal-mapping.ts';

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}

export interface KeyCapabilityLease {
  readonly capability: ScopedRepositoryKeyCapability;
  readonly material: RepositoryKeyMaterial;
  readonly source: RepositoryKeySource;
  readonly release: () => void;
}

export interface KeyPostureDecision {
  readonly encryptionLevel: ResolvedAuthority['encryptionLevel'];
  readonly requiresPerWikiKey: boolean;
  readonly keyRecord?: KeyRecord;
  readonly capabilityLease: KeyCapabilityLease;
}

export interface KeyPostureInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly secondFactor?: SecondFactorProof;
  readonly allowPendingDestroy?: boolean;
  readonly signal?: AbortSignal;
}

// Optional non-mutating metadata proof verification seam. The declared
// KeyCustodyPort currently has no metadata-only proof verification operation;
// if the runtime key-custody implementation exposes this method, backup uses
// it during posture precheck so an invalid escrow proof is refused before any
// snapshot lookup without issuing/redeeming a key capability. When absent,
// this is a tracked cross-component seam (identity-tenancy + backup) and proof
// verification occurs at capability issuance.
export interface MetadataSecondFactorVerifier {
  verifySecondFactorProof(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly secondFactor: SecondFactorProof;
  }): Promise<Outcome<true>>;
}

export interface KeyCapabilityGate {
  // Metadata-only key posture precheck (getKeyRecord + role/source/state/
  // second-factor presence). Used before snapshot existence lookup so missing
  // key posture is indistinguishable for known vs unknown snapshot IDs; it
  // never issues or redeems a key capability.
  checkPosture(input: KeyPostureInput): Promise<Outcome<true>>;
  acquire(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly operation: RepositoryKeyOperation;
    readonly secondFactor?: SecondFactorProof;
    readonly allowPendingDestroy?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<Outcome<KeyCapabilityLease>>;
}

export interface DefaultKeyCapabilityGateOptions {
  readonly clock?: BackupClock;
}

export class DefaultKeyCapabilityGate implements KeyCapabilityGate {
  readonly #keyCustody: KeyCustodyPort;
  readonly #clock: BackupClock | undefined;

  constructor(keyCustody: KeyCustodyPort, options: DefaultKeyCapabilityGateOptions = {}) {
    this.#keyCustody = keyCustody;
    this.#clock = options.clock;
  }

  async #precheck(
    input: KeyPostureInput & { readonly operation: RepositoryKeyOperation },
  ): Promise<Outcome<KeyRecord>> {
    const { ctx, authority, wikiId, secondFactor } = input;
    if (signalAborted(input.signal)) {
      return refuseBackup('upstream_unavailable');
    }
    if (wikiId !== authority.wikiId) {
      return refuseBackup('wiki_not_found', { field: 'wikiId' });
    }
    if (authority.role !== 'owner') {
      return refuseBackup('forbidden', { field: 'authority' });
    }
    let recordOutcome;
    try {
      recordOutcome = await this.#keyCustody.getKeyRecord({ ctx, authority });
    } catch {
      return refuseBackup('internal_error');
    }
    if (!recordOutcome.ok) {
      return mapKeyCustodyRefusal(
        recordOutcome.refusal,
        recordOutcome.field,
        recordOutcome.subject,
        'getKeyRecord',
      );
    }
    const record = recordOutcome.value;
    if (!isValidKeyRecord(record, authority, wikiId)) {
      return refuseBackup('key_unavailable', { field: 'key' });
    }
    const expectedSource: RepositoryKeySource =
      authority.encryptionLevel === 'public' ? 'public_managed' : 'client_owned';
    if (record.repositoryKeySource !== expectedSource) {
      return refuseBackup('key_unavailable', { field: 'key' });
    }
    if (record.state === 'destroyed') {
      return refuseBackup('key_unavailable', { field: 'key' });
    }
    if (record.state === 'pending_destroy' && input.allowPendingDestroy !== true) {
      return refuseBackup('key_unavailable', { field: 'key' });
    }
    if (authority.encryptionLevel === 'client_escrow_wrapped') {
      if (secondFactor === undefined) {
        return refuseBackup('escrow_factor_required', { subject: 'escrow.factor' });
      }
      const maybeVerifier = this.#keyCustody as unknown as Partial<MetadataSecondFactorVerifier>;
      if (typeof maybeVerifier.verifySecondFactorProof === 'function') {
        let proofOutcome: Outcome<true>;
        try {
          proofOutcome = await maybeVerifier.verifySecondFactorProof.call(this.#keyCustody, {
            ctx,
            authority,
            secondFactor,
          });
        } catch {
          return refuseBackup('internal_error');
        }
        if (signalAborted(input.signal)) {
          return refuseBackup('upstream_unavailable');
        }
        if (!proofOutcome.ok) {
          return mapKeyCustodyRefusal(
            proofOutcome.refusal,
            proofOutcome.field,
            proofOutcome.subject,
            'verifySecondFactorProof',
          );
        }
      }
    }
    return okOutcome(record);
  }

  async checkPosture(input: KeyPostureInput): Promise<Outcome<true>> {
    const record = await this.#precheck({
      ctx: input.ctx,
      authority: input.authority,
      wikiId: input.wikiId,
      ...(input.secondFactor !== undefined ? { secondFactor: input.secondFactor } : {}),
      ...(input.allowPendingDestroy !== undefined
        ? { allowPendingDestroy: input.allowPendingDestroy }
        : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      operation: 'repository.verify',
    });
    if (!record.ok) return record;
    return okOutcome(true);
  }

  async acquire(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly operation: RepositoryKeyOperation;
    readonly secondFactor?: SecondFactorProof;
    readonly allowPendingDestroy?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<Outcome<KeyCapabilityLease>> {
    const { ctx, authority, wikiId, operation, secondFactor } = input;
    const prechecked = await this.#precheck({
      ctx,
      authority,
      wikiId,
      ...(secondFactor !== undefined ? { secondFactor } : {}),
      ...(input.allowPendingDestroy !== undefined
        ? { allowPendingDestroy: input.allowPendingDestroy }
        : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      operation,
    });
    if (!prechecked.ok) return prechecked;
    if (signalAborted(input.signal)) return refuseBackup('upstream_unavailable');
    const record = prechecked.value;
    const expectedSource: RepositoryKeySource =
      authority.encryptionLevel === 'public' ? 'public_managed' : 'client_owned';

    const issueInput: {
      ctx: OperationContext;
      authority: ResolvedAuthority;
      operation: RepositoryKeyOperation;
      secondFactor?: SecondFactorProof;
    } = { ctx, authority, operation };
    if (authority.encryptionLevel !== 'public' && secondFactor !== undefined) {
      issueInput.secondFactor = secondFactor;
    }
    let capabilityOutcome;
    try {
      capabilityOutcome = await this.#keyCustody.issueRepositoryKeyCapability(issueInput);
    } catch {
      return refuseBackup('internal_error');
    }
    if (signalAborted(input.signal)) return refuseBackup('upstream_unavailable');
    if (!capabilityOutcome.ok) {
      return mapKeyCustodyRefusal(
        capabilityOutcome.refusal,
        capabilityOutcome.field,
        capabilityOutcome.subject,
        'issueRepositoryKeyCapability',
      );
    }
    const capability = capabilityOutcome.value;
    if (!isValidCapability(capability, authority, wikiId, operation, expectedSource, this.#clock)) {
      return refuseBackup('key_unavailable', { field: 'key' });
    }

    const internalCtx: OperationContext = {
      requestId: ctx.requestId,
      correlationId: ctx.correlationId,
      surface: 'internal',
    };
    let materialOutcome;
    try {
      materialOutcome = await this.#keyCustody.redeemRepositoryKeyCapability({
        ctx: internalCtx,
        capabilityId: capability.capabilityId,
        wikiId,
        operation,
      });
    } catch {
      return refuseBackup('internal_error');
    }
    if (signalAborted(input.signal)) return refuseBackup('upstream_unavailable');
    if (!materialOutcome.ok) {
      return mapKeyCustodyRefusal(
        materialOutcome.refusal,
        materialOutcome.field,
        materialOutcome.subject,
        'redeemRepositoryKeyCapability',
      );
    }
    const material = materialOutcome.value;
    if (
      !material ||
      typeof material !== 'object' ||
      typeof material.keyMaterial !== 'string' ||
      material.keyMaterial.length === 0 ||
      material.capabilityId !== capability.capabilityId ||
      material.wikiId !== wikiId ||
      material.tenantId !== authority.tenantId ||
      material.operation !== operation ||
      material.level !== authority.encryptionLevel ||
      material.keyId !== capability.keyId ||
      material.repositoryKeyId !== capability.repositoryKeyId
    ) {
      return refuseBackup('key_unavailable', { field: 'key' });
    }

    const lease: KeyCapabilityLease = {
      capability,
      material,
      source: capability.repositoryKeySource,
      release: () => {
        // In-process material is discarded when the caller drops the lease.
      },
    };
    void record;
    return okOutcome(lease);
  }
}

function mapKeyCustodyRefusal(
  refusal: BackupRefusalName,
  field: string | undefined,
  subject: string | undefined,
  stage: string,
): Outcome<never> {
  if (refusal === 'escrow_factor_required') {
    return refuseBackup('escrow_factor_required', { subject: 'escrow.factor' });
  }
  if (refusal === 'key_unavailable') {
    return refuseBackup('key_unavailable', { field: 'key' });
  }
  if (refusal === 'forbidden') {
    return refuseBackup('forbidden', { field: 'key' });
  }
  if (refusal === 'validation_error') {
    return refuseBackup(refusal, {
      ...(field !== undefined ? { field } : {}),
      ...(subject !== undefined ? { subject } : {}),
    });
  }
  if (stage === 'issueRepositoryKeyCapability' || stage === 'redeemRepositoryKeyCapability') {
    if (refusal === 'internal_error') return refuseBackup('internal_error');
    return refuseBackup(refusal, {
      ...(field !== undefined ? { field } : {}),
      ...(subject !== undefined ? { subject } : {}),
    });
  }
  return refuseBackup(refusal, {
    ...(field !== undefined ? { field } : {}),
    ...(subject !== undefined ? { subject } : {}),
  });
}

function isValidKeyRecord(
  record: KeyRecord,
  authority: ResolvedAuthority,
  wikiId: string,
): boolean {
  return (
    record !== null &&
    typeof record === 'object' &&
    record.wikiId === wikiId &&
    record.tenantId === authority.tenantId &&
    record.level === authority.encryptionLevel &&
    (record.state === 'active' ||
      record.state === 'pending_destroy' ||
      record.state === 'destroyed') &&
    typeof record.repositoryKeyId === 'string' &&
    record.repositoryKeyId.length > 0 &&
    (record.repositoryKeySource === 'client_owned' ||
      record.repositoryKeySource === 'public_managed') &&
    typeof record.repositoryKeyGeneration === 'number' &&
    Number.isInteger(record.repositoryKeyGeneration)
  );
}

function isValidCapability(
  capability: ScopedRepositoryKeyCapability,
  authority: ResolvedAuthority,
  wikiId: string,
  operation: RepositoryKeyOperation,
  expectedSource: RepositoryKeySource,
  clock: BackupClock | undefined,
): boolean {
  if (
    capability === null ||
    typeof capability !== 'object' ||
    typeof capability.capabilityId !== 'string' ||
    capability.capabilityId.length === 0 ||
    capability.wikiId !== wikiId ||
    capability.tenantId !== authority.tenantId ||
    capability.level !== authority.encryptionLevel ||
    capability.operation !== operation ||
    capability.repositoryKeySource !== expectedSource ||
    typeof capability.keyId !== 'string' ||
    capability.keyId.length === 0 ||
    typeof capability.repositoryKeyId !== 'string' ||
    capability.repositoryKeyId.length === 0 ||
    typeof capability.expiresAt !== 'string'
  ) {
    return false;
  }
  if (clock !== undefined) {
    const expires = Date.parse(capability.expiresAt);
    const now = Date.parse(clock.now());
    if (!Number.isFinite(expires) || !Number.isFinite(now) || expires <= now) return false;
  }
  return true;
}
