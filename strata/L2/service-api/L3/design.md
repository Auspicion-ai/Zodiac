# L3 — `service-api` component design

**Component:** `service-api` (prefix `API`, wave 6)
**Boundary contract:** `strata/L2/service-api/interface.md`
**Detailed plan:** `strata/L2/service-api/detailed-plan.md`
**Authority:** Canonical refusal names/statuses, limits, provider ports, fault
points, vectors and accepted rulings `D-17`–`D-30` live in
`strata/canonical/*.json` and `strata/L1/decisions.md`. This document adds
planned implementation signatures inside the `service-api` boundary only; it
does not restate censuses.

> **External surface status — FINAL (`D-24`).** HTTP JSON routes and
> non-security MCP tool names/signatures are frozen in `interface.md` §5.7.
> Security configuration returns `mcp_not_available` on MCP; deployment/
> licence/operator checks are internal-only and unexposed; adapters derive
> `http`/`mcp` and reject caller `internal`. All `D-17`–`D-30` behaviors below
> are exact; no decision marker is open.

## 1. Scope, responsibilities and boundaries

`service-api` owns:

1. the external request/response/refusal envelope, correlation/request id
   handling, body bounds and rate limiting;
2. credential authentication and authorization through `IdentityPort` only,
   producing a server-side `AuthContext`/`SessionAuthContext` with
   `ResolvedAuthority`; operator restore requires operator-kind session and
   `authorizeSystemRestore` coverage;
3. the final D4 parity surface, HTTP route/MCP tool registry and fail-closed MCP
   security-configuration carve-out;
4. composition root orchestrating declared ports for backup/restore +
   quarantine, catalog rebuild/sync/search, publication/deletion sweep +
   interlink cleanup, settings/export, discovery, cross-instance transport and
   deployment/licence health/parity checks;
5. structured redacted boundary logging with canonical fields and the never-log
   list.

It does not own tenant/ACL/key state, Gnosis wire discipline, backup
repository/restore mechanics, catalog rows/RLS/totals, publication state/sweep
execution, reference storage/delivery, deployment/parity/licence policy, or
external route policy decisions. It reads no sibling internal module and
persists no tenant business data.

### 1.1 File/module map and dependencies

```text
ports/service-surface-port.ts          ServiceSurfacePort, envelopes, Outcome
ports/composition-operations.ts        ServiceComposition input/result types
transport/http-json-adapter.ts         raw body bound/JSON parse/ids/correlation bytes/surface; RawSizeProof; ServiceEnvelope; final §5.7 routes
transport/mcp-adapter.ts               raw parse/ids/surface; final §5.7 non-security tools; carve-out; unknown tool -> route_not_found
transport/route-registry.ts            frozen operation -> HTTP method/route/MCP tool binding
transport/request-bounds.ts            operation closed-shape/type/enum and canonical page/token bounds; proof check
transport/rate-limiter.ts              canonical rate_limit_requests_per_minute baseline; rate_limited
transport/refusal-envelope.ts          Outcome -> ServiceEnvelope (same envelope union across outcomes)
auth/request-auth.ts                   credential -> AuthContext / SessionAuthContext via IdentityPort; operator session binding
auth/authorization-gate.ts             Action check via IdentityPort; owner-only reads
auth/security-carveout.ts              MCP security-config classifier; external surface/internal rejection
auth/session-context.ts                server-side auth/session context; one-time return split
composition/service-composition-facade.ts  exact ServiceComposition.compose* facade -> orchestrators
composition/backup-orchestrator.ts
composition/restore-orchestrator.ts    D-27 authority -> publication gates -> restore atomic directive -> catalog directive; fail-closed barrier; reconcile releases backup/catalog/publication gate last
composition/catalog-orchestrator.ts
composition/publication-orchestrator.ts state/transition request-confirm-cancel-complete/reproject/gates/factSheet/citation/real-time feed/resync/notifications/public gate
composition/deletion-sweep-orchestrator.ts request/sweep/finalize/tombstone propagation/status/cleanup + publication-derived tenant deletion gate
composition/interlink-orchestrator.ts  InterlinkPort/CroInstanceTransportPort wrappers; concrete updated interlink result values or canonical refusals; cross-tenant binding exact target/bindingId validation
composition/search-orchestrator.ts     pre/post checkPublicAvailability/revision compare; authority-free checkPublicPublicationGate vector; barrier; plain tier-local totals
composition/discovery-orchestrator.ts
composition/settings-orchestrator.ts
composition/identity-orchestrator.ts   owner-only reads; provisioning; liftWikiEncryption; repository-key issue; cross-tenant binding issue/verify/revoke
composition/deployment-orchestrator.ts internal build/operator checks (unexposed)
composition/authority-supplier.ts      fresh-authority requirement seam (caller/scheduler-driven)
parity/d4-parity.ts                    final D4 parity entries/routes/tools/carve-out matrix
health/health-service.ts
logging/redacted-log.ts                log_detail_bytes_max-bounded redacted detail
errors/refusal-mapping.ts
bounds/limits-adapter.ts               canonical limits only (D-17/D-18/D-19/D-30 values; D-22/D-23 not_applicable)
```

Dependencies: only the seven declared dependency interfaces
(`identity-tenancy`, `gnosis-sync`, `backup`, `catalog`, `publication`,
`interlink`, `deployment-licence`), with provider ports (`IdentityPort`,
`KeyCustodyPort`, `GnosisExportPort`, `BackupRepositoryPort`, `CatalogPort`,
`PublicationPort`, `DiscoveryPort`, `InterlinkPort`,
`CrossInstanceTransportPort`) imported as types/ports and
`DeploymentLicenceSurface` as the declared non-port contract. No dependency
cycle or back-edge is created.

## 2. Planned TypeScript-style signatures

Common imported types from `../interface` (same directory family):
`Outcome<T>`, `ServiceRefusalName`, `ParsedServiceRequest`,
`ServiceEnvelope<T>`, `RawSizeProof`, `ExternalOperationContext`,
`ExternalSurface`, `ServiceOperationId`, `TransportLogOperation`,
`ServiceComposition`, `AuthContext`, `SessionAuthContext`, `PaginationInput`,
`ServiceLogRecord`, `ServiceHealth`, `ServiceReadiness`, `ParitySurfaceReport`,
`AuthCredential`, `McpToolName`, `McpToolInput`, `D4ParityEntry`,
`PublicationRecord`, `PublicationGatePath`, `PublicPublicationGatePath`,
`PublicationGateDecision`, `PublishedChangeBatch`, `NotificationBatchPage`,
`FeedBaseline`, `PublicAvailabilityDecision`, `DeletionSweepStatus`,
`PublicationDeletionGate`, `derivePublicationDeletionGate`,
`TenantDeletionCoordination`, `RestoreAuthorization`, `RestoreGateClosureDirective`,
`ReleaseRestorePublicGateResult`, `RestoreQuarantineDirective` (backup) and
`CatalogRestoreQuarantineDirective` (alias of catalog `RestoreQuarantineDirective`), `ContinueCopyInput`,
`CrossInstanceCatalogPage`, `CrossInstanceChangePage`, `PublishedCursor`,
`TargetEndAccess`, `WikiEncryptionLift`, `ScopedRepositoryKeyCapability`,
`CrossTenantCapabilityBindingIssued`, `CrossTenantCapabilityBindingResolved`,
`CrossTenantCapabilityBindingRecord`, `ValidateDeploymentProfileInput`,
`AuditProcessSeamInput`, `RunLicenceLintInput`; and declared dependency port
types imported from their interface modules. Sibling types are never redefined.

### 2.1 Transport and core pipeline (adapter pre-parse + parsed pipeline)

