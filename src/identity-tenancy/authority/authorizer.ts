import type { Clock, IdSource } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import { AUTHORITY_TTL_MS } from '../constants.ts';
import {
  OperationGuard,
  refuse,
  readEnum,
  readString,
  validateAuthority,
  WIKI_ACTIONS,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  AuthorizationDecision,
  OperationContext,
  Outcome,
  ResolvedAuthority,
  Role,
  TenantRecord,
  WikiAction,
} from '../ports/identity-port.ts';
import type {
  InMemoryControlPlaneStore,
  StoredAccount,
  StoredAuthority,
  StoredCapabilityGrant,
  StoredWiki,
} from '../storage/control-plane.ts';
import type { InMemoryTenantDbRouter } from '../storage/tenant-db.ts';
import type { AccountService } from '../auth/accounts.ts';

export interface EffectiveAuthority {
  readonly stored: StoredAuthority;
  readonly account?: StoredAccount;
  readonly wiki: StoredWiki;
  readonly tenant: TenantRecord;
  readonly effectiveRole: Role;
  readonly isCapability: boolean;
  readonly grant?: StoredCapabilityGrant;
}

const ENCRYPTION_GATED_ACTIONS: ReadonlySet<WikiAction> = new Set<WikiAction>([
  'wiki.publish',
  'wiki.index',
  'wiki.reference',
  'wiki.cite',
  'wiki.vector_egress',
]);

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

type ResolveParsed = { sessionRef: string; wikiId: string };
type AuthorizeParsed = { authority: ResolvedAuthority; action: WikiAction; resource?: string };

