import type { Clock, IdSource } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import { REPOSITORY_CAPABILITY_TTL_MS } from '../constants.ts';
import { hmacSha256Base64Url } from '../crypto.ts';
import {
  OperationGuard,
  refuse,
  readEnum,
  readIsoDate,
  readString,
  REPOSITORY_KEY_OPERATIONS,
  validateAuthority,
  validateSecondFactorProof,
  type FaultInjector,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  OperationContext,
  Outcome,
  RepositoryKeyOperation,
  ResolvedAuthority,
  SecondFactorProof,
} from '../ports/identity-port.ts';
import type {
  RepositoryKeyMaterial,
  ScopedRepositoryKeyCapability,
} from '../ports/key-custody-port.ts';
import type {
  InMemoryControlPlaneStore,
  StoredRepositoryKeyCapability,
} from '../storage/control-plane.ts';
import type { Authorizer } from '../authority/authorizer.ts';
import type { SecondFactorService } from '../auth/second-factor.ts';

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

function toPublicCapability(record: StoredRepositoryKeyCapability): ScopedRepositoryKeyCapability {
  return {
    capabilityId: record.capabilityId,
    wikiId: record.wikiId,
    tenantId: record.tenantId,
    level: record.level,
    operation: record.operation,
    keyId: record.keyId,
    repositoryKeyId: record.repositoryKeyId,
    repositoryKeySource: record.repositoryKeySource,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
  };
}

type IssueParsed = {
  authority: ResolvedAuthority;
  operation: RepositoryKeyOperation;
  expiresAt?: string;
  secondFactor?: SecondFactorProof;
};
type RedeemParsed = {
  capabilityId: string;
  wikiId: string;
  operation: RepositoryKeyOperation;
};

