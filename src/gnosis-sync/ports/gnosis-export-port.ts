import type { Outcome as SharedOutcome } from '../../shared/outcome.ts';
import type {
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
  WikiAction,
} from '../../identity-tenancy/ports/identity-port.ts';

export type {
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
  WikiAction,
} from '../../identity-tenancy/ports/identity-port.ts';

// Canonical refusals owned by gnosis-sync (strata/canonical/refusals.json).
export type SyncOwnedRefusalName =
  | 'validation_error'
  | 'wiki_not_found'
  | 'resync_required'
  | 'cursor_invalid'
  | 'upstream_unavailable'
  | 'payload_too_large'
  | 'settings_ownership_conflict'
  | 'internal_error';

// IdentityPort refusals are propagated unchanged; never originated by gnosis-sync.
export type SyncRefusalName = SyncOwnedRefusalName | IdentityRefusalName;

export type Outcome<T> = SharedOutcome<T, SyncRefusalName>;

// Opaque tokens bound to the requested wiki/resource by gnosis-sync.
// A SettingsBookmark is never accepted where a FeedCursor is required.
export type ExportCursor = string & { readonly __brand: 'ExportCursor' };
export type FeedCursor = string & { readonly __brand: 'FeedCursor' };
export type SettingsBookmark = string & { readonly __brand: 'SettingsBookmark' };
export type Watermark = string & { readonly __brand: 'Watermark' };

export type SyncPosture = 'direct' | 'additive';

export type KnownItemKind = 'document' | 'fact';

export interface ExportPullInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly limit?: number;
  readonly posture?: SyncPosture;
}

export interface NormalizedExportItem {
  readonly kind: KnownItemKind;
  readonly itemId: string;
  readonly revision: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ItemRevisionRef {
  readonly kind: KnownItemKind;
  readonly itemId: string;
  readonly revision: string;
}

export interface ExportProvenance {
  readonly wikiId: string;
  readonly wikiName: string;
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly perItemRevisions: readonly ItemRevisionRef[];
  readonly counts: {
    readonly documents: number;
    readonly facts: number;
    readonly ignoredUnknown: number;
  };
  readonly capturedAt: string;
}

export interface OntologySummary {
  readonly version: string;
  readonly registrySchemaVersion: string;
  readonly counts: Readonly<Record<string, number>>;
}

export interface ExportSnapshot {
  readonly provenance: ExportProvenance;
  readonly items: readonly NormalizedExportItem[];
  readonly ontology?: OntologySummary;
}

export type ExportPullResult =
  | { readonly status: 'ready'; readonly snapshot: ExportSnapshot }
  | {
      readonly status: 'deferred';
      readonly refusal: 'upstream_unavailable';
      readonly retryAfterMs?: number;
    };

export interface PullChangeBatchInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly since?: FeedCursor;
}

export interface ChangeEvent {
  readonly cursor: FeedCursor;
  readonly kind: string;
  readonly revision?: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ChangeBatchResult {
  readonly wikiId: string;
  readonly nextCursor: FeedCursor;
  readonly events: readonly ChangeEvent[];
  readonly hasMore: boolean;
}

export interface ReadWikiSettingsInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
}

export interface SettingsRecord {
  readonly wikiId: string;
  readonly settingKey: string;
  readonly schemaId: string;
  readonly version: number;
  readonly bookmark: SettingsBookmark;
  readonly value: Readonly<Record<string, unknown>>;
}

export interface WikiSettingsView {
  readonly wikiId: string;
  readonly bookmark: SettingsBookmark;
  readonly liveKeyCount: number;
  readonly records: readonly SettingsRecord[];
}

export interface ReplaceSettingInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly settingKey: string;
  readonly schemaId: string;
  readonly version: number;
  readonly value: Readonly<Record<string, unknown>>;
}

export interface RetireSettingInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly settingKey: string;
  readonly schemaId: string;
}

export interface RetiredSetting {
  readonly wikiId: string;
  readonly settingKey: string;
  readonly bookmark: SettingsBookmark;
}