```ts
export interface RequestPipelineDeps {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly gnosis: GnosisExportPort;
  readonly backup: BackupRepositoryPort;
  readonly catalog: CatalogPort;
  readonly publication: PublicationPort;
  readonly discovery: DiscoveryPort;
  readonly interlink: InterlinkPort;
  readonly crossInstance: CrossInstanceTransportPort;
  readonly deployment: DeploymentLicenceSurface;
  readonly composition: ServiceComposition;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly log: RedactedLogEmitter;
  readonly limits: LimitsAdapter;
  readonly rateLimiter: RateLimiter;
  readonly routeRegistry: RouteRegistry;
  readonly parity: D4Parity;
}

export interface Clock { now(): string; }
export interface IdGenerator {
  requestId(): string;
  correlationId(): string;
  rateLimitKey(credentialKeyMaterial: string): string;
}

export interface RouteRegistry {
  resolveOperation(operation: ServiceOperationId, surface: ExternalSurface): Outcome<RouteBinding>;
  resolveHttp(method: ServiceHttpMethod, path: string): Outcome<RouteBinding>; // unknown route -> route_not_found; wrong method -> method_not_allowed
  resolveMcpTool(tool: string): Outcome<RouteBinding>; // exact §5.7 tool or route_not_found
  isSecurityConfiguration(operation: ServiceOperationId): boolean; // fail-closed
  entries(): readonly D4ParityEntry[]; // exact final parity/surface table
}

export interface RouteBinding {
  readonly operation: ServiceOperationId; // equals ServiceComposition method name
  readonly surface: ExternalSurface;
  readonly httpMethod?: ServiceHttpMethod;
  readonly httpRoute?: string;
  readonly mcpTool?: McpToolName;
  readonly toolInputType?: string; // exact §5.7 signature label
  readonly handler: CompositionHandler;
  readonly requiredAction?: WikiAction;
  readonly ownerOnlyRead?: boolean;
  readonly preAuth: boolean;
  readonly operatorSessionRequired?: boolean;
  readonly internalOnly?: boolean;
  readonly securityConfiguration: boolean;
}

export interface CompositionHandler {
  run(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth?: AuthContext;
    readonly sessionAuth?: SessionAuthContext;
    readonly request: ParsedServiceRequest;
  }): Promise<Outcome<unknown>>;
}

export interface AdapterParseResult {
  readonly request: ParsedServiceRequest;
  readonly rawProof: RawSizeProof;
}

export class HttpJsonAdapter {
  constructor(private readonly pipeline: RequestPipeline, private readonly routes: RouteRegistry, private readonly envelope: RefusalMapper, private readonly log: RedactedLogEmitter, private readonly limits: LimitsAdapter, private readonly clock: Clock, private readonly ids: IdGenerator);
  handle(raw: RawHttpRequest): Promise<ServiceEnvelope>;
  // owns raw byte bound (json_request_body_bytes_max), JSON parse, closed
  // envelope shape, surface='http' derivation, id assignment,
  // correlation_id_bytes_max acceptance/fallback; exact §5.7 route/method
  // resolution; pre-parse errors return RefusalEnvelope operation
  // 'transport.preparse' and never call pipeline.
  private parse(raw: RawHttpRequest): Outcome<AdapterParseResult>;
}

export class McpAdapter {
  constructor(private readonly pipeline: RequestPipeline, private readonly routes: RouteRegistry, private readonly carveOut: SecurityCarveoutClassifier, private readonly envelope: RefusalMapper, private readonly log: RedactedLogEmitter, private readonly limits: LimitsAdapter, private readonly clock: Clock, private readonly ids: IdGenerator);
  handle(raw: RawMcpInvocation): Promise<ServiceEnvelope>;
  // owns pre-parse with surface='mcp'; looks up exact §5.7 tool name/signature;
  // rejects surface:'internal'/extra surface validation_error field surface;
  // security config -> mcp_not_available; unknown tool -> route_not_found.
}

export class RequestPipeline {
  constructor(private readonly deps: RequestPipelineDeps);
  handleRequest(input: HandleServiceRequestInput): Promise<ServiceEnvelope>;
  private verifyRawProof(request: ParsedServiceRequest, proof: RawSizeProof): Outcome<true>;
  private checkRateLimit(request: ParsedServiceRequest): Promise<Outcome<true>>;
  private resolveRoute(request: ParsedServiceRequest): Outcome<RouteBinding>;
  private carveOutCheck(request: ParsedServiceRequest, binding?: RouteBinding): Outcome<true>;
  private authenticate(request: ParsedServiceRequest, binding: RouteBinding): Promise<Outcome<{ auth?: AuthContext; sessionAuth?: SessionAuthContext }>>;
  private authorize(auth: AuthContext | undefined, binding: RouteBinding, request: ParsedServiceRequest): Promise<Outcome<true>>;
  private dispatch(binding: RouteBinding, request: ParsedServiceRequest, auth?: AuthContext, sessionAuth?: SessionAuthContext): Promise<Outcome<unknown>>;
  private withDeadline<T>(operation: () => Promise<Outcome<T>>): Promise<Outcome<T>>;
  private toEnvelope(request: ParsedServiceRequest, outcome: Outcome<unknown>): ServiceEnvelope;
}
```

Adapter/pipeline state transition (single request, no retained state):

```text
TRANSPORT RAW
  -> SURFACE_DERIVED (http|mcp; internal/extra surface refused validation_error field surface)
  -> IDS_ASSIGNED (correlation_id_bytes_max, fallback)
  -> BODY_BOUNDED (payload_too_large)
  -> PARSED (validation_error body) -> RawSizeProof
  -> PIPELINE
  -> RAW_PROOF_VERIFIED (validation_error rawProof)
  -> RATE_CHECKED (rate_limited; rate_limit_requests_per_minute)
  -> ROUTE_METHOD_RESOLVED (exact §5.7 route/tool or route_not_found/method_not_allowed)
  -> CARVE_OUT_CHECKED (mcp_not_available on mcp security config)
  -> AUTHENTICATED (unauthenticated/capability_invalid/capability_revoked/wiki_not_found; operator session for restore)
  -> AUTHORIZED (forbidden/wiki_not_found/encryption_lift_required; owner-only manage_acl reads)
  -> OPERATION_VALIDATED (validation_error/capability_invalid)
  -> COMPOSED (success/canonical refusal; additive deferral/partial are ok values; deadline -> upstream_unavailable/deferred)
  -> ENVELOPED (ServiceEnvelope) -> LOGGED (one record) -> DISCARDED
```

No state mutates before `COMPOSED`; pre-parse failures never enter pipeline.
Port exception at `COMPOSED` is caught and mapped to redacted `internal_error`.

### 2.2 Authentication, authorization and carve-out

```ts
export class RequestAuthenticator {
  constructor(private readonly identity: IdentityPort, private readonly limits: LimitsAdapter);
  authenticate(input: {
    readonly ctx: ExternalOperationContext;
    readonly credential?: AuthCredential;
    readonly targetWikiId?: string;
    readonly preAuth: boolean;
  }): Promise<Outcome<{ auth?: AuthContext; sessionAuth?: SessionAuthContext }>>;
  bindSession(input: {
    readonly ctx: ExternalOperationContext;
    readonly credential: Extract<AuthCredential, { kind: 'session' | 'device_token' }>;
  }): Promise<Outcome<SessionAuthContext>>;
  // produces bound SessionAuthContext for provisioning/restore; never accepts
  // raw sessionRef from composition input; operator-kind restore session is
  // validated by IdentityPort.authorizeSystemRestore.
}

export class AuthorizationGate {
  constructor(private readonly identity: IdentityPort);
  authorize(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: AuthContext;
    readonly action: WikiAction;
    readonly resource?: string;
  }): Promise<Outcome<AuthorizationDecision>>;
  requireOwnerRead(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: AuthContext;
    readonly action: 'wiki.manage_acl';
    readonly resource?: string;
  }): Promise<Outcome<AuthorizationDecision>>;
  bindWiki(auth: AuthContext, targetWikiId: string): Outcome<true>; // mismatch wiki_not_found
}

export class SecurityCarveoutClassifier {
  classify(operation: ServiceOperationId, surface: ExternalSurface): 'security_configuration' | 'non_security_p1' | 'unclassified';
  check(operation: ServiceOperationId, surface: ExternalSurface): Outcome<true>;
  rejectInternalSurface(surface: string): Outcome<true>; // validation_error field surface
  // surface === 'mcp' and classification !== 'non_security_p1' -> mcp_not_available
  // security classes: account/device/2FA/OIDC/ACL/capability/cross-tenant binding/
  // key/escrow/encryption lift/repository key/tenant lifecycle/settings mutation/
  // deployment/licence/operator checks and any unknown operation.
}
```

`RequestAuthenticator` validates token shape/length with canonical
`device_token_bytes_max`/`capability_token_bytes_max`, calls `IdentityPort` and
returns `AuthContext`/`SessionAuthContext`; secrets never logged/returned in
refusal envelopes. `bindSession` is the only path to provisioning/restore
session context. `AuthorizationGate` always calls
`IdentityPort.authorizeAction` (mismatch/invisible -> `wiki_not_found`);
owner-only ACL/tenant/key reads (`getAclRow`, `getTenantRecord`, `getKeyRecord`,
provisioning observation) first call `requireOwnerRead('wiki.manage_acl')` so
editor/viewer receive `forbidden` inertly. Restore requires operator
`SessionAuthContext`; local owner authority never suffices and is refused
`forbidden` (`subject:'restore.authority'` where applicable) by
`authorizeSystemRestore`. `rejectInternalSurface` refuses external
payload/context claiming `surface:'internal'` (`validation_error`
`field:'surface'`).

### 2.3 Transport bounds, refusal mapping and limits