export class Authorizer {
  readonly #store: InMemoryControlPlaneStore;
  readonly #router: InMemoryTenantDbRouter;
  readonly #accounts: AccountService;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #idSource: IdSource;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    router: InMemoryTenantDbRouter;
    accounts: AccountService;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    idSource: IdSource;
  }) {
    this.#store = deps.store;
    this.#router = deps.router;
    this.#accounts = deps.accounts;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
  }

  async resolveAuthority(raw: unknown): Promise<Outcome<ResolvedAuthority>> {
    const spec: OperationSpec<PlainObject, ResolveParsed> = {
      allowedKeys: ['ctx', 'sessionRef', 'wikiId'],
      requiredKeys: ['ctx', 'sessionRef', 'wikiId'],
      validate: (input) => ({
        sessionRef: readString(input, 'sessionRef', { safeId: true, maxBytes: 256 }) as string,
        wikiId: readString(input, 'wikiId', { safeId: true, maxBytes: 256 }) as string,
      }),
    };
    return this.#guard.run('resolveAuthority', raw, spec, async (ctx, input) => {
      const now = this.#clock.now();
      const session = await this.#accounts.getActiveSession(input.sessionRef, now);
      if (!session) refuse('unauthenticated', { subject: 'session' });
      const wiki = this.#store.getWiki(input.wikiId);
      if (!wiki || wiki.state === 'deleted') {
        refuse('wiki_not_found', { subject: input.wikiId });
      }
      const tenant = this.#store.getTenant(wiki.tenantId);
      if (!tenant || tenant.state === 'deleted') {
        refuse('wiki_not_found', { subject: input.wikiId });
      }
      const db = this.#router.getTenantDb(wiki.tenantId);
      if (!db) refuse('wiki_not_found', { subject: input.wikiId });
      const acl = db.getAcl(input.wikiId, session.accountId);
      if (!acl) refuse('wiki_not_found', { subject: input.wikiId });
      const authorityRef = this.#idSource.next('auth');
      const authorityExpiry = Math.min(
        now.getTime() + AUTHORITY_TTL_MS,
        Date.parse(session.expiresAt),
      );
      const expiresAt = new Date(authorityExpiry).toISOString();
      const stored: StoredAuthority = {
        authorityRef,
        accountId: session.accountId,
        authMethod: session.authMethod,
        ...(session.deviceId !== undefined ? { deviceId: session.deviceId } : {}),
        wikiId: input.wikiId,
        tenantId: wiki.tenantId,
        role: acl.role,
        sessionRef: session.sessionRef,
        issuedAt: now.toISOString(),
        expiresAt,
      };
      this.#store.putAuthority(stored);
      this.#logger.audit({
        operation: 'resolveAuthority',
        ids: idsOf(ctx),
        subject: input.wikiId,
        detail: { role: acl.role, tenantId: wiki.tenantId },
      });
      const keyRecord = this.#store.getKeyRecord(input.wikiId);
      const authoritativeLevel = keyRecord ? keyRecord.level : wiki.encryptionLevel;
      return {
        authorityRef,
        principalId: session.accountId,
        tenantId: wiki.tenantId,
        wikiId: input.wikiId,
        role: acl.role,
        encryptionLevel: authoritativeLevel,
        authMethod: session.authMethod,
        issuedAt: stored.issuedAt,
        expiresAt,
      };
    });
  }

  async authorizeAction(raw: unknown): Promise<Outcome<AuthorizationDecision>> {
    const spec: OperationSpec<PlainObject, AuthorizeParsed> = {
      allowedKeys: ['ctx', 'authority', 'action', 'resource'],
      requiredKeys: ['ctx', 'authority', 'action'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const action = readEnum<WikiAction>(input, 'action', WIKI_ACTIONS) as WikiAction;
        const resource = readString(input, 'resource', {
          required: false,
          maxBytes: 1024,
          nonEmpty: false,
        });
        return { authority, action, ...(resource !== undefined ? { resource } : {}) };
      },
    };
    return this.#guard.run('authorizeAction', raw, spec, async (ctx, input) => {
      const effective = await this.revalidateAuthority(input.authority);
      if (!this.canPerform(effective.effectiveRole, input.action)) {
        refuse('forbidden', {
          subject: effective.stored.wikiId,
          detail: { action: input.action, role: effective.effectiveRole },
        });
      }
      if (this.requiresEncryptionLift(effective.wiki.encryptionLevel, input.action)) {
        refuse('encryption_lift_required', {
          subject: effective.stored.wikiId,
          detail: { action: input.action, level: effective.wiki.encryptionLevel },
        });
      }
      this.#logger.audit({
        operation: 'authorizeAction',
        ids: idsOf(ctx),
        subject: effective.stored.wikiId,
        detail: {
          action: input.action,
          role: effective.effectiveRole,
          level: effective.wiki.encryptionLevel,
          principalId: effective.stored.accountId,
          ...(effective.stored.capabilityGrantId !== undefined
            ? { grantId: effective.stored.capabilityGrantId }
            : {}),
        },
      });
      return {
        allowed: true,
        action: input.action,
        tenantId: effective.stored.tenantId,
        wikiId: effective.stored.wikiId,
      };
    });
  }

  async revalidateAuthority(
    provided: ResolvedAuthority,
    options: { allowDeletedWiki?: boolean } = {},
  ): Promise<EffectiveAuthority> {
    const now = this.#clock.now().getTime();
    const stored = this.#store.getAuthority(provided.authorityRef);
    if (!stored || stored.revokedAt !== undefined) {
      refuse('unauthenticated', { subject: 'authority' });
    }
    if (Date.parse(stored.expiresAt) <= now) {
      if (stored.bindingId !== undefined) {
        const binding = this.#store.getBinding(stored.bindingId);
        if (
          !binding ||
          binding.state !== 'active' ||
          binding.revokedAt !== undefined ||
          (binding.expiresAt !== undefined && Date.parse(binding.expiresAt) <= now)
        ) {
          refuse('capability_revoked', { subject: stored.bindingId });
        }
      }
      refuse('unauthenticated', { subject: 'authority' });
    }
    if (provided.tenantId !== stored.tenantId || provided.wikiId !== stored.wikiId) {
      refuse('wiki_not_found', { subject: provided.wikiId });
    }
    if (
      provided.principalId !== stored.accountId ||
      provided.role !== stored.role ||
      provided.authMethod !== stored.authMethod ||
      (provided.capabilityGrantId ?? undefined) !== (stored.capabilityGrantId ?? undefined) ||
      provided.issuedAt !== stored.issuedAt ||
      provided.expiresAt !== stored.expiresAt
    ) {
      refuse('unauthenticated', { subject: 'authority' });
    }
    const wiki = this.#store.getWiki(stored.wikiId);
    if (!wiki) refuse('wiki_not_found', { subject: stored.wikiId });
    const tenant = this.#store.getTenant(stored.tenantId);
    if (!tenant || wiki.tenantId !== stored.tenantId) {
      refuse('wiki_not_found', { subject: stored.wikiId });
    }
    const keyRecord = this.#store.getKeyRecord(stored.wikiId);
    const authoritativeLevel = keyRecord ? keyRecord.level : wiki.encryptionLevel;
    if (provided.encryptionLevel !== authoritativeLevel) {
      refuse('forbidden', {
        subject: stored.wikiId,
        detail: {
          reason: 'authority_encryption_level_mismatch',
          authoritativeLevel,
          presentedLevel: provided.encryptionLevel,
        },
      });
    }
    const deleted = wiki.state === 'deleted' || tenant.state === 'deleted';
    const db = this.#router.getTenantDb(stored.tenantId);
    if (!options.allowDeletedWiki && (deleted || !db)) {
      refuse('wiki_not_found', { subject: stored.wikiId });
    }

    if (stored.bindingId !== undefined) {
      if (stored.role !== 'viewer') {
        refuse('forbidden', {
          subject: stored.wikiId,
          detail: { reason: 'cross_tenant_role_mismatch' },
        });
      }
      const binding = this.#store.getBinding(stored.bindingId);
      if (!binding || binding.state !== 'active' || binding.revokedAt !== undefined) {
        refuse('capability_revoked', { subject: stored.bindingId });
      }
      if (binding.expiresAt !== undefined && Date.parse(binding.expiresAt) <= now) {
        refuse('capability_revoked', { subject: stored.bindingId });
      }
      if (
        binding.targetTenantId !== stored.tenantId ||
        binding.targetWikiId !== stored.wikiId ||
        (stored.capabilityGrantId !== undefined &&
          stored.capabilityGrantId !== binding.bindingId)
      ) {
        refuse('capability_revoked', { subject: stored.bindingId });
      }
      if (wiki.state !== 'active' || tenant.state !== 'active') {
        refuse('wiki_not_found', { subject: stored.wikiId });
      }
      const sourceWiki = this.#store.getWiki(binding.sourceWikiId);
      const sourceTenant = this.#store.getTenant(binding.sourceTenantId);
      if (
        !sourceWiki ||
        sourceWiki.state !== 'active' ||
        sourceWiki.tenantId !== binding.sourceTenantId ||
        !sourceTenant ||
        sourceTenant.state !== 'active'
      ) {
        refuse('capability_revoked', { subject: stored.bindingId });
      }
      if (!db) {
        refuse('wiki_not_found', { subject: stored.wikiId });
      }
      // Purpose-bound cross-tenant binding authority is always viewer/read on
      // the exact target wiki; it never escalates to editor/owner actions.
      return {
        stored,
        wiki,
        tenant,
        effectiveRole: 'viewer',
        isCapability: true,
      };
    }

    if (stored.capabilityGrantId !== undefined) {
      if (!db || deleted) {
        refuse('capability_revoked', { subject: stored.capabilityGrantId });
      }
      const grant = db.getGrant(stored.capabilityGrantId);
      if (
        !grant ||
        grant.state !== 'active' ||
        grant.revokedAt !== undefined ||
        grant.wikiId !== stored.wikiId ||
        grant.tenantId !== stored.tenantId
      ) {
        refuse('capability_revoked', { subject: stored.capabilityGrantId });
      }
      if (grant.expiresAt !== undefined && Date.parse(grant.expiresAt) <= now) {
        refuse('capability_revoked', { subject: stored.capabilityGrantId });
      }
      const effectiveRole: Role = grant.scope === 'read' ? 'viewer' : 'editor';
      return {
        stored,
        wiki,
        tenant,
        effectiveRole,
        isCapability: true,
        grant,
      };
    }

    if (stored.sessionRef === undefined) {
      refuse('unauthenticated', { subject: 'session' });
    }
    const session = await this.#accounts.getActiveSession(stored.sessionRef, this.#clock.now());
    if (!session || session.accountId !== stored.accountId) {
      refuse('unauthenticated', { subject: 'session' });
    }
    const account = this.#store.getAccountById(stored.accountId);
    if (!account || account.state !== 'active') {
      refuse('unauthenticated', { subject: 'session' });
    }
    if (deleted) {
      if (options.allowDeletedWiki) {
        const terminalActor = this.#store.getTenantDeletionAuthorizedActor(stored.tenantId);
        if (!terminalActor || terminalActor.accountId !== stored.accountId) {
          refuse('forbidden', {
            subject: stored.wikiId,
            detail: { reason: 'deletion_terminal_authority' },
          });
        }
        return {
          stored,
          account,
          wiki,
          tenant,
          effectiveRole: stored.role,
          isCapability: false,
        };
      }
      refuse('wiki_not_found', { subject: stored.wikiId });
    }
    if (!db) {
      if (options.allowDeletedWiki && tenant.state === 'deletion_requested') {
        const fence = this.#store.getTenantFinalizing(stored.tenantId);
        if (!fence || fence.authorizedAccountId !== stored.accountId) {
          refuse('forbidden', {
            subject: stored.wikiId,
            detail: { reason: 'deletion_recovery_authority' },
          });
        }
        return {
          stored,
          account,
          wiki,
          tenant,
          effectiveRole: stored.role,
          isCapability: false,
        };
      }
      refuse('wiki_not_found', { subject: stored.wikiId });
    }
    const acl = db.getAcl(stored.wikiId, stored.accountId);
    if (!acl) refuse('wiki_not_found', { subject: stored.wikiId });
    return {
      stored,
      account,
      wiki,
      tenant,
      effectiveRole: acl.role,
      isCapability: false,
    };
  }

  async requireOwner(
    authority: ResolvedAuthority,
    action?: WikiAction,
    options: { allowDeletedWiki?: boolean } = {},
  ): Promise<EffectiveAuthority> {
    const effective = await this.revalidateAuthority(authority, options);
    if (action !== undefined && !this.canPerform(effective.effectiveRole, action)) {
      refuse('forbidden', {
        subject: effective.stored.wikiId,
        detail: { action, role: effective.effectiveRole },
      });
    }
    if (action === undefined && effective.effectiveRole !== 'owner') {
      refuse('forbidden', {
        subject: effective.stored.wikiId,
        detail: { role: effective.effectiveRole },
      });
    }
    return effective;
  }

  canPerform(role: Role | 'capability_read' | 'capability_write', action: WikiAction): boolean {
    if (role === 'owner') return true;
    if (role === 'viewer' || role === 'capability_read') {
      return action === 'wiki.read';
    }
    if (role === 'editor' || role === 'capability_write') {
      return action === 'wiki.read' || action === 'wiki.write';
    }
    return false;
  }

  requiresEncryptionLift(level: string, action: WikiAction): boolean {
    return level !== 'public' && ENCRYPTION_GATED_ACTIONS.has(action);
  }
}
