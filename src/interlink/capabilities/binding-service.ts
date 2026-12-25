import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { OperationReporter } from '../logging/redacted-events.ts';
import type {
  CapabilityLinkBinding,
  CapabilityLinkBindingView,
  CapabilityLinkIssued,
  CrossTenantCapabilityLinkProjection,
  Outcome,
  ReferenceRecord,
} from '../ports/interlink-port.ts';
import type {
  ParsedIssueCapabilityLinkGrant,
  ParsedRevokeCapabilityLinkGrant,
} from '../errors/operation-inputs.ts';
import { sanitizeDependencyRefusal } from '../errors/refusal-mapping.ts';
import {
  callCompensationDependency,
  callMutationDependency,
  nowIso,
  refusedBy,
} from '../errors/operation-support.ts';
import { authorizeSourceAction } from '../authority/access-gate.ts';
import { checkSourceEncryptionGate } from '../publication/publication-gate.ts';
import {
  checkReferenceAccess,
  persistTombstone,
} from '../references/reference-checks.ts';
import type { CrossTenantBindingAdapter } from './cross-tenant-binding-adapter.ts';

export class CapabilityBindingService {
  readonly #runtime: InterlinkRuntime;
  readonly #crossTenant: CrossTenantBindingAdapter;

  constructor(runtime: InterlinkRuntime, crossTenant: CrossTenantBindingAdapter) {
    this.#runtime = runtime;
    this.#crossTenant = crossTenant;
  }

