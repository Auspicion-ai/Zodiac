import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { OperationReporter } from '../logging/redacted-events.ts';
import type {
  Outcome,
  ReferenceRecord,
  RevalidateReferencesResult,
  RevalidationItem,
} from '../ports/interlink-port.ts';
import type { ParsedRevalidateReferences } from '../errors/operation-inputs.ts';
import { sanitizeDependencyRefusal } from '../errors/refusal-mapping.ts';
import { nowIso, refusedBy } from '../errors/operation-support.ts';
import { authorizeSourceAction } from '../authority/access-gate.ts';
import {
  checkAuthorityPublicationGate,
  checkSourceEncryptionGate,
  checkTargetPublicationGate,
} from '../publication/publication-gate.ts';
import { checkDurableEnd, checkDurableEndForTarget } from '../publication/durable-tombstone.ts';
import {
  isReferencePurgeDue,
  tombstoneReference,
} from '../deletion/tombstone-gate.ts';
import { isRemoteReference } from './reference-checks.ts';

export class RevalidateService {
  readonly #runtime: InterlinkRuntime;

  constructor(runtime: InterlinkRuntime) {
    this.#runtime = runtime;
  }

  async revalidateReferences(
    parsed: ParsedRevalidateReferences,
    reporter: OperationReporter,
  ): Promise<Outcome<RevalidateReferencesResult>> {
    if (parsed.authority.wikiId !== parsed.wikiId) {
      return refusedBy(reporter, 'wiki_not_found', { subject: 'wikiId' });
    }
    const auth = await authorizeSourceAction(
      this.#runtime,
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      'wiki.write',
      parsed.wikiId,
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
    if (!encryption.ok) {
      if (encryption.kind === 'refusal') {
        return refusedBy(reporter, encryption.refusal, {
          subject: encryption.subject,
          ...(encryption.field !== undefined ? { field: encryption.field } : {}),
        });
      }
    }

    let after: string | undefined;
    if (parsed.cursor !== undefined) {
      const decoded = this.#runtime.cursorCodec.decode(parsed.cursor, {
        op: 'revalidateReferences',
        tenantId: parsed.authority.tenantId,
        wikiId: parsed.wikiId,
      });
      if (decoded === undefined) {
        return refusedBy(reporter, 'cursor_invalid', { field: 'cursor' });
      }
      after = decoded.after;
    }