export class RepositoryKeyService {
  readonly #store: InMemoryControlPlaneStore;
  readonly #authorizer: Authorizer;
  readonly #secondFactors: SecondFactorService;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #idSource: IdSource;
  readonly #faults: FaultInjector;
  readonly #masterKey: string;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    authorizer: Authorizer;
    secondFactors: SecondFactorService;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    idSource: IdSource;
    faults: FaultInjector;
    masterKey: string;
  }) {
    this.#store = deps.store;
    this.#authorizer = deps.authorizer;
    this.#secondFactors = deps.secondFactors;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
    this.#faults = deps.faults;
    this.#masterKey = deps.masterKey;
  }

  async issueRepositoryKeyCapability(
    raw: unknown,
  ): Promise<Outcome<ScopedRepositoryKeyCapability>> {
    const spec: OperationSpec<PlainObject, IssueParsed> = {
      allowedKeys: ['ctx', 'authority', 'operation', 'expiresAt', 'secondFactor'],
      requiredKeys: ['ctx', 'authority', 'operation'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const operation = readEnum<RepositoryKeyOperation>(
          input,
          'operation',
          REPOSITORY_KEY_OPERATIONS,
        ) as RepositoryKeyOperation;
        const expiresAt = readIsoDate(input, 'expiresAt', { required: false });
        const secondFactor = validateSecondFactorProof(input, 'secondFactor', false);
        return {
          authority,
          operation,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          ...(secondFactor !== undefined ? { secondFactor } : {}),
        };
      },
    };
    return this.#guard.run('issueRepositoryKeyCapability', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'key.repository', {
        allowDeletedWiki: true,
      });
      const now = this.#clock.now();
      if (input.expiresAt !== undefined && Date.parse(input.expiresAt) <= now.getTime()) {
        refuse('validation_error', { field: 'expiresAt' });
      }
      const key = this.#store.getKeyRecord(effective.stored.wikiId);
      if (!key) {
        refuse('key_unavailable', { subject: effective.stored.wikiId });
      }
      if (key.state !== 'active') {
        refuse('key_unavailable', { subject: key.keyId });
      }
      let proofResult:
        | {
            readonly secondFactorId: string;
            readonly accountId: string;
            readonly method: 'totp' | 'webauthn' | 'recovery_code';
            readonly proofDigest: string;
          }
        | undefined;
      if (key.level === 'client_escrow_wrapped') {
        proofResult = await this.#secondFactors.verifyOwnerSecondFactor(
          effective.stored.accountId,
          input.secondFactor,
          now,
        );
      }
      const issuedAt = now.toISOString();
      const expiresAt =
        input.expiresAt ?? new Date(now.getTime() + REPOSITORY_CAPABILITY_TTL_MS).toISOString();
      const capabilityId = this.#idSource.next('cap');
      const record: StoredRepositoryKeyCapability = {
        capabilityId,
        wikiId: key.wikiId,
        tenantId: key.tenantId,
        level: key.level,
        operation: input.operation,
        keyId: key.keyId,
        repositoryKeyId: key.repositoryKeyId,
        repositoryKeySource: key.repositoryKeySource,
        state: 'active',
        issuedAt,
        expiresAt,
      };
      if (proofResult !== undefined) {
        this.#secondFactors.consumeProof(proofResult);
      }
      this.#store.putRepoCapability(record);
      this.#logger.audit({
        operation: 'issueRepositoryKeyCapability',
        ids: idsOf(ctx),
        subject: capabilityId,
        detail: {
          wikiId: key.wikiId,
          operation: input.operation,
          level: key.level,
          repositoryKeySource: key.repositoryKeySource,
        },
      });
      return toPublicCapability(record);
    });
  }

  async redeemRepositoryKeyCapability(raw: unknown): Promise<Outcome<RepositoryKeyMaterial>> {
    const spec: OperationSpec<PlainObject, RedeemParsed> = {
      allowedKeys: ['ctx', 'capabilityId', 'wikiId', 'operation'],
      requiredKeys: ['ctx', 'capabilityId', 'wikiId', 'operation'],
      validate: (input) => {
        const capabilityId = readString(input, 'capabilityId', { maxBytes: 256 }) as string;
        const wikiId = readString(input, 'wikiId', { safeId: true, maxBytes: 256 }) as string;
        const operation = readEnum<RepositoryKeyOperation>(
          input,
          'operation',
          REPOSITORY_KEY_OPERATIONS,
        ) as RepositoryKeyOperation;
        return { capabilityId, wikiId, operation };
      },
    };
    return this.#guard.run('redeemRepositoryKeyCapability', raw, spec, async (ctx, input) => {
      if (ctx.surface !== 'internal') {
        refuse('forbidden', { subject: 'surface', detail: { surface: ctx.surface } });
      }
      const now = this.#clock.now();
      const capability = this.#store.getRepoCapability(input.capabilityId);
      if (!capability) {
        refuse('capability_invalid', { field: 'capabilityId' });
      }
      if (capability.wikiId !== input.wikiId || capability.operation !== input.operation) {
        refuse('capability_invalid', { subject: input.capabilityId });
      }
      if (capability.state !== 'active' || capability.revokedAt !== undefined) {
        refuse('capability_revoked', { subject: input.capabilityId });
      }
      if (Date.parse(capability.expiresAt) <= now.getTime()) {
        refuse('capability_revoked', { subject: input.capabilityId });
      }
      const key = this.#store.getKeyRecord(capability.wikiId);
      if (
        !key ||
        key.state !== 'active' ||
        key.keyId !== capability.keyId ||
        key.repositoryKeyId !== capability.repositoryKeyId ||
        key.level !== capability.level
      ) {
        refuse('key_unavailable', { subject: capability.wikiId });
      }
      if (this.#faults.shouldFail('fault.identity.key_unwrap', 'redeemRepositoryKeyCapability')) {
        refuse('key_unavailable', { detail: { faultPoint: 'fault.identity.key_unwrap' } });
      }
      if (capability.redeemedAt === undefined) {
        this.#store.putRepoCapability({ ...capability, redeemedAt: now.toISOString() });
      }
      const keyMaterial = hmacSha256Base64Url(
        this.#masterKey,
        `repository-key:v1:${key.tenantId}:${key.wikiId}:${key.keyId}:${key.repositoryKeyId}:${key.repositoryKeyGeneration}`,
      );
      this.#logger.audit({
        operation: 'redeemRepositoryKeyCapability',
        ids: idsOf(ctx),
        subject: capability.capabilityId,
        detail: {
          wikiId: key.wikiId,
          operation: capability.operation,
          level: key.level,
          repositoryKeySource: key.repositoryKeySource,
        },
      });
      return {
        capabilityId: capability.capabilityId,
        wikiId: key.wikiId,
        tenantId: key.tenantId,
        level: key.level,
        operation: capability.operation,
        keyId: key.keyId,
        repositoryKeyId: key.repositoryKeyId,
        keyMaterial,
      };
    });
  }

  async invalidateCapabilities(wikiId: string, at: Date): Promise<void> {
    for (const record of this.#store.listRepoCapabilitiesByWiki(wikiId)) {
      if (record.state === 'revoked') continue;
      this.#store.putRepoCapability({
        ...record,
        state: 'revoked',
        revokedAt: at.toISOString(),
      });
    }
  }
}
