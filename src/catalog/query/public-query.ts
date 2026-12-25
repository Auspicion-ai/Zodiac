import type {
  CatalogItemView,
  CatalogQueryResult,
  CatalogQuerySpec,
  OperationContext,
  Outcome,
  PublicCatalogGateProbe,
} from '../ports/catalog-port.ts';
import type {
  PublicQueryPlan,
  PublicQueryRows,
  PublicRow,
  TenantTransaction,
} from '../storage/tenant-db.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';

export function buildPublicEmptyResult(wikiId: string): CatalogQueryResult {
  // Deep-equal public empty shape: watermark and nextCursor omitted.
  return { wikiId, tier: 'public', items: [], total: 0 };
}

export function buildPublicQueryPlan(input: {
  readonly query: CatalogQuerySpec;
  readonly limit: number;
  readonly offset: number;
  readonly includeVectors: boolean;
}): PublicQueryPlan {
  return {
    ...(input.query.text !== undefined ? { text: input.query.text } : {}),
    ...(input.query.embedding !== undefined ? { embedding: input.query.embedding } : {}),
    ...(input.query.kinds !== undefined ? { kinds: input.query.kinds } : {}),
    ...(input.query.itemId !== undefined ? { itemId: input.query.itemId } : {}),
    offset: input.offset,
    limit: input.limit,
    includeEmbeddings: input.includeVectors,
  };
}

function propagateGateRefusal<T>(outcome: Outcome<unknown>): Outcome<T> {
  if (outcome.ok) return refuseOutcome<T>('not_published');
  return refuseOutcome<T>(outcome.refusal, {
    ...(outcome.field !== undefined ? { field: outcome.field } : {}),
    ...(outcome.subject !== undefined ? { subject: outcome.subject } : {}),
  });
}

export async function checkPublicGate(input: {
  readonly gate: PublicCatalogGateProbe;
  readonly ctx: OperationContext;
  readonly wikiId: string;
  readonly includeVectors: boolean;
}): Promise<Outcome<{ readonly tombstoned: false }>> {
  const tombstone = await input.gate.getTombstone({ ctx: input.ctx, wikiId: input.wikiId });
  if (!tombstone.ok) return propagateGateRefusal(tombstone);
  if (tombstone.value.tombstoned) {
    return refuseOutcome('not_published', { subject: input.wikiId });
  }
  const availability = await input.gate.checkAvailability({
    ctx: input.ctx,
    wikiId: input.wikiId,
  });
  if (!availability.ok) return propagateGateRefusal(availability);
  const searchability = await input.gate.checkGate({
    ctx: input.ctx,
    wikiId: input.wikiId,
    path: 'searchability',
  });
  if (!searchability.ok) return propagateGateRefusal(searchability);
  if (input.includeVectors) {
    const vectorGate = await input.gate.checkGate({
      ctx: input.ctx,
      wikiId: input.wikiId,
      path: 'vector_egress',
    });
    if (!vectorGate.ok) return propagateGateRefusal(vectorGate);
  }
  return okOutcome({ tombstoned: false });
}

export async function readPublicQuery(input: {
  readonly tx: TenantTransaction;
  readonly wikiId: string;
  readonly plan: PublicQueryPlan;
}): Promise<Outcome<PublicQueryRows>> {
  return input.tx.query(async (q) => {
    const closureBefore = await q.checkPublicClosure(input.wikiId);
    if (!closureBefore || closureBefore.closed) {
      return refuseOutcome('not_published', { subject: input.wikiId });
    }
    const projectionBefore = await q.loadPublicProjection(input.wikiId);
    if (!projectionBefore || !projectionBefore.projected) {
      return refuseOutcome('not_published', { subject: input.wikiId });
    }
    const rows = await q.selectPublicItems(input.wikiId, input.plan);
    // Revalidate local public closure/projection/tombstone state under the same
    // read transaction snapshot after selection; any drift discards the page.
    const closureAfter = await q.checkPublicClosure(input.wikiId);
    if (!closureAfter || closureAfter.closed) {
      return refuseOutcome('not_published', { subject: input.wikiId });
    }
    const projectionAfter = await q.loadPublicProjection(input.wikiId);
    if (!projectionAfter || !projectionAfter.projected) {
      return refuseOutcome('not_published', { subject: input.wikiId });
    }
    if (
      rows.total > 0 &&
      projectionAfter.watermark !== undefined &&
      rows.watermark !== projectionAfter.watermark
    ) {
      return refuseOutcome('not_published', { subject: input.wikiId });
    }
    return okOutcome(rows);
  });
}

export function toPublicItemView(
  row: PublicRow,
  includeVectors: boolean,
): CatalogItemView {
  return {
    kind: row.kind,
    itemId: row.itemId,
    revision: row.revision,
    watermark: row.watermark,
    payload: row.payload,
    ...(includeVectors && row.embedding !== undefined ? { embedding: row.embedding } : {}),
  };
}