```ts
export class RequestBounds {
  validateOperationShape(value: unknown, allowedKeys: readonly string[]): Outcome<Readonly<Record<string, unknown>>>;
  validatePageLimit(limit: unknown): Outcome<number | undefined>;
  validateOpaquePagination(pagination: PaginationInput | undefined): Outcome<true>;
  verifyRawProof(request: ParsedServiceRequest, proof: RawSizeProof): Outcome<true>;
  validateBodyLength(byteLength: number, declaredLength?: number): Outcome<true>;
  parseJson(bytes: Uint8Array): Outcome<unknown>;
  validateSurfaceField(value: unknown): Outcome<true>;
  validateCrossInstanceGatePath(path: unknown): Outcome<PublicPublicationGatePath>; // four public paths only
  validateMcpToolInput(binding: RouteBinding, args: unknown): Outcome<Readonly<Record<string, unknown>>>; // exact §5.7 signature/closed shape
}

export class LimitsAdapter {
  bodyBytesMax(): number; // json_request_body_bytes_max
  pageSizeDefault(): number; // api_page_size_default
  pageSizeMax(): number; // api_page_size_max
  capabilityTokenBytesMax(): number;
  deviceTokenBytesMax(): number;
  settingsRecordBytesMax(): number;
  settingsLiveKeysMax(): number;
  gnosisExportPageLimitMin(): number;
  gnosisExportPageLimitMax(): number;
  gnosisExportStagedBytesMax(): number;
  gnosisExportPagesMax(): number;
  gnosisChangeBatchEventsMax(): number;
  gnosisChangeBatchBytesMax(): number;
  interlinkDeliveryRetryMax(): number;
  logDetailBytesMax(): number;
  requestTimeoutSeconds(): number;
  correlationIdBytesMax(): number;
  rateLimitRequestsPerMinute(): number;
  retentionWindowDays(): number; // canonical 30 default configurable
  publicationConfirmDelaySeconds(): number; // canonical 86400 default configurable
  changeEventMaxDelaySeconds(): number; // canonical 0 (outbox stream)
  notificationBatchDelaySeconds(): number; // canonical 300 default configurable
  publicationEventLogRowsMax(): number; // canonical 10000 baseline
  publicationEventLogBytesMax(): number; // canonical 67108864 baseline
  gnosisExportPageBytesMax(): 'not_applicable'; // D-22: no per-page byte cap
  // D-23: catalog_count_floor is not_applicable and NOT read as a bound; public
  // catalog contains only externally indexable published public-level rows with
  // plain integer tier-local totals and `catalog_count_floor` is `not_applicable`.
  // All values/statuses are single-sourced from strata/canonical/limits.json;
  // no invented numeric default or parameterised-limit seam exists.
}

export class RefusalMapper {
  toOutcome<T>(refusal: ServiceRefusalName, field?: string, subject?: string): Outcome<T>;
  httpStatus(refusal: ServiceRefusalName): number; // read from refusals.json
  toEnvelope(request: ParsedServiceRequest, outcome: Outcome<unknown>): ServiceEnvelope<unknown>;
  toPreParseRefusal(ids: RequestIds, refusal: ServiceRefusalName, field?: string): RefusalEnvelope;
  // same ServiceEnvelope union across all outcomes; no detail/stack/path/token
}

export class RateLimiter {
  constructor(private readonly limits: LimitsAdapter, private readonly policy: RateLimitPolicy, private readonly clock: Clock, private readonly ids: IdGenerator);
  check(input: { readonly key: string; readonly surface: ExternalSurface; readonly operation: ServiceOperationId }): Outcome<true>;
  validatePolicy(): Outcome<true>; // invalid/disable -> validation_error subject rate_limit.requests_per_minute
}
```

Invalid `RateLimitPolicy` (zero/negative/disabling bounding) or timeout config
(zero/negative/above canonical baseline; route override tighten-only) is
refused at composition startup `validation_error` exact subject
(`rate_limit.requests_per_minute`, `transport.timeout`); no invented default.

### 2.4 Structured logging

```ts
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type RedactedDetailValue = string | number | boolean | null;
export type RedactedDetail = Readonly<Record<string, RedactedDetailValue>>;

export interface ServiceLogRecord {
  readonly level: LogLevel;
  readonly subsystem: 'service-api';
  readonly event: string;
  readonly operation: ServiceOperationId | TransportLogOperation;
  readonly refusal?: ServiceRefusalName;
  readonly correlationId: string;
  readonly requestId: string;
  readonly field?: string;
  readonly subject?: string;
  readonly detail?: RedactedDetail; // serialized <= log_detail_bytes_max
}

export class RedactedLogEmitter {
  constructor(private readonly sink: StructuredLogSink, private readonly limits: LimitsAdapter);
  refusal(input: { readonly level: LogLevel; readonly event: string; readonly operation: ServiceOperationId | TransportLogOperation; readonly refusal: ServiceRefusalName; readonly ids: RequestIds; readonly field?: string; readonly subject?: string; readonly detail?: RedactedDetail }): void;
  event(input: { readonly level: LogLevel; readonly event: string; readonly operation: ServiceOperationId | TransportLogOperation; readonly ids: RequestIds; readonly refusal?: ServiceRefusalName; readonly subject?: string; readonly field?: string; readonly detail?: RedactedDetail }): void;
  redactDetail(input: unknown, allowedKeys: readonly string[]): RedactedDetail;
  assertNeverLogFields(record: ServiceLogRecord): boolean;
  assertOneTimeReturnAbsent(record: ServiceLogRecord, envelope: ServiceEnvelope): boolean;
}
```

`redactDetail` accepts only allowlisted scalar keys, never serializes objects/
arrays/headers/bodies/query values/error objects/stack traces, and drops detail
exceeding `log_detail_bytes_max` (4096 bytes serialized). Never-log list is
`interface.md` §6 invariant 13; one-time return fields are in invariant 4 and
returned exactly once where declared, absent from logs/refusal/health/parity/
subsequent reads; `RepositoryKeyMaterial`/raw keys are never accepted/returned/
logged by service-api. Every refusal path calls `refusal(...)` exactly once;
additive deferral calls `event({event:'backup.deferred', refusal:'upstream_unavailable', ...})`;
partial/retry statuses call `event(...)` with safe step identifiers only.
No blocked-pending interlink result log exists. Log severity: 4xx/refusals `warn`;
`internal_error`/caught exceptions `error`; `licence_boundary_violation` (409)
`warn`.

### 2.5 Composition orchestrators

