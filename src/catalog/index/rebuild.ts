import { isPlainObject, isSafeLogicalId } from '../../shared/validation.ts';
import type {
  OperationContext,
  Outcome,
  ResolvedAuthority,
  Watermark,
} from '../ports/catalog-port.ts';
import type {
  ExportSnapshot,
  GnosisExportPort,
} from '../ports/catalog-port.ts';
import { normalizeDependencyRefusal, okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';
import {
  validateItemInputList,
  validateWatermarkValue,
  type ValidatedItem,
} from './item-validator.ts';

export interface ValidatedSnapshot {
  readonly snapshot: ExportSnapshot;
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly items: readonly ValidatedItem[];
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
  readonly capturedAt: string;
}

export function validateExportSnapshot(
  raw: unknown,
  expectedWikiId: string,
): Outcome<ValidatedSnapshot> {
  if (!isPlainObject(raw)) return refuseOutcome('validation_error', { field: 'snapshot' });
  try {
    const provenance = raw.provenance;
    if (!isPlainObject(provenance)) {
      return refuseOutcome('validation_error', { field: 'provenance' });
    }
    if (!isSafeLogicalId(provenance.wikiId)) {
      return refuseOutcome('validation_error', { field: 'provenance.wikiId' });
    }
    if (provenance.wikiId !== expectedWikiId) {
      return refuseOutcome('validation_error', { field: 'provenance.wikiId' });
    }
    const watermark = validateWatermarkValue(provenance.watermark);
    if (!watermark.ok) return watermark;
    if (provenance.format !== 'provident-graph/1') {
      return refuseOutcome('validation_error', { field: 'provenance.format' });
    }
    if (provenance.formatVersion !== 1) {
      return refuseOutcome('validation_error', { field: 'provenance.formatVersion' });
    }
    let capturedAt = '';
    if (typeof provenance.capturedAt === 'string' && Number.isFinite(Date.parse(provenance.capturedAt))) {
      capturedAt = provenance.capturedAt;
    }
    if (!Array.isArray(raw.items)) {
      return refuseOutcome('validation_error', { field: 'items' });
    }
    const itemList = validateItemInputList(raw.items);
    if (!itemList.ok) return itemList;
    let ignoredUnknown = itemList.value.ignoredUnknown;
    if (isPlainObject(provenance.counts)) {
      const ignored = provenance.counts.ignoredUnknown;
      if (typeof ignored === 'number' && Number.isInteger(ignored) && ignored >= 0) {
        ignoredUnknown = ignored;
      }
    }
    const snapshot = raw as unknown as ExportSnapshot;
    return okOutcome({
      snapshot,
      watermark: watermark.value,
      format: 'provident-graph/1',
      formatVersion: 1,
      items: itemList.value.items,
      indexedDocuments: itemList.value.indexedDocuments,
      indexedFacts: itemList.value.indexedFacts,
      ignoredUnknown,
      capturedAt,
    });
  } catch {
    return refuseOutcome('validation_error', { field: 'snapshot' });
  }
}

export async function pullDirectSnapshot(input: {
  readonly gnosisExport: GnosisExportPort;
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}): Promise<Outcome<ValidatedSnapshot>> {
  const result = await input.gnosisExport.pullExportSnapshot({
    ctx: input.ctx,
    authority: input.authority,
    wikiId: input.wikiId,
    posture: 'direct',
  });
  if (!result.ok) {
    return refuseOutcome(normalizeDependencyRefusal(result.refusal), {
      ...(result.field !== undefined ? { field: result.field } : {}),
      ...(result.subject !== undefined ? { subject: result.subject } : {}),
    });
  }
  if (result.value.status !== 'ready') {
    return refuseOutcome('upstream_unavailable');
  }
  return validateExportSnapshot(result.value.snapshot, input.wikiId);
}
