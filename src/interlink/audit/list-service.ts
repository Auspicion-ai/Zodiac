import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { OperationReporter } from '../logging/redacted-events.ts';
import type {
  ListCapabilityLinkGrantsResult,
  ListReferencesResult,
  Outcome,
  ReferenceRecord,
  ReferenceSummary,
} from '../ports/interlink-port.ts';
import type {
  ParsedListCapabilityLinkGrants,
  ParsedListReferences,
} from '../errors/operation-inputs.ts';
import { nowIso, refusedBy } from '../errors/operation-support.ts';
import { authorizeSourceAction } from '../authority/access-gate.ts';
import { checkSourceEncryptionGate } from '../publication/publication-gate.ts';
import { tombstoneReference } from '../deletion/tombstone-gate.ts';
import { checkReferenceAccess } from '../references/reference-checks.ts';

export class ListService {
  readonly #runtime: InterlinkRuntime;

  constructor(runtime: InterlinkRuntime) {
    this.#runtime = runtime;
  }

  #summary(record: ReferenceRecord): ReferenceSummary {
    return {
      referenceId: record.referenceId,
      sourceWikiId: record.sourceWikiId,
      targetWikiId: record.targetWikiId,
      kind: record.kind,
      direction: record.direction,
      state: record.state,
      leakDisclosure: structuredClone(record.leakDisclosure),
      ...(record.tombstone !== undefined ? { tombstone: structuredClone(record.tombstone) } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  async listReferences(
    parsed: ParsedListReferences,
    reporter: OperationReporter,
  ): Promise<Outcome<ListReferencesResult>> {
    if (parsed.authority.wikiId !== parsed.wikiId) {
      return refusedBy(reporter, 'wiki_not_found', { subject: 'wikiId' });
    }
    const auth = await authorizeSourceAction(
      this.#runtime,
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      'wiki.read',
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
    const filterKey = JSON.stringify([parsed.kind ?? null, parsed.state ?? null]);
    let after: string | undefined;
    if (parsed.cursor !== undefined) {
      const decoded = this.#runtime.cursorCodec.decode(parsed.cursor, {
        op: 'listReferences',
        tenantId: parsed.authority.tenantId,
        wikiId: parsed.wikiId,
        filter: filterKey,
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
    const filtered = records.filter((record) => {
      if (after !== undefined && record.referenceId <= after) return false;
      if (parsed.kind !== undefined && record.kind !== parsed.kind) return false;
      if (parsed.state !== undefined && record.state !== parsed.state) return false;
      return true;
    });
    const page = filtered.slice(0, parsed.limit);
    const hasMore = filtered.length > parsed.limit;
    const lastId = page.at(-1)?.referenceId;
    const nextCursor =
      hasMore && lastId !== undefined
        ? this.#runtime.cursorCodec.encode({
            v: 1,
            op: 'listReferences',
            tenantId: parsed.authority.tenantId,
            wikiId: parsed.wikiId,
            filter: filterKey,
            after: lastId,
          })
        : undefined;

    const now = nowIso(this.#runtime);
    const plannedSaves: ReferenceRecord[] = [];
    const summaries: ReferenceSummary[] = [];
    for (const record of page) {
      let current = record;
      if (record.state === 'active') {
        const access = await checkReferenceAccess({
          runtime: this.#runtime,
          operation: reporter.operation,
          ctx: parsed.ctx,
          authority: parsed.authority,
          record,
        });
        if ('ok' in access) {
          // open
        } else if (access.kind === 'closed') {
          current = tombstoneReference(record, this.#runtime.retention, now, access.end);
          plannedSaves.push(current);
        } else {
          return refusedBy(reporter, access.refusal, {
            subject: 'wikiId',
            ...(access.field !== undefined ? { field: access.field } : {}),
          });
        }
      }
      if (parsed.state !== undefined && current.state !== parsed.state) continue;
      if (parsed.kind !== undefined && current.kind !== parsed.kind) continue;
      summaries.push(this.#summary(current));
    }

    if (plannedSaves.length > 0) {
      try {
        this.#runtime.store.transaction((store) => {
          for (const record of plannedSaves) store.saveReference(record);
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
    }

    const result: ListReferencesResult = {
      wikiId: parsed.wikiId,
      items: summaries,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
    return { ok: true, value: result };
  }

  async listCapabilityLinkGrants(
    parsed: ParsedListCapabilityLinkGrants,
    reporter: OperationReporter,
  ): Promise<Outcome<ListCapabilityLinkGrantsResult>> {
    if (parsed.authority.wikiId !== parsed.wikiId) {
      return refusedBy(reporter, 'wiki_not_found', { subject: 'wikiId' });
    }
    const auth = await authorizeSourceAction(
      this.#runtime,
      reporter.operation,
      parsed.ctx,
      parsed.authority,
      'wiki.read',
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
    const filterKey = parsed.referenceId ?? '';
    let after: string | undefined;
    if (parsed.cursor !== undefined) {
      const decoded = this.#runtime.cursorCodec.decode(parsed.cursor, {
        op: 'listCapabilityLinkGrants',
        tenantId: parsed.authority.tenantId,
        wikiId: parsed.wikiId,
        filter: filterKey,
      });
      if (decoded === undefined) {
        return refusedBy(reporter, 'cursor_invalid', { field: 'cursor' });
      }
      after = decoded.after;
    }
    let bindings: readonly import('../storage/tenant-store.ts').StoredBindingRecord[];
    try {
      bindings = this.#runtime.store.listBindings(
        parsed.authority.tenantId,
        parsed.wikiId,
      );
    } catch {
      return refusedBy(reporter, 'internal_error', { subject: 'wikiId' });
    }
    const ordered = bindings.filter((entry) => {
      if (parsed.referenceId !== undefined && entry.binding.referenceId !== parsed.referenceId) {
        return false;
      }
      if (after !== undefined && entry.binding.bindingId <= after) return false;
      return true;
    });
    const pageCandidates = ordered.slice(0, parsed.limit);
    const hasMoreCandidates = ordered.length > parsed.limit;

    const now = nowIso(this.#runtime);
    const plannedSaves: ReferenceRecord[] = [];
    const openReferenceIds = new Set<string>();
    const checkedReferences = new Set<string>();
    for (const entry of pageCandidates) {
      const referenceId = entry.binding.referenceId;
      if (checkedReferences.has(referenceId)) continue;
      checkedReferences.add(referenceId);
      let reference: ReferenceRecord | undefined;
      try {
        reference = this.#runtime.store.getReference(parsed.authority.tenantId, referenceId);
      } catch {
        return refusedBy(reporter, 'internal_error', { subject: 'wikiId' });
      }
      if (!reference) continue;
      if (reference.state !== 'active') continue;
      const access = await checkReferenceAccess({
        runtime: this.#runtime,
        operation: reporter.operation,
        ctx: parsed.ctx,
        authority: parsed.authority,
        record: reference,
      });
      if ('ok' in access) {
        openReferenceIds.add(referenceId);
      } else if (access.kind === 'closed') {
        const tombstoned = tombstoneReference(
          reference,
          this.#runtime.retention,
          now,
          access.end,
        );
        plannedSaves.push(tombstoned);
      } else {
        return refusedBy(reporter, access.refusal, {
          subject: 'wikiId',
          ...(access.field !== undefined ? { field: access.field } : {}),
        });
      }
    }

    if (plannedSaves.length > 0) {
      try {
        this.#runtime.store.transaction((store) => {
          for (const record of plannedSaves) store.saveReference(record);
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
    }

    const visible = pageCandidates.filter((entry) =>
      openReferenceIds.has(entry.binding.referenceId),
    );
    const lastCandidateId = pageCandidates.at(-1)?.binding.bindingId;
    const nextCursor =
      hasMoreCandidates && lastCandidateId !== undefined
        ? this.#runtime.cursorCodec.encode({
            v: 1,
            op: 'listCapabilityLinkGrants',
            tenantId: parsed.authority.tenantId,
            wikiId: parsed.wikiId,
            filter: filterKey,
            after: lastCandidateId,
          })
        : undefined;
    const result: ListCapabilityLinkGrantsResult = {
      wikiId: parsed.wikiId,
      items: visible.map((entry) => structuredClone(entry.binding)),
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
    return { ok: true, value: result };
  }
}
