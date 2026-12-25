import type {
  CatalogQuarantineState,
  Watermark,
} from '../ports/catalog-port.ts';
import type { StoredClosure, StoredQuarantine } from '../storage/tenant-db.ts';

export function toCatalogQuarantineState(
  wikiId: string,
  stored: StoredQuarantine | null | undefined,
  directiveQuarantine?: StoredQuarantine | null,
): CatalogQuarantineState {
  const effective =
    stored && stored.state === 'quarantined'
      ? stored
      : directiveQuarantine && directiveQuarantine.state === 'quarantined'
        ? directiveQuarantine
        : stored ?? directiveQuarantine ?? { state: 'active' };
  if (effective.state !== 'quarantined') {
    return { wikiId, state: 'active' };
  }
  return {
    wikiId,
    state: 'quarantined',
    ...(effective.since !== undefined ? { since: effective.since } : {}),
    ...(effective.sourceWatermark !== undefined
      ? { sourceWatermark: effective.sourceWatermark }
      : {}),
  };
}

export function isEffectivelyQuarantined(
  stored: StoredQuarantine | null | undefined,
  directiveQuarantine: StoredQuarantine | null | undefined,
): boolean {
  return (
    (stored?.state === 'quarantined') || (directiveQuarantine?.state === 'quarantined')
  );
}

export function buildQuarantinedStoredState(input: {
  readonly now: string;
  readonly directiveId?: string;
  readonly restoreId?: string;
  readonly sourceWatermark?: Watermark;
  readonly restoreRef?: string;
  readonly existing?: StoredQuarantine;
}): StoredQuarantine {
  if (input.existing?.state === 'quarantined') {
    return input.existing;
  }
  return {
    state: 'quarantined',
    ...(input.directiveId !== undefined ? { directiveId: input.directiveId } : {}),
    ...(input.restoreId !== undefined ? { restoreId: input.restoreId } : {}),
    since: input.now,
    ...(input.sourceWatermark !== undefined ? { sourceWatermark: input.sourceWatermark } : {}),
    ...(input.restoreRef !== undefined ? { restoreRef: input.restoreRef } : {}),
  };
}

export function buildQuarantineClosure(input: {
  readonly now: string;
  readonly reference?: string;
}): StoredClosure {
  return {
    closed: true,
    reason: 'quarantined',
    ...(input.reference !== undefined ? { reference: input.reference } : {}),
    updatedAt: input.now,
  };
}

export function buildOpenClosure(now: string): StoredClosure {
  return { closed: false, updatedAt: now };
}

export function buildReleasedQuarantine(existing: StoredQuarantine, now: string): StoredQuarantine {
  return {
    ...existing,
    state: 'active',
    releasedAt: now,
  };
}
