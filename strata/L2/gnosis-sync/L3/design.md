# L3 — `gnosis-sync` implementation design

**Component:** `gnosis-sync` (prefix `SYN`, wave 1)
**Boundary:** `../interface.md` is normative. `../detailed-plan.md` holds the
state-machine and failure design. This document defines the planned internal
modules, TypeScript-style signatures, validation order, logging contract and
attack-vector mappings. Design only; no production code is authored here.

## 1. Scope, responsibilities and boundaries

**Responsibilities**

- Implement `GnosisExportPort`: export snapshot pull with strict page-snapshot
  watermark discipline and provenance, `/changes` cursor batch pull with
  retention-floor `resync_required`, and opaque per-wiki settings record
  consumption/validation with bookmark-vs-feed-cursor separation.
- Map every Gnosis wire response/error to canonical refusals only, enforce
  canonical limits, tolerate unknown export item kinds, and produce one
  structured redacted log per refusal/deferral.
- Keep export/settings reads side-effect free, keep additive backup unavailability
  as deferral, and never invoke import.

**Boundaries**

- **Consumes only** `IdentityPort` from `strata/L2/identity-tenancy/interface.md`.
  Imports types `OperationContext`, `ResolvedAuthority`, `IdentityRefusalName`,
  `IdentityPort`, `WikiAction`; does not redefine them. No raw session/token/
  request-body input.
- **Never imports** Gnosis engine code or links a library; HTTP process seam
  only (`D-07`). No sibling internals read or mutated; no catalog/backup/
  publication store writes. No persistence of authoritative state; call-local
  tenant-scoped staging only.
- **Never assumes** point-in-time read, a write-side per-document body cap,
  engine ACL/visibility, engine MCP surface, or import. By accepted `D-22`,
  pagination handles large documents and `gnosis_export_page_bytes_max` is
  `not_applicable` (no per-page byte-bound promise/refusal; item count and total
  staged-bytes/pages bounds apply). By accepted `D-17`, deletion uses a
  configurable 30-day soft-delete window (`retention_window_days = 30`) then
  hard-delete/rotation; `gnosis-sync` keeps no durable state and cleans ephemeral
  staging. By accepted `D-19`, publication pushes real-time outbox events
  (`change_event_max_delay_seconds = 0`) and batches notifications
  (`notification_batch_delay_seconds = 300` default); `/changes` cursor
  discipline stays pull-based. By accepted `D-30`, the publication event log is
  bounded (`publication_event_log_rows_max = 10000`,
  `publication_event_log_bytes_max = 67108864`, configurable) with pruned-cursor
  `resync_required`.

**Dependencies / consumers**

- Dependency: `identity-tenancy` (`IdentityPort`). No cycle/back-edge.
- Consumers: `backup`, `catalog`, `publication`, `service-api` via
  `GnosisExportPort`.

## 2. Planned file/module map

```text
gnosis-sync/
  ports/gnosis-export-port.ts      public types + GnosisExportPort interface
  authority/authority-gate.ts      AuthorityGate (IdentityPort adapter)
  wire/gnosis-http-client.ts       GnosisHttpClient (GET/POST/SSE, no library link)
  wire/wire-shapes.ts              WireShapeGuard for export/changes/settings JSON
  export/export-validator.ts       ExportPageValidator (limits, cursor, item shape)
  export/watermark-session.ts      WatermarkSession (in-flight pages, drift/restart)
  export/snapshot-assembler.ts     SnapshotAssembler (normalized items + provenance)
  export/staging.ts                EphemeralStaging (tenant-scoped, cleanup)
  changes/change-feed-client.ts    ChangeFeedClient (SSE batch + floor check)
  changes/feed-cursor.ts           FeedCursorCodec (bind/validate/monotonicity)
  settings/settings-record.ts      SettingsValidator (structure-only, bounds)
  settings/settings-client.ts      SettingsClient (GET/POST/retire, 409 rule)
  errors/refusal-mapping.ts        RefusalMapper (HTTP/contract -> canonical)
  logging/redacted-events.ts       SyncLogger (canonical schema/redaction)
  service/gnosis-sync-service.ts   GnosisSyncService implements GnosisExportPort
```

