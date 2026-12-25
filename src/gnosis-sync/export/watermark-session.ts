import { getLimitNumber } from '../../shared/canonical.ts';
import type {
  ExportCursor,
  OntologySummary,
  SyncPosture,
  Watermark,
} from '../ports/gnosis-export-port.ts';
import { raiseRefusal } from '../errors/refusal-mapping.ts';
import { EphemeralStaging, type StagedPage } from '../storage/staging.ts';
import type { ValidatedExportPage } from './export-validator.ts';

export type ExportSessionPhase =
  | 'init'
  | 'authorizing'
  | 'first_page'
  | 'staging'
  | 'restarting'
  | 'complete'
  | 'refused'
  | 'deferred';

export interface ExportSessionState {
  readonly sessionId: string;
  readonly tenantId: string;
  readonly wikiId: string;
  // Internal per-call nonce: staging isolation even if IdSource collides.
  readonly stagingNonce: string;
  readonly limit: number;
  readonly posture: SyncPosture;
  phase: ExportSessionPhase;
  expectedWatermark: Watermark | null;
  nextOrdinal: number;
  upstreamCursor: ExportCursor | null;
  visitedCursors: Set<string>;
  restartCount: number;
  stagedItemCount: number;
  stagedBytes: number;
  pagesAccepted: number;
  ignoredUnknownCount: number;
  ontology?: OntologySummary;
}

export interface BeginExportSessionInput {
  readonly sessionId: string;
  readonly tenantId: string;
  readonly wikiId: string;
  readonly limit: number;
  readonly posture: SyncPosture;
}

export type AcceptExportPageResult =
  | { readonly kind: 'accepted'; readonly state: ExportSessionState; readonly complete: boolean }
  | {
      readonly kind: 'restarted';
      readonly state: ExportSessionState;
      readonly previousWatermark: Watermark;
      readonly newWatermark: Watermark;
      readonly restartCount: number;
      readonly ordinal: number;
    };

export class WatermarkSession {
  readonly #restartBudget: number;
  readonly #staging: EphemeralStaging;
  #nonceCounter = 0;

  constructor(restartBudget: number, staging: EphemeralStaging = new EphemeralStaging()) {
    if (!Number.isInteger(restartBudget) || restartBudget < 0) {
      throw new Error('maxWatermarkRestarts must be a non-negative integer');
    }
    this.#restartBudget = restartBudget;
    this.#staging = staging;
  }

  get staging(): EphemeralStaging {
    return this.#staging;
  }

  begin(input: BeginExportSessionInput): ExportSessionState {
    this.#nonceCounter += 1;
    const stagingNonce = `n${this.#nonceCounter}`;
    this.#staging.begin(input.tenantId, input.sessionId, stagingNonce);
    return {
      sessionId: input.sessionId,
      tenantId: input.tenantId,
      wikiId: input.wikiId,
      stagingNonce,
      limit: input.limit,
      posture: input.posture,
      phase: 'first_page',
      expectedWatermark: null,
      nextOrdinal: 0,
      upstreamCursor: null,
      visitedCursors: new Set<string>(),
      restartCount: 0,
      stagedItemCount: 0,
      stagedBytes: 0,
      pagesAccepted: 0,
      ignoredUnknownCount: 0,
    };
  }

