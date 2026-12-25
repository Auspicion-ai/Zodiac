import type { Watermark, FeedCursor } from '../ports/catalog-port.ts';
import type {
  StagedGeneration,
  StagedItemInput,
  StagedItems,
  TenantTransaction,
} from '../storage/tenant-db.ts';
import type { ValidatedItem } from './item-validator.ts';

export function toStagedItemInputs(input: {
  readonly items: readonly ValidatedItem[];
  readonly watermark: Watermark;
  readonly createdAt: string;
  readonly updatedAt: string;
}): readonly StagedItemInput[] {
  return input.items.map((item) => ({
    kind: item.kind,
    itemId: item.itemId,
    revision: item.revision,
    payload: item.payload,
    ...(item.embedding !== undefined ? { embedding: item.embedding } : {}),
    watermark: input.watermark,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  }));
}

export function createStagedGeneration(input: {
  readonly wikiId: string;
  readonly stageId: string;
  readonly generation: number;
  readonly watermark: Watermark;
  readonly source: 'snapshot' | 'rebuild' | 'change_sync';
  readonly createdAt: string;
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
}): StagedGeneration {
  return {
    wikiId: input.wikiId,
    stageId: input.stageId,
    generation: input.generation,
    watermark: input.watermark,
    format: 'provident-graph/1',
    formatVersion: 1,
    source: input.source,
    createdAt: input.createdAt,
    indexedDocuments: input.indexedDocuments,
    indexedFacts: input.indexedFacts,
    ignoredUnknown: input.ignoredUnknown,
  };
}

export async function stageAndSwap(
  tx: TenantTransaction,
  input: StagedGeneration,
  items: StagedItems,
): Promise<void> {
  await tx.query(async (q) => {
    await q.stageGeneration(input);
    await q.upsertItems(items);
    await q.swapGeneration(input.wikiId, input.generation);
  });
}

export async function stageGenerationAndItems(
  tx: TenantTransaction,
  input: StagedGeneration,
  items: StagedItems,
): Promise<void> {
  await tx.query(async (q) => {
    await q.stageGeneration(input);
    await q.upsertItems(items);
  });
}

export async function swapActiveGeneration(
  tx: TenantTransaction,
  wikiId: string,
  generation: number,
): Promise<void> {
  await tx.query(async (q) => {
    await q.swapGeneration(wikiId, generation);
  });
}

export async function recordFeedCursorOnly(
  tx: TenantTransaction,
  wikiId: string,
  cursor: FeedCursor | null,
): Promise<void> {
  await tx.query(async (q) => {
    await q.recordFeedCursor(wikiId, cursor);
  });
}
