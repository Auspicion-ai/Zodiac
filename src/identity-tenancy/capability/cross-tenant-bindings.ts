import { getLimitNumber } from '../../shared/canonical.ts';
import type { Clock, IdSource, TokenSource } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import { AUTHORITY_TTL_MS } from '../constants.ts';
import { sha256Hex } from '../crypto.ts';
import {
  CAPABILITY_BINDING_SCOPES,
  OperationGuard,
  refuse,
  readEnum,
  readIsoDate,
  readString,
  TARGET_REFERENCE_MAX_BYTES,
  validateAuthority,
  type FaultInjector,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  CapabilityBindingScope,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingRecord,
  CrossTenantCapabilityBindingResolved,
  OperationContext,
  Outcome,
  ResolvedAuthority,
} from '../ports/identity-port.ts';
import {
  toPublicBinding,
  type InMemoryControlPlaneStore,
  type StoredAuthority,
  type StoredCrossTenantBinding,
} from '../storage/control-plane.ts';
import type { Authorizer } from '../authority/authorizer.ts';

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

function readTargetReference(input: PlainObject, key = 'targetReference'): string {
  const value = readString(input, key, { maxBytes: TARGET_REFERENCE_MAX_BYTES }) as string;
  if (/[\0\r\n*?]/.test(value)) {
    refuse('validation_error', { field: key });
  }
  return value;
}

type IssueParsed = {
  authority: ResolvedAuthority;
  sourceWikiId: string;
  targetTenantId: string;
  targetWikiId: string;
  targetReference: string;
  scope: CapabilityBindingScope;
  expiresAt?: string;
};
type VerifyParsed = {
  token: string;
  targetTenantId: string;
  targetWikiId: string;
  targetReference: string;
  scope: CapabilityBindingScope;
};
type RevokeParsed = { authority: ResolvedAuthority; sourceWikiId: string; bindingId: string };

