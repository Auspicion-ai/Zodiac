import { getLimitNumber } from '../../shared/canonical.ts';
import type { Clock, IdSource, TokenSource } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import { AUTHORITY_TTL_MS } from '../constants.ts';
import { sha256Hex } from '../crypto.ts';
import {
  CAPABILITY_SCOPES,
  OperationGuard,
  refuse,
  readEnum,
  readIsoDate,
  readString,
  validateAuthority,
  type FaultInjector,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  CapabilityGrantIssued,
  CapabilityGrantRecord,
  CapabilityGrantResolved,
  CapabilityScope,
  OperationContext,
  Outcome,
  ResolvedAuthority,
  Role,
} from '../ports/identity-port.ts';
import {
  toPublicGrant,
  type InMemoryControlPlaneStore,
  type StoredAuthority,
  type StoredCapabilityGrant,
} from '../storage/control-plane.ts';
import type { InMemoryTenantDbRouter } from '../storage/tenant-db.ts';
import type { Authorizer } from '../authority/authorizer.ts';

type IssueParsed = {
  authority: ResolvedAuthority;
  wikiId: string;
  scope: CapabilityScope;
  expiresAt?: string;
};
type VerifyParsed = { wikiId: string; token: string };
type RevokeParsed = { authority: ResolvedAuthority; wikiId: string; grantId: string };

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

