import type { Clock, IdSource } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import {
  OperationGuard,
  refuse,
  readBoolean,
  readString,
  validateAuthority,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  EncryptionLevel,
  OperationContext,
  Outcome,
  ResolvedAuthority,
  WikiEncryptionLift,
} from '../ports/identity-port.ts';
import type { InMemoryControlPlaneStore, StoredWiki } from '../storage/control-plane.ts';
import type { Authorizer } from '../authority/authorizer.ts';
import type { CapabilityGrantService } from '../capability/grants.ts';
import type { RepositoryKeyService } from '../keys/repository-keys.ts';

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

type LiftParsed = {
  authority: ResolvedAuthority;
  wikiId: string;
  confirmIrreversibleLift: boolean;
  acknowledgeLiftHazard: boolean;
};

export class EncryptionLiftService {
  readonly #store: InMemoryControlPlaneStore;
  readonly #authorizer: Authorizer;
  readonly #grants: CapabilityGrantService;
  readonly #repositoryKeys: RepositoryKeyService;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #idSource: IdSource;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    authorizer: Authorizer;
    grants: CapabilityGrantService;
    repositoryKeys: RepositoryKeyService;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    idSource: IdSource;
  }) {
    this.#store = deps.store;
    this.#authorizer = deps.authorizer;
    this.#grants = deps.grants;
    this.#repositoryKeys = deps.repositoryKeys;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
  }

  async liftWikiEncryption(raw: unknown): Promise<Outcome<WikiEncryptionLift>> {
    const spec: OperationSpec<PlainObject, LiftParsed> = {
      allowedKeys: ['ctx', 'authority', 'wikiId', 'confirmIrreversibleLift', 'acknowledgeLiftHazard'],
      requiredKeys: ['ctx', 'authority', 'wikiId', 'confirmIrreversibleLift', 'acknowledgeLiftHazard'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const wikiId = readString(input, 'wikiId', { safeId: true, maxBytes: 256 }) as string;
        const confirmIrreversibleLift = readBoolean(input, 'confirmIrreversibleLift') as boolean;
        const acknowledgeLiftHazard = readBoolean(input, 'acknowledgeLiftHazard') as boolean;
        if (!confirmIrreversibleLift) {
          refuse('validation_error', { field: 'confirmIrreversibleLift' });
        }
        if (!acknowledgeLiftHazard) {
          refuse('validation_error', { field: 'acknowledgeLiftHazard' });
        }
        return { authority, wikiId, confirmIrreversibleLift, acknowledgeLiftHazard };
      },
    };
    return this.#guard.run('liftWikiEncryption', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'wiki.lift_encryption');
      if (effective.stored.wikiId !== input.wikiId) {
        refuse('wiki_not_found', { subject: input.wikiId });
      }
      const wiki = effective.wiki;
      const key = this.#store.getKeyRecord(input.wikiId);
      if (!key) {
        refuse('internal_error', { detail: { reason: 'missing_key_record' } });
      }
      const current: EncryptionLevel = wiki.encryptionLevel;
      if (current === 'public' || key.level === 'public') {
        refuse('validation_error', { field: 'encryptionLevel', detail: { reason: 'already_public' } });
      }
      if (key.state !== 'active') {
        refuse('validation_error', { field: 'encryptionLevel', detail: { reason: 'key_state' } });
      }
      if (key.level !== current) {
        refuse('internal_error', { detail: { reason: 'level_mismatch' } });
      }
      const previousLevel: 'client_no_escrow' | 'client_escrow_wrapped' =
        current === 'client_no_escrow' ? 'client_no_escrow' : 'client_escrow_wrapped';
      const now = this.#clock.now();
      const repositoryKeyId = this.#idSource.next('rkey');
      const generation = key.repositoryKeyGeneration + 1;
      this.#store.deleteEscrowBlob(key.keyId);
      const updatedKey = {
        ...key,
        level: 'public' as const,
        escrowPresent: false,
        repositoryKeyId,
        repositoryKeySource: 'public_managed' as const,
        repositoryKeyGeneration: generation,
      };
      this.#store.putKeyRecord(updatedKey);
      const updatedWiki: StoredWiki = { ...wiki, encryptionLevel: 'public' };
      this.#store.putWiki(updatedWiki);
      await this.#repositoryKeys.invalidateCapabilities(input.wikiId, now);
      await this.#grants.invalidateWikiGrants(
        effective.stored.tenantId,
        input.wikiId,
        now,
        effective.stored.accountId,
      );
      const liftId = this.#idSource.next('lift');
      const liftedAt = now.toISOString();
      this.#logger.audit({
        operation: 'liftWikiEncryption',
        ids: idsOf(ctx),
        subject: liftId,
        detail: {
          wikiId: input.wikiId,
          tenantId: effective.stored.tenantId,
          previousLevel,
          level: 'public',
          irreversible: true,
          repositoryKeyGeneration: generation,
        },
      });
      return {
        wikiId: input.wikiId,
        tenantId: effective.stored.tenantId,
        previousLevel,
        level: 'public',
        keyId: key.keyId,
        repositoryKeyId,
        liftId,
        liftedAt,
        irreversible: true,
      };
    });
  }
}
