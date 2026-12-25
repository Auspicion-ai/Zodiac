import type { OperationContext } from '../../identity-tenancy/ports/identity-port.ts';
import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { InterlinkRefusalName } from '../ports/interlink-port.ts';
import { callDependency } from '../errors/operation-support.ts';
import { sanitizeDependencyRefusal } from '../errors/refusal-mapping.ts';

export type DurableTombstoneResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly refusal: InterlinkRefusalName;
      readonly field?: string;
    };

function closedRefusal(
  refusal: InterlinkRefusalName,
  field?: string,
): DurableTombstoneResult {
  return { ok: false, refusal, ...(field !== undefined ? { field } : {}) };
}

export async function checkDurableEnd(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  wikiId: string,
): Promise<DurableTombstoneResult> {
  const availability = await callDependency(runtime, operation, () =>
    runtime.publication.checkPublicAvailability({ ctx, wikiId }),
  );
  if (!availability.ok) {
    const refusal = sanitizeDependencyRefusal(availability.refusal);
    if (refusal === 'not_published' || refusal === 'wiki_not_found') {
      return closedRefusal('not_published');
    }
    return closedRefusal(
      refusal,
      typeof availability.field === 'string' ? availability.field : undefined,
    );
  }
  const available = availability.value;
  if (!available || typeof available !== 'object' || available.publiclyAvailable !== true) {
    return closedRefusal('not_published');
  }
  const tombstone = await callDependency(runtime, operation, () =>
    runtime.publication.getPublicationTombstone({ ctx, wikiId }),
  );
  if (!tombstone.ok) {
    const refusal = sanitizeDependencyRefusal(tombstone.refusal);
    if (refusal === 'not_published' || refusal === 'wiki_not_found') {
      return closedRefusal('not_published');
    }
    return closedRefusal(
      refusal,
      typeof tombstone.field === 'string' ? tombstone.field : undefined,
    );
  }
  const record = tombstone.value;
  if (!record || typeof record !== 'object' || typeof record.tombstoned !== 'boolean') {
    return closedRefusal('internal_error');
  }
  if (record.tombstoned) return closedRefusal('not_published');
  return { ok: true };
}

export async function checkRemoteDurableEnd(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  targetWikiId: string,
  targetTenantId: string,
): Promise<DurableTombstoneResult> {
  const outcome = await callDependency(runtime, operation, () =>
    runtime.transport.getRemoteAvailability({
      ctx,
      targetTenantId,
      targetWikiId,
    }),
  );
  if (!outcome.ok) {
    const refusal = sanitizeDependencyRefusal(outcome.refusal);
    if (refusal === 'not_published' || refusal === 'wiki_not_found') {
      return closedRefusal('not_published');
    }
    return closedRefusal(
      refusal,
      typeof outcome.field === 'string' ? outcome.field : undefined,
    );
  }
  try {
    const decision = outcome.value;
    if (!decision || typeof decision !== 'object') return closedRefusal('internal_error');
    if (
      decision.targetWikiId !== targetWikiId ||
      decision.targetTenantId !== targetTenantId
    ) {
      return closedRefusal('forbidden');
    }
    if (typeof decision.publiclyAvailable !== 'boolean') return closedRefusal('internal_error');
    if (!decision.publiclyAvailable) return closedRefusal('not_published');
    if (typeof decision.tombstoned !== 'boolean') return closedRefusal('internal_error');
    if (decision.tombstoned) return closedRefusal('not_published');
    if (
      typeof decision.publicationRevision !== 'number' ||
      !Number.isFinite(decision.publicationRevision)
    ) {
      return closedRefusal('internal_error');
    }
    return { ok: true };
  } catch {
    return closedRefusal('internal_error');
  }
}

export async function checkDurableEndForTarget(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  wikiId: string,
  remote: boolean,
  targetTenantId?: string,
): Promise<DurableTombstoneResult> {
  if (remote) {
    if (targetTenantId === undefined) return closedRefusal('internal_error');
    return checkRemoteDurableEnd(runtime, operation, ctx, wikiId, targetTenantId);
  }
  return checkDurableEnd(runtime, operation, ctx, wikiId);
}