Each module is internal to `gnosis-sync`; consumers may use only
`ports/gnosis-export-port.ts` types and `service/gnosis-sync-service.ts` via
the port interface.

## 3. Planned TypeScript-style signatures

### 3.1 Injected seams

```ts
import type {
  IdentityPort,
  OperationContext,
  ResolvedAuthority,
  IdentityRefusalName,
  WikiAction,
} from '../identity-tenancy/interface';

export interface SyncClock {
  nowIso(): string;                 // deterministic in tests
}

export interface SyncIdSource {
  nextId(prefix: 'syn' | 'exp' | 'chg' | 'set'): string;
}

export interface FaultSeam {
  isInjected(point:
    | 'fault.gnosis.export'
    | 'fault.gnosis.changes'
    | 'fault.gnosis.import'
  ): FaultMode;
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

export interface SyncLogger {
  emit(entry: SyncLogEntry): void;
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

export interface SyncWireClient {
  requestExportPage(input: {
    ctx: OperationContext;
    wikiId: string;
    limit: number;
    cursor: ExportCursor | null;
  }): Promise<WireResult<unknown>>;

  requestChangeStream(input: {
    ctx: OperationContext;
    wikiId: string;
    since: FeedCursor | null;
  }): Promise<WireResult<readonly unknown[]>>;

  getSettings(input: {
    ctx: OperationContext;
    wikiId: string;
  }): Promise<WireResult<unknown>>;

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

export type WireResult<T> =
  | { readonly kind: 'ok'; readonly status: 200; readonly body: T }
  | { readonly kind: 'refused'; readonly status: 400 | 401 | 404 | 409 | 502 | 503;
      readonly upstreamRefusal?: string } // upstreamRefusal is mapped, never logged raw
  | { readonly kind: 'unavailable'; readonly cause: 'timeout' | 'connection' | 'protocol' };

export interface GnosisSyncDeps {
  readonly identity: IdentityPort;
  readonly wire: SyncWireClient;
  readonly clock: SyncClock;
  readonly ids: SyncIdSource;
  readonly logger: SyncLogger;
  readonly faults: FaultSeam;
  readonly maxWatermarkRestarts: number; // deployment/test policy, not a canonical limit
}
```

### 3.2 Port implementation and internal operations

```ts
export class GnosisSyncService implements GnosisExportPort {
  constructor(private readonly deps: GnosisSyncDeps) {}

  pullExportSnapshot(
    input: ExportPullInput,
  ): Promise<Outcome<ExportPullResult>>;

  pullChangeBatch(
    input: PullChangeBatchInput,
  ): Promise<Outcome<ChangeBatchResult>>;

  readWikiSettings(
    input: ReadWikiSettingsInput,
  ): Promise<Outcome<WikiSettingsView>>;

  replaceSettingRecord(
    input: ReplaceSettingInput,
  ): Promise<Outcome<SettingsRecord>>;

  retireSettingKey(
    input: RetireSettingInput,
  ): Promise<Outcome<RetiredSetting>>;
}
```