export class CapabilityGrantService {
  readonly #store: InMemoryControlPlaneStore;
  readonly #router: InMemoryTenantDbRouter;
  readonly #authorizer: Authorizer;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #idSource: IdSource;
  readonly #tokenSource: TokenSource;
  readonly #faults: FaultInjector;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    router: InMemoryTenantDbRouter;
    authorizer: Authorizer;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    idSource: IdSource;
    tokenSource: TokenSource;
    faults: FaultInjector;
  }) {
    this.#store = deps.store;
    this.#router = deps.router;
    this.#authorizer = deps.authorizer;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
    this.#tokenSource = deps.tokenSource;
    this.#faults = deps.faults;
  }

  async issueCapabilityGrant(raw: unknown): Promise<Outcome<CapabilityGrantIssued>> {
    const spec: OperationSpec<PlainObject, IssueParsed> = {
      allowedKeys: ['ctx', 'authority', 'wikiId', 'scope', 'expiresAt'],
      requiredKeys: ['ctx', 'authority', 'wikiId', 'scope'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const wikiId = readString(input, 'wikiId', { safeId: true, maxBytes: 256 }) as string;
        const scope = readEnum<CapabilityScope>(input, 'scope', CAPABILITY_SCOPES) as CapabilityScope;
        const expiresAt = readIsoDate(input, 'expiresAt', { required: false });
        return { authority, wikiId, scope, ...(expiresAt !== undefined ? { expiresAt } : {}) };
      },
    };
    return this.#guard.run('issueCapabilityGrant', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'wiki.manage_capabilities');
      if (effective.stored.wikiId !== input.wikiId) {
        refuse('wiki_not_found', { subject: input.wikiId });
      }
      const now = this.#clock.now();
      if (input.expiresAt !== undefined && Date.parse(input.expiresAt) <= now.getTime()) {
        refuse('validation_error', { field: 'expiresAt' });
      }
      const db = this.#router.getTenantDb(effective.stored.tenantId);
      if (!db) refuse('wiki_not_found', { subject: input.wikiId });
      const token = this.#tokenSource.randomOpaqueToken(32);
      const maxTokenBytes = getLimitNumber('capability_token_bytes_max');
      if (Buffer.byteLength(token, 'utf8') > maxTokenBytes) {
        refuse('internal_error', { detail: { reason: 'token_bound' } });
      }
      const tokenHash = sha256Hex(token);
      const grantId = this.#idSource.next('grant');
      const record: StoredCapabilityGrant = {
        grantId,
        wikiId: input.wikiId,
        tenantId: effective.stored.tenantId,
        scope: input.scope,
        state: 'active',
        issuedByAccountId: effective.stored.accountId,
        issuedAt: now.toISOString(),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        tokenHash,
        authMethod: effective.stored.authMethod,
      };
      db.putGrant(record);
      this.#router.registerGrantTokenHash(tokenHash, {
        tenantId: effective.stored.tenantId,
        wikiId: input.wikiId,
        grantId,
      });
      this.#logger.audit({
        operation: 'issueCapabilityGrant',
        ids: idsOf(ctx),
        subject: grantId,
        detail: { wikiId: input.wikiId, scope: input.scope, state: 'active' },
      });
      return { grant: toPublicGrant(record), token };
    });
  }

  async verifyCapabilityGrant(raw: unknown): Promise<Outcome<CapabilityGrantResolved>> {
    const spec: OperationSpec<PlainObject, VerifyParsed> = {
      allowedKeys: ['ctx', 'wikiId', 'token'],
      requiredKeys: ['ctx', 'wikiId'],
      validate: (input) => {
        const wikiId = readString(input, 'wikiId', { safeId: true, maxBytes: 256 }) as string;
        const token = input['token'];
        const maxTokenBytes = getLimitNumber('capability_token_bytes_max');
        if (
          typeof token !== 'string' ||
          token.trim().length === 0 ||
          Buffer.byteLength(token, 'utf8') > maxTokenBytes
        ) {
          refuse('capability_invalid', { field: 'token' });
        }
        return { wikiId, token };
      },
    };
    return this.#guard.run('verifyCapabilityGrant', raw, spec, async (ctx, input) => {
      if (this.#faults.shouldFail('fault.identity.grant_lookup', 'verifyCapabilityGrant')) {
        refuse('internal_error', { detail: { faultPoint: 'fault.identity.grant_lookup' } });
      }
      const now = this.#clock.now();
      const tokenHash = sha256Hex(input.token);
      const entry = this.#router.lookupGrantTokenHash(tokenHash);
      if (!entry || entry.wikiId !== input.wikiId) {
        refuse('capability_invalid', { subject: input.wikiId, field: 'token' });
      }
      const db = this.#router.getTenantDb(entry.tenantId);
      if (!db) refuse('capability_invalid', { subject: input.wikiId });
      const grant = db.getGrant(entry.grantId);
      if (!grant || grant.wikiId !== input.wikiId || grant.tenantId !== entry.tenantId) {
        refuse('capability_invalid', { subject: input.wikiId });
      }
      const wiki = this.#store.getWiki(grant.wikiId);
      const tenant = this.#store.getTenant(grant.tenantId);
      if (!wiki || wiki.state === 'deleted' || !tenant || tenant.state === 'deleted') {
        refuse('capability_invalid', { subject: input.wikiId });
      }
      if (grant.state !== 'active' || grant.revokedAt !== undefined) {
        refuse('capability_revoked', { subject: grant.grantId });
      }
      if (grant.expiresAt !== undefined && Date.parse(grant.expiresAt) <= now.getTime()) {
        refuse('capability_revoked', { subject: grant.grantId });
      }
      const role: Role = grant.scope === 'read' ? 'viewer' : 'editor';
      const issuedAt = now.toISOString();
      const authorityExpiry = Math.min(
        now.getTime() + AUTHORITY_TTL_MS,
        grant.expiresAt !== undefined ? Date.parse(grant.expiresAt) : now.getTime() + AUTHORITY_TTL_MS,
      );
      const expiresAt = new Date(authorityExpiry).toISOString();
      const authorityRef = this.#idSource.next('auth');
      const principalId = `capability:${grant.grantId}`;
      const stored: StoredAuthority = {
        authorityRef,
        accountId: principalId,
        authMethod: grant.authMethod,
        wikiId: grant.wikiId,
        tenantId: grant.tenantId,
        role,
        capabilityGrantId: grant.grantId,
        issuedAt,
        expiresAt,
      };
      this.#store.putAuthority(stored);
      const keyRecord = this.#store.getKeyRecord(grant.wikiId);
      const authoritativeLevel = keyRecord ? keyRecord.level : wiki.encryptionLevel;
      const authority: ResolvedAuthority = {
        authorityRef,
        principalId,
        tenantId: grant.tenantId,
        wikiId: grant.wikiId,
        role,
        encryptionLevel: authoritativeLevel,
        authMethod: grant.authMethod,
        capabilityGrantId: grant.grantId,
        issuedAt,
        expiresAt,
      };
      this.#logger.audit({
        operation: 'verifyCapabilityGrant',
        ids: idsOf(ctx),
        subject: grant.grantId,
        detail: { wikiId: grant.wikiId, scope: grant.scope, role, principalId, grantId: grant.grantId },
      });
      return {
        grantId: grant.grantId,
        wikiId: grant.wikiId,
        tenantId: grant.tenantId,
        scope: grant.scope,
        role: grant.scope === 'read' ? 'viewer' : 'editor',
        authority,
      };
    });
  }

  async revokeCapabilityGrant(raw: unknown): Promise<Outcome<CapabilityGrantRecord>> {
    const spec: OperationSpec<PlainObject, RevokeParsed> = {
      allowedKeys: ['ctx', 'authority', 'wikiId', 'grantId'],
      requiredKeys: ['ctx', 'authority', 'wikiId', 'grantId'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const wikiId = readString(input, 'wikiId', { safeId: true, maxBytes: 256 }) as string;
        const grantId = readString(input, 'grantId', { safeId: true, maxBytes: 256 }) as string;
        return { authority, wikiId, grantId };
      },
    };
    return this.#guard.run('revokeCapabilityGrant', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'wiki.manage_capabilities');
      if (effective.stored.wikiId !== input.wikiId) {
        refuse('wiki_not_found', { subject: input.wikiId });
      }
      const db = this.#router.getTenantDb(effective.stored.tenantId);
      if (!db) refuse('wiki_not_found', { subject: input.wikiId });
      const grant = db.getGrant(input.grantId);
      if (!grant || grant.wikiId !== input.wikiId) {
        refuse('validation_error', { field: 'grantId' });
      }
      if (grant.state === 'revoked') {
        this.#logger.audit({
          operation: 'revokeCapabilityGrant',
          ids: idsOf(ctx),
          subject: input.grantId,
          detail: { wikiId: input.wikiId, state: 'revoked', idempotent: true },
        });
        return toPublicGrant(grant);
      }
      const revokedAt = this.#clock.now().toISOString();
      const updated: StoredCapabilityGrant = {
        ...grant,
        state: 'revoked',
        revokedAt,
        revokedByAccountId: effective.stored.accountId,
      };
      db.putGrant(updated);
      this.#logger.audit({
        operation: 'revokeCapabilityGrant',
        ids: idsOf(ctx),
        subject: input.grantId,
        detail: { wikiId: input.wikiId, state: 'revoked' },
      });
      return toPublicGrant(updated);
    });
  }

  async invalidateWikiGrants(tenantId: string, wikiId: string, at: Date, actorAccountId?: string): Promise<void> {
    const db = this.#router.getTenantDb(tenantId);
    if (!db) return;
    for (const grant of db.listGrantsByWiki(wikiId)) {
      if (grant.state === 'revoked') continue;
      db.putGrant({
        ...grant,
        state: 'revoked',
        revokedAt: at.toISOString(),
        ...(actorAccountId !== undefined ? { revokedByAccountId: actorAccountId } : {}),
      });
    }
  }
}