```ts
export class BackupOrchestrator {
  constructor(private readonly backup: BackupRepositoryPort, private readonly authz: AuthorizationGate, private readonly log: RedactedLogEmitter);
  writeSnapshot(input: ComposeBackupSnapshotInput): Promise<Outcome<SnapshotWriteOutcome>>;
  listSnapshots(input: ComposeListSnapshotsInput): Promise<Outcome<SnapshotPage>>;
  verifySnapshot(input: ComposeVerifySnapshotInput): Promise<Outcome<SnapshotVerification>>;
  pruneSnapshots(input: ComposePruneSnapshotsInput): Promise<Outcome<PruneResult>>;
  // Entry preflight for write/verify/prune is owner key.repository authority
  // (not weaker wiki.write/read; editors refused) via IdentityPort; secondFactor
  // (normalized from identity field name) is forwarded to backup secondFactor
  // and never logged. D-28 repository key capability acquisition/redemption is
  // internal to backup; service-api never calls issue/redeem for backup, never
  // accepts/returns/logs raw key or keyMaterial.
}

export class RestoreQuarantineBarrier {
  // Fail-closed service-api barrier for authorized restore whose publication
  // gate closure or catalog directive apply/reconcile is incomplete; not durable
  // authority and not a second publication truth.
  markBlocked(wikiIds: readonly string[]): void;
  release(wikiId: string): void; // only after backup+catalog+publication gate success
  isBlocked(wikiId: string): boolean;
  blockedWikiIds(): readonly string[];
}

export class RestoreDirectiveMapper {
  // VER-02 explicit validated mapping BackupRepositoryPort.RestoreQuarantineDirective
  // -> CatalogPort.RestoreQuarantineDirective. Requires backup state='quarantined',
  // durable===true, valid persistedAt, non-empty restoreId/affectedWikiIds; exact
  // equality of restoreResult.restoreId/backup.restoreId/authorization.restoreId
  // and restoreResult.affectedWikiIds/backup.affectedWikiIds/authorization.
  // affectedWikiIds; maps directiveId deterministic safe opaque id from restoreId,
  // restoreId preserved, exact affectedWikiIds preserved, issuedBy =
  // restoreAuthorization.restoreAuthorityId, issuedAt = backup.persistedAt,
  // restoreRef = backup.restoreId, sourceWatermark =
  // restoreResult.provenance.watermark. Missing/mismatched catalog field or
  // backup gap -> validation_error field 'restore.quarantine' (or forbidden
  // subject restore.authority for authorization coverage) with no mutation.
  mapToCatalog(backup: RestoreQuarantineDirective, restoreResult: RestoreResult, restoreAuthorization: RestoreAuthorization):
    Outcome<CatalogRestoreQuarantineDirective>;
}

export class RestoreOrchestrator {
  constructor(private readonly backup: BackupRepositoryPort, private readonly catalog: CatalogPort, private readonly publication: PublicationPort, private readonly identity: IdentityPort, private readonly authz: AuthorizationGate, private readonly barrier: RestoreQuarantineBarrier, private readonly log: RedactedLogEmitter);
  restoreStore(input: ComposeRestoreStoreInput): Promise<Outcome<RestoreOrchestrationResult>>;
  getRestoreStatus(input: ComposeGetRestoreStatusInput): Promise<Outcome<RestoreStatus>>;
  reconcileRestore(input: ComposeReconcileRestoreInput): Promise<Outcome<ReconciliationOrchestrationResult>>;
  quarantineWiki(input: ComposeQuarantineWikiInput): Promise<Outcome<CatalogQuarantineState>>;
  // restoreStore: validate whole_store + operatorSessionAuth + caller owner
  // key.repository authority -> backup.verifySnapshot resolves exact
  // affectedWikiIds (manifest fallback [wikiId]) -> IdentityPort
  // .authorizeSystemRestore({sessionRef, restoreId, affectedWikiIds})
  // (malformed/empty/duplicate -> validation_error field affectedWikiIds;
  // local-owner/non-operator/uncovered/expired -> forbidden subject
  // restore.authority before any mutation) -> service-api validates returned
  // RestoreAuthorization (system_operator, active, matching restoreId,
  // unexpired, non-empty unique exact affectedWikiIds; malformed validation_error
  // field restoreAuthorization, mismatch forbidden subject restore.authority) ->
  // PublicationPort.closePublicGatesForRestore({ctx, restoreAuthorization,
  // restoreId, affectedWikiIds}) using identity RestoreAuthorization NEVER local
  // ResolvedAuthority/caller boolean (publication revalidates requireRestoreAuthority;
  // partial -> ok partial gateClosure/barrier, no restoreStore call) ->
  // backup.restoreStore({restoreId, operatorSessionRef, authority, keyAuthorities,
  // secondFactor, ...}) atomically commits record+durable RestoreQuarantineDirective
  // before visibility -> RestoreDirectiveMapper.mapToCatalog(backup.quarantine,
  // restore, restoreAuthorization) validates mapping -> catalog.applyRestore
  // QuarantineDirective({authorization: restoreAuthorization, directive:
  // catalogDirective}) -> partial ok with barrier on failure; complete true only
  // all gates closed and all affected wikis quarantined; no refusal after
  // mutation; no cross-tenant DB transaction atomicity claim.
  // reconcileRestore: owner-only wiki.manage_acl+wiki.write -> getAclRow
  // (null -> wiki_not_found subject acl, barrier stays) -> backup reconcile if
  // needed -> catalog reconcile last -> publication.releaseRestorePublicGate
  // (quarantined/refusal -> partial, barrier stays) -> barrier release only after
  // all three; skips done steps on retry.
}

export class CatalogOrchestrator {
  constructor(private readonly catalog: CatalogPort, private readonly gnosis: GnosisExportPort, private readonly authz: AuthorizationGate);
  rebuild(input: ComposeRebuildCatalogInput): Promise<Outcome<CatalogIndexState>>;
  sync(input: ComposeSyncCatalogInput): Promise<Outcome<CatalogChangeSyncResult>>;
  getState(input: ComposeGetCatalogStateInput): Promise<Outcome<CatalogStateView>>;
  queryPrivate(input: ComposeQueryPrivateInput): Promise<Outcome<CatalogQueryResult>>;
  exportSnapshot(input: ComposeExportSnapshotInput): Promise<Outcome<ExportPullResult>>;
  // export: limit in gnosis_export_page_limit_min..max; direct pull; large docs
  // via pagination; gnosis_export_page_bytes_max not_applicable; inbound request
  // bound json_request_body_bytes_max and total staging bounds remain enforced.
}

export class PublicationOrchestrator {
  constructor(private readonly publication: PublicationPort, private readonly authz: AuthorizationGate, private readonly log: RedactedLogEmitter);
  getState(input: ComposeGetPublicationStateInput): Promise<Outcome<PublicationRecord>>;
  transition(input: ComposeTransitionPublicationInput): Promise<Outcome<PublicationRecord>>;
  reproject(input: ComposeReprojectPublishedInput): Promise<Outcome<PublicationRecord>>;
  checkGate(input: ComposeCheckPublicationGateInput): Promise<Outcome<PublicationGateDecision>>;
  checkPublicGate(input: ComposeCheckPublicPublicationGateInput): Promise<Outcome<PublicationGateDecision>>;
  getPublicFactSheet(input: ComposePublicFactSheetInput): Promise<Outcome<PublicFactSheet>>;
  gateCitation(input: ComposeGateCitationInput): Promise<Outcome<CitationGateDecision>>;
  pullChanges(input: ComposePullPublishedChangesInput): Promise<Outcome<PublishedChangeBatch>>;
  resyncFeed(input: ComposeResyncPublishedFeedInput): Promise<Outcome<FeedBaseline>>;
  pullNotifications(input: ComposePullNotificationBatchesInput): Promise<Outcome<NotificationBatchPage>>;
  // transition forwards to/step/transitionId: request awaiting_confirmation,
  // confirm cancellation_window + publishAfter=confirmedAt+
  // publication_confirm_delay_seconds (86400 default), cancel before publishAfter
  // clears transition, cancel at/after publishAfter -> publication_irreversible
  // subject publication.confirm_delay, complete at/after publishAfter commits
  // published (before -> validation_error field publishAfter), reverse ->
  // publication_irreversible; client-encrypted -> encryption_lift_required.
  // checkPublicGate authority-free four paths; citation never vector_egress.
  // pullChanges real-time outbox (change_event_max_delay_seconds=0); resync
  // explicit baseline without caller since; pullNotifications batched
  // (notification_batch_delay_seconds=300 default) never delays stream; event log
  // bounded rows 10000/bytes 67108864; pruned cursor resync_required;
  // cursor_invalid inert; no blocked-decision policy log or local override.
}

export class DeletionSweepOrchestrator {
  constructor(private readonly publication: PublicationPort, private readonly interlink: InterlinkPort, private readonly deployment: DeploymentLicenceSurface, private readonly authz: AuthorizationGate, private readonly log: RedactedLogEmitter);
  requestDeletion(input: ComposeRequestDeletionInput): Promise<Outcome<DeletionOrchestrationResult>>;
  runSweep(input: ComposeRunDeletionSweepInput): Promise<Outcome<DeletionOrchestrationResult>>;
  finalize(input: ComposeFinalizeWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>>;
  recordTombstonePropagation(input: ComposeRecordTombstonePropagationInput): Promise<Outcome<DeletionSweepStatus>>;
  getStatus(input: ComposeGetDeletionSweepStatusInput): Promise<Outcome<DeletionSweepStatus>>;
  coordinateTenantDeletion(input: ComposeCoordinateTenantDeletionInput): Promise<Outcome<TenantDeletionCoordination>>;
  // finalize: fresh wiki.delete -> publication.finalizeWikiDeletion; pre-window
  // forbidden subject deletion.retention_window no mutation; at/after window
  // publication owns backup generation purge/tenant finalize/rotation; no direct
  // destroyWikiKey/finalizeTenantDeletion.
  // recordTombstonePropagation: fresh wiki.delete -> publication
  // .recordTombstonePropagation({propagation:'propagated'|'recorded_lazy',
  // auditRef required iff lazy}); result exposes truthful tombstonePropagation/
  // completionBlockedBy; no cross-tenant mutation assumption.
  // coordinateTenantDeletion: authorize wiki.delete -> publication
  // requestWikiDeletion/getDeletionSweepStatus -> DeletionSweepStatus ->
  // explicitly call derivePublicationDeletionGate(status) -> pass resulting
  // PublicationDeletionGate to DeploymentLicenceSurface
  // .coordinateTenantDeletionRequest(profile/owner authority) -> identity
  // requestTenantDeletion; helper only gate constructor; no caller gate
  // booleans/parallel type; publication refusal -> zero deployment/identity calls.
  // cleanup: one bounded InterlinkPort.revalidateReferences page returning
  // concrete RevalidateReferencesResult or canonical refusal recorded inertly in
  // ok composite (no tombstone/cursor mutation; no blocked-pending union).
}

export class InterlinkOrchestrator {
  constructor(private readonly interlink: InterlinkPort, private readonly crossInstance: CrossInstanceTransportPort, private readonly authz: AuthorizationGate, private readonly log: RedactedLogEmitter);
  revalidate(input: ComposeInterlinkRevalidationInput): Promise<Outcome<RevalidateReferencesResult>>;
  createLiveLink(input: ComposeInterlinkCommand<CreateLiveLinkInput>): Promise<Outcome<ReferenceRecord>>;
  createCopy(input: ComposeInterlinkCommand<CreateCopyInput>): Promise<Outcome<ReferenceRecord>>;
  continueCopy(input: ComposeInterlinkCommand<ContinueCopyInput>): Promise<Outcome<ReferenceRecord>>;
  resolveReference(input: ComposeInterlinkCommand<ResolveReferenceInput>): Promise<Outcome<ReferenceRecord>>;
  resolveCapabilityLink(input: ComposeCapabilityResolveInput): Promise<Outcome<ResolvedCapabilityLink>>;
  pullLiveUpdate(input: ComposeInterlinkCommand<PullLiveUpdateInput>): Promise<Outcome<PullLiveUpdateResult>>;
  resyncLiveLink(input: ComposeInterlinkCommand<ResyncLiveLinkInput>): Promise<Outcome<ReferenceRecord>>;
  revokeLiveLink(input: ComposeInterlinkCommand<RevokeLiveLinkInput>): Promise<Outcome<ReferenceRecord>>;
  issueCapabilityLinkGrant(input: ComposeInterlinkCommand<IssueCapabilityLinkGrantInput>): Promise<Outcome<CapabilityLinkIssued>>;
  revokeCapabilityLinkGrant(input: ComposeInterlinkCommand<RevokeCapabilityLinkGrantInput>): Promise<Outcome<CapabilityLinkBinding>>;
  listReferences(input: ComposeInterlinkCommand<ListReferencesInput>): Promise<Outcome<ListReferencesResult>>;
  listCapabilityLinkGrants(input: ComposeInterlinkCommand<ListCapabilityLinkGrantsInput>): Promise<Outcome<ListCapabilityLinkGrantsResult>>;
  crossInstanceCatalogPage(input: ComposeCrossInstanceCatalogPageInput): Promise<Outcome<CrossInstanceCatalogPage>>;
  crossInstanceChanges(input: ComposeCrossInstanceChangesInput): Promise<Outcome<CrossInstanceChangePage>>;
  crossInstancePublicGate(input: ComposeCrossInstancePublicGateInput): Promise<Outcome<PublicationGateDecision>>;
  fetchTargetAuthority(input: ComposeFetchTargetAuthorityInput): Promise<Outcome<ResolvedAuthority>>;
  issueCrossTenantCapabilityBinding(input: ComposeIssueCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingIssued>>;
  verifyCrossTenantCapabilityBinding(input: ComposeVerifyCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingResolved>>;
  revokeCrossTenantCapabilityBinding(input: ComposeRevokeCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingRecord>>;
  // VER-04: no blocked-pending union or defensive branch exists in
  // service-api. Every wrapper returns concrete updated result value
  // (ReferenceRecord/ResolvedCapabilityLink/PullLiveUpdateResult/
  // RevalidateReferencesResult) or propagates canonical refusals unchanged
  // (encryption_lift_required, not_published, capability_invalid,
  // capability_revoked, resync_required, cursor_invalid, upstream_unavailable).
  // Cross-instance wrappers require local wiki.read, published-only bounded
  // query/limit/cursor, PublicPublicationGatePath four paths (never citation for
  // vector_egress), exact targetTenantId/bindingScope forwarding; fetchTargetAuthority
  // MCP-carved-out/token never logged. Cross-tenant bindings use identity
  // CrossTenantCapabilityBindingIssued/Resolved/Record and exact bindingId/target
  // tenant/wiki/literal reference/scope; issue/verify/revoke wrapper validates
  // returned binding fields match requested source/target/scope and non-empty
  // bindingId, mismatch -> redacted internal_error no state leak; token once never
  // logged/stored; MCP carved out; never replaces publication gate/stateless JWT.
}

export class SearchOrchestrator {
  constructor(private readonly publication: PublicationPort, private readonly catalog: CatalogPort, private readonly authz: AuthorizationGate, private readonly barrier: RestoreQuarantineBarrier, private readonly log: RedactedLogEmitter);
  queryPrivate(input: ComposeQueryPrivateInput): Promise<Outcome<CatalogQueryResult>>;
  queryPublic(input: ComposeQueryPublicInput): Promise<Outcome<CatalogQueryResult>>;
  // queryPublic: validate shape (wikiId single target key, missing -> validation_
  // error field wikiId; no fan-out/tenant enumeration) -> barrier check
  // (quarantined) -> pre checkPublicAvailability({ctx, wikiId}) record revision
  // (uniform not_published; refusal propagates) -> if includeVectors: authority-
  // free checkPublicPublicationGate({ctx, wikiId, path:'vector_egress'}) real
  // PublicationGateDecision, never citation (refusal propagates, zero catalog)
  // -> queryCatalogPublic (only externally indexable published public-level
  // rows; private contributes nothing) -> post checkPublicAvailability; if
  // refuses/unavailable or revision differs discard entire rows/vectors and
  // return not_published -> return catalog result unchanged with plain integer
  // tier-local total; private wikis are not externally indexed and contribute
  // nothing (`catalog_count_floor` is `not_applicable`). includeVectors=false/omitted
  // disabled-vector control; client-encrypted owner refusal encryption_lift_
  // required propagated.
}

export class DiscoveryOrchestrator {
  constructor(private readonly discovery: DiscoveryPort, private readonly authz: AuthorizationGate, private readonly log: RedactedLogEmitter);
  advertise(input: ComposeAdvertiseWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  withdraw(input: ComposeWithdrawWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  getRecord(input: ComposeGetDiscoveryRecordInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  // advertise explicit advertiseVectors; client-encrypted encryption_lift_
  // required; private/pending/deleting/deleted not_published; withdrawal only
  // deletion state fresh wiki.delete, truthful withdraw_pending/withdrawn.
}

export class SettingsOrchestrator {
  constructor(private readonly gnosis: GnosisExportPort, private readonly authz: AuthorizationGate);
  read(input: ComposeReadSettingsInput): Promise<Outcome<WikiSettingsView>>;
  replace(input: ComposeReplaceSettingInput): Promise<Outcome<SettingsRecord>>;
  retire(input: ComposeRetireSettingInput): Promise<Outcome<RetiredSetting>>;
}

export class IdentityOrchestrator {
  constructor(private readonly identity: IdentityPort, private readonly keyCustody: KeyCustodyPort, private readonly deployment: DeploymentLicenceSurface, private readonly authz: AuthorizationGate, private readonly log: RedactedLogEmitter);
  recoverEscrowKey(input: ComposeRecoverEscrowKeyInput): Promise<Outcome<EscrowRelease>>;
  provisionTenantWiki(input: ComposeProvisionTenantWikiInput): Promise<Outcome<TenantWikiRecord>>;
  liftWikiEncryption(input: ComposeLiftWikiEncryptionInput): Promise<Outcome<WikiEncryptionLift>>;
  issueRepositoryKeyCapability(input: ComposeIssueRepositoryKeyCapabilityInput): Promise<Outcome<ScopedRepositoryKeyCapability>>;
  issueCrossTenantCapabilityBinding(input: ComposeIssueCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingIssued>>;
  verifyCrossTenantCapabilityBinding(input: ComposeVerifyCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingResolved>>;
  revokeCrossTenantCapabilityBinding(input: ComposeRevokeCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingRecord>>;
  // provisioning: bind SessionAuthContext, process ValidatedDeploymentProfile,
  // resolveTenantPlacement (D-21 instanceRevisitPolicy), explicit escrowWrappedKey
  // iff effective client_escrow_wrapped including default (extra material non-
  // escrow validation_error field escrowWrappedKey); forward sessionRef/wikiName/
  // level/hazard/escrowWrappedKey/region directly to provisionTenantWiki; no
  // separate initializeWikiKey call; no hidden key source.
  // liftWikiEncryption: owner wiki.lift_encryption; both confirmations true else
  // validation_error exact field; irreversible public; old client capabilities
  // invalidated; MCP carved out.
  // issueRepositoryKeyCapability: owner key.repository; optional secondFactor
  // required client_escrow_wrapped; returns opaque handle only; raw key/
  // RepositoryKeyMaterial never logged/returned; redeem never exposed/called.
  // cross-tenant bindings: issue owner on public-level source exact target/scope
  // (client-encrypted encryption_lift_required, token once never logged); verify
  // stateful row exact target/scope (capability_invalid/capability_revoked);
  // revoke owner; never replace publication gate or stateless JWT; MCP carved out.
  // Owner-only reads require wiki.manage_acl before IdentityPort/observation;
  // requestTenantDeletion/finalizeTenantDeletion not exposed independently;
  // destroyWikiKey/initializeWikiKey/redeemRepositoryKeyCapability never called.
}

export class DeploymentOrchestrator {
  constructor(private readonly deployment: DeploymentLicenceSurface, private readonly log: RedactedLogEmitter);
  composeDeploymentChecks(input: ComposeDeploymentChecksInput): Promise<Outcome<DeploymentChecksResult>>;
  validateProfile(input: ValidateDeploymentProfileInput): Promise<Outcome<ValidatedDeploymentProfile>>;
  auditProcessSeam(input: AuditProcessSeamInput): Promise<Outcome<ProcessSeamAudit>>;
  runLicenceLint(input: RunLicenceLintInput): Promise<Outcome<LicenceLintReport>>;
  // composeDeploymentChecks accepts only internal OperationContext + profile
  // input; calls validateDeploymentProfile({ctx, profile}) -> auditProcessSeam
  // ({ctx, profile: validated}) -> runLicenceLint({ctx}) against independent
  // evidence source; no caller census/launch/notice/module claim accepted; never
  // external; licence/process/evidence violation licence_boundary_violation (409);
  // malformed validation_error; lint fault redacted internal_error.
}

export class ServiceCompositionFacade implements ServiceComposition {
  constructor(private readonly orchestrators: {
    backup: BackupOrchestrator; restore: RestoreOrchestrator; catalog: CatalogOrchestrator;
    publication: PublicationOrchestrator; deletion: DeletionSweepOrchestrator;
    interlink: InterlinkOrchestrator; search: SearchOrchestrator;
    discovery: DiscoveryOrchestrator; settings: SettingsOrchestrator;
    identity: IdentityOrchestrator; deployment: DeploymentOrchestrator;
  });
  // Exact ServiceComposition methods (interface.md §5.4) incl. composeContinueCopy,
  // composePullNotificationBatches, composeCheckPublicPublicationGate,
  // composeFinalizeWikiDeletion, composeRecordTombstonePropagation,
  // composeCrossInstance*, composeFetchTargetAuthority, composeLiftWikiEncryption,
  // composeIssueRepositoryKeyCapability, composeIssue/Verify/RevokeCrossTenant
  // CapabilityBinding; operation id emitted on logs equals compose* method name;
  // each delegates per interface.md §5.4 mapping. Exact HTTP/MCP bindings from
  // interface.md §5.7; deployment checks internal only.
}
```

