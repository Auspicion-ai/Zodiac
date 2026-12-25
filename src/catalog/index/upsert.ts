import type {
  CatalogIndexMode,
  Watermark,
} from '../ports/catalog-port.ts';
import type {
  StagedGeneration,
  StagedItems,
  TenantTransaction,
} from '../storage/tenant-db.ts';
import type { ValidatedIndexInput } from './item-validator.ts';
import {
  createStagedGeneration,
  stageGenerationAndItems,
  stageAndSwap,
  toStagedItemInputs,
} from './generation-store.ts';

export interface IndexPlan {
  readonly mode: CatalogIndexMode;
  readonly generation: number;
  readonly stagedGeneration?: StagedGeneration;
  readonly stagedItems: StagedItems;
}

export function buildIndexPlan(input: {
  readonly validated: ValidatedIndexInput;
  readonly previousGeneration: number;
  readonly now: string;
  readonly stageId: string;
}): IndexPlan {
  const wikiId = input.validated.wikiId;
  const items = toStagedItemInputs({
    items: input.validated.items,
    watermark: input.validated.watermark,
    createdAt: input.now,
    updatedAt: input.now,
  });
  if (input.validated.mode === 'delta') {
    const generation = input.previousGeneration;
    return {
      mode: 'delta',
      generation,
      stagedItems: {
        generation,
        items,
        mode: 'upsert',
        indexedDocuments: input.validated.indexedDocuments,
        indexedFacts: input.validated.indexedFacts,
        ignoredUnknown: input.validated.ignoredUnknown,
      },
    };
  }
  const generation = input.previousGeneration + 1;
  const stagedGeneration = createStagedGeneration({
    wikiId,
    stageId: input.stageId,
    generation,
    watermark: input.validated.watermark,
    source: 'snapshot',
    createdAt: input.now,
    indexedDocuments: input.validated.indexedDocuments,
    indexedFacts: input.validated.indexedFacts,
    ignoredUnknown: input.validated.ignoredUnknown,
  });
  return {
    mode: 'snapshot',
    generation,
    stagedGeneration,
    stagedItems: {
      generation,
      items,
      mode: 'replace',
      indexedDocuments: input.validated.indexedDocuments,
      indexedFacts: input.validated.indexedFacts,
      ignoredUnknown: input.validated.ignoredUnknown,
    },
  };
}

export async function applyIndexPlan(
  tx: TenantTransaction,
  wikiId: string,
  plan: IndexPlan,
): Promise<void> {
  if (plan.mode === 'delta') {
    await tx.query(async (q) => {
      await q.upsertItems(plan.stagedItems);
    });
    return;
  }
  if (!plan.stagedGeneration) throw new Error('missing-staged-generation');
  await stageAndSwap(tx, plan.stagedGeneration, plan.stagedItems);
}

export function emptyValidatedIndexCounts(watermark: Watermark): {
  readonly watermark: Watermark;
} {
  return { watermark };
}

export type { StagedGeneration, StagedItems };