```ts
export class AuthorityGate {
  constructor(private readonly identity: IdentityPort) {}
  authorizeRead(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    wikiId: string;
  }): Promise<Outcome<ResolvedAuthority>>;
  authorizeWrite(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    wikiId: string;
  }): Promise<Outcome<ResolvedAuthority>>;
}
// authorizeRead calls IdentityPort.authorizeAction with action 'wiki.read';
// authorizeWrite with action 'wiki.write'. Wiki mismatch -> wiki_not_found;
// IdentityPort refusals are propagated unchanged.

export class ExportPageValidator {
  validateEnvelope(raw: unknown, input: {
    wikiId: string;
    requestedLimit: number;
    expectedWatermark: Watermark | null;
    requestedOrdinal: number;                 // 0 on first page, else previous cursor ordinal
    previousCursor: ExportCursor | null;      // exact cursor sent/expected next
    visitedCursors: ReadonlySet<string>;
  }): Outcome<ValidatedExportPage | RetryExhaustedPage>;
  // Exact cursor progression: non-complete cursor === `${watermark}:${requestedOrdinal+1}`;
  // malformed/skipped/mismatched/repeated cursor -> cursor_invalid (field cursor);
  // page counts reconcile known document/fact item counts -> validation_error (field counts).
}

export class WatermarkSession {
  constructor(private readonly restartBudget: number) {}
  begin(input: { wikiId: string; tenantId: string; limit: number; posture: SyncPosture }): ExportSessionState;
  acceptPage(state: ExportSessionState, page: ValidatedExportPage): Outcome<ExportSessionState>;
  // same watermark -> check gnosis_export_pages_max and gnosis_export_staged_bytes_max
  // before append (breach discards staging -> payload_too_large); changed watermark ->
  // discard + restart state; retry page / budget exhaustion -> unavailable/deferred
  // marker; no commit.
}

export class SnapshotAssembler {
  assemble(state: ExportSessionState, ontology?: OntologySummary): Outcome<ExportSnapshot>;
}
// Extracts per-item revision, drops unknown kinds (counts them), builds provenance.

export class ChangeFeedClient {
  constructor(private readonly deps: { wire: SyncWireClient; logger: SyncLogger });
  pull(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    since: FeedCursor | null;
  }): Promise<Outcome<ChangeBatchResult>>;
  // Enforces gnosis_change_batch_events_max and gnosis_change_batch_bytes_max
  // incrementally; breach discards partial batch -> payload_too_large, no cursor
  // advance. A pruned publication event-log cursor (D-30) -> resync_required.
  // GET /changes SSE is side-effect-free on happy/aborted/retention-floor/pruned
  // paths (no /changes row, no revision bump, no cursor advance beyond returned events).
}

export class FeedCursorCodec {
  encode(input: { tenantId: string; wikiId: string; upstreamCursor: string }): FeedCursor;
  decode(value: unknown, input: { tenantId: string; wikiId: string }): Outcome<FeedCursor>;
  // malformed/foreign/type-confused -> cursor_invalid
}

export class SettingsValidator {
  validateRecordInput(input: ReplaceSettingInput): Outcome<ValidatedSettingInput>;
  // shape + grammar + JSON-object + integer version + bytes <= settings_record_bytes_max
  validateView(raw: unknown, wikiId: string): Outcome<WikiSettingsView>;
  // liveKeyCount <= settings_live_keys_max; opaque values never interpreted
}

export class SettingsClient {
  read(input: { ctx; authority; wikiId }): Promise<Outcome<WikiSettingsView>>;
  replace(input: { ctx; authority; wikiId; validated: ValidatedSettingInput }): Promise<Outcome<SettingsRecord>>;
  retire(input: { ctx; authority; wikiId; settingKey; schemaId }): Promise<Outcome<RetiredSetting>>;
  // 409 different schemaId under live key -> settings_ownership_conflict (field settingKey);
  // no overwrite/mutation; no /changes row.
}

export class RefusalMapper {
  mapWireRefusal(input: {
    status: 400 | 401 | 404 | 409 | 502 | 503;
    route: 'export' | 'changes' | 'settings';
    upstreamRefusal?: string;
  }): SyncRefusalName;
  // canonical mapping table in ../detailed-plan.md §5.1
}

export class EphemeralStaging {
  stage(tenantId: string, sessionId: string, item: NormalizedExportItem): void;
  discardAll(tenantId: string, sessionId: string): void;
  // cleanup always; paths never logged
}

export class SyncLoggerAdapter implements SyncLogger {
  emit(entry: SyncLogEntry): void; // redacts/allowlists detail
}
```

## 4. State transitions