### 2.6 Health and parity

```ts
export class HealthService {
  constructor(private readonly profile: ValidatedDeploymentProfile | null, private readonly seamAudit: ProcessSeamAudit | null, private readonly readiness: ReadinessStore, private readonly clock: Clock);
  health(ctx: ExternalOperationContext): Outcome<ServiceHealth>;
  readiness(ctx: ExternalOperationContext): Outcome<ServiceReadiness>;
  // readiness ready:false on licence/process-seam violation; no business calls;
  // no secrets/one-time return fields/counts/paths.
}

export class D4Parity {
  constructor(private readonly profile: ValidatedDeploymentProfile, private readonly registry: readonly RouteRegistryEntry[]);
  report(ctx: ExternalOperationContext): Outcome<ParitySurfaceReport>;
  entries(): readonly D4ParityEntry[];
  isSecurityCarveOut(operation: ServiceOperationId): boolean;
}
```

`ReadinessStore` holds only per-dependency observed state (`ready`/`degraded`/
`unavailable`/`configured`) and optional canonical refusal. `getHealth` does not
call business ports; `getReadiness` makes no mutation and reports profile/
process-seam validity (`ready:false` on `licence_boundary_violation`).
`getParitySurface` reports P1 parity manifest entries, final D4 entries
(`interface.md` §5.7) with exact `httpRoute`/`mcpTool` or carve-out refusal,
`internal_build_operator` for unexposed deployment checks and
`externalSurfaceStatus:'enumerated_final'`; never emits secrets/raw paths.