    let records: readonly ReferenceRecord[];
    try {
      records = this.#runtime.store.listReferences(
        parsed.authority.tenantId,
        parsed.wikiId,
      );
    } catch {
      return refusedBy(reporter, 'internal_error', { subject: 'wikiId' });
    }
    const remaining = records.filter(
      (record) => after === undefined || record.referenceId > after,
    );
    const page = remaining.slice(0, parsed.limit);
    const hasMore = remaining.length > parsed.limit;
    const lastId = page.at(-1)?.referenceId;
    const nextCursor =
      hasMore && lastId !== undefined
        ? this.#runtime.cursorCodec.encode({
            v: 1,
            op: 'revalidateReferences',
            tenantId: parsed.authority.tenantId,
            wikiId: parsed.wikiId,
            after: lastId,
          })
        : undefined;

    const now = nowIso(this.#runtime);
    const items: RevalidationItem[] = [];
    const plannedSaves: ReferenceRecord[] = [];
    const plannedPurges: ReferenceRecord[] = [];

    for (const record of page) {
      if (record.state === 'tombstoned') {
        if (isReferencePurgeDue(record, this.#runtime.retention, now)) {
          plannedPurges.push(record);
          items.push({
            referenceId: record.referenceId,
            state: 'purged',
            ...(record.tombstone !== undefined
              ? { tombstone: structuredClone(record.tombstone) }
              : {}),
          });
        } else {
          items.push({
            referenceId: record.referenceId,
            state: 'tombstoned',
            ...(record.tombstone !== undefined
              ? { tombstone: structuredClone(record.tombstone) }
              : {}),
          });
        }
        continue;
      }
      if (record.state === 'revoked') {
        items.push({
          referenceId: record.referenceId,
          state: 'revoked',
          ...(record.tombstone !== undefined
            ? { tombstone: structuredClone(record.tombstone) }
            : {}),
        });
        continue;
      }

      const sourceGate = await checkAuthorityPublicationGate(
        this.#runtime,
        reporter.operation,
        parsed.ctx,
        parsed.authority,
        record.sourceWikiId,
        'reference',
      );
      if (!sourceGate.ok) {
        const refusal = sanitizeDependencyRefusal(sourceGate.refusal);
        if (refusal === 'not_published' || refusal === 'wiki_not_found') {
          const tombstoned = tombstoneReference(
            record,
            this.#runtime.retention,
            now,
            'source',
          );
          plannedSaves.push(tombstoned);
          items.push({
            referenceId: record.referenceId,
            state: 'tombstoned',
            tombstone: structuredClone(tombstoned.tombstone!),
          });
          continue;
        }
        return refusedBy(reporter, refusal, {
          subject: 'wikiId',
          ...(typeof sourceGate.field === 'string' ? { field: sourceGate.field } : {}),
        });
      }
      const targetGate = await checkTargetPublicationGate(
        this.#runtime,
        reporter.operation,
        parsed.ctx,
        record.targetWikiId,
        'reference',
        isRemoteReference(record),
      );
      if (!targetGate.ok) {
        const refusal = sanitizeDependencyRefusal(targetGate.refusal);
        if (refusal === 'not_published' || refusal === 'wiki_not_found') {
          const tombstoned = tombstoneReference(
            record,
            this.#runtime.retention,
            now,
            'target',
          );
          plannedSaves.push(tombstoned);
          items.push({
            referenceId: record.referenceId,
            state: 'tombstoned',
            tombstone: structuredClone(tombstoned.tombstone!),
          });
          continue;
        }
        return refusedBy(reporter, refusal, {
          subject: 'wikiId',
          ...(typeof targetGate.field === 'string' ? { field: targetGate.field } : {}),
        });
      }
      const sourceTombstone = await checkDurableEnd(
        this.#runtime,
        reporter.operation,
        parsed.ctx,
        record.sourceWikiId,
      );
      if (!sourceTombstone.ok) {
        if (sourceTombstone.refusal === 'not_published') {
          const tombstoned = tombstoneReference(
            record,
            this.#runtime.retention,
            now,
            'source',
          );
          plannedSaves.push(tombstoned);
          items.push({
            referenceId: record.referenceId,
            state: 'tombstoned',
            tombstone: structuredClone(tombstoned.tombstone!),
          });
          continue;
        }
        return refusedBy(reporter, sourceTombstone.refusal, {
          subject: 'wikiId',
          ...(sourceTombstone.field !== undefined ? { field: sourceTombstone.field } : {}),
        });
      }
      const targetTombstone = await checkDurableEndForTarget(
        this.#runtime,
        reporter.operation,
        parsed.ctx,
        record.targetWikiId,
        isRemoteReference(record),
        record.targetTenantId,
      );
      if (!targetTombstone.ok) {
        if (targetTombstone.refusal === 'not_published') {
          const tombstoned = tombstoneReference(
            record,
            this.#runtime.retention,
            now,
            'target',
          );
          plannedSaves.push(tombstoned);
          items.push({
            referenceId: record.referenceId,
            state: 'tombstoned',
            tombstone: structuredClone(tombstoned.tombstone!),
          });
          continue;
        }
        return refusedBy(reporter, targetTombstone.refusal, {
          subject: 'wikiId',
          ...(targetTombstone.field !== undefined ? { field: targetTombstone.field } : {}),
        });
      }
      items.push({ referenceId: record.referenceId, state: 'active' });
    }

    if (plannedSaves.length > 0 || plannedPurges.length > 0) {
      try {
        const tenantId = parsed.authority.tenantId;
        const wikiId = parsed.wikiId;
        this.#runtime.store.transaction((store) => {
          for (const record of plannedSaves) {
            store.saveReference(record);
          }
          for (const record of plannedPurges) {
            const bindings = store.listBindings(tenantId, wikiId);
            for (const binding of bindings) {
              if (binding.binding.referenceId === record.referenceId) {
                store.deleteBinding(tenantId, binding.binding.bindingId);
              }
            }
            store.deleteCopyProgress?.(tenantId, record.referenceId);
            store.deleteReference(tenantId, record.referenceId);
          }
        });
      } catch {
        return refusedBy(reporter, 'internal_error', { subject: 'wikiId' });
      }
      for (const record of plannedSaves) {
        reporter.audit('interlink.reference.tombstoned', {
          subject: record.referenceId,
          detail: {},
        });
      }
      for (const record of plannedPurges) {
        reporter.audit('interlink.reference.purged', {
          subject: record.referenceId,
          detail: {},
        });
      }
    }

    const result: RevalidateReferencesResult = {
      wikiId: parsed.wikiId,
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
    return { ok: true, value: result };
  }
}