Export session state (detailed in `../detailed-plan.md` §2.2):

```text
init -> authorizing -> first_page -> staging -> complete
                                     |  ^
                     drift ------------+  (discard staged pages; restart from first_page, restartCount++)
                     retry/unavailable -> deferred | upstream_unavailable
                     malformed/cursor  -> refused
```

Change-feed state: validated `FeedCursor` input → request SSE → validated
ordered events → `nextCursor`; event-count/byte bound breach →
`payload_too_large`, partial batch discarded, no cursor advance; retention
floor or pruned publication event-log cursor (`D-30`) → `resync_required`
refusal, no cursor advance; malformed/foreign cursor → `cursor_invalid` refusal
before network; upstream failure/aborted stream → `upstream_unavailable`, no
cursor advance. `GET /changes` SSE read is side-effect-free: no `/changes` row
creation, no revision bump, no cursor advance beyond returned events, including
aborted, retention-floor and pruned-cursor paths. Accepted `D-30` bounds the
per-wiki publication event log (`publication_event_log_rows_max = 10000`,
`publication_event_log_bytes_max = 67108864`, configurable) with pruning and
explicit resync/rebuild on a pruned cursor; `gnosis-sync` surfaces the refusal
without owning event-log persistence/pruning. Accepted `D-19` real-time outbox
events and batched notifications do not change pull-based `/changes` cursor
discipline.

Settings state: validated structure input → `IdentityPort.authorizeAction` →
wire GET/POST/retire → structure validate response → `SettingsRecord`/
`WikiSettingsView`/`RetiredSetting`; 409 different-schema ownership conflict →
canonical `settings_ownership_conflict` (field `settingKey`), no mutation; no
`/changes` row and no feed-cursor movement ever.

## 5. Validation order and malformed behavior

For every operation the order is fixed:

1. **Input shape/type** — plain object, no missing/extra keys, exact primitive
   types, non-empty ids, enum membership, integer bounds (`limit` within
   canonical min/max), optional fields null-safe. Failure → `validation_error`
   with `field` naming the first offending path; no network call, no mutation.
2. **Opaque token binding** — `since` FeedCursor or settings bookmark
   decode/type/brand/wiki binding; malformed/foreign/type-confused pagination or
   feed cursor → `cursor_invalid`; malformed settings bookmark →
   `validation_error`; feed cursor used as bookmark or bookmark used as feed
   cursor refused; no silent restart; no network call.
3. **Authority** — compare `authority.wikiId` to requested `wikiId`; mismatch →
   `wiki_not_found`; call `IdentityPort.authorizeAction` (`wiki.read` for
   export/change/settings read; `wiki.write` for settings replace/retire);
   propagate any identity refusal unchanged. No Gnosis call on refusal.
4. **Wire request** — GET export/changes/settings, POST settings/retire only;
   no request body on export; fault point check (`fault.gnosis.export`,
   `fault.gnosis.changes`); never `fault.gnosis.import`.
5. **Wire HTTP status mapping** — 400 validation_error on cursor →
   `cursor_invalid` (field `cursor`; never restart) and other 400 →
   `validation_error`; 404 → `wiki_not_found`; 409 settings ownership →
   `settings_ownership_conflict` (field `settingKey`); 401/502/503/timeout/
   connection → `upstream_unavailable` (or additive `deferred` for export
   backup path).
6. **Response shape and counts** — full structural validation of envelopes/
   items/events/settings; unknown export item kinds tolerated/ignored; invalid
   shapes → `validation_error` with subject/field; exact page `counts`
   reconciliation against known `document`/`fact` item counts (mismatch/spoofed
   → `validation_error`, field `counts`); no staging commit/artifact/cursor
   advance/record mutation. By accepted `D-22`, `gnosis_export_page_bytes_max`
   is `not_applicable` (no per-page byte-bound promise/refusal; pagination and
   item-count/total staging bounds handle large documents); settings bytes over
   `settings_record_bytes_max` → `payload_too_large` before mutation; live keys
   over `settings_live_keys_max` → `validation_error`.
