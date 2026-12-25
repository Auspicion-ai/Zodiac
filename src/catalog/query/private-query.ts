import type {
  CatalogItemView,
  CatalogQuerySpec,
  CatalogTier,
} from '../ports/catalog-port.ts';
import type {
  PrivateQueryPlan,
  PrivateQueryRows,
  StoredPrivateItem,
  TenantTransaction,
} from '../storage/tenant-db.ts';

export function buildPrivateQueryPlan(input: {
  readonly query: CatalogQuerySpec;
  readonly limit: number;
  readonly offset: number;
}): PrivateQueryPlan {
  return {
    ...(input.query.text !== undefined ? { text: input.query.text } : {}),
    ...(input.query.embedding !== undefined ? { embedding: input.query.embedding } : {}),
    ...(input.query.kinds !== undefined ? { kinds: input.query.kinds } : {}),
    ...(input.query.itemId !== undefined ? { itemId: input.query.itemId } : {}),
    offset: input.offset,
    limit: input.limit,
    includeEmbeddings: false,
  };
}

export async function runPrivateQuery(input: {
  readonly tx: TenantTransaction;
  readonly plan: PrivateQueryPlan;
}): Promise<PrivateQueryRows> {
  return input.tx.query(async (q) => q.selectPrivateItems(input.plan));
}

export function toPrivateItemView(row: StoredPrivateItem): CatalogItemView {
  // Private-tier query results never expose embeddings.
  return {
    kind: row.kind,
    itemId: row.itemId,
    revision: row.revision,
    watermark: row.watermark,
    payload: row.payload,
  };
}

export function privateTier(): CatalogTier {
  return 'private';
}
