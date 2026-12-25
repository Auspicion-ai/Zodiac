import { getLimitNumber } from '../../shared/canonical.ts';
import type { Clock, IdSource } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import {
  ENCRYPTION_LEVELS,
  OperationGuard,
  refuse,
  readBoolean,
  readEnum,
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
} from '../ports/identity-port.ts';
import type {
  DestroyWikiKeyInput,
  GetKeyRecordInput,
  InitializeWikiKeyInput,
  KeyRecord,
} from '../ports/key-custody-port.ts';
import type { InMemoryControlPlaneStore, StoredWiki } from '../storage/control-plane.ts';
import type { Authorizer } from '../authority/authorizer.ts';
import type { CapabilityGrantService } from '../capability/grants.ts';
import type { CrossTenantBindingService } from '../capability/cross-tenant-bindings.ts';
import { assertOperationActive } from '../operation-scope.ts';
import type { RepositoryKeyService } from './repository-keys.ts';

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

type InitializeParsed = {
  authority: ResolvedAuthority;
  tenantId: string;
  wikiId: string;
  encryptionLevel: EncryptionLevel;
  acknowledgeNoEscrowHazard?: boolean;
  escrowWrappedKey?: string;
};
type GetParsed = { authority: ResolvedAuthority };
type DestroyParsed = { authority: ResolvedAuthority; wikiId: string };

