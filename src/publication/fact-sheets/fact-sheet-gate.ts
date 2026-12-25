import type {
  CitationGateDecision,
  PublicationRecord,
  PublicFactSheet,
} from '../ports/publication-port.ts';

export function factSheetRefFor(record: PublicationRecord): string {
  return record.factSheet.factSheetRef ?? `fact-sheet-${record.wikiId}`;
}

export function citationDecision(record: PublicationRecord): CitationGateDecision {
  const state = record.factSheet.state === 'ready' ? 'ready' : 'pending';
  return {
    wikiId: record.wikiId,
    factSheetRef: factSheetRefFor(record),
    factSheetState: state,
    citable: state === 'ready',
    publicationRevision: record.revision,
  };
}

export function publicFactSheet(record: PublicationRecord): PublicFactSheet {
  const decision = citationDecision(record);
  return {
    wikiId: record.wikiId,
    factSheetRef: decision.factSheetRef,
    state: decision.factSheetState,
    citable: decision.citable,
    ...(record.factSheet.watermark !== undefined
      ? { watermark: record.factSheet.watermark }
      : {}),
    ...(record.factSheet.projectedAt !== undefined
      ? { projectedAt: record.factSheet.projectedAt }
      : {}),
    publicationRevision: record.revision,
  };
}
