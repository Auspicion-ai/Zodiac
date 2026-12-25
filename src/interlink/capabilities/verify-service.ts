import type {
  CapabilityBindingScope,
  CapabilityGrantResolved,
  CrossTenantCapabilityBindingResolved,
  OperationContext,
} from '../../identity-tenancy/ports/identity-port.ts';
import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type {
  InterlinkRefusalName,
  Outcome,
  ReferenceRecord,
  ResolvedCapabilityLink,
} from '../ports/interlink-port.ts';
import type { ParsedResolveCapabilityLink } from '../errors/operation-inputs.ts';
import type { OperationReporter } from '../logging/redacted-events.ts';
import { callDependency, checkRateLimit, nowIso, refusedBy } from '../errors/operation-support.ts';
import { refuse, sanitizeDependencyRefusal, type RefusalOutcome } from '../errors/refusal-mapping.ts';
import type { CrossTenantBindingAdapter } from './cross-tenant-binding-adapter.ts';
import { validateCapabilityToken } from './token-validation.ts';
import { checkVerifiedDecisionEncryption } from '../eligibility/encryption-gate.ts';
import {
  checkReferenceAccess,
  isRemoteReference,
  persistTombstone,
} from '../references/reference-checks.ts';
import {
  checkTargetPublicationGate,
} from '../publication/publication-gate.ts';
import { checkDurableEnd, checkDurableEndForTarget } from '../publication/durable-tombstone.ts';

function normalizeVerifyFailure(outcome: Outcome<unknown>): RefusalOutcome {
  if (outcome.ok) return refuse('internal_error');
  const refusal = sanitizeDependencyRefusal(outcome.refusal);
  if (refusal === 'capability_invalid') {
    return refuse('capability_invalid', { field: 'capabilityToken' });
  }
  if (refusal === 'capability_revoked') return refuse('capability_revoked');
  if (refusal === 'forbidden' || refusal === 'wiki_not_found') return refuse('forbidden');
  return refuse(refusal, {
    ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
  });
}

export class CapabilityVerifyService {
  readonly #runtime: InterlinkRuntime;
  readonly #crossTenant: CrossTenantBindingAdapter;

  constructor(runtime: InterlinkRuntime, crossTenant: CrossTenantBindingAdapter) {
    this.#runtime = runtime;
    this.#crossTenant = crossTenant;
  }