7. **Watermark/cursor/bounds discipline** — cross-page watermark equality;
   exact cursor ordinal progression/requested-next consistency (malformed/
   skipped/mismatched/repeated cursor → `cursor_invalid`, field `cursor`);
   drift discards staged pages and restarts ordinal 0; staged bytes/pages bound
   breach (`gnosis_export_staged_bytes_max`, `gnosis_export_pages_max`) discards
   staging and refuses `payload_too_large`; change-batch events/bytes bound
   breach (`gnosis_change_batch_events_max`, `gnosis_change_batch_bytes_max`)
   discards partial batch and refuses `payload_too_large` with no cursor
   advance; pruned event-log cursor (`D-30`) → `resync_required`; restart budget
   and loops bounded.
8. **Completion** — only then emit snapshot/provenance; else return canonical
   refusal/deferral and clean ephemeral staging/batch buffers.

Malformed behavior always: canonical refusal result, exactly one structured
redacted log, no persistent state mutation, no artifact/cursor/bookmark/record
change, no thrown exception or unhandled rejection, no stack trace to clients.
Happy path validates and returns typed values with no refusal log.

## 6. Canonical refusals and structured log contract

**Refusal names** (canonical from `strata/canonical/refusals.json`; no
invented names):

- Owned by `gnosis-sync`: `validation_error`, `wiki_not_found`,
  `resync_required`, `cursor_invalid`, `upstream_unavailable`,
  `payload_too_large`, `settings_ownership_conflict`, `internal_error`.
- Propagated unchanged from `IdentityPort`: its declared
  `IdentityRefusalName` values (e.g. `unauthenticated`, `forbidden`,
  `capability_revoked`, `rate_limited`). Never originated independently.

**Exact structured log fields** (required for every refusal/deferral; emitted
once per boundary operation):

- `level` — `'warn'` for malformed/invalid client input, cursor/bookmark/shape
  refusals, retention-floor `resync_required`, additive `deferred`, settings
  conflicts; `'error'` for direct `upstream_unavailable`, `internal_error`, and
  identity `internal_error`; `'info'` for accepted operations (no refusal).
- `subsystem` — literal `'gnosis-sync'`.
- `event` — stable event name, e.g. `export.page.refused`,
  `export.watermark.restart`, `export.snapshot.deferred`,
  `export.snapshot.failed`, `export.snapshot.accepted`,
  `changes.refused`, `changes.batch.accepted`, `settings.refused`,
  `settings.validated`, `sync.internal_error`.
- `operation` — one of `pullExportSnapshot`, `pullChangeBatch`,
  `readWikiSettings`, `replaceSettingRecord`, `retireSettingKey`.
- `refusal` — canonical refusal name, present on every refusal/deferral
  (including additive `deferred` with `upstream_unavailable`).
- `correlationId` and `requestId` — copied from `OperationContext`; both always
  present.
- `subject` / `field` — exact offending object/field path (e.g.
  `subject:'gnosis.export.page'`, `field:'cursor'`, `field:'limit'`,
  `field:'settingKey'`, `field:'since'`, `field:'counts'`, `field:'events'`,
  `field:'bytes'`, `field:'pages'`). Required for malformed input and
  contract-shape refusals; present where applicable for wire/settings/cursor
  refusals. No invented subject for settings ownership; it logs canonical
  refusal `settings_ownership_conflict` with field `settingKey`.
- `detail` — redacted allowlisted map only: operation stage, page ordinal,
  watermark values (not secret), item/page counts, ignored unknown count,
  bytes/liveKeyCount, retryAfterMs, `nextCursorPresent: true`, restart count.
  Must never contain raw payloads, raw cursors/bookmarks, item content, settings
  values, upstream error bodies, or stack traces.

