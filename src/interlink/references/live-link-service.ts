import type { CapabilityBindingScope, OperationContext, ResolvedAuthority } from '../../identity-tenancy/ports/identity-port.ts';
import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { OperationReporter } from '../logging/redacted-events.ts';
import type {
  CapabilityLinkBindingView,
  CrossTenantCapabilityLinkProjection,
  Outcome,
  ReferenceRecord,
} from '../ports/interlink-port.ts';
import type {
  ParsedCreateLiveLink,
  ParsedResolveReference,
  ParsedResyncLiveLink,
  ParsedRevokeLiveLink,
} from '../errors/operation-inputs.ts';
import { sanitizeDependencyRefusal } from '../errors/refusal-mapping.ts';
import {
  callDependency,
  callMutationDependency,
  nowIso,
  refusedBy,
} from '../errors/operation-support.ts';
import { authorizeSourceAction, authorizeWikiAction } from '../authority/access-gate.ts';
import { checkSourceEncryptionGate, resyncPublicationFeed } from '../publication/publication-gate.ts';
import { createLiveLinkState, resetLiveLinkState } from '../links/cursor-state.ts';
import { liveLinkDisclosure } from '../links/notification-policy.ts';
import {
  checkReferenceAccess,
  isRemoteReference,
  loadReferenceForAuthority,
  persistTombstone,
  saveReferenceSafely,
} from './reference-checks.ts';
import { runCreatePrechecks } from './create-support.ts';
import type { CapabilityVerifyService } from '../capabilities/verify-service.ts';
import type { CrossInstanceTransportPort } from '../ports/cross-instance-transport-port.ts';

interface TransportWithBaseline extends CrossInstanceTransportPort {
  resetTargetBaseline?(input: {
    readonly ctx: OperationContext;
    readonly targetWikiId: string;
    readonly targetAccess?: import('../ports/interlink-port.ts').TargetEndAccess;
    readonly targetTenantId?: string;
    readonly bindingScope?: CapabilityBindingScope;
  }): Promise<Outcome<{ readonly targetWikiId: string; readonly headCursor: import('../ports/interlink-port.ts').PublishedCursor | null; readonly sequence: number }>>;
}

export class LiveLinkService {
  readonly #runtime: InterlinkRuntime;
  readonly #verify: CapabilityVerifyService;

  constructor(runtime: InterlinkRuntime, verify: CapabilityVerifyService) {
    this.#runtime = runtime;
    this.#verify = verify;
  }