  async verifySource(input: {
    readonly operation: string;
    readonly ctx: OperationContext;
    readonly sharedWikiId: string;
    readonly token: string;
  }): Promise<Outcome<CapabilityGrantResolved>> {
    const tokenCheck = validateCapabilityToken(input.token, this.#runtime.limits);
    if (!tokenCheck.ok) return tokenCheck;
    const outcome = await callDependency(this.#runtime, input.operation, () =>
      this.#runtime.identity.verifyCapabilityGrant({
        ctx: input.ctx,
        wikiId: input.sharedWikiId,
        token: tokenCheck.value,
      }),
    );
    if (!outcome.ok) return normalizeVerifyFailure(outcome);
    return outcome;
  }

  async verifyCrossTenant(input: {
    readonly operation: string;
    readonly ctx: OperationContext;
    readonly token: string;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly targetReference: string;
    readonly scope: CapabilityBindingScope;
  }): Promise<Outcome<CrossTenantCapabilityBindingResolved>> {
    const tokenCheck = validateCapabilityToken(input.token, this.#runtime.limits);
    if (!tokenCheck.ok) return tokenCheck;
    const outcome = await callDependency(this.#runtime, input.operation, () =>
      this.#crossTenant.verify({
        ctx: input.ctx,
        token: tokenCheck.value,
        targetTenantId: input.targetTenantId,
        targetWikiId: input.targetWikiId,
        targetReference: input.targetReference,
        scope: input.scope,
      }),
    );
    if (!outcome.ok) return normalizeVerifyFailure(outcome);
    return outcome;
  }

  async verifyCrossTenantBinding(input: {
    readonly operation: string;
    readonly ctx: OperationContext;
    readonly token: string;
    readonly targetTenantId: string;
    readonly targetWikiId: string;
    readonly targetReference: string;
    readonly scope: CapabilityBindingScope;
  }): Promise<Outcome<CrossTenantCapabilityBindingResolved>> {
    const outcome = await this.verifyCrossTenant(input);
    if (!outcome.ok) return outcome;
    try {
      const binding = outcome.value.binding;
      if (!binding || typeof binding !== 'object') return refuse('internal_error');
      if (binding.state !== 'active') return refuse('capability_revoked');
      if (
        binding.targetTenantId !== input.targetTenantId ||
        binding.targetWikiId !== input.targetWikiId ||
        binding.targetReference !== input.targetReference ||
        binding.scope !== input.scope
      ) {
        return refuse('forbidden');
      }
      if (binding.expiresAt !== undefined) {
        const expires = Date.parse(binding.expiresAt);
        const now = Date.parse(this.#runtime.clock.now());
        if (!Number.isFinite(expires) || (Number.isFinite(now) && expires <= now)) {
          return refuse('capability_revoked');
        }
      }
      return outcome;
    } catch {
      return refuse('internal_error');
    }
  }

  #mapCapabilityResolveFailure(
    outcome: Outcome<unknown>,
    reporter: OperationReporter,
  ): RefusalOutcome {
    if (outcome.ok) return refuse('internal_error');
    if (outcome.refusal === 'capability_invalid') {
      return refusedBy(reporter, 'capability_invalid', { field: 'capabilityToken' });
    }
    if (outcome.refusal === 'capability_revoked') {
      return refusedBy(reporter, 'capability_revoked', { subject: 'referenceId' });
    }
    if (outcome.refusal === 'forbidden' || outcome.refusal === 'wiki_not_found') {
      return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
    }
    return refusedBy(reporter, outcome.refusal, {
      subject: 'referenceId',
      ...(outcome.field !== undefined ? { field: outcome.field } : {}),
    });
  }

  async #checkCapabilityReferenceAccess(
    operation: string,
    ctx: OperationContext,
    record: ReferenceRecord,
    reporter: OperationReporter,
    authority?: import('../../identity-tenancy/ports/identity-port.ts').ResolvedAuthority,
  ): Promise<Outcome<void>> {
    if (authority) {
      const access = await checkReferenceAccess({
        runtime: this.#runtime,
        operation,
        ctx,
        authority,
        record,
      });
      if ('ok' in access) return { ok: true, value: undefined };
      if (access.kind === 'closed') {
        const now = nowIso(this.#runtime);
        const persisted = persistTombstone(this.#runtime, record, access.end, now);
        if (!persisted.saved) {
          return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
        }
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
      return refusedBy(reporter, access.refusal, {
        subject: 'referenceId',
        ...(access.field !== undefined ? { field: access.field } : {}),
      });
    }

    const sourceGate = await checkTargetPublicationGate(
      this.#runtime,
      operation,
      ctx,
      record.sourceWikiId,
      'reference',
      false,
    );
    if (!sourceGate.ok) {
      const refusal = sanitizeDependencyRefusal(sourceGate.refusal);
      if (refusal === 'not_published' || refusal === 'wiki_not_found') {
        const now = nowIso(this.#runtime);
        const persisted = persistTombstone(this.#runtime, record, 'source', now);
        if (!persisted.saved) {
          return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
        }
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
      return refusedBy(reporter, refusal, {
        subject: 'referenceId',
        ...(typeof sourceGate.field === 'string' ? { field: sourceGate.field } : {}),
      });
    }
    const targetGate = await checkTargetPublicationGate(
      this.#runtime,
      operation,
      ctx,
      record.targetWikiId,
      'reference',
      isRemoteReference(record),
    );
    if (!targetGate.ok) {
      const refusal = sanitizeDependencyRefusal(targetGate.refusal);
      if (refusal === 'not_published' || refusal === 'wiki_not_found') {
        const now = nowIso(this.#runtime);
        const persisted = persistTombstone(this.#runtime, record, 'target', now);
        if (!persisted.saved) {
          return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
        }
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
      return refusedBy(reporter, refusal, {
        subject: 'referenceId',
        ...(typeof targetGate.field === 'string' ? { field: targetGate.field } : {}),
      });
    }
    const sourceTombstone = await checkDurableEnd(
      this.#runtime,
      operation,
      ctx,
      record.sourceWikiId,
    );
    if (!sourceTombstone.ok) {
      if (sourceTombstone.refusal === 'not_published') {
        const now = nowIso(this.#runtime);
        const persisted = persistTombstone(this.#runtime, record, 'source', now);
        if (!persisted.saved) {
          return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
        }
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
      return refusedBy(reporter, sourceTombstone.refusal, {
        subject: 'referenceId',
        ...(sourceTombstone.field !== undefined ? { field: sourceTombstone.field } : {}),
      });
    }
    const targetTombstone = await checkDurableEndForTarget(
      this.#runtime,
      operation,
      ctx,
      record.targetWikiId,
      isRemoteReference(record),
      record.targetTenantId,
    );
    if (!targetTombstone.ok) {
      if (targetTombstone.refusal === 'not_published') {
        const now = nowIso(this.#runtime);
        const persisted = persistTombstone(this.#runtime, record, 'target', now);
        if (!persisted.saved) {
          return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
        }
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
      return refusedBy(reporter, targetTombstone.refusal, {
        subject: 'referenceId',
        ...(targetTombstone.field !== undefined ? { field: targetTombstone.field } : {}),
      });
    }
    return { ok: true, value: undefined };
  }

  async resolveCapabilityLink(
    parsed: ParsedResolveCapabilityLink,
    reporter: OperationReporter,
  ): Promise<Outcome<ResolvedCapabilityLink>> {
    const tokenCheck = validateCapabilityToken(parsed.capabilityToken, this.#runtime.limits);
    if (!tokenCheck.ok) {
      if (tokenCheck.refusal === 'capability_invalid') {
        return refusedBy(reporter, 'capability_invalid', { field: 'capabilityToken' });
      }
      return refusedBy(reporter, 'validation_error', {
        field: tokenCheck.field ?? 'capabilityToken',
      });
    }

    let candidate: ReferenceRecord | undefined;
    try {
      candidate = this.#runtime.store.findReferenceById(parsed.referenceId);
    } catch {
      return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
    }

    const crossTenant =
      candidate !== undefined &&
      candidate.targetWikiId === parsed.sharedWikiId &&
      candidate.sourceWikiId !== parsed.sharedWikiId
        ? true
        : candidate !== undefined && candidate.sourceWikiId === parsed.sharedWikiId
          ? false
          : parsed.targetTenantId !== undefined || parsed.bindingScope !== undefined;

    if (!crossTenant) {
      const verified = await this.verifySource({
        operation: reporter.operation,
        ctx: parsed.ctx,
        sharedWikiId: parsed.sharedWikiId,
        token: tokenCheck.value,
      });
      if (!verified.ok) return this.#mapCapabilityResolveFailure(verified, reporter);
      const resolved = verified.value;
      if (
        !checkRateLimit(this.#runtime, reporter.operation, {
          tenantId: resolved.tenantId,
          wikiId: resolved.wikiId,
          principalId: resolved.authority.principalId,
        })
      ) {
        return refusedBy(reporter, 'rate_limited', { subject: 'referenceId' });
      }
      const verifiedEncryption = checkVerifiedDecisionEncryption(
        resolved.authority,
        parsed.sharedWikiId,
      );
      if (!verifiedEncryption.ok) {
        return refusedBy(reporter, 'encryption_lift_required', {
          subject: parsed.sharedWikiId,
        });
      }
      let reference: ReferenceRecord | undefined;
      try {
        reference = this.#runtime.store.getReference(resolved.tenantId, parsed.referenceId);
      } catch {
        return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
      }
      if (
        !reference ||
        reference.sourceWikiId !== parsed.sharedWikiId ||
        reference.tenantId !== resolved.tenantId
      ) {
        return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
      }
      if (reference.state === 'revoked') {
        return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
      }
      if (reference.state === 'tombstoned') {
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
      let bindings: readonly import('../storage/tenant-store.ts').StoredBindingRecord[];
      try {
        bindings = this.#runtime.store.listBindings(
          reference.tenantId,
          reference.sourceWikiId,
        );
      } catch {
        return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
      }
      const binding = bindings.find(
        (entry) =>
          entry.binding.ownership === 'source_owned' &&
          entry.binding.referenceId === parsed.referenceId &&
          entry.binding.grantId === resolved.grantId,
      );
      if (!binding || binding.binding.ownership !== 'source_owned') {
        return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
      }
      const sourceBinding = binding.binding;
      if (sourceBinding.state === 'revoked') {
        return refusedBy(reporter, 'capability_revoked', { subject: 'referenceId' });
      }
      if (sourceBinding.expiresAt !== undefined) {
        const expires = Date.parse(sourceBinding.expiresAt);
        const now = Date.parse(this.#runtime.clock.now());
        if (!Number.isFinite(expires) || (Number.isFinite(now) && expires <= now)) {
          return refusedBy(reporter, 'capability_revoked', { subject: 'referenceId' });
        }
      }
      const access = await this.#checkCapabilityReferenceAccess(
        reporter.operation,
        parsed.ctx,
        reference,
        reporter,
        resolved.authority,
      );
      if (!access.ok) return access;
      const value: ResolvedCapabilityLink = {
        ownership: 'source_owned',
        reference: structuredClone(reference),
        grantId: sourceBinding.grantId,
        sharedWikiId: parsed.sharedWikiId,
        scope: sourceBinding.scope,
        role: resolved.role,
        ...(sourceBinding.expiresAt !== undefined ? { expiresAt: sourceBinding.expiresAt } : {}),
        leakDisclosure: structuredClone(reference.leakDisclosure),
      };
      reporter.audit('interlink.reference.resolved', {
        subject: reference.referenceId,
        detail: { kind: reference.kind },
      });
      return { ok: true, value };
    }

    if (parsed.targetTenantId === undefined) {
      return refusedBy(reporter, 'validation_error', { field: 'targetTenantId' });
    }
    const scope = parsed.bindingScope ?? 'interlink.reference';
    const verified = await this.verifyCrossTenantBinding({
      operation: reporter.operation,
      ctx: parsed.ctx,
      token: tokenCheck.value,
      targetTenantId: parsed.targetTenantId,
      targetWikiId: parsed.sharedWikiId,
      targetReference: parsed.referenceId,
      scope,
    });
    if (!verified.ok) return this.#mapCapabilityResolveFailure(verified, reporter);
    const binding = verified.value.binding;
    if (
      !checkRateLimit(this.#runtime, reporter.operation, {
        tenantId: binding.sourceTenantId,
        wikiId: parsed.sharedWikiId,
        principalId: binding.bindingId,
      })
    ) {
      return refusedBy(reporter, 'rate_limited', { subject: 'referenceId' });
    }
    let reference: ReferenceRecord | undefined;
    try {
      reference = this.#runtime.store.getReference(
        binding.sourceTenantId,
        parsed.referenceId,
      );
    } catch {
      return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
    }
    if (
      !reference ||
      reference.tenantId !== binding.sourceTenantId ||
      reference.sourceWikiId !== binding.sourceWikiId ||
      reference.targetWikiId !== parsed.sharedWikiId ||
      (reference.targetTenantId !== undefined &&
        reference.targetTenantId !== binding.targetTenantId)
    ) {
      return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
    }
    if (reference.state === 'revoked') {
      return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
    }
    if (reference.state === 'tombstoned') {
      return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
    }
    const access = await this.#checkCapabilityReferenceAccess(
      reporter.operation,
      parsed.ctx,
      reference,
      reporter,
    );
    if (!access.ok) return access;
    const value: ResolvedCapabilityLink = {
      ownership: 'cross_tenant',
      reference: structuredClone(reference),
      binding: structuredClone(binding),
      sharedWikiId: parsed.sharedWikiId,
      scope: binding.scope,
      ...(binding.expiresAt !== undefined ? { expiresAt: binding.expiresAt } : {}),
      leakDisclosure: structuredClone(reference.leakDisclosure),
    };
    reporter.audit('interlink.reference.resolved', {
      subject: reference.referenceId,
      detail: { kind: reference.kind },
    });
    return { ok: true, value };
  }
}
