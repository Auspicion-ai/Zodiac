import type { CatalogCursor, CatalogItemView } from '../../catalog/ports/catalog-port.ts';
import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { OperationReporter } from '../logging/redacted-events.ts';
import type {
  CopyLeakDisclosure,
  CopySnapshot,
  Outcome,
  ReferenceRecord,
} from '../ports/interlink-port.ts';
import type { ParsedContinueCopy, ParsedCreateCopy } from '../errors/operation-inputs.ts';
import { sanitizeDependencyRefusal } from '../errors/refusal-mapping.ts';
import { callDependency, nowIso, refusedBy } from '../errors/operation-support.ts';
import { authorizeSourceAction, authorizeWikiAction } from '../authority/access-gate.ts';
import { checkSourceEncryptionGate } from '../publication/publication-gate.ts';
import { copyDisclosure } from '../links/notification-policy.ts';
import {
  copyItemKey,
  copyItemsBytes,
  fetchLocalPublicCopyPage,
  validateCopyItems,
  type CopyPage,
} from '../catalog/copy-snapshot.ts';
import {
  checkReferenceAccess,
  isRemoteReference,
  loadReferenceForAuthority,
  persistTombstone,
} from './reference-checks.ts';
import { runCreatePrechecks } from './create-support.ts';
import type { CapabilityVerifyService } from '../capabilities/verify-service.ts';
import type { CopyProgress } from '../storage/tenant-store.ts';

interface CopyPageData {
  readonly items: readonly CatalogItemView[];
  readonly nextCursor: CatalogCursor | null;
  readonly hasMore: boolean;
  readonly bytes: number;
}

export class CopyService {
  readonly #runtime: InterlinkRuntime;
  readonly #verify: CapabilityVerifyService;

  constructor(runtime: InterlinkRuntime, verify: CapabilityVerifyService) {
    this.#runtime = runtime;
    this.#verify = verify;
  }

