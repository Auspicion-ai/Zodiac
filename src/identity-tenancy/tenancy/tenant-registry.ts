import { getLimitNumber } from '../../shared/canonical.ts';
import type { Clock } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import {
  OperationGuard,
  refuse,
  readString,
  validateAuthority,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import { assertOperationActive } from '../operation-scope.ts';
import type {
  OperationContext,
  Outcome,
  ResolvedAuthority,
  TenantRecord,
} from '../ports/identity-port.ts';
import type {
  InMemoryControlPlaneStore,
  StoredTenantRecord,
  StoredWiki,
} from '../storage/control-plane.ts';
import type { InMemoryTenantDbRouter, ProvisioningAdapter } from '../storage/tenant-db.ts';
import type { Authorizer } from '../authority/authorizer.ts';
import type { CrossTenantBindingService } from '../capability/cross-tenant-bindings.ts';
import type { KeyRecordStore } from '../keys/key-records.ts';

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

function tenantWithoutDatabaseId(tenant: TenantRecord): TenantRecord {
  const { databaseId: _databaseId, ...rest } = tenant;
  return rest;
}

type GetParsed = { authority: ResolvedAuthority; tenantId: string };
type DeleteParsed = { authority: ResolvedAuthority; tenantId: string };

export class TenantRegistry {
  readonly #store: InMemoryControlPlaneStore;
  readonly #router: InMemoryTenantDbRouter;
  readonly #adapter: ProvisioningAdapter;
  readonly #authorizer: Authorizer;
  readonly #keys: KeyRecordStore;
  readonly #bindings: CrossTenantBindingService;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #retentionWindowDays: number;
  readonly #finalizationFault?: (step: string) => boolean;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    router: InMemoryTenantDbRouter;
    adapter: ProvisioningAdapter;
    authorizer: Authorizer;
    keys: KeyRecordStore;
    bindings: CrossTenantBindingService;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    retentionWindowDays?: number;
    finalizationFault?: (step: string) => boolean;
  }) {
    this.#store = deps.store;
    this.#router = deps.router;
    this.#adapter = deps.adapter;
    this.#authorizer = deps.authorizer;
    this.#keys = deps.keys;
    this.#bindings = deps.bindings;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#retentionWindowDays = deps.retentionWindowDays ?? getLimitNumber('retention_window_days');
    this.#finalizationFault = deps.finalizationFault;
  }

  #shouldFailFinalization(step: string): boolean {
    return this.#finalizationFault ? this.#finalizationFault(step) : false;
  }

  async getTenantRecord(raw: unknown): Promise<Outcome<TenantRecord>> {
    const spec: OperationSpec<PlainObject, GetParsed> = {
      allowedKeys: ['ctx', 'authority', 'tenantId'],
      requiredKeys: ['ctx', 'authority', 'tenantId'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const tenantId = readString(input, 'tenantId', { safeId: true, maxBytes: 256 }) as string;
        return { authority, tenantId };
      },
    };
    return this.#guard.run('getTenantRecord', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.revalidateAuthority(input.authority);
      if (effective.stored.tenantId !== input.tenantId) {
        refuse('wiki_not_found', { subject: input.tenantId });
      }
      if (effective.effectiveRole !== 'owner') {
        refuse('forbidden', {
          subject: input.tenantId,
          detail: { role: effective.effectiveRole },
        });
      }
      const tenant = this.#store.getTenant(input.tenantId);
      if (!tenant) refuse('wiki_not_found', { subject: input.tenantId });
      const alreadyDisclosed = this.#store.isTenantDatabaseIdDisclosed(input.tenantId);
      if (!alreadyDisclosed) {
        this.#store.markTenantDatabaseIdDisclosed(input.tenantId);
      }
      this.#logger.audit({
        operation: 'getTenantRecord',
        ids: idsOf(ctx),
        subject: input.tenantId,
        detail: {
          state: tenant.state,
          region: tenant.region ?? 'default',
          databaseIdDisclosed: true,
          databaseIdRepeated: alreadyDisclosed,
        },
      });
      return alreadyDisclosed ? tenantWithoutDatabaseId(tenant) : { ...tenant };
    });
  }

  async requestTenantDeletion(raw: unknown): Promise<Outcome<TenantRecord>> {
    const spec: OperationSpec<PlainObject, DeleteParsed> = {
      allowedKeys: ['ctx', 'authority', 'tenantId'],
      requiredKeys: ['ctx', 'authority', 'tenantId'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const tenantId = readString(input, 'tenantId', { safeId: true, maxBytes: 256 }) as string;
        return { authority, tenantId };
      },
    };
    return this.#guard.run('requestTenantDeletion', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'wiki.delete', {
        allowDeletedWiki: true,
      });
      if (effective.stored.tenantId !== input.tenantId) {
        refuse('wiki_not_found', { subject: input.tenantId });
      }
      const tenant = this.#store.getTenant(input.tenantId);
      if (!tenant) refuse('wiki_not_found', { subject: input.tenantId });
      if (tenant.state === 'deleted') {
        this.#logger.audit({
          operation: 'requestTenantDeletion',
          ids: idsOf(ctx),
          subject: input.tenantId,
          detail: { state: 'deleted', idempotent: true, localOnly: true },
        });
        return tenantWithoutDatabaseId(tenant);
      }
      if (tenant.state === 'deletion_requested') {
        this.#logger.audit({
          operation: 'requestTenantDeletion',
          ids: idsOf(ctx),
          subject: input.tenantId,
          detail: { state: 'deletion_requested', idempotent: true, localOnly: true },
        });
        return tenantWithoutDatabaseId(tenant);
      }
      if (tenant.state !== 'active') {
        refuse('forbidden', { subject: input.tenantId, detail: { state: tenant.state } });
      }
      if (!this.#store.getKeyRecord(tenant.wikiId)) {
        refuse('internal_error', { subject: input.tenantId, detail: { reason: 'missing_key_record' } });
      }
      const now = this.#clock.now();
      const updated: StoredTenantRecord = {
        ...tenant,
        state: 'deletion_requested',
        deletionRequestedAt: now.toISOString(),
      };
      await this.#bindings.invalidateBindingsForTenant(
        tenant.tenantId,
        now,
        effective.stored.accountId,
      );
      assertOperationActive();
      this.#store.putTenant(updated);
      this.#store.setTenantDeletionAuthorizedActor(
        tenant.tenantId,
        effective.stored.accountId,
        now,
      );
      await this.#keys.markDestroyRequested(tenant.tenantId, tenant.wikiId, now);
      this.#logger.audit({
        operation: 'requestTenantDeletion',
        ids: idsOf(ctx),
        subject: input.tenantId,
        detail: { state: 'deletion_requested', localOnly: true },
      });
      return tenantWithoutDatabaseId(updated);
    });
  }

  async finalizeTenantDeletion(raw: unknown): Promise<Outcome<TenantRecord>> {
    const spec: OperationSpec<PlainObject, DeleteParsed> = {
      allowedKeys: ['ctx', 'authority', 'tenantId'],
      requiredKeys: ['ctx', 'authority', 'tenantId'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const tenantId = readString(input, 'tenantId', { safeId: true, maxBytes: 256 }) as string;
        return { authority, tenantId };
      },
    };
    return this.#guard.run('finalizeTenantDeletion', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'wiki.delete', {
        allowDeletedWiki: true,
      });
      if (effective.stored.tenantId !== input.tenantId) {
        refuse('wiki_not_found', { subject: input.tenantId });
      }
      const tenant = this.#store.getTenant(input.tenantId);
      if (!tenant) refuse('wiki_not_found', { subject: input.tenantId });
      if (tenant.state === 'deleted') {
        this.#logger.audit({
          operation: 'finalizeTenantDeletion',
          ids: idsOf(ctx),
          subject: input.tenantId,
          detail: { state: 'deleted', idempotent: true, localOnly: true },
        });
        return tenantWithoutDatabaseId(tenant);
      }
      if (tenant.state !== 'deletion_requested') {
        refuse('forbidden', {
          subject: input.tenantId,
          detail: { state: tenant.state, reason: 'deletion_not_requested' },
        });
      }
      if (tenant.deletionRequestedAt === undefined) {
        refuse('forbidden', {
          subject: input.tenantId,
          detail: { reason: 'deletion_not_requested' },
        });
      }
      const now = this.#clock.now();
      const windowMs = this.#retentionWindowDays * 24 * 60 * 60 * 1000;
      if (now.getTime() < Date.parse(tenant.deletionRequestedAt) + windowMs) {
        refuse('forbidden', {
          subject: 'deletion.retention_window',
          detail: { retentionWindowDays: this.#retentionWindowDays },
        });
      }
      this.#store.markTenantFinalizing(tenant.tenantId, now, effective.stored.accountId);
      if (this.#shouldFailFinalization('before_db_drop')) {
        throw new Error('finalization_fault');
      }
      const databaseId = tenant.databaseId;
      if (databaseId === undefined) {
        refuse('internal_error', { subject: tenant.tenantId, detail: { reason: 'missing_database_id' } });
      }
      assertOperationActive();
      const dropPromise = this.#adapter.dropTenantDatabase(databaseId);
      dropPromise.catch(() => {
        // Attach a handler so a late adapter rejection after timeout/cancellation
        // cannot become an unhandled rejection.
      });
      await dropPromise;
      assertOperationActive();
      this.#router.detachDatabase(databaseId);
      if (this.#shouldFailFinalization('after_db_drop')) {
        throw new Error('finalization_fault');
      }
      assertOperationActive();
      await this.#keys.destroyKeyForFinalize(tenant.tenantId, tenant.wikiId, now);
      if (this.#shouldFailFinalization('after_key_destroy')) {
        throw new Error('finalization_fault');
      }
      await this.#bindings.invalidateBindingsForTenant(
        tenant.tenantId,
        now,
        effective.stored.accountId,
      );
      const wiki = this.#store.getWiki(tenant.wikiId);
      if (wiki) {
        const updatedWiki: StoredWiki = { ...wiki, state: 'deleted' };
        this.#store.putWiki(updatedWiki);
      }
      const updated: StoredTenantRecord = {
        ...tenant,
        state: 'deleted',
        deletedAt: now.toISOString(),
      };
      this.#store.putTenant(updated);
      this.#store.setTenantDeletionAuthorizedActor(
        tenant.tenantId,
        effective.stored.accountId,
        now,
      );
      this.#store.clearTenantFinalizing(tenant.tenantId);
      this.#logger.audit({
        operation: 'finalizeTenantDeletion',
        ids: idsOf(ctx),
        subject: input.tenantId,
        detail: {
          state: 'deleted',
          tenantDatabaseDropped: true,
          keyDestroyed: true,
          localOnly: true,
        },
      });
      return tenantWithoutDatabaseId(updated);
    });
  }
}
