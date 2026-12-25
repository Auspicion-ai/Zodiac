import type {
  PublicProjectionState,
  Watermark,
} from '../ports/catalog-port.ts';
import type {
  PublicRow,
  StoredPrivateItem,
  TenantTransaction,
} from '../storage/tenant-db.ts';

export function buildPublicRowsFromPrivate(input: {
  readonly wikiId: string;
  readonly generation: number;
  readonly watermark: Watermark;
  readonly items: readonly StoredPrivateItem[];
  readonly projectedAt: string;
}): readonly PublicRow[] {
  const rows: PublicRow[] = [];
  for (const item of input.items) {
    if (item.kind !== 'document' && item.kind !== 'fact') continue;
    rows.push({
      wikiId: input.wikiId,
      generation: input.generation,
      watermark: input.watermark,
      kind: item.kind,
      itemId: item.itemId,
      revision: item.revision,
      payload: item.payload,
      ...(item.embedding !== undefined ? { embedding: item.embedding } : {}),
      projectedAt: input.projectedAt,
    });
  }
  return rows;
}

export async function projectPublicRows(input: {
  readonly tx: TenantTransaction;
  readonly wikiId: string;
  readonly watermark: Watermark;
  readonly projectedAt: string;
  readonly rows: readonly PublicRow[];
}): Promise<PublicProjectionState> {
  await input.tx.query(async (q) => {
    await q.replacePublicRows(input.wikiId, input.rows);
    await q.setProjection(input.wikiId, {
      projected: true,
      watermark: input.watermark,
      projectedAt: input.projectedAt,
    });
    await q.setPublicClosure(input.wikiId, {
      closed: false,
      updatedAt: input.projectedAt,
    });
  });
  return {
    wikiId: input.wikiId,
    projected: true,
    watermark: input.watermark,
    projectedAt: input.projectedAt,
  };
}