  #validatePage(
    page: {
      readonly items: unknown;
      readonly nextCursor: CatalogCursor | null | undefined;
      readonly hasMore: unknown;
      readonly targetWikiId?: string;
    },
    expectedTargetWikiId: string,
    limit: number,
    reporter: OperationReporter,
    subject: string,
  ): Outcome<CopyPageData> {
    if (page.targetWikiId !== undefined && page.targetWikiId !== expectedTargetWikiId) {
      return refusedBy(reporter, 'internal_error', { subject });
    }
    const validated = validateCopyItems(page.items, {
      limit,
      limits: this.#runtime.limits,
    });
    if (!validated.ok) {
      return refusedBy(reporter, validated.refusal, {
        subject,
        ...(validated.field !== undefined ? { field: validated.field } : {}),
      });
    }
    const nextCursor =
      page.nextCursor === null || page.nextCursor === undefined ? null : page.nextCursor;
    if (nextCursor !== null && (typeof nextCursor !== 'string' || nextCursor.length === 0)) {
      return refusedBy(reporter, 'internal_error', { subject });
    }
    if (typeof page.hasMore !== 'boolean') {
      return refusedBy(reporter, 'internal_error', { subject });
    }
    if (page.hasMore !== (nextCursor !== null)) {
      return refusedBy(reporter, 'internal_error', { subject });
    }
    return {
      ok: true,
      value: {
        items: validated.items,
        nextCursor,
        hasMore: page.hasMore,
        bytes: validated.bytes,
      },
    };
  }

  #mergeItems(
    existing: readonly CatalogItemView[],
    incoming: readonly CatalogItemView[],
  ): CatalogItemView[] {
    const seen = new Set(existing.map(copyItemKey));
    const merged = [...existing];
    for (const item of incoming) {
      const key = copyItemKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    return merged;
  }

  #readProgress(reference: ReferenceRecord, copy: CopySnapshot): CopyProgress {
    try {
      const stored = this.#runtime.store.getCopyProgress?.(
        reference.tenantId,
        reference.referenceId,
      );
      if (stored) return stored;
    } catch {
      // fall through to derived progress
    }
    return { pages: 1, bytes: copyItemsBytes(copy.items) };
  }

  async createCopy(
    parsed: ParsedCreateCopy,
    reporter: OperationReporter,
  ): Promise<Outcome<ReferenceRecord>> {
    const checked = await runCreatePrechecks(
      this.#runtime,
      reporter,
      this.#verify,
      parsed,
    );
    if (!checked.ok) return checked;
    const remote = checked.value.remote;

    let rawPage: {
      readonly items: unknown;
      readonly nextCursor: CatalogCursor | null | undefined;
      readonly hasMore: unknown;
      readonly targetWikiId?: string;
      readonly pageBytes?: number;
    };
    if (remote) {
      const outcome = await callDependency(this.#runtime, reporter.operation, () =>
        this.#runtime.transport.fetchPublishedCatalogPage({
          ctx: parsed.ctx,
          targetWikiId: parsed.targetWikiId,
          query: parsed.query,
          limit: parsed.limit,
        }),
      );
      if (!outcome.ok) {
        const refusal = sanitizeDependencyRefusal(outcome.refusal);
        return refusedBy(reporter, refusal, {
          subject: 'targetWikiId',
          ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
        });
      }
      rawPage = {
        items: outcome.value.items,
        nextCursor: outcome.value.nextCursor,
        hasMore: outcome.value.hasMore,
        targetWikiId: outcome.value.targetWikiId,
      };
    } else {
      const outcome = await fetchLocalPublicCopyPage({
        catalog: this.#runtime.catalog,
        limits: this.#runtime.limits,
        ctx: parsed.ctx,
        targetWikiId: parsed.targetWikiId,
        query: parsed.query,
        limit: parsed.limit,
        call: (fn) => callDependency(this.#runtime, reporter.operation, fn),
      });
      if (!outcome.ok) {
        const refusal = sanitizeDependencyRefusal(outcome.refusal);
        return refusedBy(reporter, refusal, {
          subject: 'targetWikiId',
          ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
        });
      }
      const page: CopyPage = outcome.value;
      rawPage = {
        items: page.items,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        targetWikiId: parsed.targetWikiId,
      };
    }
    const pageResult = this.#validatePage(
      rawPage,
      parsed.targetWikiId,
      parsed.limit,
      reporter,
      'targetWikiId',
    );
    if (!pageResult.ok) return pageResult;
    const page = pageResult.value;
    if (page.bytes > this.#runtime.limits.copyMaxBytes()) {
      return refusedBy(reporter, 'payload_too_large', {
        subject: 'targetWikiId',
        field: 'bytes',
      });
    }

    const now = nowIso(this.#runtime);
    const referenceId = this.#runtime.ids.next('reference');
    const copy: CopySnapshot = {
      copiedWikiId: parsed.targetWikiId,
      query: {
        ...(parsed.query.text !== undefined ? { text: parsed.query.text } : {}),
        ...(parsed.query.kinds !== undefined ? { kinds: [...parsed.query.kinds] } : {}),
        ...(parsed.query.itemId !== undefined ? { itemId: parsed.query.itemId } : {}),
      },
      items: page.items,
      capturedAt: now,
      hasMore: page.hasMore,
      nextSourceCursor: page.nextCursor,
      complete: !page.hasMore,
      livenessChannel: 'none',
      notificationDelivery: 'not_applicable',
    };
    const leakDisclosure: CopyLeakDisclosure = copyDisclosure();
    const record: ReferenceRecord = {
      referenceId,
      tenantId: parsed.authority.tenantId,
      sourceWikiId: parsed.sourceWikiId,
      targetWikiId: parsed.targetWikiId,
      ...(parsed.targetTenantId !== undefined ? { targetTenantId: parsed.targetTenantId } : {}),
      kind: 'copy',
      direction: 'local_to_remote',
      state: 'active',
      createdByAccountId: parsed.authority.principalId,
      createdAt: now,
      updatedAt: now,
      leakDisclosure,
      copy,
    };
    try {
      this.#runtime.store.transaction((store) => {
        store.saveReference(record);
        store.saveCopyProgress?.(parsed.authority.tenantId, referenceId, {
          pages: 1,
          bytes: page.bytes,
        });
      });
    } catch {
      return refusedBy(reporter, 'internal_error', { subject: referenceId });
    }
    reporter.audit('interlink.reference.created', {
      subject: referenceId,
      detail: { kind: 'copy' },
    });
    return { ok: true, value: structuredClone(record) };
  }

  async #verifyTargetAccessForContinue(
    parsed: ParsedContinueCopy,
    record: ReferenceRecord,
    reporter: OperationReporter,
  ): Promise<Outcome<void>> {
    if (!parsed.targetAccess) return { ok: true, value: undefined };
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
      return { ok: true, value: undefined };
    }
    const targetTenantId = record.targetTenantId;
    if (targetTenantId === undefined) {
      return refusedBy(reporter, 'validation_error', { field: 'targetTenantId' });
    }
    const verified = await this.#verify.verifyCrossTenantBinding({
      operation: reporter.operation,
      ctx: parsed.ctx,
      token: parsed.targetAccess.capabilityToken,
      targetTenantId,
      targetWikiId: record.targetWikiId,
      targetReference: record.referenceId,
      scope: 'interlink.reference',
    });
    if (!verified.ok) {
      if (verified.refusal === 'capability_invalid') {
        return refusedBy(reporter, 'capability_invalid', { field: 'capabilityToken' });
      }
      if (verified.refusal === 'capability_revoked') {
        return refusedBy(reporter, 'capability_revoked', { subject: 'targetWikiId' });
      }
      if (verified.refusal === 'forbidden' || verified.refusal === 'wiki_not_found') {
        return refusedBy(reporter, 'forbidden', { subject: 'targetWikiId' });
      }
      return refusedBy(reporter, verified.refusal, {
        subject: 'targetWikiId',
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

  async continueCopy(
    parsed: ParsedContinueCopy,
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
      if (record.kind === 'copy' && record.state === 'active') {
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
    if (record.kind !== 'copy') {
      return refusedBy(reporter, 'validation_error', { field: 'kind' });
    }
    if (record.state === 'revoked') {
      return refusedBy(reporter, 'forbidden', { subject: 'referenceId' });
    }
    if (record.state === 'tombstoned') {
      return refusedBy(reporter, 'not_published', { subject: 'referenceId' });
    }
    const copy = record.copy;
    if (!copy) {
      return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
    }
    if (!copy.hasMore || copy.nextSourceCursor === null || copy.complete) {
      return refusedBy(reporter, 'validation_error', { field: 'state' });
    }
    const progress = this.#readProgress(record, copy);
    if (progress.pages >= this.#runtime.limits.copyMaxPages()) {
      return refusedBy(reporter, 'payload_too_large', {
        subject: 'referenceId',
        field: 'pages',
      });
    }
    if (progress.bytes >= this.#runtime.limits.copyMaxBytes()) {
      return refusedBy(reporter, 'payload_too_large', {
        subject: 'referenceId',
        field: 'bytes',
      });
    }
    const targetAccessCheck = await this.#verifyTargetAccessForContinue(
      parsed,
      record,
      reporter,
    );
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
      const fromTarget = access.source === 'target_gate' || access.source === 'target_tombstone';
      const subject =
        fromTarget &&
        (access.refusal === 'encryption_lift_required' ||
          access.refusal === 'upstream_unavailable' ||
          access.refusal === 'capability_invalid')
          ? 'targetWikiId'
          : 'referenceId';
      return refusedBy(reporter, access.refusal, {
        subject,
        ...(access.field !== undefined ? { field: access.field } : {}),
      });
    }

    const remote = isRemoteReference(record);
    let rawPage: {
      readonly items: unknown;
      readonly nextCursor: CatalogCursor | null | undefined;
      readonly hasMore: unknown;
      readonly targetWikiId?: string;
    };
    if (remote) {
      const outcome = await callDependency(this.#runtime, reporter.operation, () =>
        this.#runtime.transport.fetchPublishedCatalogPage({
          ctx: parsed.ctx,
          targetWikiId: record.targetWikiId,
          query: copy.query,
          limit: parsed.limit,
          cursor: copy.nextSourceCursor as CatalogCursor,
        }),
      );
      if (!outcome.ok) {
        const refusal = sanitizeDependencyRefusal(outcome.refusal);
        return refusedBy(reporter, refusal, {
          subject: 'targetWikiId',
          ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
        });
      }
      rawPage = {
        items: outcome.value.items,
        nextCursor: outcome.value.nextCursor,
        hasMore: outcome.value.hasMore,
        targetWikiId: outcome.value.targetWikiId,
      };
    } else {
      const outcome = await fetchLocalPublicCopyPage({
        catalog: this.#runtime.catalog,
        limits: this.#runtime.limits,
        ctx: parsed.ctx,
        targetWikiId: record.targetWikiId,
        query: copy.query,
        limit: parsed.limit,
        cursor: copy.nextSourceCursor as CatalogCursor,
        call: (fn) => callDependency(this.#runtime, reporter.operation, fn),
      });
      if (!outcome.ok) {
        const refusal = sanitizeDependencyRefusal(outcome.refusal);
        return refusedBy(reporter, refusal, {
          subject: 'referenceId',
          ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
        });
      }
      rawPage = {
        items: outcome.value.items,
        nextCursor: outcome.value.nextCursor,
        hasMore: outcome.value.hasMore,
        targetWikiId: record.targetWikiId,
      };
    }
    const pageResult = this.#validatePage(
      rawPage,
      record.targetWikiId,
      parsed.limit,
      reporter,
      remote ? 'targetWikiId' : 'referenceId',
    );
    if (!pageResult.ok) return pageResult;
    const page = pageResult.value;

    const mergedItems = this.#mergeItems(copy.items, page.items);
    const totalBytes = copyItemsBytes(mergedItems);
    if (!Number.isFinite(totalBytes) || totalBytes > this.#runtime.limits.copyMaxBytes()) {
      return refusedBy(reporter, 'payload_too_large', {
        subject: 'referenceId',
        field: 'bytes',
      });
    }
    const newPages = progress.pages + 1;
    if (newPages > this.#runtime.limits.copyMaxPages()) {
      return refusedBy(reporter, 'payload_too_large', {
        subject: 'referenceId',
        field: 'pages',
      });
    }
    const now = nowIso(this.#runtime);
    const updatedCopy: CopySnapshot = {
      ...copy,
      items: mergedItems,
      capturedAt: now,
      hasMore: page.hasMore,
      nextSourceCursor: page.nextCursor,
      complete: !page.hasMore,
    };
    const updated: ReferenceRecord = {
      ...record,
      updatedAt: now,
      copy: updatedCopy,
    };
    try {
      this.#runtime.store.transaction((store) => {
        store.saveReference(updated);
        store.saveCopyProgress?.(record.tenantId, record.referenceId, {
          pages: newPages,
          bytes: totalBytes,
        });
      });
    } catch {
      return refusedBy(reporter, 'internal_error', { subject: 'referenceId' });
    }
    reporter.audit('interlink.reference.copy_continued', {
      subject: record.referenceId,
      detail: {},
    });
    return { ok: true, value: structuredClone(updated) };
  }
}