  async createLiveLink(
    parsed: ParsedCreateLiveLink,
    reporter: OperationReporter,
  ): Promise<Outcome<ReferenceRecord>> {
    const checked = await runCreatePrechecks(
      this.#runtime,
      reporter,
      this.#verify,
      parsed,
    );
    if (!checked.ok) return checked;
    const now = nowIso(this.#runtime);
    const referenceId = this.#runtime.ids.next('reference');
    const record: ReferenceRecord = {
      referenceId,
      tenantId: parsed.authority.tenantId,
      sourceWikiId: parsed.sourceWikiId,
      targetWikiId: parsed.targetWikiId,
      ...(parsed.targetTenantId !== undefined ? { targetTenantId: parsed.targetTenantId } : {}),
      kind: 'live_link',
      direction: 'local_to_remote',
      state: 'active',
      createdByAccountId: parsed.authority.principalId,
      createdAt: now,
      updatedAt: now,
      leakDisclosure: liveLinkDisclosure(this.#runtime.notification),
      liveLink: createLiveLinkState(this.#runtime.ids),
    };
    const saved = saveReferenceSafely(this.#runtime, record);
    if (!saved.ok) {
      return refusedBy(reporter, 'internal_error', { subject: referenceId });
    }
    reporter.audit('interlink.reference.created', {
      subject: referenceId,
      detail: { kind: 'live_link' },
    });
    return { ok: true, value: structuredClone(record) };
  }

  async #verifyTargetCapability(
    input: {
      readonly operation: string;
      readonly ctx: OperationContext;
      readonly token: string;
      readonly targetTenantId: string | undefined;
      readonly targetWikiId: string;
      readonly targetReference: string;
      readonly scope: CapabilityBindingScope;
    },
    record: ReferenceRecord,
    reporter: OperationReporter,
  ): Promise<Outcome<void>> {
    if (input.targetTenantId === undefined) {
      return refusedBy(reporter, 'validation_error', { field: 'targetTenantId' });
    }
    const verified = await this.#verify.verifyCrossTenantBinding({
      operation: input.operation,
      ctx: input.ctx,
      token: input.token,
      targetTenantId: input.targetTenantId,
      targetWikiId: input.targetWikiId,
      targetReference: input.targetReference,
      scope: input.scope,
    });
    if (!verified.ok) {
      if (verified.refusal === 'capability_invalid') {
        return refusedBy(reporter, 'capability_invalid', { field: 'capabilityToken' });
      }
      if (verified.refusal === 'capability_revoked') {
        return refusedBy(reporter, 'capability_revoked', { subject: 'referenceId' });
      }
      if (verified.refusal === 'forbidden' || verified.refusal === 'wiki_not_found') {
        return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
      }
      return refusedBy(reporter, verified.refusal, {
        subject: 'referenceId',
        ...(verified.field !== undefined ? { field: verified.field } : {}),
      });
    }
    const binding = verified.value.binding;
    if (
      binding.sourceTenantId !== record.tenantId ||
      binding.sourceWikiId !== record.sourceWikiId
    ) {
      return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
    }
    return { ok: true, value: undefined };
  }

  async resolveReference(
    parsed: ParsedResolveReference,
    reporter: OperationReporter,
  ): Promise<Outcome<ReferenceRecord>> {
    const loaded = loadReferenceForAuthority(
      this.#runtime,
      parsed.authority.tenantId,
      parsed.authority.wikiId,
      parsed.referenceId,
    );
    if (!loaded.ok) {
      return refusedBy(reporter, loaded.refusal, { subject: 'referenceId' });
    }
    const record = loaded.record;
    const auth = await authorizeSourceAction(
      this.#runtime,
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      'wiki.read',
      record.referenceId,
      'referenceId',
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
      record.sourceWikiId,
      record.sourceWikiId,
      'referenceId',
    );
    if (!encryption.ok) {
      if (encryption.kind === 'refusal') {
        return refusedBy(reporter, encryption.refusal, {
          subject: encryption.subject,
          ...(encryption.field !== undefined ? { field: encryption.field } : {}),
        });
      }
      if (record.kind === 'live_link' && record.state === 'active') {
        const now = nowIso(this.#runtime);
        const persisted = persistTombstone(this.#runtime, record, 'source', now);
        if (!persisted.saved) {
          return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
        }
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
      if (record.state === 'tombstoned') {
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
    }
    if (record.state === 'revoked') {
      return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
    }
    if (record.state === 'tombstoned') {
      return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
    }
    if (parsed.targetAccess?.mode === 'authority') {
      const targetAuthority = parsed.targetAccess.authority;
      if (targetAuthority.wikiId !== record.targetWikiId) {
        return refusedBy(reporter, 'wiki_not_found', { subject: 'targetWikiId' });
      }
      if (
        record.targetTenantId !== undefined &&
        targetAuthority.tenantId !== record.targetTenantId
      ) {
        return refusedBy(reporter, 'wiki_not_found', { subject: 'targetWikiId' });
      }
      if (targetAuthority.encryptionLevel !== 'public') {
        return refusedBy(reporter, 'encryption_lift_required', { subject: 'targetWikiId' });
      }
      const targetAuthorized = await authorizeWikiAction(
        this.#runtime,
        reporter.operation,
        parsed.ctx,
        targetAuthority,
        'wiki.read',
        record.referenceId,
      );
      if (!targetAuthorized.ok) {
        const refusal = sanitizeDependencyRefusal(targetAuthorized.refusal);
        return refusedBy(reporter, refusal === 'wiki_not_found' ? 'forbidden' : refusal, {
          subject: 'targetWikiId',
        });
      }
    } else if (parsed.targetAccess?.mode === 'capability') {
      const verified = await this.#verifyTargetCapability(
        {
          operation: reporter.operation,
          ctx: parsed.ctx,
          token: parsed.targetAccess.capabilityToken,
          targetTenantId: record.targetTenantId,
          targetWikiId: record.targetWikiId,
          targetReference: record.referenceId,
          scope: 'interlink.reference',
        },
        record,
        reporter,
      );
      if (!verified.ok) return verified;
    }
    const access = await checkReferenceAccess({
      runtime: this.#runtime,
      operation: reporter.operation,
      ctx: parsed.ctx,
      authority: parsed.authority,
      record,
    });
    if ('ok' in access) {
      reporter.audit('interlink.reference.resolved', {
        subject: record.referenceId,
        detail: { kind: record.kind },
      });
      return { ok: true, value: structuredClone(record) };
    }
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

  async #verifyTargetAccessForResync(
    parsed: ParsedResyncLiveLink,
    record: ReferenceRecord,
    reporter: OperationReporter,
  ): Promise<Outcome<{ readonly targetTenantId?: string; readonly bindingScope?: CapabilityBindingScope }>> {
    if (!parsed.targetAccess) return { ok: true, value: {} };
    if (parsed.targetAccess.mode === 'authority') {
      const targetAuthority = parsed.targetAccess.authority;
      if (targetAuthority.wikiId !== record.targetWikiId) {
        return refusedBy(reporter, 'wiki_not_found', { subject: 'targetWikiId' });
      }
      if (
        record.targetTenantId !== undefined &&
        targetAuthority.tenantId !== record.targetTenantId
      ) {
        return refusedBy(reporter, 'wiki_not_found', { subject: 'targetWikiId' });
      }
      if (targetAuthority.encryptionLevel !== 'public') {
        return refusedBy(reporter, 'encryption_lift_required', { subject: 'targetWikiId' });
      }
      const authorized = await authorizeWikiAction(
        this.#runtime,
        reporter.operation,
        parsed.ctx,
        targetAuthority,
        'wiki.read',
        record.referenceId,
      );
      if (!authorized.ok) {
        const refusal = sanitizeDependencyRefusal(authorized.refusal);
        return refusedBy(reporter, refusal === 'wiki_not_found' ? 'forbidden' : refusal, {
          subject: 'targetWikiId',
        });
      }
      return { ok: true, value: { targetTenantId: targetAuthority.tenantId } };
    }
    const targetTenantId = parsed.targetTenantId ?? record.targetTenantId;
    if (targetTenantId === undefined) {
      return refusedBy(reporter, 'validation_error', { field: 'targetTenantId' });
    }
    const scope = parsed.bindingScope ?? 'interlink.live_pull';
    const verified = await this.#verifyTargetCapability(
      {
        operation: reporter.operation,
        ctx: parsed.ctx,
        token: parsed.targetAccess.capabilityToken,
        targetTenantId,
        targetWikiId: record.targetWikiId,
        targetReference: record.referenceId,
        scope,
      },
      record,
      reporter,
    );
    if (!verified.ok) return verified;
    return { ok: true, value: { targetTenantId, bindingScope: scope } };
  }

  async resyncLiveLink(
    parsed: ParsedResyncLiveLink,
    reporter: OperationReporter,
  ): Promise<Outcome<ReferenceRecord>> {
    const loaded = loadReferenceForAuthority(
      this.#runtime,
      parsed.authority.tenantId,
      parsed.authority.wikiId,
      parsed.referenceId,
    );
    if (!loaded.ok) {
      return refusedBy(reporter, loaded.refusal, { subject: 'referenceId' });
    }
    const record = loaded.record;
    const auth = await authorizeSourceAction(
      this.#runtime,
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      'wiki.write',
      record.referenceId,
      'referenceId',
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
      record.sourceWikiId,
      record.sourceWikiId,
      'referenceId',
    );
    if (!encryption.ok) {
      if (encryption.kind === 'refusal') {
        return refusedBy(reporter, encryption.refusal, {
          subject: encryption.subject,
          ...(encryption.field !== undefined ? { field: encryption.field } : {}),
        });
      }
      if (record.kind === 'live_link' && record.state === 'active') {
        const now = nowIso(this.#runtime);
        const persisted = persistTombstone(this.#runtime, record, 'source', now);
        if (!persisted.saved) {
          return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
        }
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
      if (record.state === 'tombstoned') {
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
    }
    if (record.kind !== 'live_link') {
      return refusedBy(reporter, 'validation_error', { field: 'kind' });
    }
    if (record.state === 'revoked') {
      return refusedBy(reporter, 'validation_error', { field: 'state' });
    }
    if (record.state === 'tombstoned') {
      return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
    }
    const targetAccessCheck = await this.#verifyTargetAccessForResync(parsed, record, reporter);
    if (!targetAccessCheck.ok) return targetAccessCheck;

    const access = await checkReferenceAccess({
      runtime: this.#runtime,
      operation: reporter.operation,
      ctx: parsed.ctx,
      authority: parsed.authority,
      record,
    });
    if (!('ok' in access)) {
      if (access.kind === 'closed') {
        const now = nowIso(this.#runtime);
        const persisted = persistTombstone(this.#runtime, record, access.end, now);
        if (!persisted.saved) {
          return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
        }
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
      const subject =
        access.source === 'target_gate' || access.source === 'target_tombstone'
          ? access.refusal === 'encryption_lift_required'
            ? 'targetWikiId'
            : 'referenceId'
          : 'referenceId';
      return refusedBy(reporter, access.refusal, {
        subject,
        ...(access.field !== undefined ? { field: access.field } : {}),
      });
    }

    const feedReset = await resyncPublicationFeed(
      this.#runtime,
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      record.sourceWikiId,
    );
    if (!feedReset.ok) {
      return refusedBy(reporter, feedReset.refusal, {
        subject: 'referenceId',
        ...(typeof feedReset.field === 'string' ? { field: feedReset.field } : {}),
      });
    }

    if (isRemoteReference(record)) {
      const transport = this.#runtime.transport as TransportWithBaseline;
      if (typeof transport.resetTargetBaseline === 'function') {
        const baseline = await callDependency(this.#runtime, reporter.operation, () =>
          transport.resetTargetBaseline!({
            ctx: parsed.ctx,
            targetWikiId: record.targetWikiId,
            ...(parsed.targetAccess !== undefined ? { targetAccess: parsed.targetAccess } : {}),
            ...(targetAccessCheck.value.targetTenantId !== undefined
              ? { targetTenantId: targetAccessCheck.value.targetTenantId }
              : {}),
            ...(targetAccessCheck.value.bindingScope !== undefined
              ? { bindingScope: targetAccessCheck.value.bindingScope }
              : {}),
          }),
        );
        if (!baseline.ok) {
          const refusal = sanitizeDependencyRefusal(baseline.refusal);
          return refusedBy(reporter, refusal, {
            subject: refusal === 'encryption_lift_required' ? 'targetWikiId' : 'referenceId',
            ...(typeof baseline.field === 'string' ? { field: baseline.field } : {}),
          });
        }
      }
    }

    const now = nowIso(this.#runtime);
    const updated: ReferenceRecord = {
      ...record,
      state: 'active',
      updatedAt: now,
      liveLink: resetLiveLinkState(record.liveLink!),
    };
    const saved = saveReferenceSafely(this.#runtime, updated);
    if (!saved.ok) {
      return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
    }
    reporter.audit('interlink.live_link.resynced', {
      subject: record.referenceId,
      detail: {},
    });
    return { ok: true, value: structuredClone(updated) };
  }

  async revokeLiveLink(
    parsed: ParsedRevokeLiveLink,
    reporter: OperationReporter,
  ): Promise<Outcome<ReferenceRecord>> {
    const loaded = loadReferenceForAuthority(
      this.#runtime,
      parsed.authority.tenantId,
      parsed.authority.wikiId,
      parsed.referenceId,
    );
    if (!loaded.ok) {
      return refusedBy(reporter, loaded.refusal, { subject: 'referenceId' });
    }
    const record = loaded.record;
    const auth = await authorizeSourceAction(
      this.#runtime,
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      'wiki.write',
      record.referenceId,
      'referenceId',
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
      record.sourceWikiId,
      record.sourceWikiId,
      'referenceId',
    );
    if (!encryption.ok) {
      if (encryption.kind === 'refusal') {
        return refusedBy(reporter, encryption.refusal, {
          subject: encryption.subject,
          ...(encryption.field !== undefined ? { field: encryption.field } : {}),
        });
      }
      if (record.state === 'active') {
        const now = nowIso(this.#runtime);
        const persisted = persistTombstone(this.#runtime, record, 'source', now);
        if (!persisted.saved) {
          return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
        }
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
      if (record.state === 'tombstoned') {
        return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
      }
    }
    if (record.kind !== 'live_link') {
      return refusedBy(reporter, 'validation_error', { field: 'kind' });
    }
    if (record.state === 'tombstoned') {
      return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
    }
    if (record.state === 'revoked') {
      reporter.audit('interlink.reference.revoked', {
        subject: record.referenceId,
        detail: {},
      });
      return { ok: true, value: structuredClone(record) };
    }

    let bindings: readonly import('../storage/tenant-store.ts').StoredBindingRecord[];
    try {
      bindings = this.#runtime.store
        .listBindings(record.tenantId, record.sourceWikiId)
        .filter(
          (entry) => entry.binding.referenceId === record.referenceId && entry.binding.state === 'active',
        );
    } catch {
      return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
    }
    if (bindings.length > 0) {
      const manage = await authorizeWikiAction(
        this.#runtime,
        reporter.operation,
        parsed.ctx,
        parsed.authority,
        'wiki.manage_capabilities',
        record.referenceId,
      );
      if (!manage.ok) {
        const refusal = sanitizeDependencyRefusal(manage.refusal);
        return refusedBy(reporter, refusal, { subject: 'referenceId' });
      }
    }

    const now = nowIso(this.#runtime);
    const revokedViews: CapabilityLinkBindingView[] = [];
    for (const entry of bindings) {
      const binding = entry.binding;
      const mutation =
        binding.ownership === 'source_owned'
          ? await callMutationDependency(this.#runtime, reporter.operation, () =>
              this.#runtime.identity.revokeCapabilityGrant({
                ctx: parsed.ctx,
                authority: parsed.authority,
                wikiId: record.sourceWikiId,
                grantId: binding.grantId,
              }),
            )
          : await callMutationDependency(this.#runtime, reporter.operation, () =>
              this.#runtime.identity.revokeCrossTenantCapabilityBinding({
                ctx: parsed.ctx,
                authority: parsed.authority,
                sourceWikiId: record.sourceWikiId,
                bindingId: binding.bindingId,
              }),
            );
      if (!mutation.outcome.ok) {
        const refusal = sanitizeDependencyRefusal(mutation.outcome.refusal);
        if (revokedViews.length > 0) {
          try {
            this.#runtime.store.transaction((store) => {
              for (const view of revokedViews) {
                store.saveBinding(record.tenantId, {
                  sourceWikiId: record.sourceWikiId,
                  binding: view,
                });
              }
            });
          } catch {
            return refusedBy(reporter, 'internal_error', {
              subject: 'referenceId',
              detail: {
                partial: 'identity_revoked',
                reconciliation: 'required',
                stage: 'revoke_live_link_prefix_persist',
              },
            });
          }
        }
        return refusedBy(reporter, refusal, {
          subject: 'referenceId',
          detail: {
            partial: revokedViews.length > 0 ? 'revoked_prefix_persisted' : 'none',
            stage: 'revoke_live_link_identity',
            ...(mutation.uncertain ? { identityOutcome: 'unknown' } : {}),
          },
        });
      }
      if (binding.ownership === 'source_owned') {
        revokedViews.push({
          ...binding,
          state: 'revoked',
          revokedAt: now,
          revokedByAccountId: parsed.authority.principalId,
        });
      } else {
        revokedViews.push({
          ...binding,
          state: 'revoked',
          revokedAt: now,
        } satisfies CrossTenantCapabilityLinkProjection);
      }
    }

    const updated: ReferenceRecord = {
      ...record,
      state: 'revoked',
      updatedAt: now,
      ...(record.liveLink ? { liveLink: resetLiveLinkState(record.liveLink) } : {}),
    };
    try {
      this.#runtime.store.transaction((store) => {
        for (const view of revokedViews) {
          store.saveBinding(record.tenantId, {
            sourceWikiId: record.sourceWikiId,
            binding: view,
          });
        }
        store.saveReference(updated);
      });
    } catch {
      return refusedBy(reporter, 'internal_error', {
        subject: 'referenceId',
        detail: {
          partial: revokedViews.length > 0 ? 'identity_revoked' : 'none',
          reconciliation: 'required',
          stage: 'revoke_live_link_local_persist',
        },
      });
    }
    reporter.audit('interlink.reference.revoked', {
      subject: record.referenceId,
      detail: {},
    });
    return { ok: true, value: structuredClone(updated) };
  }
}

