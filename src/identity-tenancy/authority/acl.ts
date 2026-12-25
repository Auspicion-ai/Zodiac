import type { Clock } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import {
  OperationGuard,
  refuse,
  readEnum,
  readString,
  ROLES,
  validateAuthority,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  AclLookup,
  AclRemoval,
  AclRow,
  GetAclRowInput,
  OperationContext,
  Outcome,
  ResolvedAuthority,
  RevokeWikiAclRowInput,
  Role,
  SetWikiAclRowInput,
} from '../ports/identity-port.ts';
import type { InMemoryControlPlaneStore } from '../storage/control-plane.ts';
import type { InMemoryTenantDbRouter } from '../storage/tenant-db.ts';
import type { Authorizer } from './authorizer.ts';

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

type SetParsed = { authority: ResolvedAuthority; wikiId: string; accountId: string; role: Role };
type RevokeParsed = { authority: ResolvedAuthority; wikiId: string; accountId: string };
type GetParsed = { authority: ResolvedAuthority; wikiId: string; accountId: string };

export class AclService {
  readonly #store: InMemoryControlPlaneStore;
  readonly #router: InMemoryTenantDbRouter;
  readonly #authorizer: Authorizer;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    router: InMemoryTenantDbRouter;
    authorizer: Authorizer;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
  }) {
    this.#store = deps.store;
    this.#router = deps.router;
    this.#authorizer = deps.authorizer;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
  }

  async readAclRow(tenantId: string, wikiId: string, accountId: string): Promise<AclRow | null> {
    const db = this.#router.getTenantDb(tenantId);
    if (!db) return null;
    return db.getAcl(wikiId, accountId) ?? null;
  }

  async countOwners(tenantId: string, wikiId: string): Promise<number> {
    const db = this.#router.getTenantDb(tenantId);
    if (!db) return 0;
    return db.listAclByWiki(wikiId).filter((row) => row.role === 'owner').length;
  }

  async upsertAclRow(input: SetWikiAclRowInput): Promise<Outcome<AclRow>> {
    return this.setWikiAclRow(input);
  }

  async setWikiAclRow(raw: unknown): Promise<Outcome<AclRow>> {
    const spec: OperationSpec<PlainObject, SetParsed> = {
      allowedKeys: ['ctx', 'authority', 'wikiId', 'accountId', 'role'],
      requiredKeys: ['ctx', 'authority', 'wikiId', 'accountId', 'role'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const wikiId = readString(input, 'wikiId', { safeId: true, maxBytes: 256 }) as string;
        const accountId = readString(input, 'accountId', { safeId: true, maxBytes: 256 }) as string;
        const role = readEnum<Role>(input, 'role', ROLES) as Role;
        return { authority, wikiId, accountId, role };
      },
    };
    return this.#guard.run('setWikiAclRow', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'wiki.manage_acl');
      if (effective.stored.wikiId !== input.wikiId) {
        refuse('wiki_not_found', { subject: input.wikiId });
      }
      const target = this.#store.getAccountById(input.accountId);
      if (!target) refuse('validation_error', { field: 'accountId' });
      const db = this.#router.getTenantDb(effective.stored.tenantId);
      if (!db) refuse('wiki_not_found', { subject: input.wikiId });
      const existing = db.getAcl(input.wikiId, input.accountId);
      const ownerCount = db.listAclByWiki(input.wikiId).filter((row) => row.role === 'owner').length;
      if (existing && existing.role === 'owner' && input.role !== 'owner' && ownerCount <= 1) {
        refuse('forbidden', {
          subject: input.wikiId,
          detail: { accountId: input.accountId, reason: 'last_owner' },
        });
      }
      const now = this.#clock.now().toISOString();
      const row: AclRow = {
        wikiId: input.wikiId,
        accountId: input.accountId,
        role: input.role,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        grantedBy: effective.stored.accountId,
      };
      db.putAcl(row);
      this.#logger.audit({
        operation: 'setWikiAclRow',
        ids: idsOf(ctx),
        subject: input.wikiId,
        detail: { accountId: input.accountId, role: input.role },
      });
      return row;
    });
  }

  async revokeWikiAclRow(raw: unknown): Promise<Outcome<AclRemoval>> {
    const spec: OperationSpec<PlainObject, RevokeParsed> = {
      allowedKeys: ['ctx', 'authority', 'wikiId', 'accountId'],
      requiredKeys: ['ctx', 'authority', 'wikiId', 'accountId'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const wikiId = readString(input, 'wikiId', { safeId: true, maxBytes: 256 }) as string;
        const accountId = readString(input, 'accountId', { safeId: true, maxBytes: 256 }) as string;
        return { authority, wikiId, accountId };
      },
    };
    return this.#guard.run('revokeWikiAclRow', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'wiki.manage_acl');
      if (effective.stored.wikiId !== input.wikiId) {
        refuse('wiki_not_found', { subject: input.wikiId });
      }
      const db = this.#router.getTenantDb(effective.stored.tenantId);
      if (!db) refuse('wiki_not_found', { subject: input.wikiId });
      const existing = db.getAcl(input.wikiId, input.accountId);
      if (!existing) {
        this.#logger.audit({
          operation: 'revokeWikiAclRow',
          ids: idsOf(ctx),
          subject: input.wikiId,
          detail: { accountId: input.accountId, removed: false, idempotent: true },
        });
        return { wikiId: input.wikiId, accountId: input.accountId, removed: false };
      }
      const ownerCount = db.listAclByWiki(input.wikiId).filter((row) => row.role === 'owner').length;
      if (existing.role === 'owner' && ownerCount <= 1) {
        refuse('forbidden', {
          subject: input.wikiId,
          detail: { accountId: input.accountId, reason: 'last_owner' },
        });
      }
      const removed = db.deleteAcl(input.wikiId, input.accountId);
      this.#logger.audit({
        operation: 'revokeWikiAclRow',
        ids: idsOf(ctx),
        subject: input.wikiId,
        detail: { accountId: input.accountId, removed },
      });
      return { wikiId: input.wikiId, accountId: input.accountId, removed };
    });
  }

  async getAclRow(raw: unknown): Promise<Outcome<AclLookup>> {
    const spec: OperationSpec<PlainObject, GetParsed> = {
      allowedKeys: ['ctx', 'authority', 'wikiId', 'accountId'],
      requiredKeys: ['ctx', 'authority', 'wikiId', 'accountId'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const wikiId = readString(input, 'wikiId', { safeId: true, maxBytes: 256 }) as string;
        const accountId = readString(input, 'accountId', { safeId: true, maxBytes: 256 }) as string;
        return { authority, wikiId, accountId };
      },
    };
    return this.#guard.run('getAclRow', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'wiki.manage_acl');
      if (effective.stored.wikiId !== input.wikiId) {
        refuse('wiki_not_found', { subject: input.wikiId });
      }
      const db = this.#router.getTenantDb(effective.stored.tenantId);
      if (!db) refuse('wiki_not_found', { subject: input.wikiId });
      const row = db.getAcl(input.wikiId, input.accountId) ?? null;
      this.#logger.audit({
        operation: 'getAclRow',
        ids: idsOf(ctx),
        subject: input.wikiId,
        detail: { accountId: input.accountId, present: row !== null, defaultVisibility: 'private' },
      });
      return {
        wikiId: input.wikiId,
        accountId: input.accountId,
        row,
        defaultVisibility: 'private',
      };
    });
  }
}

export type {
  GetAclRowInput,
  RevokeWikiAclRowInput,
  SetWikiAclRowInput,
};