  acceptPage(state: ExportSessionState, page: ValidatedExportPage): AcceptExportPageResult {
    if (state.phase !== 'first_page' && state.phase !== 'staging') {
      raiseRefusal('validation_error', {
        subject: 'gnosis.export.session',
        field: 'state',
      });
    }

    const requestedOrdinal = state.nextOrdinal;

    if (state.expectedWatermark !== null && page.watermark !== state.expectedWatermark) {
      if (state.restartCount >= this.#restartBudget) {
        const detail = {
          stage: 'restart',
          cause: 'restart_budget',
          restartCount: state.restartCount,
          previousWatermark: state.expectedWatermark,
          newWatermark: page.watermark,
        };
        this.#discardFailedAttempt(state);
        raiseRefusal('upstream_unavailable', {
          subject: 'gnosis.export',
          detail,
        });
      }
      const previousWatermark = state.expectedWatermark;
      const newWatermark = page.watermark;
      this.#discardAttempt(state);
      state.restartCount += 1;
      return {
        kind: 'restarted',
        state,
        previousWatermark,
        newWatermark,
        restartCount: state.restartCount,
        ordinal: requestedOrdinal,
      };
    }

    if (state.expectedWatermark === null) {
      state.expectedWatermark = page.watermark;
    }

    const pagesMax = getLimitNumber('gnosis_export_pages_max');
    const stagedBytesMax = getLimitNumber('gnosis_export_staged_bytes_max');
    const nextPageCount = state.pagesAccepted + 1;
    const nextStagedBytes = state.stagedBytes + page.serializedBytes;

    if (nextPageCount > pagesMax) {
      this.#discardFailedAttempt(state);
      raiseRefusal('payload_too_large', {
        field: 'pages',
        subject: 'gnosis.export.page',
        detail: { stage: 'staging', pageCount: nextPageCount },
      });
    }
    if (nextStagedBytes > stagedBytesMax) {
      this.#discardFailedAttempt(state);
      raiseRefusal('payload_too_large', {
        field: 'bytes',
        subject: 'gnosis.export.page',
        detail: { stage: 'staging', bytes: nextStagedBytes },
      });
    }

    const stagedPage: StagedPage = {
      watermark: page.watermark,
      wikiName: page.wikiName,
      items: page.items,
      counts: page.counts,
      complete: page.complete,
      cursor: page.cursor,
      ...(page.ontology !== undefined ? { ontology: page.ontology } : {}),
      serializedBytes: page.serializedBytes,
    };
    this.#staging.appendPage(state.tenantId, state.sessionId, state.stagingNonce, stagedPage);

    state.pagesAccepted = nextPageCount;
    state.stagedBytes = nextStagedBytes;
    state.stagedItemCount += page.items.length;
    state.ignoredUnknownCount += page.ignoredUnknown;
    if (page.ontology !== undefined) state.ontology = page.ontology;

    if (page.complete) {
      state.phase = 'complete';
      state.upstreamCursor = null;
      return { kind: 'accepted', state, complete: true };
    }

    const nextCursor = page.cursor;
    if (nextCursor === null) {
      raiseRefusal('cursor_invalid', {
        field: 'cursor',
        subject: 'gnosis.export.page',
      });
    }
    state.visitedCursors.add(nextCursor);
    state.upstreamCursor = nextCursor;
    state.nextOrdinal = requestedOrdinal + 1;
    state.phase = 'staging';
    return { kind: 'accepted', state, complete: false };
  }

  discard(state: ExportSessionState): void {
    this.#staging.discardAll(state.tenantId, state.sessionId, state.stagingNonce);
  }

  #discardAttempt(state: ExportSessionState): void {
    this.#staging.discardAll(state.tenantId, state.sessionId, state.stagingNonce);
    this.#staging.begin(state.tenantId, state.sessionId, state.stagingNonce);
    this.#clearAttemptState(state);
    state.phase = 'first_page';
  }

  #discardFailedAttempt(state: ExportSessionState): void {
    this.#staging.discardAll(state.tenantId, state.sessionId, state.stagingNonce);
    this.#clearAttemptState(state);
    state.phase = 'refused';
  }

  #clearAttemptState(state: ExportSessionState): void {
    state.expectedWatermark = null;
    state.nextOrdinal = 0;
    state.upstreamCursor = null;
    state.visitedCursors.clear();
    state.stagedItemCount = 0;
    state.stagedBytes = 0;
    state.pagesAccepted = 0;
    state.ignoredUnknownCount = 0;
    delete state.ontology;
  }
}