### 2.7 ServiceSurfacePort implementation (one envelope type)

```ts
export class ServiceSurfaceController implements ServiceSurfacePort {
  constructor(private readonly pipeline: RequestPipeline, private readonly health: HealthService, private readonly parity: D4Parity);
  handleRequest(input: HandleServiceRequestInput): Promise<ServiceEnvelope>;
  getHealth(input: GetHealthInput): Promise<ServiceEnvelope<ServiceHealth>>;
  getReadiness(input: GetReadinessInput): Promise<ServiceEnvelope<ServiceReadiness>>;
  getParitySurface(input: GetParitySurfaceInput): Promise<ServiceEnvelope<ParitySurfaceReport>>;
}
```

## 3. State transitions, invariants and validation order

### 3.1 State transitions

- Transport adapter: raw -> surface derived (`http`/`mcp`; internal/extra
  surface refused `validation_error` field `surface`) -> ids/correlation
  (`correlation_id_bytes_max`) -> raw body bound (`json_request_body_bytes_max`)
  -> JSON parse -> `RawSizeProof`; pre-parse refusal returns `ServiceEnvelope`
  directly, never pipeline. Pipeline: proof verify -> rate limit
  (`rate_limit_requests_per_minute`) -> exact §5.7 route/method/tool
  (`route_not_found`/`method_not_allowed`) -> carve-out (`mcp_not_available`) ->
  authenticate -> authorize (owner-only reads require `wiki.manage_acl`;
  client-encrypted public actions `encryption_lift_required`) -> operation shape
  -> deadline (`request_timeout_seconds`) -> compose -> envelope -> log.
  Pre-flight refusal inert; no stage retains state beyond request.
- Additive backup (`VER-03`): write/verify/prune preflight owner
  `key.repository` authority (not weaker `wiki.write`; editors refused) and
  forward normalized `secondFactor` to backup/identity. `requested -> port
  outcome`; `written` success; `deferred`/additive `upstream_unavailable` ->
  `ok:true` deferred with `backup.deferred`; no repository mutation in deferral;
  snapshot refusals propagate; backup keys internal only (D-28).
- Restore (`D-27`, `VER-01`, `VER-02`, `VER-06`): validate whole_store +
  operatorSessionAuth + caller owner key.repository authority -> backup
  verifySnapshot resolves exact affectedWikiIds (manifest fallback `[wikiId]`)
  -> `IdentityPort.authorizeSystemRestore` covering every affected wiki
  (malformed/empty/duplicate -> validation_error field affectedWikiIds;
  local owner/non-operator/uncovered/expired -> forbidden subject
  restore.authority; no record/activation/publication/catalog/quarantine
  mutation/cross-tenant writes) -> service-api validates returned
  RestoreAuthorization (system_operator, active, matching restoreId, unexpired,
  non-empty unique exact affectedWikiIds; malformed validation_error field
  restoreAuthorization, mismatch forbidden subject restore.authority) ->
  `PublicationPort.closePublicGatesForRestore({ctx, restoreAuthorization,
  restoreId, affectedWikiIds})` with identity RestoreAuthorization NEVER local
  ResolvedAuthority/booleans (partial -> ok partial gateClosure/blockedWikiIds;
  retry before restore) -> backup.restoreStore atomically commits restore record
  + durable backup directive before visibility -> RestoreDirectiveMapper
  validates/maps to catalog RestoreQuarantineDirective preserving restoreId,
  exact affectedWikiIds, durability/persistedAt and required catalog fields
  (directiveId, issuedBy, issuedAt, restoreRef, sourceWatermark); mismatch/gap
  canonical validation_error field restore.quarantine or forbidden subject
  restore.authority coverage, no catalog mutation/barrier kept -> catalog
  .applyRestoreQuarantineDirective({authorization: restoreAuthorization,
  directive: catalogDirective}) -> partial ok + barrier on apply failure;
  complete true only all gates closed and all affected wikis quarantined; never
  refusal after mutation; no cross-tenant DB transaction atomicity claim.
- Reconcile: preflight owner-only `wiki.manage_acl` + `wiki.write` (editor/viewer
  `forbidden` before read); ACL row present (null -> wiki_not_found subject acl,
  barrier stays); backup reconcile if quarantined; catalog reconcile last if
  quarantined; publication.releaseRestorePublicGate (quarantined/refusal ->
  partial, barrier stays); barrier release only after all three; partial returns
  `state:'partial'` `lastRefusal` + `reconcile.partial`; retries skip done step.
- Deletion: `requestWikiDeletion` closes gate/tombstone/initialises steps;
  one bounded interlink revalidation page; sweep fresh-authority idempotent
  skips done, never persists authority, holds `backup_generations`/
  `tenant_deletion_finalize` until at/after `earliestFinalizeAt`; finalize
  pre-window -> `forbidden` subject `deletion.retention_window` no mutation, at/
  after window publication finalizes backup generations/tenant/catalog/key-
  repository rotation; recordTombstonePropagation records propagated/recorded_
  lazy (auditRef required iff lazy) truthfully; status exposes truthful
  `tombstonePropagation`/`completionBlockedBy`; no cross-tenant mutation
  assumption. `coordinateTenantDeletion`: authorize wiki.delete -> publication
  status -> explicitly call `derivePublicationDeletionGate(status)` -> pass
  resulting `PublicationDeletionGate` to deployment-licence before identity
  request; helper only constructor, no caller booleans/parallel type; refusal
  leaves zero deployment/identity calls. Cleanup preserves
  `RevalidateReferencesResult` values or canonical refusals inert/no tombstone/
  cursor mutation; no blocked-pending union exists (`VER-04`).
- Publication: transition `request` -> `confirm` (publishAfter = confirmedAt +
  publication_confirm_delay_seconds default 86400) -> `cancel` before
  publishAfter (clears pendingTransition) or `complete` at/after publishAfter (publishes +
  projects); cancel at/after publishAfter or reverse -> publication_irreversible
  (subject publication.confirm_delay for late cancel); complete before
  publishAfter -> validation_error field publishAfter; client-encrypted ->
  encryption_lift_required. `pullChanges` returns `PublishedChangeBatch` from
  real-time outbox (`change_event_max_delay_seconds=0`, `releasedAt`); bounded
  rows 10000/bytes 67108864; pruned cursor resync_required; malformed/foreign/
  unbound cursor_invalid; no cursor advance on refusal. `resyncFeed` returns
  FeedBaseline with no caller since; refusal leaves stale head/event log
  untouched. `pullNotifications` returns NotificationBatchPage batches with
  deliverAfter = createdAt + notification_batch_delay_seconds (300 default);
  never delays stream. checkPublicGate authority-free four paths; citation never
  vector_egress.
- Public search: barrier check (`quarantined`) -> pre
  `checkPublicAvailability({ctx, wikiId})` recording revision (uniform
  `not_published`) -> if includeVectors: authority-free
  `checkPublicPublicationGate({ctx, wikiId, path:'vector_egress'})` returning
  `PublicationGateDecision`, never citation (refusal propagates, zero catalog) ->
  `queryCatalogPublic` (only externally indexable published public-level rows;
  private contributes nothing) -> post `checkPublicAvailability`; refusal/
  unavailable or revision mismatch discards rows/vectors and returns
  `not_published`. Plain integer tier-local `total` unchanged; private wikis are
  not externally indexed and contribute nothing (`catalog_count_floor` is
  `not_applicable`). `includeVectors:false`/omitted disabled-vector control; client-
  encrypted indexing/projection propagates `encryption_lift_required`.
- Interlink wrappers (`createLiveLink`, `createCopy`, `continueCopy`,
  `resolveReference`, `resolveCapabilityLink`, `pullLiveUpdate`, `resyncLiveLink`,
  `revalidateReferences`) return concrete updated result values; canonical
  refusals propagate unchanged with no mutation; no blocked-pending
  union or defensive log (`VER-04`); live links carry EX-04 real-time outbox/
  batched notification disclosure, copies no liveness/no EX-04/no vectors,
  continueCopy one bounded page, delivery retry bound owner-enforced.