  async #loadActiveReference(
    operation: string,
    ctx: import('../../identity-tenancy/ports/identity-port.ts').OperationContext,
    authority: import('../../identity-tenancy/ports/identity-port.ts').ResolvedAuthority,
    reporter: OperationReporter,
    wikiId: string,
    referenceId: string,
  ): Promise<Outcome<ReferenceRecord>> {
    let record: ReferenceRecord | undefined;
    try {
      record = this.#runtime.store.getReference(authority.tenantId, referenceId);
    } catch {
      return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
    }
    if (!record || record.sourceWikiId !== wikiId) {
      return refusedBy(reporter, 'wiki_not_found', { subject: 'referenceId' });
    }
    if (record.state === 'revoked') {
      return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
    }
    if (record.state === 'tombstoned') {
      return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
    }
    const access = await checkReferenceAccess({
      runtime: this.#runtime,
      operation,
      ctx,
      authority,
      record,
    });
    if ('ok' in access) return { ok: true, value: record };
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

  async issueCapabilityLinkGrant(
    parsed: ParsedIssueCapabilityLinkGrant,
    reporter: OperationReporter,
  ): Promise<Outcome<CapabilityLinkIssued>> {
    if (parsed.authority.wikiId !== parsed.wikiId) {
      return refusedBy(reporter, 'wiki_not_found', { subject: 'wikiId' });
    }
    const auth = await authorizeSourceAction(
      this.#runtime,
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      'wiki.manage_capabilities',
      parsed.referenceId,
      'wikiId',
    );
    if (!auth.ok) {
      return refusedBy(reporter, auth.refusal, {
        subject: auth.subject,
        ...(auth.field !== undefined ? { field: auth.field } : {}),
      });
    }
    const encryption = await checkSourceEncryptionGate(
      this.#runtime,
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      parsed.wikiId,
      'wikiId',
    );
    if (!encryption.ok && encryption.kind === 'refusal') {
      return refusedBy(reporter, encryption.refusal, {
        subject: encryption.subject,
        ...(encryption.field !== undefined ? { field: encryption.field } : {}),
      });
    }
    const loaded = await this.#loadActiveReference(
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      reporter,
      parsed.wikiId,
      parsed.referenceId,
    );
    if (!loaded.ok) return loaded;
    const reference = loaded.value;
    const crossTenant =
      parsed.targetTenantId !== undefined ||
      parsed.targetWikiId !== undefined ||
      parsed.targetReference !== undefined ||
      parsed.bindingScope !== undefined;

    if (crossTenant) {
      if (parsed.targetTenantId === undefined) {
        return refusedBy(reporter, 'validation_error', { field: 'targetTenantId' });
      }
      if (parsed.targetWikiId === undefined) {
        return refusedBy(reporter, 'validation_error', { field: 'targetWikiId' });
      }
      if (parsed.targetReference === undefined) {
        return refusedBy(reporter, 'validation_error', { field: 'targetReference' });
      }
      if (parsed.bindingScope === undefined) {
        return refusedBy(reporter, 'validation_error', { field: 'bindingScope' });
      }
      if (parsed.targetWikiId !== reference.targetWikiId) {
        return refusedBy(reporter, 'validation_error', { field: 'targetWikiId' });
      }
      if (
        reference.targetTenantId !== undefined &&
        parsed.targetTenantId !== reference.targetTenantId
      ) {
        return refusedBy(reporter, 'validation_error', { field: 'targetTenantId' });
      }
      if (parsed.targetReference !== reference.referenceId) {
        return refusedBy(reporter, 'validation_error', { field: 'targetReference' });
      }
      const issued = await callMutationDependency(this.#runtime, reporter.operation, () =>
        this.#crossTenant.issue({
          ctx: parsed.ctx,
          authority: parsed.authority,
          sourceWikiId: parsed.wikiId,
          targetTenantId: parsed.targetTenantId!,
          targetWikiId: parsed.targetWikiId!,
          targetReference: parsed.targetReference!,
          scope: parsed.bindingScope!,
          ...(parsed.expiresAt !== undefined ? { expiresAt: parsed.expiresAt } : {}),
        }),
      );
      if (!issued.outcome.ok) {
        const refusal = sanitizeDependencyRefusal(issued.outcome.refusal);
        return refusedBy(reporter, refusal, {
          subject: 'wikiId',
          ...(typeof issued.outcome.field === 'string' ? { field: issued.outcome.field } : {}),
          ...(issued.uncertain
            ? { detail: { identityOutcome: 'unknown', stage: 'issue_cross_tenant_binding' } }
            : {}),
        });
      }
      const binding = issued.outcome.value.binding;
      if (
        !binding ||
        typeof binding !== 'object' ||
        typeof binding.bindingId !== 'string' ||
        binding.bindingId.length === 0 ||
        binding.sourceTenantId !== parsed.authority.tenantId ||
        binding.sourceWikiId !== parsed.wikiId ||
        binding.targetTenantId !== parsed.targetTenantId ||
        binding.targetWikiId !== parsed.targetWikiId ||
        binding.targetReference !== parsed.targetReference ||
        binding.scope !== parsed.bindingScope ||
        binding.state !== 'active'
      ) {
        return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
      }
      const projection: CrossTenantCapabilityLinkProjection = {
        ownership: 'cross_tenant',
        bindingId: binding.bindingId,
        referenceId: parsed.referenceId,
        sharedWikiId: binding.targetWikiId,
        targetTenantId: binding.targetTenantId,
        targetReference: binding.targetReference,
        scope: binding.scope,
        state: 'active',
        issuedAt: binding.issuedAt,
        ...(binding.expiresAt !== undefined ? { expiresAt: binding.expiresAt } : {}),
      };
      try {
        this.#runtime.store.saveBinding(parsed.authority.tenantId, {
          sourceWikiId: parsed.wikiId,
          binding: projection,
        });
      } catch {
        const compensation = await callCompensationDependency(
          this.#runtime,
          reporter.operation,
          () =>
            this.#runtime.identity.revokeCrossTenantCapabilityBinding({
              ctx: parsed.ctx,
              authority: parsed.authority,
              sourceWikiId: parsed.wikiId,
              bindingId: binding.bindingId,
            }),
        );
        const compensated =
          compensation.outcome.ok && !compensation.uncertain;
        return refusedBy(reporter, 'internal_error', {
          subject: 'referenceId',
          detail: {
            stage: 'issue_cross_tenant_binding_persist',
            compensation: compensated ? 'revoked' : 'failed',
            ...(compensated ? {} : { reconciliation: 'required' }),
          },
        });
      }
      reporter.audit('interlink.capability_link.issued', {
        subject: binding.bindingId,
        detail: { ownership: 'cross_tenant' },
      });
      return {
        ok: true,
        value: {
          ownership: 'cross_tenant',
          binding: structuredClone(binding),
          projection: structuredClone(projection),
          token: issued.outcome.value.token,
        },
      };
    }

    const issued = await callMutationDependency(this.#runtime, reporter.operation, () =>
      this.#runtime.identity.issueCapabilityGrant({
        ctx: parsed.ctx,
        authority: parsed.authority,
        wikiId: parsed.wikiId,
        scope: 'read',
        ...(parsed.expiresAt !== undefined ? { expiresAt: parsed.expiresAt } : {}),
      }),
    );
    if (!issued.outcome.ok) {
      const refusal = sanitizeDependencyRefusal(issued.outcome.refusal);
      return refusedBy(reporter, refusal, {
        subject: 'wikiId',
        ...(typeof issued.outcome.field === 'string' ? { field: issued.outcome.field } : {}),
        ...(issued.uncertain
          ? { detail: { identityOutcome: 'unknown', stage: 'issue_capability_grant' } }
          : {}),
      });
    }
    const granted = issued.outcome.value.grant;
    if (!granted || typeof granted.grantId !== 'string' || granted.grantId.length === 0) {
      return refusedBy(reporter, 'internal_error', { subject: 'wikiId' });
    }
    const bindingId = this.#runtime.ids.next('binding');
    const binding: CapabilityLinkBinding = {
      ownership: 'source_owned',
      bindingId,
      referenceId: parsed.referenceId,
      sharedWikiId: parsed.wikiId,
      grantId: granted.grantId,
      scope: 'read',
      state: 'active',
      issuedByAccountId: granted.issuedByAccountId ?? parsed.authority.principalId,
      issuedAt: granted.issuedAt ?? nowIso(this.#runtime),
      ...(granted.expiresAt !== undefined
        ? { expiresAt: granted.expiresAt }
        : parsed.expiresAt !== undefined
          ? { expiresAt: parsed.expiresAt }
          : {}),
    };
    try {
      this.#runtime.store.saveBinding(parsed.authority.tenantId, {
        sourceWikiId: parsed.wikiId,
        binding,
      });
    } catch {
      const compensation = await callCompensationDependency(
        this.#runtime,
        reporter.operation,
        () =>
          this.#runtime.identity.revokeCapabilityGrant({
            ctx: parsed.ctx,
            authority: parsed.authority,
            wikiId: parsed.wikiId,
            grantId: granted.grantId,
          }),
      );
      const compensated = compensation.outcome.ok && !compensation.uncertain;
      return refusedBy(reporter, 'internal_error', {
        subject: 'referenceId',
        detail: {
          stage: 'issue_capability_binding_persist',
          compensation: compensated ? 'revoked' : 'failed',
          ...(compensated ? {} : { reconciliation: 'required' }),
        },
      });
    }
    reporter.audit('interlink.capability_link.issued', {
      subject: bindingId,
      detail: { ownership: 'source_owned' },
    });
    return {
      ok: true,
      value: {
        ownership: 'source_owned',
        binding: structuredClone(binding),
        token: issued.outcome.value.token,
      },
    };
  }

  async revokeCapabilityLinkGrant(
    parsed: ParsedRevokeCapabilityLinkGrant,
    reporter: OperationReporter,
  ): Promise<Outcome<CapabilityLinkBindingView>> {
    if (parsed.authority.wikiId !== parsed.wikiId) {
      return refusedBy(reporter, 'wiki_not_found', { subject: 'wikiId' });
    }
    const auth = await authorizeSourceAction(
      this.#runtime,
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      'wiki.manage_capabilities',
      parsed.bindingId,
      'wikiId',
    );
    if (!auth.ok) {
      return refusedBy(reporter, auth.refusal, {
        subject: auth.subject,
        ...(auth.field !== undefined ? { field: auth.field } : {}),
      });
    }
    let stored: import('../storage/tenant-store.ts').StoredBindingRecord | undefined;
    try {
      stored = this.#runtime.store.getBinding(parsed.authority.tenantId, parsed.bindingId);
      if (!stored) {
        const all = this.#runtime.store.listAllBindings(parsed.authority.tenantId);
        stored = all.find(
          (entry) =>
            entry.sourceWikiId === parsed.wikiId &&
            entry.binding.ownership === 'source_owned' &&
            entry.binding.grantId === parsed.bindingId,
        );
      }
    } catch {
      return refusedBy(reporter, 'internal_error', { subject: 'bindingId' });
    }
    if (!stored || stored.sourceWikiId !== parsed.wikiId) {
      return refusedBy(reporter, 'wiki_not_found', { subject: 'bindingId' });
    }
    const binding = stored.binding;
    const encryption = await checkSourceEncryptionGate(
      this.#runtime,
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      parsed.wikiId,
      'wikiId',
    );
    if (!encryption.ok) {
      if (encryption.kind === 'refusal') {
        return refusedBy(reporter, encryption.refusal, {
          subject: encryption.subject,
          ...(encryption.field !== undefined ? { field: encryption.field } : {}),
        });
      }
      let reference: ReferenceRecord | undefined;
      try {
        reference = this.#runtime.store.getReference(
          parsed.authority.tenantId,
          binding.referenceId,
        );
      } catch {
        return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
      }
      if (reference && reference.sourceWikiId === parsed.wikiId && reference.state === 'active') {
        const now = nowIso(this.#runtime);
        const persisted = persistTombstone(this.#runtime, reference, 'source', now);
        if (!persisted.saved) {
          return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
        }
      }
      return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
    }
    if (binding.state === 'revoked') {
      reporter.audit('interlink.capability_link.revoked', {
        subject: binding.bindingId,
        detail: {},
      });
      return { ok: true, value: structuredClone(binding) };
    }
    const now = nowIso(this.#runtime);
    if (binding.ownership === 'source_owned') {
      const revoked = await callMutationDependency(this.#runtime, reporter.operation, () =>
        this.#runtime.identity.revokeCapabilityGrant({
          ctx: parsed.ctx,
          authority: parsed.authority,
          wikiId: parsed.wikiId,
          grantId: binding.grantId,
        }),
      );
      if (!revoked.outcome.ok) {
        const refusal = sanitizeDependencyRefusal(revoked.outcome.refusal);
        return refusedBy(reporter, refusal, {
          subject: 'bindingId',
          ...(typeof revoked.outcome.field === 'string' ? { field: revoked.outcome.field } : {}),
          ...(revoked.uncertain
            ? { detail: { identityOutcome: 'unknown', stage: 'revoke_capability_grant' } }
            : {}),
        });
      }
      const updated: CapabilityLinkBinding = {
        ...binding,
        state: 'revoked',
        revokedAt: now,
        revokedByAccountId: parsed.authority.principalId,
      };
      try {
        this.#runtime.store.saveBinding(parsed.authority.tenantId, {
          sourceWikiId: parsed.wikiId,
          binding: updated,
        });
      } catch {
        return refusedBy(reporter, 'internal_error', {
          subject: 'bindingId',
          detail: {
            partial: 'identity_revoked',
            reconciliation: 'required',
            stage: 'revoke_capability_binding_persist',
          },
        });
      }
      reporter.audit('interlink.capability_link.revoked', {
        subject: binding.bindingId,
        detail: {},
      });
      return { ok: true, value: structuredClone(updated) };
    }
    const revoked = await callMutationDependency(this.#runtime, reporter.operation, () =>
      this.#crossTenant.revoke({
        ctx: parsed.ctx,
        authority: parsed.authority,
        sourceWikiId: parsed.wikiId,
        bindingId: binding.bindingId,
      }),
    );
    if (!revoked.outcome.ok) {
      const refusal = sanitizeDependencyRefusal(revoked.outcome.refusal);
      return refusedBy(reporter, refusal, {
        subject: 'bindingId',
        ...(typeof revoked.outcome.field === 'string' ? { field: revoked.outcome.field } : {}),
        ...(revoked.uncertain
          ? { detail: { identityOutcome: 'unknown', stage: 'revoke_cross_tenant_binding' } }
          : {}),
      });
    }
    const updated: CrossTenantCapabilityLinkProjection = {
      ...binding,
      state: 'revoked',
      revokedAt: now,
    };
    try {
      this.#runtime.store.saveBinding(parsed.authority.tenantId, {
        sourceWikiId: parsed.wikiId,
        binding: updated,
      });
    } catch {
      return refusedBy(reporter, 'internal_error', {
        subject: 'bindingId',
        detail: {
          partial: 'identity_revoked',
          reconciliation: 'required',
          stage: 'revoke_cross_tenant_binding_persist',
        },
      });
    }
    reporter.audit('interlink.capability_link.revoked', {
      subject: binding.bindingId,
      detail: {},
    });
    return { ok: true, value: structuredClone(updated) };
  }
}

