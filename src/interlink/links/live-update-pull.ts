import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { OperationReporter } from '../logging/redacted-events.ts';
import type {
  LiveLinkEndState,
  Outcome,
  PublishedChangeEvent,
  PullLiveUpdateResult,
  ReferenceRecord,
} from '../ports/interlink-port.ts';
import type { ParsedPullLiveUpdate } from '../errors/operation-inputs.ts';
import { refuse, sanitizeDependencyRefusal, type RefusalOutcome } from '../errors/refusal-mapping.ts';
import {
  callDependency,
  nowIso,
  refusedBy,
} from '../errors/operation-support.ts';
import { authorizeSourceAction, authorizeWikiAction } from '../authority/access-gate.ts';
import { checkSourceEncryptionGate, pullPublicationChanges } from '../publication/publication-gate.ts';
import {
  mapEventValidationFailure,
  validatePublishedChangeEvents,
} from './event-log-bounds.ts';
import {
  getEndState,
  updateEndState,
} from './cursor-state.ts';
import { computeDelivery } from './delivery-retry.ts';
import {
  checkReferenceAccess,
  isRemoteReference,
  loadReferenceForAuthority,
  persistTombstone,
  saveReferenceSafely,
  type ReferenceCheckFailure,
} from '../references/reference-checks.ts';
import type { CapabilityVerifyService } from '../capabilities/verify-service.ts';
import type { ResolvedAuthority } from '../../identity-tenancy/ports/identity-port.ts';
import type { CapabilityBindingScope } from '../../identity-tenancy/ports/identity-port.ts';

interface TargetCapabilityCheck {
  readonly targetTenantId: string;
  readonly scope: CapabilityBindingScope;
}

export class LiveUpdatePullService {
  readonly #runtime: InterlinkRuntime;
  readonly #verify: CapabilityVerifyService;

  constructor(runtime: InterlinkRuntime, verify: CapabilityVerifyService) {
    this.#runtime = runtime;
    this.#verify = verify;
  }

