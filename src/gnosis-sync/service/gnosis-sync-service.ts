import { getLimitNumber } from '../../shared/canonical.ts';
import type {
  ChangeBatchResult,
  ExportCursor,
  ExportPullInput,
  ExportPullResult,
  GnosisExportPort,
  GnosisSyncDeps,
  OperationContext,
  Outcome,
  PullChangeBatchInput,
  ReadWikiSettingsInput,
  ReplaceSettingInput,
  RetireSettingInput,
  RetiredSetting,
  SettingsRecord,
  SyncLogEntry,
  WikiSettingsView,
} from '../ports/gnosis-export-port.ts';
import {
  SyncRefusalSignal,
  isSyncRefusalSignal,
  refusalToOutcome,
  raiseRefusal,
} from '../errors/refusal-mapping.ts';
import { AuthorityGate } from '../authority/authority-gate.ts';
import { ExportPageValidator } from '../export/export-validator.ts';
import { WatermarkSession, type ExportSessionState } from '../export/watermark-session.ts';
import { SnapshotAssembler } from '../export/snapshot-assembler.ts';
import { ChangeFeedClient } from '../changes/change-feed-client.ts';
import { FeedCursorCodec, type DecodedFeedCursor } from '../changes/feed-cursor.ts';
import { SettingsValidator } from '../settings/settings-record.ts';
import { SettingsClient } from '../settings/settings-client.ts';
import { SyncLoggerAdapter, toLogIdsFromInput } from '../logging/redacted-events.ts';
import {
  validateExportPullInput,
  validatePullChangeBatchInput,
  validateReadWikiSettingsInput,
  validateReplaceSettingInput,
  validateRetireSettingInput,
  type ValidatedExportPullInput,
} from './input-validation.ts';

function defaultEventForOperation(operation: string): string {
  if (operation === 'pullExportSnapshot') return 'export.page.refused';
  if (operation === 'pullChangeBatch') return 'changes.refused';
  return 'settings.refused';
}

function defaultLevelFor(refusal: string): SyncLogEntry['level'] {
  if (refusal === 'internal_error') return 'error';
  if (refusal === 'upstream_unavailable') return 'error';
  return 'warn';
}

function withExportFailedMetadata(error: SyncRefusalSignal): SyncRefusalSignal {
  if (error.refusal !== 'upstream_unavailable') return error;
  if (error.event !== undefined) return error;
  return new SyncRefusalSignal(error.refusal, {
    ...(error.field !== undefined ? { field: error.field } : {}),
    subject: error.subject ?? 'gnosis.export',
    ...(error.detail !== undefined ? { detail: error.detail } : {}),
    event: 'export.snapshot.failed',
    level: 'error',
    ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
  });
}

export class GnosisSyncService implements GnosisExportPort {
  readonly #deps: GnosisSyncDeps;
  readonly #authority: AuthorityGate;
  readonly #validator = new ExportPageValidator();
  readonly #session: WatermarkSession;
  readonly #assembler = new SnapshotAssembler();
  readonly #codec: FeedCursorCodec;
  readonly #changeFeed: ChangeFeedClient;
  readonly #settingsValidator = new SettingsValidator();
  readonly #settingsClient: SettingsClient;
  readonly #logger: SyncLoggerAdapter;