export class CrossTenantBindingService {
  readonly #store: InMemoryControlPlaneStore;
  readonly #authorizer: Authorizer;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #idSource: IdSource;
  readonly #tokenSource: TokenSource;
  readonly #faults: FaultInjector;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    authorizer: Authorizer;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    idSource: IdSource;
    tokenSource: TokenSource;
    faults: FaultInjector;
  }) {
    this.#store = deps.store;
    this.#authorizer = deps.authorizer;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
    this.#tokenSource = deps.tokenSource;
    this.#faults = deps.faults;
  }

  async issueCrossTenantCapabilityBinding(
    raw: unknown,
  ): Promise<Outcome<CrossTenantCapabilityBindingIssued>> {
    const spec: OperationSpec<PlainObject, IssueParsed> = {
      allowedKeys: [
        'ctx',
        'authority',
        'sourceWikiId',
        'targetTenantId',
        'targetWikiId',
        'targetReference',
        'scope',
        'expiresAt',
      ],
      requiredKeys: [
        'ctx',
        'authority',
        'sourceWikiId',
        'targetTenantId',
        'targetWikiId',
        'targetReference',
        'scope',
      ],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const sourceWikiId = readString(input, 'sourceWikiId', { safeId: true, maxBytes: 256 }) as string;
        const targetTenantId = readString(input, 'targetTenantId', { safeId: true, maxBytes: 256 }) as string;
        const targetWikiId = readString(input, 'targetWikiId', { safeId: true, maxBytes: 256 }) as string;
        const targetReference = readTargetReference(input);
        const scope = readEnum<CapabilityBindingScope>(
          input,
          'scope',
          CAPABILITY_BINDING_SCOPES,
        ) as CapabilityBindingScope;
        const expiresAt = readIsoDate(input, 'expiresAt', { required: false });
        return {
          authority,
          sourceWikiId,
          targetTenantId,
          targetWikiId,
          targetReference,
          scope,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
        };
      },
    };
    return this.#guard.run('issueCrossTenantCapabilityBinding', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'wiki.manage_capabilities');
      if (effective.stored.wikiId !== input.sourceWikiId) {
        refuse('wiki_not_found', { subject: input.sourceWikiId });
      }
      if (effective.wiki.encryptionLevel !== 'public') {
        refuse('encryption_lift_required', {
          subject: input.sourceWikiId,
          detail: { level: effective.wiki.encryptionLevel },
        });
      }
      const now = this.#clock.now();
      if (input.expiresAt !== undefined && Date.parse(input.expiresAt) <= now.getTime()) {
        refuse('validation_error', { field: 'expiresAt' });
      }
      const token = this.#tokenSource.randomOpaqueToken(32);
      const maxTokenBytes = getLimitNumber('capability_token_bytes_max');
      if (Buffer.byteLength(token, 'utf8') > maxTokenBytes) {
        refuse('internal_error', { detail: { reason: 'token_bound' } });
      }
      const tokenHash = sha256Hex(token);
      const bindingId = this.#idSource.next('binding');
      const record: StoredCrossTenantBinding = {
        bindingId,
        sourceTenantId: effective.stored.tenantId,
        sourceWikiId: input.sourceWikiId,
        targetTenantId: input.targetTenantId,
        targetWikiId: input.targetWikiId,
        targetReference: input.targetReference,
        scope: input.scope,
        state: 'active',
        issuedByAccountId: effective.stored.accountId,
        issuedAt: now.toISOString(),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        tokenHash,
        authMethod: effective.stored.authMethod,
      };
      this.#store.putBinding(record);
      this.#logger.audit({
        operation: 'issueCrossTenantCapabilityBinding',
        ids: idsOf(ctx),
        subject: bindingId,
        detail: {
          sourceWikiId: input.sourceWikiId,
          targetTenantId: input.targetTenantId,
          targetWikiId: input.targetWikiId,
          scope: input.scope,
        },
      });
      return { binding: toPublicBinding(record), token };
    });
  }

  #verifyActiveBinding(
    operation: 'verifyCrossTenantCapabilityBinding' | 'resolveCrossTenantTargetAuthority',
    input: VerifyParsed,
  ): { binding: StoredCrossTenantBinding; now: Date } {
    if (this.#faults.shouldFail('fault.identity.grant_lookup', operation)) {
      refuse('internal_error', { detail: { faultPoint: 'fault.identity.grant_lookup' } });
    }
    const now = this.#clock.now();
    const tokenHash = sha256Hex(input.token);
    const binding = this.#store.getBindingByTokenHash(tokenHash);
    if (!binding) {
      refuse('capability_invalid', { field: 'token' });
    }
    if (
      binding.targetTenantId !== input.targetTenantId ||
      binding.targetWikiId !== input.targetWikiId ||
      binding.targetReference !== input.targetReference ||
      binding.scope !== input.scope
    ) {
      refuse('capability_invalid', { subject: binding.bindingId });
    }
    if (binding.state !== 'active' || binding.revokedAt !== undefined) {
      refuse('capability_revoked', { subject: binding.bindingId });
    }
    if (binding.expiresAt !== undefined && Date.parse(binding.expiresAt) <= now.getTime()) {
      refuse('capability_revoked', { subject: binding.bindingId });
    }
    return { binding, now };
  }

  #verifyParsed(input: PlainObject): VerifyParsed {
    const token = input['token'];
    const maxTokenBytes = getLimitNumber('capability_token_bytes_max');
    if (
      typeof token !== 'string' ||
      token.trim().length === 0 ||
      Buffer.byteLength(token, 'utf8') > maxTokenBytes
    ) {
      refuse('capability_invalid', { field: 'token' });
    }
    const targetTenantId = readString(input, 'targetTenantId', { safeId: true, maxBytes: 256 }) as string;
    const targetWikiId = readString(input, 'targetWikiId', { safeId: true, maxBytes: 256 }) as string;
    const targetReference = readTargetReference(input);
    const scope = readEnum<CapabilityBindingScope>(
      input,
      'scope',
      CAPABILITY_BINDING_SCOPES,
    ) as CapabilityBindingScope;
    return { token, targetTenantId, targetWikiId, targetReference, scope };
  }

  #verifySpec(): OperationSpec<PlainObject, VerifyParsed> {
    return {
      allowedKeys: ['ctx', 'token', 'targetTenantId', 'targetWikiId', 'targetReference', 'scope'],
      requiredKeys: ['ctx', 'targetTenantId', 'targetWikiId', 'targetReference', 'scope'],
      validate: (input) => this.#verifyParsed(input),
    };
  }

  #bindingSourceActive(binding: StoredCrossTenantBinding): boolean {
    const sourceWiki = this.#store.getWiki(binding.sourceWikiId);
    const sourceTenant = this.#store.getTenant(binding.sourceTenantId);
    return (
      sourceWiki !== undefined &&
      sourceWiki.state !== 'deleted' &&
      sourceWiki.tenantId === binding.sourceTenantId &&
      sourceTenant !== undefined &&
      sourceTenant.state !== 'deleted'
    );
  }

  async verifyCrossTenantCapabilityBinding(
    raw: unknown,
  ): Promise<Outcome<CrossTenantCapabilityBindingResolved>> {
    return this.#guard.run(
      'verifyCrossTenantCapabilityBinding',
      raw,
      this.#verifySpec(),
      async (ctx, input) => {
        const { binding, now } = this.#verifyActiveBinding('verifyCrossTenantCapabilityBinding', input);
        if (!this.#bindingSourceActive(binding)) {
          refuse('capability_revoked', { subject: binding.bindingId });
        }
        const targetWiki = this.#store.getWiki(binding.targetWikiId);
        const targetTenant = this.#store.getTenant(binding.targetTenantId);
        if (
          !targetWiki ||
          targetWiki.state === 'deleted' ||
          targetWiki.tenantId !== binding.targetTenantId ||
          !targetTenant ||
          targetTenant.state === 'deleted'
        ) {
          refuse('capability_revoked', { subject: binding.bindingId });
        }
        this.#logger.audit({
          operation: 'verifyCrossTenantCapabilityBinding',
          ids: idsOf(ctx),
          subject: binding.bindingId,
          detail: { targetTenantId: binding.targetTenantId, targetWikiId: binding.targetWikiId },
        });
        return {
          binding: toPublicBinding(binding),
          verifiedAt: now.toISOString(),
        };
      },
    );
  }

  /**
   * Resolves a purpose-bound target authority for the D-26 inbound peer
   * gateway. The returned authority carries a synthetic cross-tenant principal
   * and a deterministic logical authorityRef (`cross-tenant-binding:<id>`, not
   * a session credential); it is always `viewer` on the exact target wiki and
   * only authorizes target wiki reads. It is not an ACL/session principal and
   * never impersonates the binding issuer.
   */
  async resolveCrossTenantTargetAuthority(raw: unknown): Promise<Outcome<ResolvedAuthority>> {
    return this.#guard.run(
      'resolveCrossTenantTargetAuthority',
      raw,
      this.#verifySpec(),
      async (ctx, input) => {
        const { binding, now } = this.#verifyActiveBinding(
          'resolveCrossTenantTargetAuthority',
          input,
        );
        if (!this.#bindingSourceActive(binding)) {
          refuse('capability_revoked', { subject: binding.bindingId });
        }
        const targetWiki = this.#store.getWiki(binding.targetWikiId);
        const targetTenant = this.#store.getTenant(binding.targetTenantId);
        if (
          !targetWiki ||
          targetWiki.state !== 'active' ||
          targetWiki.tenantId !== binding.targetTenantId ||
          !targetTenant ||
          targetTenant.state !== 'active' ||
          targetTenant.wikiId !== binding.targetWikiId
        ) {
          refuse('wiki_not_found', { subject: binding.targetWikiId });
        }
        const keyRecord = this.#store.getKeyRecord(binding.targetWikiId);
        if (
          keyRecord !== undefined &&
          (keyRecord.wikiId !== binding.targetWikiId || keyRecord.tenantId !== binding.targetTenantId)
        ) {
          refuse('wiki_not_found', { subject: binding.targetWikiId });
        }
        const authoritativeLevel = keyRecord ? keyRecord.level : targetWiki.encryptionLevel;
        const issuedAt = now.toISOString();
        const authorityExpiry = Math.min(
          now.getTime() + AUTHORITY_TTL_MS,
          binding.expiresAt !== undefined
            ? Date.parse(binding.expiresAt)
            : now.getTime() + AUTHORITY_TTL_MS,
        );
        const expiresAt = new Date(authorityExpiry).toISOString();
        const authorityRef = `cross-tenant-binding:${binding.bindingId}`;
        const principalId = `cross-tenant:${binding.bindingId}`;
        // Legacy binding rows created without authMethod capture fall back to a
        // safe existing AuthMethod; issuance always records the issuer's method.
        const authMethod = binding.authMethod ?? 'local_password';
        const stored: StoredAuthority = {
          authorityRef,
          accountId: principalId,
          authMethod,
          wikiId: binding.targetWikiId,
          tenantId: binding.targetTenantId,
          role: 'viewer',
          capabilityGrantId: binding.bindingId,
          bindingId: binding.bindingId,
          issuedAt,
          expiresAt,
        };
        this.#store.putAuthority(stored);
        const authority: ResolvedAuthority = {
          authorityRef,
          principalId,
          tenantId: binding.targetTenantId,
          wikiId: binding.targetWikiId,
          role: 'viewer',
          encryptionLevel: authoritativeLevel,
          authMethod,
          capabilityGrantId: binding.bindingId,
          issuedAt,
          expiresAt,
        };
        this.#logger.audit({
          operation: 'resolveCrossTenantTargetAuthority',
          ids: idsOf(ctx),
          subject: binding.bindingId,
          detail: {
            targetTenantId: binding.targetTenantId,
            targetWikiId: binding.targetWikiId,
            role: 'viewer',
            encryptionLevel: authoritativeLevel,
            principalId,
          },
        });
        return authority;
      },
    );
  }

  async revokeCrossTenantCapabilityBinding(
    raw: unknown,
  ): Promise<Outcome<CrossTenantCapabilityBindingRecord>> {
    const spec: OperationSpec<PlainObject, RevokeParsed> = {
      allowedKeys: ['ctx', 'authority', 'sourceWikiId', 'bindingId'],
      requiredKeys: ['ctx', 'authority', 'sourceWikiId', 'bindingId'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const sourceWikiId = readString(input, 'sourceWikiId', { safeId: true, maxBytes: 256 }) as string;
        const bindingId = readString(input, 'bindingId', { safeId: true, maxBytes: 256 }) as string;
        return { authority, sourceWikiId, bindingId };
      },
    };
    return this.#guard.run('revokeCrossTenantCapabilityBinding', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'wiki.manage_capabilities');
      if (effective.stored.wikiId !== input.sourceWikiId) {
        refuse('wiki_not_found', { subject: input.sourceWikiId });
      }
      const binding = this.#store.getBinding(input.bindingId);
      if (!binding || binding.sourceWikiId !== input.sourceWikiId) {
        refuse('validation_error', { field: 'bindingId' });
      }
      if (binding.state === 'revoked') {
        this.#logger.audit({
          operation: 'revokeCrossTenantCapabilityBinding',
          ids: idsOf(ctx),
          subject: input.bindingId,
          detail: { sourceWikiId: input.sourceWikiId, state: 'revoked', idempotent: true },
        });
        return toPublicBinding(binding);
      }
      const updated: StoredCrossTenantBinding = {
        ...binding,
        state: 'revoked',
        revokedAt: this.#clock.now().toISOString(),
        revokedByAccountId: effective.stored.accountId,
      };
      this.#store.putBinding(updated);
      this.#logger.audit({
        operation: 'revokeCrossTenantCapabilityBinding',
        ids: idsOf(ctx),
        subject: input.bindingId,
        detail: { sourceWikiId: input.sourceWikiId, state: 'revoked' },
      });
      return toPublicBinding(updated);
    });
  }

  async invalidateBindingsForTenant(
    tenantId: string,
    at: Date,
    actorAccountId?: string,
  ): Promise<void> {
    const revokedAt = at.toISOString();
    for (const binding of this.#store.listBindings()) {
      if (binding.state === 'revoked') continue;
      if (binding.sourceTenantId !== tenantId && binding.targetTenantId !== tenantId) continue;
      this.#store.putBinding({
        ...binding,
        state: 'revoked',
        revokedAt,
        ...(actorAccountId !== undefined ? { revokedByAccountId: actorAccountId } : {}),
      });
    }
  }

  async invalidateBindingsForWiki(
    tenantId: string,
    wikiId: string,
    at: Date,
    actorAccountId?: string,
  ): Promise<void> {
    const revokedAt = at.toISOString();
    for (const binding of this.#store.listBindings()) {
      if (binding.state === 'revoked') continue;
      const matchesSource =
        binding.sourceTenantId === tenantId && binding.sourceWikiId === wikiId;
      const matchesTarget =
        binding.targetTenantId === tenantId && binding.targetWikiId === wikiId;
      if (!matchesSource && !matchesTarget) continue;
      this.#store.putBinding({
        ...binding,
        state: 'revoked',
        revokedAt,
        ...(actorAccountId !== undefined ? { revokedByAccountId: actorAccountId } : {}),
      });
    }
  }
}