  #mapAccessFailure(
    access: ReferenceCheckFailure,
    record: ReferenceRecord,
    reporter: OperationReporter,
    parsed: ParsedPullLiveUpdate,
  ): Outcome<never> {
    if (access.kind === 'closed') {
      const now = nowIso(this.#runtime);
      const persisted = persistTombstone(this.#runtime, record, access.end, now);
      if (!persisted.saved) {
        return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
      }
      return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
    }
    let subject = 'referenceId';
    if (access.refusal === 'encryption_lift_required') {
      subject =
        access.source === 'target_gate' || access.source === 'target_tombstone'
          ? 'targetWikiId'
          : 'sourceWikiId';
    }
    return refusedBy(reporter, access.refusal, {
      subject,
      ...(access.field !== undefined ? { field: access.field } : {}),
    });
  }

  async #verifyTargetAccess(
    parsed: ParsedPullLiveUpdate,
    record: ReferenceRecord,
    reporter: OperationReporter,
  ): Promise<
    Outcome<
      | { readonly mode: 'authority'; readonly authority: ResolvedAuthority }
      | ({ readonly mode: 'capability' } & TargetCapabilityCheck)
      | { readonly mode: 'none' }
    >
  > {
    if (parsed.end !== 'target' || !parsed.targetAccess) {
      return { ok: true, value: { mode: 'none' } };
    }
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
      return { ok: true, value: { mode: 'authority', authority: targetAuthority } };
    }
    const targetTenantId = parsed.targetTenantId ?? record.targetTenantId;
    if (targetTenantId === undefined) {
      return refusedBy(reporter, 'validation_error', { field: 'targetTenantId' });
    }
    const scope = parsed.bindingScope ?? 'interlink.live_pull';
    const verified = await this.#verify.verifyCrossTenantBinding({
      operation: reporter.operation,
      ctx: parsed.ctx,
      token: parsed.targetAccess.capabilityToken,
      targetTenantId,
      targetWikiId: record.targetWikiId,
      targetReference: record.referenceId,
      scope,
    });
    if (!verified.ok) {
      return this.#mapTargetCapabilityFailure(verified, reporter);
    }
    const binding = verified.value.binding;
    if (
      binding.sourceTenantId !== record.tenantId ||
      binding.sourceWikiId !== record.sourceWikiId
    ) {
      return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
    }
    return { ok: true, value: { mode: 'capability', targetTenantId, scope } };
  }

  #mapTargetCapabilityFailure(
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

  async #postTargetAccess(
    parsed: ParsedPullLiveUpdate,
    record: ReferenceRecord,
    reporter: OperationReporter,
    mode:
      | { readonly mode: 'authority'; readonly authority: ResolvedAuthority }
      | ({ readonly mode: 'capability' } & TargetCapabilityCheck)
      | { readonly mode: 'none' },
  ): Promise<Outcome<void>> {
    if (parsed.end !== 'target' || mode.mode === 'none') {
      return { ok: true, value: undefined };
    }
    if (mode.mode === 'authority') {
      const authorized = await authorizeWikiAction(
        this.#runtime,
        reporter.operation,
        parsed.ctx,
        mode.authority,
        'wiki.read',
        record.referenceId,
      );
      if (!authorized.ok) {
        const refusal = sanitizeDependencyRefusal(authorized.refusal);
        return refusedBy(reporter, refusal === 'wiki_not_found' ? 'forbidden' : refusal, {
          subject: 'targetWikiId',
        });
      }
      return { ok: true, value: undefined };
    }
    const token =
      parsed.targetAccess?.mode === 'capability'
        ? parsed.targetAccess.capabilityToken
        : '';
    const verified = await this.#verify.verifyCrossTenantBinding({
      operation: reporter.operation,
      ctx: parsed.ctx,
      token,
      targetTenantId: mode.targetTenantId,
      targetWikiId: record.targetWikiId,
      targetReference: record.referenceId,
      scope: mode.scope,
    });
    if (!verified.ok) {
      return this.#mapTargetCapabilityFailure(verified, reporter);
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

  async pullLiveUpdate(
    parsed: ParsedPullLiveUpdate,
    reporter: OperationReporter,
  ): Promise<Outcome<PullLiveUpdateResult>> {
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
    if (record.kind !== 'live_link') {
      return refusedBy(reporter, 'validation_error', { field: 'kind' });
    }
    if (record.state === 'revoked') {
      return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
    }
    if (record.state === 'tombstoned') {
      return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
    }
    const liveLink = record.liveLink;
    if (!liveLink) {
      return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
    }
    const endState = getEndState(liveLink, parsed.end);
    if (endState.delivery.state === 'failed') {
      return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
    }

    const targetAccess = await this.#verifyTargetAccess(parsed, record, reporter);
    if (!targetAccess.ok) return targetAccess;

    const preAccess = await checkReferenceAccess({
      runtime: this.#runtime,
      operation: reporter.operation,
      ctx: parsed.ctx,
      authority: parsed.authority,
      record,
    });
    if (!('ok' in preAccess)) {
      return this.#mapAccessFailure(preAccess, record, reporter, parsed);
    }

    let events: readonly PublishedChangeEvent[];
    let batchHasMore: boolean;
    if (parsed.end === 'source') {
      const batch = await pullPublicationChanges(
        this.#runtime,
        reporter.operation,
        parsed.ctx,
        parsed.authority,
        record.sourceWikiId,
        endState.cursor,
        parsed.limit,
      );
      if (!batch.ok) {
        const refusal = sanitizeDependencyRefusal(batch.refusal);
        if (refusal === 'not_published' || refusal === 'wiki_not_found') {
          const now = nowIso(this.#runtime);
          const persisted = persistTombstone(this.#runtime, record, 'source', now);
          if (!persisted.saved) {
            return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
          }
          return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
        }
        const subject =
          refusal === 'encryption_lift_required' ? 'sourceWikiId' : 'referenceId';
        return refusedBy(reporter, refusal, {
          subject,
          ...(typeof batch.field === 'string' ? { field: batch.field } : {}),
        });
      }
      const validatedEvents = validatePublishedChangeEvents({
        rawEvents: batch.value.events,
        expectedWikiId: record.sourceWikiId,
        limits: this.#runtime.limits,
      });
      if (!validatedEvents.ok) {
        const mapped = mapEventValidationFailure(validatedEvents, 'referenceId');
        return refusedBy(reporter, mapped.refusal, {
          subject: 'referenceId',
          ...(mapped.field !== undefined ? { field: mapped.field } : {}),
        });
      }
      if (validatedEvents.value.length > parsed.limit) {
        return refusedBy(reporter, 'payload_too_large', {
          subject: 'referenceId',
          field: 'events',
        });
      }
      events = validatedEvents.value;
      batchHasMore = batch.value.hasMore === true;
    } else {
      const resolvedTargetTenantId =
        parsed.targetTenantId ??
        (targetAccess.value.mode === 'capability'
          ? targetAccess.value.targetTenantId
          : record.targetTenantId);
      const resolvedBindingScope =
        parsed.bindingScope ??
        (targetAccess.value.mode === 'capability' ? targetAccess.value.scope : undefined);
      const batch = await callDependency(this.#runtime, reporter.operation, () =>
        this.#runtime.transport.fetchPublishedChanges({
          ctx: parsed.ctx,
          targetWikiId: record.targetWikiId,
          ...(endState.cursor !== null ? { since: endState.cursor } : {}),
          limit: parsed.limit,
          ...(parsed.targetAccess !== undefined ? { targetAccess: parsed.targetAccess } : {}),
          ...(resolvedTargetTenantId !== undefined
            ? { targetTenantId: resolvedTargetTenantId }
            : {}),
          ...(parsed.targetAccess?.mode === 'capability'
            ? { targetReference: record.referenceId }
            : {}),
          ...(resolvedBindingScope !== undefined ? { bindingScope: resolvedBindingScope } : {}),
        }),
      );
      if (!batch.ok) {
        const refusal = sanitizeDependencyRefusal(batch.refusal);
        if (refusal === 'not_published' || refusal === 'wiki_not_found') {
          const now = nowIso(this.#runtime);
          const persisted = persistTombstone(this.#runtime, record, 'target', now);
          if (!persisted.saved) {
            return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
          }
          return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
        }
        const subject =
          refusal === 'encryption_lift_required' ? 'targetWikiId' : 'referenceId';
        return refusedBy(reporter, refusal, {
          subject,
          ...(typeof batch.field === 'string' ? { field: batch.field } : {}),
        });
      }
      const validatedEvents = validatePublishedChangeEvents({
        rawEvents: batch.value.events,
        expectedWikiId: record.targetWikiId,
        limits: this.#runtime.limits,
      });
      if (!validatedEvents.ok) {
        const mapped = mapEventValidationFailure(validatedEvents, 'referenceId');
        return refusedBy(reporter, mapped.refusal, {
          subject: 'referenceId',
          ...(mapped.field !== undefined ? { field: mapped.field } : {}),
        });
      }
      if (validatedEvents.value.length > parsed.limit) {
        return refusedBy(reporter, 'payload_too_large', {
          subject: 'referenceId',
          field: 'events',
        });
      }
      events = validatedEvents.value;
      batchHasMore = batch.value.hasMore === true;
    }

    const now = nowIso(this.#runtime);
    let computation;
    try {
      computation = computeDelivery({
        referenceId: record.referenceId,
        end: parsed.end,
        endState,
        events,
        now,
        maxAttempts: this.#runtime.limits.deliveryRetryMax(),
        faults: this.#runtime.faults,
        expectedWikiId:
          parsed.end === 'source' ? record.sourceWikiId : record.targetWikiId,
      });
    } catch {
      return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
    }

    const postTarget = await this.#postTargetAccess(
      parsed,
      record,
      reporter,
      targetAccess.value,
    );
    if (!postTarget.ok) return postTarget;

    const postAccess = await checkReferenceAccess({
      runtime: this.#runtime,
      operation: reporter.operation,
      ctx: parsed.ctx,
      authority: parsed.authority,
      record,
    });
    if (!('ok' in postAccess)) {
      return this.#mapAccessFailure(postAccess, record, reporter, parsed);
    }

    const nextEndState: LiveLinkEndState = {
      end: parsed.end,
      cursor: computation.cursor ?? endState.cursor,
      lastDeliveredSequence: computation.lastDeliveredSequence,
      delivery: computation.delivery,
    };
    const updatedLiveLink = updateEndState(liveLink, parsed.end, () => nextEndState);
    const updatedRecord: ReferenceRecord = {
      ...record,
      updatedAt: now,
      liveLink: updatedLiveLink,
    };
    const saved = saveReferenceSafely(this.#runtime, updatedRecord);
    if (!saved.ok) {
      return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
    }

    const faultIndex = computation.faultEventIndex;
    const hasMore =
      batchHasMore || (faultIndex !== undefined && faultIndex < events.length - 1);

    if (computation.faulted) {
      reporter.deliveryFailed({
        subject: 'referenceId',
        detail: { end: parsed.end },
      });
    } else {
      reporter.audit('interlink.live_link.delivered', {
        subject: 'referenceId',
        detail: { end: parsed.end },
      });
    }

    const result: PullLiveUpdateResult = {
      referenceId: record.referenceId,
      end: parsed.end,
      deliveries: computation.deliveries,
      nextCursor: nextEndState.cursor,
      hasMore,
      delivery: computation.delivery,
      liveLink: updatedLiveLink,
    };
    return { ok: true, value: result };
  }
}