  constructor(deps: GnosisSyncDeps) {
    if (!Number.isInteger(deps.maxWatermarkRestarts) || deps.maxWatermarkRestarts < 0) {
      throw new Error('maxWatermarkRestarts must be a non-negative integer');
    }
    this.#deps = deps;
    this.#authority = new AuthorityGate(deps.identity);
    this.#session = new WatermarkSession(deps.maxWatermarkRestarts);
    this.#codec = new FeedCursorCodec(deps.cursorSigningKey);
    this.#changeFeed = new ChangeFeedClient({
      wire: deps.wire,
      faults: deps.faults,
      codec: this.#codec,
    });
    this.#settingsClient = new SettingsClient({
      wire: deps.wire,
      validator: this.#settingsValidator,
    });
    this.#logger = new SyncLoggerAdapter(deps.logger);
  }

  // Internal diagnostics for staging cleanup tests; not part of GnosisExportPort.
  activeStagingSessionCount(): number {
    return this.#session.staging.activeSessionCount();
  }

  async pullExportSnapshot(input: ExportPullInput): Promise<Outcome<ExportPullResult>> {
    return this.#runOperation('pullExportSnapshot', input, async () => {
      const parsed = validateExportPullInput(input);
      await this.#authority.authorizeRead({
        ctx: parsed.ctx,
        authority: parsed.authority,
        wikiId: parsed.wikiId,
      });
      const state = this.#session.begin({
        sessionId: this.#deps.ids.nextId('exp'),
        tenantId: parsed.authority.tenantId,
        wikiId: parsed.wikiId,
        limit: parsed.limit,
        posture: parsed.posture,
      });
      try {
        return await this.#pullExportLoop(parsed, state);
      } finally {
        this.#session.discard(state);
      }
    });
  }

  async pullChangeBatch(input: PullChangeBatchInput): Promise<Outcome<ChangeBatchResult>> {
    return this.#runOperation('pullChangeBatch', input, async () => {
      const parsed = validatePullChangeBatchInput(input);
      let decodedSince: DecodedFeedCursor | null = null;
      if (parsed.sincePresent) {
        const decoded = this.#codec.decode(parsed.sinceRaw, {
          tenantId: parsed.authority.tenantId,
          wikiId: parsed.wikiId,
        });
        if (!decoded.ok) {
          raiseRefusal('cursor_invalid', {
            field: 'since',
            subject: 'changes',
            detail: { stage: 'cursor' },
          });
        }
        decodedSince = decoded.value;
      }
      await this.#authority.authorizeRead({
        ctx: parsed.ctx,
        authority: parsed.authority,
        wikiId: parsed.wikiId,
      });
      const batch = await this.#changeFeed.pull({
        ctx: parsed.ctx,
        tenantId: parsed.authority.tenantId,
        wikiId: parsed.wikiId,
        since: decodedSince,
      });
      this.#emit({
        level: 'info',
        subsystem: 'gnosis-sync',
        event: 'changes.batch.accepted',
        operation: 'pullChangeBatch',
        correlationId: parsed.ctx.correlationId,
        requestId: parsed.ctx.requestId,
        detail: {
          eventCount: batch.events.length,
          nextCursorPresent: true,
          hasMore: batch.hasMore,
        },
      });
      return batch;
    });
  }

  async readWikiSettings(input: ReadWikiSettingsInput): Promise<Outcome<WikiSettingsView>> {
    return this.#runOperation('readWikiSettings', input, async () => {
      const parsed = validateReadWikiSettingsInput(input);
      await this.#authority.authorizeRead({
        ctx: parsed.ctx,
        authority: parsed.authority,
        wikiId: parsed.wikiId,
      });
      const view = await this.#settingsClient.read({
        ctx: parsed.ctx,
        wikiId: parsed.wikiId,
      });
      let maxBytes = 0;
      for (const record of view.records) {
        const bytes = Buffer.byteLength(JSON.stringify(record.value), 'utf8');
        if (bytes > maxBytes) maxBytes = bytes;
      }
      this.#emit({
        level: 'info',
        subsystem: 'gnosis-sync',
        event: 'settings.validated',
        operation: 'readWikiSettings',
        correlationId: parsed.ctx.correlationId,
        requestId: parsed.ctx.requestId,
        detail: {
          liveKeyCount: view.liveKeyCount,
          bytes: maxBytes,
          bookmarkPresent: true,
        },
      });
      return view;
    });
  }

  async replaceSettingRecord(input: ReplaceSettingInput): Promise<Outcome<SettingsRecord>> {
    return this.#runOperation('replaceSettingRecord', input, async () => {
      const parsed = validateReplaceSettingInput(input, this.#settingsValidator);
      await this.#authority.authorizeWrite({
        ctx: parsed.ctx,
        authority: parsed.authority,
        wikiId: parsed.wikiId,
      });
      const record = await this.#settingsClient.replace({
        ctx: parsed.ctx,
        wikiId: parsed.wikiId,
        validated: parsed,
      });
      const responseBytes = Buffer.byteLength(JSON.stringify(record.value), 'utf8');
      this.#emit({
        level: 'info',
        subsystem: 'gnosis-sync',
        event: 'settings.validated',
        operation: 'replaceSettingRecord',
        correlationId: parsed.ctx.correlationId,
        requestId: parsed.ctx.requestId,
        detail: {
          recordCount: 1,
          bytes: responseBytes,
          bookmarkPresent: true,
        },
      });
      return record;
    });
  }

  async retireSettingKey(input: RetireSettingInput): Promise<Outcome<RetiredSetting>> {
    return this.#runOperation('retireSettingKey', input, async () => {
      const parsed = validateRetireSettingInput(input, this.#settingsValidator);
      await this.#authority.authorizeWrite({
        ctx: parsed.ctx,
        authority: parsed.authority,
        wikiId: parsed.wikiId,
      });
      const retired = await this.#settingsClient.retire({
        ctx: parsed.ctx,
        wikiId: parsed.wikiId,
        settingKey: parsed.settingKey,
        schemaId: parsed.schemaId,
      });
      this.#emit({
        level: 'info',
        subsystem: 'gnosis-sync',
        event: 'settings.validated',
        operation: 'retireSettingKey',
        correlationId: parsed.ctx.correlationId,
        requestId: parsed.ctx.requestId,
        detail: {
          bookmarkPresent: true,
        },
      });
      return retired;
    });
  }

  async #pullExportLoop(
    parsed: ValidatedExportPullInput,
    state: ExportSessionState,
  ): Promise<ExportPullResult> {
    const { ctx, wikiId, limit, posture } = parsed;
    try {
      for (;;) {
        const requestedOrdinal = state.nextOrdinal;
        const requestCursor = requestedOrdinal === 0 ? null : state.upstreamCursor;
        const pagesMax = getLimitNumber('gnosis_export_pages_max');
        if (state.pagesAccepted + 1 > pagesMax) {
          raiseRefusal('payload_too_large', {
            field: 'pages',
            subject: 'gnosis.export.page',
            detail: { stage: 'staging', pageCount: state.pagesAccepted + 1 },
          });
        }
        // Memory-safety raw response guard is independent of the normalized
        // remaining staged-byte budget (D-22: ignored unknown payloads and
        // formatting do not count toward normalized staged bytes).
        const stagedMax = getLimitNumber('gnosis_export_staged_bytes_max');
        const body = await this.#requestExportPage({
          ctx,
          wikiId,
          limit,
          cursor: requestCursor,
          hasCursor: requestCursor !== null,
          maxResponseBytes: stagedMax,
        });
        const validated = this.#validator.validateEnvelope(body, {
          wikiId,
          requestedLimit: limit,
          expectedWatermark: state.expectedWatermark,
          requestedOrdinal,
          previousCursor: requestCursor,
          visitedCursors: state.visitedCursors,
        });
        if (validated.kind === 'retry') {
          raiseRefusal('upstream_unavailable', {
            subject: 'gnosis.export',
            event: 'export.snapshot.failed',
            level: 'error',
            detail: { cause: 'retry_page' },
          });
        }
        const accepted = this.#session.acceptPage(state, validated);
        if (accepted.kind === 'restarted') {
          this.#emit({
            level: 'warn',
            subsystem: 'gnosis-sync',
            event: 'export.watermark.restart',
            operation: 'pullExportSnapshot',
            correlationId: ctx.correlationId,
            requestId: ctx.requestId,
            detail: {
              previousWatermark: accepted.previousWatermark,
              newWatermark: accepted.newWatermark,
              restartCount: accepted.restartCount,
              ordinal: accepted.ordinal,
            },
          });
          continue;
        }
        if (accepted.complete) {
          const pages = this.#session.staging.getPages(
            state.tenantId,
            state.sessionId,
            state.stagingNonce,
          );
          const snapshot = this.#assembler.assemble(state, pages, this.#deps.clock.nowIso());
          this.#emit({
            level: 'info',
            subsystem: 'gnosis-sync',
            event: 'export.snapshot.accepted',
            operation: 'pullExportSnapshot',
            correlationId: ctx.correlationId,
            requestId: ctx.requestId,
            detail: {
              wikiId: snapshot.provenance.wikiId,
              watermark: snapshot.provenance.watermark,
              pageCount: state.pagesAccepted,
              itemCount: snapshot.items.length,
              ignoredUnknownCount: snapshot.provenance.counts.ignoredUnknown,
              formatVersion: snapshot.provenance.formatVersion,
            },
          });
          return { status: 'ready', snapshot };
        }
      }
    } catch (error) {
      if (
        posture === 'additive' &&
        isSyncRefusalSignal(error) &&
        error.refusal === 'upstream_unavailable'
      ) {
        const cause =
          error.detail !== undefined && typeof error.detail['cause'] === 'string'
            ? error.detail['cause']
            : undefined;
        this.#emit({
          level: 'warn',
          subsystem: 'gnosis-sync',
          event: 'export.snapshot.deferred',
          operation: 'pullExportSnapshot',
          refusal: 'upstream_unavailable',
          correlationId: ctx.correlationId,
          requestId: ctx.requestId,
          subject: 'gnosis.export',
          detail: {
            ...(cause !== undefined ? { cause } : {}),
            ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
          },
        });
        return {
          status: 'deferred',
          refusal: 'upstream_unavailable',
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
        };
      }
      if (isSyncRefusalSignal(error)) throw withExportFailedMetadata(error);
      throw error;
    }
  }

  async #requestExportPage(input: {
    readonly ctx: OperationContext;
    readonly wikiId: string;
    readonly limit: number;
    readonly cursor: ExportCursor | null;
    readonly hasCursor: boolean;
    readonly maxResponseBytes: number;
  }): Promise<unknown> {
    const fault = this.#deps.faults.isInjected('fault.gnosis.export');
    if (fault.kind !== 'none') {
      const cause =
        fault.kind === 'malformed_sse' || fault.kind === 'retention_floor'
          ? 'protocol'
          : fault.kind;
      raiseRefusal('upstream_unavailable', {
        subject: 'gnosis.export',
        event: 'export.snapshot.failed',
        level: 'error',
        detail: { cause },
      });
    }
    const result = await this.#deps.wire.requestExportPage({
      ctx: input.ctx,
      wikiId: input.wikiId,
      limit: input.limit,
      cursor: input.cursor,
      maxResponseBytes: input.maxResponseBytes,
    });
    if (result.kind === 'unavailable') {
      raiseRefusal('upstream_unavailable', {
        subject: 'gnosis.export',
        event: 'export.snapshot.failed',
        level: 'error',
        detail: { cause: result.cause },
      });
    }
    if (result.kind === 'refusal') {
      raiseRefusal(result.refusal, {
        ...(result.field !== undefined ? { field: result.field } : {}),
        ...(result.subject !== undefined ? { subject: result.subject } : {}),
        ...(result.detail !== undefined ? { detail: result.detail } : {}),
        ...(result.refusal === 'upstream_unavailable'
          ? { event: 'export.snapshot.failed', level: 'error' as const }
          : {}),
      });
    }
    if (result.kind === 'refused') {
      if (result.status === 400 && input.hasCursor) {
        raiseRefusal('cursor_invalid', {
          field: 'cursor',
          subject: 'gnosis.export.page',
          detail: { stage: 'wire' },
        });
      }
      if (result.status === 404) {
        raiseRefusal('wiki_not_found', {
          field: 'wikiId',
          subject: 'wiki',
          detail: { stage: 'wire' },
        });
      }
      if (result.status === 401 || result.status === 502 || result.status === 503) {
        raiseRefusal('upstream_unavailable', {
          subject: 'gnosis.export',
          event: 'export.snapshot.failed',
          level: 'error',
          detail: { cause: `http_${result.status}` },
        });
      }
      if (result.status === 409) {
        raiseRefusal('upstream_unavailable', {
          subject: 'gnosis.export',
          event: 'export.snapshot.failed',
          level: 'error',
          detail: { cause: 'http_409' },
        });
      }
      raiseRefusal('validation_error', {
        field: 'page',
        subject: 'gnosis.export.page',
        detail: { stage: 'wire', cause: `http_${result.status}` },
      });
    }
    return result.body;
  }

  async #runOperation<T>(
    operation: string,
    rawInput: unknown,
    handler: () => Promise<T>,
  ): Promise<Outcome<T>> {
    let ids = { requestId: '(unavailable)', correlationId: '(unavailable)' };
    try {
      ids = toLogIdsFromInput(rawInput);
      const value = await handler();
      return { ok: true, value };
    } catch (error) {
      if (isSyncRefusalSignal(error)) {
        const level = error.level ?? defaultLevelFor(error.refusal);
        const event = error.event ?? defaultEventForOperation(operation);
        this.#safeEmit({
          level,
          subsystem: 'gnosis-sync',
          event,
          operation,
          refusal: error.refusal,
          correlationId: ids.correlationId,
          requestId: ids.requestId,
          ...(error.field !== undefined ? { field: error.field } : {}),
          ...(error.subject !== undefined ? { subject: error.subject } : {}),
          detail: error.detail ?? {},
        });
        return refusalToOutcome(error);
      }
      this.#safeEmit({
        level: 'error',
        subsystem: 'gnosis-sync',
        event: 'sync.internal_error',
        operation,
        refusal: 'internal_error',
        correlationId: ids.correlationId,
        requestId: ids.requestId,
        subject: 'internal',
        detail: { cause: 'unexpected' },
      });
      return { ok: false, refusal: 'internal_error', subject: 'internal' };
    }
  }

  #emit(entry: SyncLogEntry): void {
    this.#logger.emit(entry);
  }

  #safeEmit(entry: SyncLogEntry): void {
    try {
      this.#logger.emit(entry);
    } catch {
      // Logging failures must never escape the port boundary.
    }
  }
}