- Cross-instance transport: local authenticated wiki.read; closed query/limit/
  cursor/path shape; published-only outbound transport; public gates four paths
  authority-free, citation never vector_egress; fetchTargetAuthority bounded
  capability token never logged, MCP carved out.
- MCP: security config/unclassified -> `mcp_not_available` before port call;
  exact §5.7 non-security tool names/signatures only; unknown tool
  `route_not_found`; settings policy writes carved out; deployment checks
  internal-only unexposed.
- Provisioning: bound `SessionAuthContext` (never raw sessionRef) + process
  validated profile (`regionPolicy`, `instanceRevisitPolicy` accepted D-21) +
  explicit `escrowWrappedKey` iff effective level `client_escrow_wrapped`
  including default; `resolveTenantPlacement` supplies immutable placement;
  sessionRef/wikiName/level/hazard/escrowWrappedKey/region forwarded directly
  into `IdentityPort.provisionTenantWiki`; no separate initializeWikiKey call,
  no hidden key source.
- Lift/repository key/cross-tenant binding: lift owner wiki.lift_encryption,
  both confirmations true else validation_error exact field, irreversible public,
  old client capabilities invalidated; repository key issue owner key.repository
  with optional second factor required for client_escrow_wrapped, opaque handle
  only, redeem never exposed/called, no raw key/keyMaterial; cross-tenant binding
  issue owner on public-level source exact target/literal reference/scope/
  client-encrypted encryption_lift_required/token once never logged; verify
  stateful row exact target/scope capability_invalid/capability_revoked; revoke
  owner; never replace publication gate/stateless JWT.
- Deployment checks: internal `OperationContext` + `DeploymentProfileInput` only
  -> `validateDeploymentProfile` -> `auditProcessSeam(profile)` ->
  `runLicenceLint(ctx)` against independent evidence; no caller census/launch/
  notice/module claims; fail-closed licence_boundary_violation/validation_error/
  internal_error; never external.

### 3.2 Invariants (implementation checks)

1. No sibling internal file/state/database is imported or read; only declared
   port interfaces (including CrossInstanceTransportPort) and
   DeploymentLicenceSurface are dependencies.
2. Every protected request obtains AuthContext through IdentityPort, binds
   `wikiId === authority.wikiId`, and authorizes declared WikiAction; owner-only
   reads require wiki.manage_acl before identity read/port call; restore also
   requires operator SessionAuthContext + authorizeSystemRestore covering every
   affected wiki (local owner never suffices).
3. One-time returns vs never-log/no-refusal/subsequent-read: DeviceEnrollment
   deviceToken, capability grant token, capability-link/cross-tenant binding
   token, AuthenticatedSession sessionRef, EscrowRelease wrappedKey,
   TenantRecord databaseId returned exactly once to authorized caller where
   declared; never logged/refusal/health/parity/subsequent reads/stored.
   ScopedRepositoryKeyCapability opaque handle only; RepositoryKeyMaterial never
   accepted/returned/logged; redeemRepositoryKeyCapability internal to backup.
   All other credentials/tokens/cookies/capability material/keys/paths/bodies/
   upstream payloads/stack traces never logged or returned in refusals/subsequent
   reads.
4. Every refusal uses exactly one canonical P1 ServiceRefusalName incl.
   snapshot/licence/route/method/settings-conflict/encryption_lift_required;
   status from refusals.json; internal_error catches every thrown port/internal
   exception with no uncaught throw/unhandled rejection.
5. Pre-flight refusal leaves state unchanged; post-mutation partial failures
   return ok:true status/partial with canonical lastRefusal values.
6. Additive backup deferral never an error; direct unavailable calls return
   upstream_unavailable; timeout direct upstream_unavailable, additive deferred.
7. Whole-store restore only; D-27 exact (`VER-01`/`VER-02`/`VER-06`): operator
   authorizeSystemRestore covering every affected wiki (malformed/empty/duplicate
   validation_error field affectedWikiIds; local owner/non-operator/uncovered/
   expired forbidden subject restore.authority) before mutation; service-api
   validates returned RestoreAuthorization (validation_error field
   restoreAuthorization malformed; forbidden subject restore.authority mismatch);
   publication closePublicGatesForRestore receives identity RestoreAuthorization
   (never local ResolvedAuthority); backup record+durable directive committed
   before visibility; validated mapping to catalog RestoreQuarantineDirective
   preserving restoreId/exact affectedWikiIds/durable persistedAt/required fields
   (mismatch/gap validation_error field restore.quarantine or forbidden coverage,
   no mutation); catalog directive applied with active authorization; pending
   steps barrier quarantined; reconcile backup -> catalog ->
   releaseRestorePublicGate -> barrier; missing ACL wiki_not_found/private; no
   cross-tenant transaction atomicity claim.
8. Publication sole gate/state authority (D-18/D-19/D-25/D-30): two-step
   transition request/confirm/cancel/complete with publishAfter confirmedAt +
   publication_confirm_delay_seconds default 86400; cancel before publishAfter
   clears, late cancel/reverse publication_irreversible, complete before
   publishAfter validation_error publishAfter; client-encrypted
   encryption_lift_required; public search pre/post checkPublicAvailability +
   revision compare/discard; vector uses authority-free checkPublicPublicationGate
   vector_egress never citation; change events real-time outbox 0s and
   notifications batched 300s default separate; event log rows 10000/bytes
   67108864, pruned cursor resync_required, malformed cursor_invalid; resync
   baseline explicit; no cache/retention/cadence override; no second truth/raw
   projection/index/delete exposure.
9. Deletion cleanup bounded one interlink page/call returning
   `RevalidateReferencesResult` or canonical refusal recorded inertly in
   `interlinkRefusal` on ok composite (no tombstone/cursor mutation; no
   blocked-pending union); fresh authority per
   sweep/finalize/record/withdraw/retry; no stored authority/token; finalize
   pre-window forbidden subject deletion.retention_window no mutation, at/after
   window publication finalizes; recordTombstonePropagation propagated/recorded_
   lazy with auditRef iff lazy; status truthful tombstonePropagation/
   completionBlockedBy; coordinateTenantDeletion derivePublicationDeletionGate
   -> deployment-licence -> identity; no caller booleans/parallel gate.
10. Bounds use canonical limits only; D-17/D-18/D-19/D-30 values read from
    limits.json; gnosis_export_page_bytes_max and catalog_count_floor are
    not_applicable (no per-page byte cap; private wikis are not externally
    indexed and contribute nothing; plain integer tier-local totals); no
    invented numeric default or parameterised-limit seam.
11. Health/readiness/parity contain no secrets/raw paths/payloads/counts/one-time
    return fields and mutate nothing; D4 security carve-out fails closed;
    readiness false on licence_boundary_violation.
12. All accepted decisions D-17..D-30 are fixed and cannot be overridden;
    no decision marker remains; D-20 absence EX-05; D-21 shared-cluster
    DB-per-tenant instanceRevisitPolicy; D-22 pagination; D-23 private wikis not
    externally indexed and contribute nothing (`catalog_count_floor` is
    `not_applicable`); D-24 final surface; D-25 backup-only/lift;
    D-26 cross-instance/gates/bindings; D-27 restore; D-28 key capability;
    D-29 tombstone/completion; D-30 event log.
13. External context surface derived only by adapters; internal rejected at
    external boundary validation_error field surface; raw bytes parsed only by
    adapters and pipeline verifies RawSizeProof; exact §5.7 route/tool binding and
    unknown route/tool route_not_found/method_not_allowed.
14. Deployment checks accept internal OperationContext + DeploymentProfileInput
    only, call validateDeploymentProfile -> auditProcessSeam(profile) ->
    runLicenceLint(ctx) against independent evidence; no caller census/launch/
    notice/module claims; never external; licence/process/evidence violations
    licence_boundary_violation; malformed validation_error; lint fault redacted
    internal_error.
15. Provisioning forwards explicit escrowWrappedKey directly into
    IdentityPort.provisionTenantWiki for client_escrow_wrapped including default;
    no post-provision initializeWikiKey call, no hidden key source; regionPolicy/
    instanceRevisitPolicy placement immutable; owner-only reads enforce
    wiki.manage_acl before identity read/port call; backup write/verify/prune and
    restore caller preflight owner key.repository authority (not weaker
    wiki.write; editors refused) and forward normalized secondFactor to backup/
    identity (never logged); lift/repository-key/cross-tenant binding exact per
    contract including identity bindingId/exact target fields; redeem/raw key
    never exposed.

### 3.3 Validation order and log/refusal contract

Validation order fixed (see `detailed-plan.md` §1.2): adapter pre-parse (surface
derivation -> ids/correlation -> body bound -> JSON parse -> `RawSizeProof`) ->
pipeline proof verify -> rate limit -> exact route/method/tool
(`route_not_found`/`method_not_allowed`) -> MCP carve-out -> authenticate ->
authorize (owner-only reads; operator restore authority) -> operation
shape/bounds -> deadline(`request_timeout_seconds`) -> compose -> envelope -> log.