**Never log / never return to clients:** passwords, device tokens, session
refs/tokens, capability tokens/material, cookies, OIDC codes/assertions,
second-factor proofs, escrow/key material, raw host paths/DSNs, raw HTTP
request or response bodies, export document/fact/item content, settings record
values, raw opaque `ExportCursor`/`FeedCursor`/`SettingsBookmark` strings,
upstream raw error bodies, and stack traces. Refusal results carry only
`refusal`, `field`, `subject` (no free-form secret detail).

## 7. Happy / malformed behavior and attack-vector mappings

- **Happy export:** validate → authorize → GET ordinal 0 → same-watermark
  pages → complete → provenance snapshot; unknown kinds ignored; no
  `/changes` row. `AV-11` control (no splice), `AV-15` control (wire contract).
- **Watermark drift / page splice:** discard and restart ordinal 0; never
  append across watermarks; restart budget bounded → `AV-11`, `AV-10`.
- **Malformed/foreign/skipped/mismatched cursor:** canonical `cursor_invalid`
  (field `cursor`/`since`), never silent restart; staging discarded; no state
  mutation → `AV-11`.
- **Page counts spoof/mismatch or envelope shape error:** canonical
  `validation_error` (subject `gnosis.export.page`, field member), staging
  discarded; no artifact → `AV-11`, `AV-15`.
- **Malformed/oversized/recursive page, item, settings, SSE or input:**
  `validation_error` / `payload_too_large` before mutation; no crash/resource
  exhaustion; depth guard; bounded loops; canonical bound breaches
  (`gnosis_export_staged_bytes_max`, `gnosis_export_pages_max`,
  `gnosis_change_batch_events_max`, `gnosis_change_batch_bytes_max`) discard
  staging/partial batch and refuse `payload_too_large` → `AV-10`. By accepted
  `D-22`, large documents are handled by pagination with no per-page byte cap
  (`gnosis_export_page_bytes_max` is `not_applicable`).
- **Wire-contract misuse / compromised engine response:** wrong format/version/
  wiki/limit/counts/items/cursor/retry, settings 409 ownership conflict, bad SSE
  → fail closed with canonical refusal (`validation_error`, `cursor_invalid`,
  `payload_too_large`, `settings_ownership_conflict`); HTTP process seam only;
  no library link; no import fallback → `AV-15`, `AV-10`.
- **Side-effect-free reads:** export, settings and `GET /changes` SSE reads
  create no `/changes` row, bump no revision and advance no cursor beyond
  returned events (including aborted/retention-floor paths) → `AV-15` control.
- **Retention and event-log bounds:** accepted `D-17` sets a configurable
  30-day soft-delete then hard-delete/rotation (`retention_window_days = 30`);
  `gnosis-sync` keeps no durable state and cleans ephemeral staging. Accepted
  `D-30` bounds the publication event log (`publication_event_log_rows_max =
  10000`, `publication_event_log_bytes_max = 67108864`, configurable) with
  pruning/compaction and explicit pruned-cursor `resync_required`; `publication`
  owns the event log and `gnosis-sync` surfaces the refusal. Accepted `D-19`
  uses real-time publication outbox events (`change_event_max_delay_seconds = 0`)
  and batched notifications (`notification_batch_delay_seconds = 300` default);
  gnosis-sync keeps pull-based `/changes` cursor discipline (`D-13`).
- **Secret/opaque-token/body leakage in logs or errors:** redacted allowlisted
  logging and refusal shape; never log raw tokens/cursors/bookmarks/items/
  settings values/host paths/stack traces → `AV-01` (cross-component control;
  `gnosis-sync` is not an owner of `AV-01` but its logs are in scope of
  `ATK-E2E-08`).
- **Retention floor:** `resync_required`, no silent gap, no cursor advance →
  `AV-11`.
- **Additive deferral:** direct `upstream_unavailable`; additive deferred
  outcome with `refusal:'upstream_unavailable'`, no error/no mutation (`D-15`,
  `EX-02`).
- **Import:** never invoked; no per-wiki restore claim (`D-16`, `EX-06`) →
  `AV-15` process-seam control.
