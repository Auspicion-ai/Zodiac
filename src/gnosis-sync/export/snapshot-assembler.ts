import type {
  ExportProvenance,
  ExportSnapshot,
  ItemRevisionRef,
  NormalizedExportItem,
  Watermark,
} from '../ports/gnosis-export-port.ts';
import { raiseRefusal } from '../errors/refusal-mapping.ts';
import type { StagedPage } from '../storage/staging.ts';
import type { ExportSessionState } from './watermark-session.ts';
import { deepCloneFreeze } from '../wire/wire-shapes.ts';

export class SnapshotAssembler {
  assemble(
    state: ExportSessionState,
    pages: readonly StagedPage[],
    capturedAt: string,
  ): ExportSnapshot {
    if (state.phase !== 'complete' || state.expectedWatermark === null) {
      raiseRefusal('validation_error', {
        subject: 'gnosis.export.session',
        field: 'state',
      });
    }
    if (pages.length === 0) {
      raiseRefusal('validation_error', {
        subject: 'gnosis.export.session',
        field: 'state',
      });
    }

    const expectedWatermark = state.expectedWatermark;
    let watermark: Watermark | null = null;
    let wikiName = '';
    const items: NormalizedExportItem[] = [];
    const perItemRevisions: ItemRevisionRef[] = [];
    let documents = 0;
    let facts = 0;
    let ignoredUnknown = 0;

    for (const page of pages) {
      if (page.watermark !== expectedWatermark) {
        raiseRefusal('validation_error', {
          subject: 'gnosis.export.session',
          field: 'state',
        });
      }
      if (watermark === null) {
        watermark = page.watermark;
        wikiName = page.wikiName;
      } else if (watermark !== page.watermark) {
        raiseRefusal('validation_error', {
          subject: 'gnosis.export.session',
          field: 'state',
        });
      }
      for (const item of page.items) {
        items.push(item);
        perItemRevisions.push({
          kind: item.kind,
          itemId: item.itemId,
          revision: item.revision,
        });
        if (item.kind === 'document') documents += 1;
        else facts += 1;
      }
      ignoredUnknown += page.counts.ignoredUnknown;
    }

    const provenance: ExportProvenance = {
      wikiId: state.wikiId,
      wikiName,
      watermark: watermark ?? expectedWatermark,
      format: 'provident-graph/1',
      formatVersion: 1,
      perItemRevisions,
      counts: { documents, facts, ignoredUnknown },
      capturedAt,
    };

    const snapshot: ExportSnapshot = {
      provenance,
      items,
      ...(state.ontology !== undefined ? { ontology: state.ontology } : {}),
    };
    return deepCloneFreeze(snapshot);
  }
}