For every malformed/invalid input the boundary:

1. returns one canonical refusal from ServiceRefusalName with field/subject where
   applicable and canonical status from refusals.json;
2. emits one ServiceLogRecord with level (`warn` 4xx/deferral, `error`
   internal_error), subsystem:'service-api', event
   (`request.refused`/`request.rate_limited`/`request.internal_error`),
   operation (ServiceOperationId compose* name or transport.preparse/route.resolve/
   startup.compose), refusal, correlationId, requestId, field/subject,
   allowlisted redacted detail `<= log_detail_bytes_max`;
3. performs no state mutation before refusal and never throws.

Happy path mutates only through owning port; additive deferral logs
`backup.deferred`; partial/incomplete cleanup logs redacted events with safe ids;
one-time returns asserted returned once and absent from logs/refusal envelopes/
health/parity/subsequent reads. Never-log enforced by
`RedactedLogEmitter.redactDetail`/`assertNeverLogFields`/`assertOneTimeReturnAbsent`
and unit anchors `API-UT-02`, `API-UT-25`, `API-UT-27`, `API-UT-28`,
`API-UT-35`, `API-UT-55`, `API-UT-61`, `API-UT-71`-`API-UT-80` plus new anchors.

## 4. Attack-vector mapping (design-level)

| AV | Component design control | Unit test anchors |
| --- | --- | --- |
| AV-01 | Adapter/pipeline log redaction (`log_detail_bytes_max`), never-log list, one-time return split, refusal envelope no detail/stack/path, secret-free health/parity, no raw key/keyMaterial/redeem | API-UT-02, API-UT-25, API-UT-27, API-UT-28, API-UT-55, API-UT-61, API-UT-73, API-UT-76, API-UT-92, API-UT-95 |
| AV-02 | IdentityPort authority binding, wikiId===authority.wikiId, wiki_not_found mismatch, owner-only wiki.manage_acl reads, operator restore authority coverage, no sibling DB access | API-UT-26, API-UT-40, API-UT-41, API-UT-61, API-UT-76, API-UT-93, API-UT-96 |
| AV-03 | Public search pre/post checkPublicAvailability + revision compare, barrier, uniform not_published, no private oracle/fallback, authority-free public vector gate, client-encrypted encryption_lift_required, no fan-out | API-UT-14, API-UT-18, API-UT-41, API-UT-43, API-UT-45, API-UT-58, API-UT-67, API-UT-69, API-UT-70, API-UT-80, API-UT-83, API-UT-84, API-UT-93, API-UT-95 |
| AV-04 | Plain tier-local integer totals unchanged (D-23 `catalog_count_floor` is `not_applicable`), no private contribution, no local recomputation, no counts in health/publication/parity, vector control | API-UT-13, API-UT-14, API-UT-59, API-UT-69, API-UT-80 |
| AV-05 | Capability token only via IdentityPort.verifyCapabilityGrant/InterlinkPort and cross-tenant binding rows, bounded/one-time return/never logged, revocation propagated | API-UT-38, API-UT-39, API-UT-61, API-UT-62, API-UT-69, API-UT-92, API-UT-94 |
| AV-06 | Publication two-step transition typed results, request/confirm/cancel/complete, late cancel/reverse publication_irreversible, no publish before publishAfter, D-25 encryption_lift_required, D-24 carve-out | API-UT-16, API-UT-17, API-UT-49, API-UT-60, API-UT-84, API-UT-93, API-UT-94 |
| AV-07 | Pre/post availability revision-check public search, deletion request/sweep/finalize/record propagation, publication-derived tenant deletion gate, bounded interlink cleanup, restore gate closure + quarantine barrier, no residual fallback | API-UT-19, API-UT-20, API-UT-45, API-UT-58, API-UT-67, API-UT-70, API-UT-83, API-UT-85, API-UT-90, API-UT-96, API-UT-97, API-UT-98 |
| AV-08 | Discovery only via DiscoveryPort, explicit advertiseVectors, client-encrypted encryption_lift_required, private not_published, withdrawal truthful | API-UT-23, API-UT-47, API-UT-60, API-UT-84 |
| AV-09 | Live-link disclosure unchanged, copy no liveness/no EX-04, bounded revalidation/continueCopy, cross-instance public gate/transport, concrete updated interlink result values, canonical refusals inert/no blocked union | API-UT-19, API-UT-21, API-UT-22, API-UT-46, API-UT-88, API-UT-89, API-UT-90, API-UT-91, API-UT-94, API-UT-95, API-UT-99 |
| AV-10 | Adapter raw bound/parse/surface/correlation bytes/proof, closed shape, canonical limits/timeout/rate, exact route/method/tool refusals, catch throws, no unbounded loops, no per-page byte cap/large docs paginated | API-UT-02, API-UT-05, API-UT-24, API-UT-26, API-UT-31, API-UT-32, API-UT-33, API-UT-34, API-UT-35, API-UT-36, API-UT-42, API-UT-46, API-UT-48, API-UT-51, API-UT-52, API-UT-54, API-UT-55, API-UT-57, API-UT-63, API-UT-64, API-UT-66, API-UT-71, API-UT-72, API-UT-73, API-UT-74, API-UT-78, API-UT-81, API-UT-99 |
| AV-11 | Cursor errors/resync_required propagated, no restart/append, resyncPublishedFeed baseline reset no stale state, event log rows/bytes bounds owner-enforced, pruned cursor resync, export total staging owner-enforced, pagination handles large docs | API-UT-12, API-UT-15, API-UT-36, API-UT-50, API-UT-63, API-UT-65, API-UT-78, API-UT-82, API-UT-89 |
| AV-12 | D-27 exact operator authorizeSystemRestore covering every affected wiki (forbidden subject restore.authority before mutation); RestoreAuthorization validated and passed to publication closePublicGatesForRestore (never local authority); backup durable directive validated-mapped to catalog RestoreQuarantineDirective preserving restoreId/exact affectedWikiIds/persistedAt/required fields; catalog apply before visibility; barrier; reconcile order; missing ACL private; no cross-tenant atomicity | API-UT-08, API-UT-09, API-UT-10, API-UT-43, API-UT-44, API-UT-67, API-UT-68, API-UT-76, API-UT-81, API-UT-96, API-UT-97, API-UT-98, API-UT-104 |
| AV-13 | Backup verify/list/prune/restore propagate snapshot refusals; no content/key logged; D-28 backup scoped capability internal; no raw key/redeem exposure | API-UT-04, API-UT-06, API-UT-07, API-UT-08, API-UT-56, API-UT-75, API-UT-92 |
| AV-14 | Internal deployment checks profile-only independent evidence -> licence_boundary_violation/validation_error/internal_error; parity/health safe | API-UT-01, API-UT-03, API-UT-29, API-UT-54, API-UT-77, API-UT-86, API-UT-87 |
| AV-15 | Gnosis access only via GnosisExportPort, no import/direct wire/compile, owner limits propagated, large docs paginated | API-UT-15, API-UT-29, API-UT-56, API-UT-78 |
| AV-16 | Device/session token bounds, auth via IdentityPort, one-time return/never logged, bound SessionAuthContext, revoked/expired refused; operator restore session | API-UT-25, API-UT-37, API-UT-61, API-UT-62, API-UT-76, API-UT-81 |
| AV-17 | Fail-closed MCP carve-out before port call, internal surface rejection, final §5.7 exact tool bindings, security HTTP-only mcp_not_available, deployment checks internal-only/unexposed, unknown tool route_not_found | API-UT-03, API-UT-30, API-UT-53, API-UT-64, API-UT-71, API-UT-99 |
| AV-18 | Real-time outbox stream 0s + batched notifications 300s default separate; no cache/delay/cadence/retention override; event log rows 10000/bytes 67108864; pruned cursor resync; concrete interlink result types/canonical refusals only (no blocked union/policy log) | API-UT-18, API-UT-20, API-UT-60, API-UT-65, API-UT-80, API-UT-82, API-UT-84, API-UT-89, API-UT-91 |

Full attack-surface narrative, batteries and accepted exceptions are in
`L3/attack-surface.md`.

## Post-freeze additive peer gateway design

`PeerTransportHandler` (constructed by `createServiceApi`, dispatched by the
Node HTTP server before user-route resolution) owns `/v1/peer/published/...`.
It validates peer auth (default `authorization: Bearer`, constant-time compare;
startup rejects partial auth config; absent token refuses unless explicit
`allowUnauthenticatedPeer: true`), contract version, closed bodies and bounds,
and emits canonical peer envelopes with version header for every pre-parse and
operation failure. Public no-oracle refusals are normalized to exactly
`{ok:false,refusal:'not_published'}` with no field/subject differences.
Operation handlers use `PublicationPort` public gates/availability/tombstone/
`pullPublicPublishedChanges`/`getPublicPublishedFeedBaseline` with pre/post
revision fences, `CatalogPort.queryCatalogPublic` with closed item
reconstruction, and `IdentityPort.verifyCrossTenantCapabilityBinding` /
`resolveCrossTenantTargetAuthority` for capability exact-target checks and
purpose-bound viewer authority. Tests: `tests/service-api/peer-routes.test.ts`.
AV mappings: AV-02/03/05/10/17; ATK-E2E-02/05/07/09.