export class KeyRecordStore {
  readonly #store: InMemoryControlPlaneStore;
  readonly #authorizer: Authorizer;
  readonly #repositoryKeys: RepositoryKeyService;
  readonly #grants: CapabilityGrantService;
  readonly #bindings: CrossTenantBindingService;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #idSource: IdSource;
  readonly #retentionWindowDays: number;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    authorizer: Authorizer;
    repositoryKeys: RepositoryKeyService;
    grants: CapabilityGrantService;
    bindings: CrossTenantBindingService;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    idSource: IdSource;
    retentionWindowDays?: number;
  }) {
    this.#store = deps.store;
    this.#authorizer = deps.authorizer;
    this.#repositoryKeys = deps.repositoryKeys;
    this.#grants = deps.grants;
    this.#bindings = deps.bindings;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
    this.#retentionWindowDays = deps.retentionWindowDays ?? getLimitNumber('retention_window_days');
  }

  async initializeWikiKey(raw: unknown): Promise<Outcome<KeyRecord>> {
    const spec = this.#initializeSpec();
    return this.#guard.run('initializeWikiKey', raw, spec, async (ctx, input) => {
      return this.#initialize(ctx, input, false, true);
    });
  }

  async initializeWikiKeyForProvisioning(
    ctx: OperationContext,
    input: {
      authority: ResolvedAuthority;
      tenantId: string;
      wikiId: string;
      encryptionLevel: EncryptionLevel;
      acknowledgeNoEscrowHazard?: boolean;
      escrowWrappedKey?: string;
    },
    options: { emitAudit?: boolean } = {},
  ): Promise<KeyRecord> {
    return this.#initialize(ctx, input, true, options.emitAudit ?? true);
  }

  #initializeSpec(): OperationSpec<PlainObject, InitializeParsed> {
    return {
      allowedKeys: [
        'ctx',
        'authority',
        'tenantId',
        'wikiId',
        'encryptionLevel',
        'acknowledgeNoEscrowHazard',
        'escrowWrappedKey',
      ],
      requiredKeys: ['ctx', 'authority', 'tenantId', 'wikiId', 'encryptionLevel'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const tenantId = readString(input, 'tenantId', { safeId: true, maxBytes: 256 }) as string;
        const wikiId = readString(input, 'wikiId', { safeId: true, maxBytes: 256 }) as string;
        const encryptionLevel = readEnum<EncryptionLevel>(
          input,
          'encryptionLevel',
          ENCRYPTION_LEVELS,
        ) as EncryptionLevel;
        const acknowledgeNoEscrowHazard = readBoolean(input, 'acknowledgeNoEscrowHazard', {
          required: false,
        });
        const escrowWrappedKey = readString(input, 'escrowWrappedKey', {
          required: false,
          maxBytes: getLimitNumber('json_request_body_bytes_max'),
          nonEmpty: false,
        });
        return {
          authority,
          tenantId,
          wikiId,
          encryptionLevel,
          ...(acknowledgeNoEscrowHazard !== undefined ? { acknowledgeNoEscrowHazard } : {}),
          ...(escrowWrappedKey !== undefined ? { escrowWrappedKey } : {}),
        };
      },
    };
  }

  async #initialize(
    ctx: OperationContext,
    input: InitializeParsed,
    provisioning: boolean,
    emitAudit: boolean,
  ): Promise<KeyRecord> {
    const effective = await this.#authorizer.revalidateAuthority(input.authority);
    if (
      effective.stored.tenantId !== input.tenantId ||
      effective.stored.wikiId !== input.wikiId
    ) {
      refuse('wiki_not_found', { subject: input.wikiId });
    }
    if (effective.effectiveRole !== 'owner') {
      refuse('forbidden', {
        subject: input.wikiId,
        detail: { role: effective.effectiveRole },
      });
    }
    const level = input.encryptionLevel;
    const escrow = input.escrowWrappedKey;
    if (level === 'client_escrow_wrapped') {
      if (escrow === undefined || escrow.length === 0) {
        refuse('validation_error', { field: 'escrowWrappedKey' });
      }
    } else if (escrow !== undefined) {
      refuse('validation_error', { field: 'escrowWrappedKey' });
    }
    if (level === 'client_no_escrow' && input.acknowledgeNoEscrowHazard !== true) {
      refuse('validation_error', { field: 'acknowledgeNoEscrowHazard' });
    }
    assertOperationActive();
    const wiki = this.#store.getWiki(input.wikiId);
    if (!wiki || wiki.tenantId !== input.tenantId) {
      refuse('wiki_not_found', { subject: input.wikiId });
    }
    const existing = this.#store.getKeyRecord(input.wikiId);
    if (existing) {
      if (existing.state === 'active' && existing.level === level) {
        if (emitAudit) {
          this.#logger.audit({
            operation: 'initializeWikiKey',
            ids: idsOf(ctx),
            subject: existing.keyId,
            detail: {
              wikiId: existing.wikiId,
              level: existing.level,
              repositoryKeySource: existing.repositoryKeySource,
              idempotent: true,
            },
          });
        }
        return { ...existing };
      }
      if (existing.state === 'active') {
        refuse('validation_error', { field: 'encryptionLevel', detail: { reason: 'level_mismatch' } });
      }
      refuse('validation_error', { field: 'encryptionLevel', detail: { reason: 'key_state' } });
    }
    const now = this.#clock.now();
    const keyId = this.#idSource.next('key');
    const repositoryKeyId = this.#idSource.next('rkey');
    const repositoryKeySource = level === 'public' ? 'public_managed' : 'client_owned';
    const escrowPresent = level === 'client_escrow_wrapped';
    const record: KeyRecord = {
      keyId,
      wikiId: input.wikiId,
      tenantId: input.tenantId,
      level,
      state: 'active',
      escrowPresent,
      repositoryKeyId,
      repositoryKeySource,
      repositoryKeyGeneration: 1,
      createdAt: now.toISOString(),
    };
    this.#store.putKeyRecord(record, escrowPresent ? escrow : undefined);
    const updatedWiki: StoredWiki = {
      ...wiki,
      keyId,
      encryptionLevel: level,
      ...(level === 'client_no_escrow' ? { noEscrowHazardAcknowledged: true } : {}),
    };
    this.#store.putWiki(updatedWiki);
    if (emitAudit) {
      this.#logger.audit({
        operation: 'initializeWikiKey',
        ids: idsOf(ctx),
        subject: keyId,
        detail: {
          wikiId: input.wikiId,
          tenantId: input.tenantId,
          level,
          escrowPresent,
          repositoryKeySource,
          provisioning,
          noEscrowHazardAcknowledged: level === 'client_no_escrow',
        },
      });
    }
    return { ...record };
  }

  async getKeyRecord(raw: unknown): Promise<Outcome<KeyRecord>> {
    const spec: OperationSpec<PlainObject, GetParsed> = {
      allowedKeys: ['ctx', 'authority'],
      requiredKeys: ['ctx', 'authority'],
      validate: (input) => ({ authority: validateAuthority(input, 'authority') }),
    };
    return this.#guard.run('getKeyRecord', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.revalidateAuthority(input.authority, {
        allowDeletedWiki: true,
      });
      const key = this.#store.getKeyRecord(effective.stored.wikiId);
      if (!key) {
        refuse('key_unavailable', { subject: effective.stored.wikiId });
      }
      if (key.state === 'destroyed') {
        refuse('key_unavailable', { subject: key.keyId, detail: { wikiId: key.wikiId, state: key.state } });
      }
      this.#logger.audit({
        operation: 'getKeyRecord',
        ids: idsOf(ctx),
        subject: key.wikiId,
        detail: {
          keyId: key.keyId,
          level: key.level,
          state: key.state,
          escrowPresent: key.escrowPresent,
          repositoryKeyId: key.repositoryKeyId,
          repositoryKeySource: key.repositoryKeySource,
          repositoryKeyGeneration: key.repositoryKeyGeneration,
        },
      });
      return { ...key };
    });
  }

  async markDestroyRequested(tenantId: string, wikiId: string, at: Date): Promise<KeyRecord> {
    const key = this.#store.getKeyRecord(wikiId);
    if (!key || key.tenantId !== tenantId) {
      throw new Error('key record not found');
    }
    if (key.state !== 'active') return key;
    const updated: KeyRecord = {
      ...key,
      state: 'pending_destroy',
      destroyRequestedAt: at.toISOString(),
    };
    this.#store.putKeyRecord(updated);
    return updated;
  }

  async destroyKeyForFinalize(
    tenantId: string,
    wikiId: string,
    at: Date,
  ): Promise<KeyRecord | undefined> {
    const key = this.#store.getKeyRecord(wikiId);
    if (!key || key.tenantId !== tenantId) return undefined;
    if (key.state === 'destroyed') return key;
    const updated: KeyRecord = {
      ...key,
      state: 'destroyed',
      escrowPresent: false,
      destroyedAt: at.toISOString(),
      ...(key.destroyRequestedAt !== undefined
        ? { destroyRequestedAt: key.destroyRequestedAt }
        : { destroyRequestedAt: at.toISOString() }),
    };
    this.#store.deleteEscrowBlob(key.keyId);
    this.#store.putKeyRecord(updated);
    await this.#repositoryKeys.invalidateCapabilities(wikiId, at);
    await this.#grants.invalidateWikiGrants(tenantId, wikiId, at);
    await this.#bindings.invalidateBindingsForWiki(tenantId, wikiId, at);
    return updated;
  }

  async destroyWikiKey(raw: unknown): Promise<Outcome<KeyRecord>> {
    const spec: OperationSpec<PlainObject, DestroyParsed> = {
      allowedKeys: ['ctx', 'authority', 'wikiId'],
      requiredKeys: ['ctx', 'authority', 'wikiId'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const wikiId = readString(input, 'wikiId', { safeId: true, maxBytes: 256 }) as string;
        return { authority, wikiId };
      },
    };
    return this.#guard.run('destroyWikiKey', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'key.destroy', {
        allowDeletedWiki: true,
      });
      if (effective.stored.wikiId !== input.wikiId) {
        refuse('wiki_not_found', { subject: input.wikiId });
      }
      const key = this.#store.getKeyRecord(input.wikiId);
      if (!key) refuse('wiki_not_found', { subject: input.wikiId });
      const tenant = this.#store.getTenant(effective.stored.tenantId);
      if (!tenant) refuse('wiki_not_found', { subject: input.wikiId });
      if (key.state === 'destroyed') {
        this.#logger.audit({
          operation: 'destroyWikiKey',
          ids: idsOf(ctx),
          subject: key.keyId,
          detail: { wikiId: input.wikiId, state: 'destroyed', idempotent: true },
        });
        return { ...key };
      }
      const now = this.#clock.now();
      if (tenant.state === 'active' || tenant.state === 'provisioning') {
        refuse('forbidden', {
          subject: input.wikiId,
          detail: { reason: 'tenant_not_deleting' },
        });
      }
      if (tenant.state === 'deletion_requested') {
        if (tenant.deletionRequestedAt === undefined) {
          refuse('forbidden', {
            subject: tenant.tenantId,
            detail: { reason: 'deletion_not_requested' },
          });
        }
        const windowMs = this.#retentionWindowDays * 24 * 60 * 60 * 1000;
        if (now.getTime() < Date.parse(tenant.deletionRequestedAt) + windowMs) {
          refuse('forbidden', {
            subject: 'deletion.retention_window',
            detail: { retentionWindowDays: this.#retentionWindowDays },
          });
        }
      }
      if (key.state !== 'pending_destroy' && tenant.state === 'deletion_requested') {
        refuse('forbidden', {
          subject: tenant.tenantId,
          detail: { reason: 'key_not_pending_destroy' },
        });
      }
      const updated: KeyRecord = {
        ...key,
        state: 'destroyed',
        escrowPresent: false,
        destroyedAt: now.toISOString(),
        ...(key.destroyRequestedAt !== undefined
          ? { destroyRequestedAt: key.destroyRequestedAt }
          : { destroyRequestedAt: now.toISOString() }),
      };
      this.#store.deleteEscrowBlob(key.keyId);
      this.#store.putKeyRecord(updated);
      await this.#repositoryKeys.invalidateCapabilities(input.wikiId, now);
      await this.#grants.invalidateWikiGrants(
        effective.stored.tenantId,
        input.wikiId,
        now,
        effective.stored.accountId,
      );
      await this.#bindings.invalidateBindingsForWiki(
        effective.stored.tenantId,
        input.wikiId,
        now,
        effective.stored.accountId,
      );
      this.#logger.audit({
        operation: 'destroyWikiKey',
        ids: idsOf(ctx),
        subject: key.keyId,
        detail: { wikiId: input.wikiId, state: 'destroyed' },
      });
      return { ...updated };
    });
  }
}
