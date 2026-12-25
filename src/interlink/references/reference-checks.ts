import type { OperationContext, ResolvedAuthority } from '../../identity-tenancy/ports/identity-port.ts';
import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type {
  InterlinkRefusalName,
  LiveLinkEnd,
  Outcome,
  ReferenceRecord,
} from '../ports/interlink-port.ts';
import { refuse, sanitizeDependencyRefusal } from '../errors/refusal-mapping.ts';
import {
  checkAuthorityPublicationGate,
  checkTargetPublicationGate,
} from '../publication/publication-gate.ts';
import { checkDurableEnd, checkDurableEndForTarget } from '../publication/durable-tombstone.ts';
import { tombstoneReference } from '../deletion/tombstone-gate.ts';

export type ReferenceCheckFailure =
  | { readonly kind: 'closed'; readonly end: LiveLinkEnd }
  | {
      readonly kind: 'refusal';
      readonly refusal: InterlinkRefusalName;
      readonly field?: string;
      readonly source: 'source_gate' | 'target_gate' | 'source_tombstone' | 'target_tombstone';
      readonly end?: LiveLinkEnd;
    };

export type ReferenceCheckResult = { readonly ok: true } | ReferenceCheckFailure;

export function isRemoteTarget(
  targetTenantId: string | undefined,
  sourceTenantId: string,
): boolean {
  return targetTenantId !== undefined && targetTenantId !== sourceTenantId;
}

export function isRemoteReference(record: ReferenceRecord): boolean {
  return isRemoteTarget(record.targetTenantId, record.tenantId);
}

export async function checkReferenceAccess(input: {
  readonly runtime: InterlinkRuntime;
  readonly operation: string;
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly record: ReferenceRecord;
  readonly checkTargetGate?: boolean;
}): Promise<ReferenceCheckResult> {
  const { runtime, operation, ctx, authority, record } = input;
  const remoteTarget = isRemoteReference(record);
  const sourceGate = await checkAuthorityPublicationGate(
    runtime,
    operation,
    ctx,
    authority,
    record.sourceWikiId,
    'reference',
  );
  if (!sourceGate.ok) {
    const refusal = sanitizeDependencyRefusal(sourceGate.refusal);
    if (refusal === 'not_published' || refusal === 'wiki_not_found') {
      return { kind: 'closed', end: 'source' };
    }
    return {
      kind: 'refusal',
      refusal,
      ...(typeof sourceGate.field === 'string' ? { field: sourceGate.field } : {}),
      source: 'source_gate',
      end: 'source',
    };
  }
  if (input.checkTargetGate !== false) {
    const targetGate = await checkTargetPublicationGate(
      runtime,
      operation,
      ctx,
      record.targetWikiId,
      'reference',
      remoteTarget,
    );
    if (!targetGate.ok) {
      const refusal = sanitizeDependencyRefusal(targetGate.refusal);
      if (refusal === 'not_published' || refusal === 'wiki_not_found') {
        return { kind: 'closed', end: 'target' };
      }
      return {
        kind: 'refusal',
        refusal,
        ...(typeof targetGate.field === 'string' ? { field: targetGate.field } : {}),
        source: 'target_gate',
        end: 'target',
      };
    }
  }
  const sourceTombstone = await checkDurableEnd(runtime, operation, ctx, record.sourceWikiId);
  if (!sourceTombstone.ok) {
    if (sourceTombstone.refusal === 'not_published') {
      return { kind: 'closed', end: 'source' };
    }
    return {
      kind: 'refusal',
      refusal: sourceTombstone.refusal,
      ...(sourceTombstone.field !== undefined ? { field: sourceTombstone.field } : {}),
      source: 'source_tombstone',
      end: 'source',
    };
  }
  const targetTombstone = await checkDurableEndForTarget(
    runtime,
    operation,
    ctx,
    record.targetWikiId,
    remoteTarget,
    record.targetTenantId,
  );
  if (!targetTombstone.ok) {
    if (targetTombstone.refusal === 'not_published') {
      return { kind: 'closed', end: 'target' };
    }
    return {
      kind: 'refusal',
      refusal: targetTombstone.refusal,
      ...(targetTombstone.field !== undefined ? { field: targetTombstone.field } : {}),
      source: 'target_tombstone',
      end: 'target',
    };
  }
  return { ok: true };
}

export function loadReferenceForAuthority(
  runtime: InterlinkRuntime,
  tenantId: string,
  wikiId: string,
  referenceId: string,
): { readonly ok: true; readonly record: ReferenceRecord } | { readonly ok: false; readonly refusal: 'wiki_not_found' | 'internal_error' } {
  let record: ReferenceRecord | undefined;
  try {
    record = runtime.store.getReference(tenantId, referenceId);
  } catch {
    return { ok: false, refusal: 'internal_error' };
  }
  if (!record || record.tenantId !== tenantId || record.sourceWikiId !== wikiId) {
    return { ok: false, refusal: 'wiki_not_found' };
  }
  return { ok: true, record };
}

export function saveReferenceSafely(
  runtime: InterlinkRuntime,
  record: ReferenceRecord,
): Outcome<ReferenceRecord> {
  try {
    runtime.store.saveReference(record);
    return { ok: true, value: record };
  } catch {
    return refuse('internal_error');
  }
}

export function persistTombstone(
  runtime: InterlinkRuntime,
  record: ReferenceRecord,
  end: LiveLinkEnd,
  now: string,
): { readonly record: ReferenceRecord; readonly saved: boolean } {
  const tombstoned = tombstoneReference(record, runtime.retention, now, end);
  try {
    runtime.store.saveReference(tombstoned);
    return { record: tombstoned, saved: true };
  } catch {
    return { record: record, saved: false };
  }
}