export interface GnosisExportPort {
  pullExportSnapshot(input: ExportPullInput): Promise<Outcome<ExportPullResult>>;
  pullChangeBatch(input: PullChangeBatchInput): Promise<Outcome<ChangeBatchResult>>;
  readWikiSettings(input: ReadWikiSettingsInput): Promise<Outcome<WikiSettingsView>>;
  replaceSettingRecord(input: ReplaceSettingInput): Promise<Outcome<SettingsRecord>>;
  retireSettingKey(input: RetireSettingInput): Promise<Outcome<RetiredSetting>>;
}

// ---------------------------------------------------------------------------
// Injected seams (deterministic clock/id/logger/fault/wire boundaries)
// ---------------------------------------------------------------------------

export interface SyncClock {
  nowIso(): string;
}

export interface SyncIdSource {
  nextId(prefix: 'syn' | 'exp' | 'chg' | 'set'): string;
}

export type FaultMode =
  | { readonly kind: 'none' }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'connection_refused' }
  | { readonly kind: 'http_502' }
  | { readonly kind: 'http_503' }
  | { readonly kind: 'retry_page' }
  | { readonly kind: 'malformed_sse' }
  | { readonly kind: 'retention_floor' };

export type CanonicalFaultPoint =
  | 'fault.gnosis.export'
  | 'fault.gnosis.changes'
  | 'fault.gnosis.import';

export interface FaultSeam {
  isInjected(point: CanonicalFaultPoint): FaultMode;
}

export interface SyncLogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly subsystem: 'gnosis-sync';
  readonly event: string;
  readonly operation: string;
  readonly refusal?: SyncRefusalName;
  readonly correlationId: string;
  readonly requestId: string;
  readonly subject?: string;
  readonly field?: string;
  readonly detail?: Readonly<Record<string, string | number | boolean>>;
}

export interface SyncLogger {
  emit(entry: SyncLogEntry): void;
}

export type WireResult<T> =
  | { readonly kind: 'ok'; readonly status: 200; readonly body: T }
  | {
      readonly kind: 'refused';
      readonly status: 400 | 401 | 404 | 409 | 502 | 503;
      readonly upstreamRefusal?: string;
    }
  | {
      readonly kind: 'unavailable';
      readonly cause: 'timeout' | 'connection' | 'protocol';
    }
  | {
      readonly kind: 'refusal';
      readonly refusal: SyncOwnedRefusalName;
      readonly field?: string;
      readonly subject?: string;
      readonly detail?: Readonly<Record<string, string | number | boolean>>;
    };

export type ChangeStreamWireBody =
  | readonly unknown[]
  | { readonly events: readonly unknown[]; readonly hasMore?: boolean };

export interface SyncWireClient {
  requestExportPage(input: {
    ctx: OperationContext;
    wikiId: string;
    limit: number;
    cursor: ExportCursor | null;
    // Remaining total staged-export byte budget for this snapshot attempt.
    maxResponseBytes?: number;
  }): Promise<WireResult<unknown>>;

  requestChangeStream(input: {
    ctx: OperationContext;
    wikiId: string;
    // Upstream opaque cursor value after Zodiac FeedCursor binding validation.
    since: string | null;
  }): Promise<WireResult<ChangeStreamWireBody>>;

  getSettings(input: { ctx: OperationContext; wikiId: string }): Promise<WireResult<unknown>>;

  postSetting(input: {
    ctx: OperationContext;
    wikiId: string;
    schemaId: string;
    version: number;
    settingKey: string;
    value: Readonly<Record<string, unknown>>;
  }): Promise<WireResult<unknown>>;

  retireSetting(input: {
    ctx: OperationContext;
    wikiId: string;
    settingKey: string;
    schemaId: string;
  }): Promise<WireResult<unknown>>;
}

export interface GnosisSyncDeps {
  readonly identity: IdentityPort;
  readonly wire: SyncWireClient;
  readonly clock: SyncClock;
  readonly ids: SyncIdSource;
  readonly logger: SyncLogger;
  readonly faults: FaultSeam;
  readonly maxWatermarkRestarts: number;
  // Deployment-secret key material for authenticated opaque FeedCursor tokens.
  // Never logged; production composition requires >= 32 bytes. Rotation
  // invalidates all outstanding cursors (`cursor_invalid`), requiring a full
  // export resync; no multi-key acceptance window exists.
  readonly cursorSigningKey: string;
}
