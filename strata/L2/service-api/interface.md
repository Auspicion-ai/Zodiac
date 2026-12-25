# L2 — `service-api` interface contract

**Component:** `service-api` (prefix `API`, wave 6)
**Provides:** `ServiceSurfacePort`
**Consumes:** `IdentityPort`, `KeyCustodyPort`, `GnosisExportPort`,
`BackupRepositoryPort`, `CatalogPort`, `PublicationPort`, `DiscoveryPort`,
`InterlinkPort`, `CrossInstanceTransportPort`, and the non-port
`DeploymentLicenceSurface` module contract
**Authority:** Canonical facts live in `strata/canonical/contracts.json`,
`refusals.json`, `limits.json`, `registry.json` and `decisions.json`; binding
rulings live in `strata/L1/decisions.md`. This document defines the boundary
surface within those facts and does not restate the censuses.

> **External surface status — FINAL (`D-24`, accepted 2026-12-23).**
> HTTP JSON API is the canonical backend surface. Every P1 external HTTP method
> and route and every non-security P1 MCP tool with its exact signature is
> enumerated in §5.7 and `ServiceOperationId` remains the closed operation set.
> Security configuration is HTTP-only and returns `mcp_not_available`
> fail-closed on MCP; deployment/licence/operator checks are build/operator
> internal and unexposed. Acceptance of `D-17`–`D-30` fixes all behaviors below;
> no decision marker remains open, and no caller input can override an accepted
> policy or canonical limit.

## 1. Boundary and goals

`service-api` is the composition root and the external service surface for
Zodiac:

- **One external envelope.** All external calls arrive as a request envelope
  carrying a correlation id and request id, pass through authentication and
  authorization through `IdentityPort`, and leave as a canonical success or
  refusal envelope. HTTP status mapping is read from canonical
  `strata/canonical/refusals.json`; no status table is duplicated here.
- **Composition root only.** Cross-component flows are orchestrated exclusively
  through the declared provider ports and the `DeploymentLicenceSurface` module
  contract. `service-api` never imports or reads sibling internals, never keeps
  a second publication truth, never writes catalog private/public tables
  directly, never indexes private wikis externally, never interprets Gnosis settings
  values and never links the Gnosis engine.
- **Authentication and authorization boundary.** Requests present a
  credential (`device_token`, `capability_token` or a session reference already
  issued by `IdentityPort`). `service-api` resolves `ResolvedAuthority` through
  `IdentityPort` and checks the required `WikiAction` with
  `IdentityPort.authorizeAction`; sibling ports receive resolved authority only,
  never raw tokens, cookies, session material or request bodies.
- **Canonical refusal and structured redacted log envelope.** Every refusal uses
  exactly one canonical P1 refusal name owned by `service-api` and emits one
  structured boundary log with canonical fields. Client responses never carry
  stack traces, raw host paths, secrets, credentials, request bodies or
  internal detail. The never-log list is in §6 invariant 12 and in
  `detailed-plan.md` §7.
- **D4 parity and security carve-out.** Every P1 feature is available in both
  managed and self-instantiated deployments (`D-01`). Parity is evaluated at the
  shell (`docs/gnosis-required-contract.md` §4). Security configuration
  (credentials, keys/escrow, accounts/devices/second factors, OIDC links, ACL,
  capability grants, tenant lifecycle, deployment/licence/process posture and
  policy writes) has no MCP form: any such invocation on `surface: 'mcp'`
  returns `mcp_not_available` with no port call and no mutation.
- **Additive degradation for remote clients.** The additive backup path returns
  a recorded deferral, never an error (`D-15`, `EX-02`). Direct client calls
  whose required upstream is unavailable still return `upstream_unavailable`;
  remote local-only fallback is shell-side and is not faked here.
- **Bounded transport.** JSON request bodies are bounded by canonical
  `json_request_body_bytes_max`; pagination uses canonical
  `api_page_size_default`/`api_page_size_max`; capability and device token
  lengths are bounded by canonical limits; rate limiting uses a configured
  policy and the canonical `rate_limited` refusal. No invented numbers or
  canonical key names appear in this design.
- **Orchestrated flows.** Backup/restore + quarantine, sync/catalog rebuild,
  publication/deletion sweep with interlink cleanup, public search routing with
  publication-gate consultation, Solomon discovery calls, and deployment/licence
  health/parity checks are composed here across declared ports only.

Out of scope: tenant/ACL/key storage and grant rows (`identity-tenancy`);
Gnosis wire calls, watermark discipline and settings validation (`gnosis-sync`);
repository format, encryption, chunking, snapshot and restore mechanics
(`backup`); RLS tables, external private-wiki exclusion, public projection and query
execution (`catalog`); publication state machine, deletion sweep steps and
Solomon transport (`publication`); reference storage and live-link delivery
(`interlink`); deployment profile, licence lint and redaction baseline
(`deployment-licence`); P3 crawl/mine/embedding features (`EX-07`, `EX-05`).

## 2. Use cases

| Use case | Flow | Boundary |
| --- | --- | --- |
| UC-1 Authenticated external request | Request envelope → correlation/request ids → bounds/rate limit → auth via `IdentityPort` → authorize → composition → envelope | All errors canonical; never-log list enforced |
| UC-2 Backup snapshot orchestration | `composeBackupSnapshot` with direct or additive posture; additive upstream/repository failure is a deferred value, not an error | `D-15`, `EX-02`; `AV-10`, `AV-13` |
| UC-3 Restore and quarantine orchestration | `composeRestoreStore` accepts only `whole_store`; obtains operator `authorizeSystemRestore` authority covering every affected wiki (`affectedWikiIds` from verified snapshot manifest); unauthorized/uncovered restore refuses `forbidden` (`subject: 'restore.authority'`) before any mutation; closes publication gates and applies durable catalog quarantine directive before visibility; partial gate/quarantine apply uses fail-closed barrier | `D-08`, `D-16`, `D-27`, `EX-06`; `quarantined`; `AV-12` |
| UC-4 Reconcile restore | Owner-only `wiki.manage_acl` plus `wiki.write` preflight, ACL read, release backup quarantine then catalog quarantine last; retry skips completed steps | `D-08`; missing ACL stays private and quarantined; editor/viewer `forbidden` |
| UC-5 Rebuild/sync catalog | `composeRebuildCatalog` and `composeSyncCatalog`; `resync_required`/`cursor_invalid` propagate with no mutation and caller rebuilds | `D-05`, `D-13`; `AV-11` |
| UC-6 Publish and reproject | `composeTransitionPublication` wires `request`→`confirm`→`cancel`/`complete` with `publication_confirm_delay_seconds` default 86400 and publishes only at/after `publishAfter`; client-encrypted publication refused `encryption_lift_required`; `composeReprojectPublished` delegates | `D-03`, `D-18`, `D-25`, `D-30`; `publication_irreversible`; `AV-06` |
| UC-7 Deletion request and sweep orchestration | Request deletion, run sweep with fresh authority per attempt, finalize at/after `retention_window_days` default 30, record truthful tombstone propagation, compose bounded interlink revalidation pages | `D-17`, `D-29`; `forbidden` `subject: 'deletion.retention_window'` pre-window; `EX-03`; `AV-07`, `AV-09`, `AV-18` |
| UC-8 Public and private search routing | Public search calls `checkPublicAvailability` before **and after** `queryCatalogPublic`, compares `publicationRevision`, queries only externally indexable published `public`-level rows with plain tier-local integer `total`, and uses authority-free `checkPublicPublicationGate` for `vector_egress`; client-encrypted indexing/publication refuses `encryption_lift_required`; private search requires `wiki.read` | `D-06`, `D-23`, `D-25`, `D-26`; `AV-03`, `AV-04`, `AV-07` |
| UC-9 Interlink cleanup/revalidation | `composeInterlinkRevalidation` composes bounded `InterlinkPort.revalidateReferences`; wrappers delegate including `continueCopy`; cross-instance transport and durable-tombstone revalidation are consumed through declared ports | `D-03`, `D-26`, `D-29`, `EX-04`; `AV-05`, `AV-09` |
| UC-10 Solomon discovery calls | `composeAdvertiseWiki` (explicit `advertiseVectors`), `composeWithdrawWiki`, `composeGetDiscoveryRecord` delegate only to `DiscoveryPort` | `D-14`; `not_published`; `AV-08` |
| UC-11 Deployment/licence health and parity | Startup profile validation/process-seam audit via `DeploymentLicenceSurface`; build/operator checks internal-only and unexposed; parity reports P1 parity/D4 carve-out/final surface | `D-01`, `D-07`, `D-24`; `licence_boundary_violation`; `AV-14`, `AV-17` |
| UC-12 MCP security-configuration carve-out | Security-configuration operation on `surface: 'mcp'` refuses `mcp_not_available` before any port call; internal surface rejected at external boundary | D4 carve-out; no mutation; `AV-17` |
| UC-13 Escrow/provisioning disclosure | `composeRecoverEscrowKey` propagates `escrow_factor_required`/`key_unavailable`; provisioning accepts bound session/profile/explicit escrow material and discloses no-escrow hazard; `composeIssueRepositoryKeyCapability` returns opaque scoped capability only; redemption is never exposed | `D-02`, `D-25`, `D-28`; narrow `EX-01`; `AV-01`, `AV-05` |
| UC-14 Malformed/invalid input refusal | Malformed envelope/body/route/method/limit/credential/cursor/capability returns canonical refusal (`validation_error`, `route_not_found`, `method_not_allowed`, `cursor_invalid`, etc.), one redacted log, no mutation, no throw | `AV-10`, `AV-16`; `ATK-E2E-07` |
| UC-15 Health and readiness | Unauthenticated liveness/read-only readiness reports no secrets, raw host paths, tokens or aggregate counts | Observability; `AV-01` |
| UC-16 Additive deferral recorded | Additive backup deferral emits redacted deferral log and returns `status: 'deferred'` | `D-15`, `EX-02` |
| UC-17 External surface/context derivation | Adapters derive HTTP/MCP surface, enforce raw byte bound/parse/ids/correlation bytes; `surface: 'internal'` rejected at external boundary | `validation_error` (`field:'surface'`); `AV-10`, `AV-17` |
| UC-18 Encryption lift, cross-instance and notification surfaces | `composeLiftWikiEncryption` performs owner-only irreversible lift with hazard/irreversible confirmation; cross-tenant binding issue/verify/revoke and `CrossInstanceTransportPort` wrappers consume published-only gates/tombstones; `composePullNotificationBatches` serves batched notifications separately from the real-time outbox stream | `D-19`, `D-25`, `D-26`, `D-29`, `D-30`; `encryption_lift_required`; no invented policy |

## 3. Provided and consumed surfaces

**Provided port** (canonical ID from `contracts.json` `providerPorts`):

- `ServiceSurfacePort` — external HTTP JSON API and ruled non-security MCP
  tools with the canonical auth, refusal and log envelopes, health/readiness
  and parity surface. The final HTTP route and MCP tool enumeration is in §5.7;
  the security carve-out is fail-closed.

**Consumed canonical ports** (declared dependency interfaces only; types are
imported and never redefined):

- `IdentityPort` (owner `identity-tenancy`) — authentication
  (`authenticateDeviceToken`, `authenticateLocalAccount`,
  `authenticateOidcCallback`), authority resolution
  (`resolveAuthority`), authorization (`authorizeAction`), capability
  verification (`verifyCapabilityGrant`), and composition wrappers for the
  declared identity operations. `service-api` receives `ResolvedAuthority`
  only; sessions/tokens/credentials stay inside the boundary and are never
  logged.
- `KeyCustodyPort` (owner `identity-tenancy`) — `releaseEscrowKey` only through
  `composeRecoverEscrowKey` after `key.recover` authorization; metadata posture
  is read through `DeploymentLicenceSurface` where applicable. `service-api`
  never initializes or destroys keys and never sees plaintext per-wiki keys.
- `GnosisExportPort` (owner `gnosis-sync`) — direct export reads
  (`pullExportSnapshot`) and opaque settings pass-through
  (`readWikiSettings`, `replaceSettingRecord`, `retireSettingKey`).
  `service-api` does not call `/changes` directly; change-feed consumption
  belongs to catalog/publication/interlink ports.
- `BackupRepositoryPort` (owner `backup`) — snapshot write/list/verify/prune,
  whole-store restore, restore status and reconciliation.
- `CatalogPort` (owner `catalog`) — rebuild, change sync, private/public query,
  catalog state read and restore quarantine/reconcile. `service-api` never
  exposes raw `projectPublicCatalog`, `indexCatalogItems` or
  `deleteWikiCatalog` as tenant-editable operations.
- `PublicationPort` (owner `publication`) — publication state/transition,
  gate checks, public citation/fact-sheet lookups, published change feed,
  deletion request/sweep/status.
- `DiscoveryPort` (owner `publication`) — Solomon advertise/withdraw/read; no
  other advertisement path exists.
- `InterlinkPort` (owner `interlink`) — reference and capability-link
  operations, `continueCopy`, update delivery/resync and bounded
  `revalidateReferences` cleanup composition.
- `CrossInstanceTransportPort` (owner `interlink`) — outbound published-only
  target catalog/change fetch, authority-free public gate checks and target
  authority resolution; consumed through the composition boundary and never an
  inbound push channel.

**Consumed non-port module contract:**

- `DeploymentLicenceSurface` (owner `deployment-licence`; no canonical
  `providerPorts` ID per `registry.json` `provides: []`) — deployment profile
  validation, tenant placement, provisioning observation, key/escrow posture,
  escrow recovery reference, rotation/deletion posture, licence lint,
  process-seam audit and discovery-evidence audit. `service-api` composes it at
  the composition root as required by `deployment-licence/interface.md` §7.

**Never consumed:** sibling internal modules, sibling databases, Gnosis engine
code or a linked import (`D-07`), a second publication flag, or a direct
catalog table. No dependency cycle or back-edge is created.

## 4. Owned paths and planned modules

Design-phase owned directory: `strata/L2/service-api/` and its `L3/`.
Planned implementation module layout (design only; no code is authored here):

```text
service-api/
  ports/service-surface-port.ts     public ServiceSurfacePort and envelopes
  ports/composition-operations.ts   exported composition operation signatures
  transport/http-json-adapter.ts    HTTP JSON request/response adapter (final §5.7 routes)
  transport/mcp-adapter.ts          MCP surface adapter (final §5.7 non-security tools)
  transport/route-registry.ts       frozen operation -> HTTP route/MCP tool binding registry
  transport/request-bounds.ts       json_request_body_bytes_max and closed-shape checks
  transport/rate-limiter.ts         configured RateLimitPolicy seam, rate_limited
  transport/refusal-envelope.ts     Outcome -> ServiceEnvelope (SuccessEnvelope | RefusalEnvelope)
  auth/request-auth.ts              credential verification and ResolvedAuthority binding
  auth/authorization-gate.ts        IdentityPort.authorizeAction adapter
  auth/security-carveout.ts         MCP security-configuration classifier (mcp_not_available)
  auth/session-context.ts           server-side session/capability context (never logged)
  composition/backup-orchestrator.ts       snapshot write/list/verify/prune + deferral
  composition/restore-orchestrator.ts      whole-store restore, quarantine, reconcile
  composition/catalog-orchestrator.ts      rebuild, change sync, state, queries
  composition/publication-orchestrator.ts  state, transition, projection, gates, feed
  composition/deletion-sweep-orchestrator.ts request/run/status + interlink cleanup
  composition/interlink-orchestrator.ts    reference/cleanup pass-through composition
  composition/search-orchestrator.ts       public/private search routing and gate probe
  composition/discovery-orchestrator.ts    Solomon advertise/withdraw/read wrappers
  composition/settings-orchestrator.ts     opaque settings pass-through
  composition/identity-orchestrator.ts     auth and identity wrapper dispatch
  composition/deployment-orchestrator.ts   profile, health, parity, licence checks
  composition/authority-supplier.ts        fresh authority requirement for retries
  parity/d4-parity.ts               D4 parity entries and security carve-out matrix
  health/health-service.ts          liveness, readiness, redacted dependency posture
  logging/redacted-log.ts           canonical structured log emission and redaction
  errors/refusal-mapping.ts         canonical refusal lookup and inert results
  bounds/limits-adapter.ts          canonical limit reads (no invented limits)
```

No sibling may read these internal modules; integration crosses only the
declared port and module surfaces.

## 5. Public types and port operations

Composition/port operations return `Outcome<T>` (resolved promises:
`Promise<Outcome<T>>`); `ServiceSurfacePort` operations return the single
external `ServiceEnvelope<T>` union (`SuccessEnvelope<T> | RefusalEnvelope`)
across success and refusal. A refusal carries exactly one canonical P1 refusal
name. HTTP status mapping is read from canonical
`strata/canonical/refusals.json` by `transport/refusal-envelope.ts`; no local
status table is defined.

```ts
// Imported from declared dependency interfaces; NOT redefined here:
// identity-tenancy: IdentityPort, KeyCustodyPort, OperationContext, Surface,
//   ResolvedAuthority, IdentityRefusalName, Principal, AuthMethod, Role,
//   WikiAction, EncryptionLevel, CapabilityBindingScope, AccountRecord, AuthenticatedSession,
//   DeviceEnrollment, DeviceRecord, SecondFactorRecord, SecondFactorProof,
//   SecondFactorMethod, OidcLinkRecord, TenantWikiRecord, TenantRecord,
//   AclRow, AclLookup, AclRemoval, CapabilityGrantRecord,
//   CapabilityGrantIssued, CapabilityGrantResolved, EscrowRelease, KeyRecord,
//   WikiEncryptionLift, RestoreAuthorization, CrossTenantCapabilityBindingRecord,
//   CrossTenantCapabilityBindingIssued, CrossTenantCapabilityBindingResolved,
//   RepositoryKeyOperation, ScopedRepositoryKeyCapability, RepositoryKeySource
// gnosis-sync: GnosisExportPort, ExportPullInput, ExportPullResult,
//   WikiSettingsView, SettingsRecord, ReplaceSettingInput, RetireSettingInput,
//   RetiredSetting, FeedCursor, SyncRefusalName
// backup: BackupRepositoryPort, WriteSnapshotInput, SnapshotWriteOutcome,
//   SnapshotRecord, SnapshotSummary, SnapshotPage, SnapshotVerification,
//   SnapshotProvenanceManifest, ExpectedProvenance, PruneSnapshotsInput,
//   PruneResult, RestoreStoreInput, RestoreResult, RestoreStatus,
//   RestoreQuarantineDirective, ReconcileRestoreInput, RestoreReconciliation,
//   RepositoryId, SnapshotId, SnapshotCursor, RestoreId, BackupPosture,
//   BackupRefusalName
// catalog: CatalogPort, RebuildCatalogInput, IndexCatalogState,
//   SyncCatalogChangesInput, CatalogChangeSyncResult, CatalogQuerySpec,
//   CatalogQueryResult, CatalogCursor, CatalogStateView,
//   CatalogDeletionState, CatalogQuarantineState,
//   RestoreQuarantineDirective as CatalogRestoreQuarantineDirective, CatalogRefusalName
// publication: PublicationPort, DiscoveryPort, PublicationState,
//   PublicationRecord, PublicationGatePath, PublicPublicationGatePath,
//   PublicationGateDecision, CitationGateDecision, PublicFactSheet,
//   PublishedChangeBatch, NotificationBatchPage, FeedBaseline,
//   PublicationPendingTransition, PublicationTransitionStep,
//   DiscoveryAdvertisementRecord, PublicAvailabilityDecision,
//   CheckPublicAvailabilityInput, ResyncPublishedFeedInput,
//   DeletionSweepStatus, PublicationDeletionGate, PublicationTombstoneRecord,
//   RestoreGateClosureDirective, ReleaseRestorePublicGateResult,
//   derivePublicationDeletionGate, PublicationRefusalName
// interlink: InterlinkPort, CreateLiveLinkInput,
//   CreateCopyInput, ContinueCopyInput, ResolveReferenceInput,
//   ResolveCapabilityLinkInput, PullLiveUpdateInput, ResyncLiveLinkInput,
//   RevokeLiveLinkInput, RevalidateReferencesInput, RevalidateReferencesResult,
//   IssueCapabilityLinkGrantInput, RevokeCapabilityLinkGrantInput,
//   ListReferencesInput, ListReferencesResult, ListCapabilityLinkGrantsInput,
//   ListCapabilityLinkGrantsResult, ReferenceRecord, ResolvedCapabilityLink,
//   PullLiveUpdateResult, CapabilityLinkIssued, CapabilityLinkBinding,
//   InterlinkCursor, CopyQuerySpec, PublishedCursor, TargetEndAccess,
//   CrossInstanceTransportPort, CrossInstanceCatalogPage, CrossInstanceChangePage,
//   InterlinkRefusalName
// deployment-licence: DeploymentLicenceSurface, DeploymentMode,
//   ValidatedDeploymentProfile, DeploymentProfileInput, ParityManifestEntry,
//   LicenceLintReport, ProcessSeamAudit, TenantPlacement, InstanceRevisitPolicy,
//   TenantProvisioningObservation, KeyEscrowPosture, DeletionRotationPosture,
//   TenantDeletionCoordination, DiscoveryWithdrawalEvidence,
//   DiscoveryEvidenceVerdict, StructuredLogRecord, DeploymentRefusalName
import type {
  IdentityPort,
  KeyCustodyPort,
  OperationContext,
  ResolvedAuthority,
  Principal,
  AuthMethod,
  WikiAction,
  EncryptionLevel,
  CapabilityBindingScope,
  SecondFactorProof,
  AccountRecord,
  AuthenticatedSession,
  DeviceEnrollment,
  DeviceRecord,
  SecondFactorRecord,
  OidcLinkRecord,
  TenantWikiRecord,
  TenantRecord,
  AclRow,
  AclLookup,
  AclRemoval,
  CapabilityGrantRecord,
  CapabilityGrantIssued,
  EscrowRelease,
  KeyRecord,
  WikiEncryptionLift,
  RestoreAuthorization,
  CrossTenantCapabilityBindingRecord,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingResolved,
  RepositoryKeyOperation,
  ScopedRepositoryKeyCapability,
} from '../identity-tenancy/interface';
import type {
  BackupPosture,
  ExpectedProvenance,
  RestoreResult,
  RestoreStatus,
  RestoreQuarantineDirective,
  RestoreReconciliation,
  SnapshotId,
  SnapshotCursor,
  SnapshotPage,
  SnapshotVerification,
  SnapshotWriteOutcome,
  RestoreId,
  RepositoryId,
  PruneResult,
} from '../backup/interface';
import type {
  FeedCursor,
  ExportPullResult,
  WikiSettingsView,
  SettingsRecord,
  RetiredSetting,
} from '../gnosis-sync/interface';
import type {
  CatalogQuerySpec,
  CatalogCursor,
  CatalogQueryResult,
  CatalogIndexState,
  CatalogChangeSyncResult,
  CatalogStateView,
  CatalogQuarantineState,
  RestoreQuarantineDirective as CatalogRestoreQuarantineDirective,
} from '../catalog/interface';
import type {
  PublicationPort,
  DiscoveryPort,
  PublicationState,
  PublicationRecord,
  PublicationGatePath,
  PublicPublicationGatePath,
  PublicationGateDecision,
  CitationGateDecision,
  PublicFactSheet,
  PublishedChangeBatch,
  NotificationBatchPage,
  FeedBaseline,
  PublicationTransitionStep,
  DiscoveryAdvertisementRecord,
  PublicAvailabilityDecision,
  DeletionSweepStatus,
  PublicationDeletionGate,
  PublicationTombstoneRecord,
  RestoreGateClosureDirective,
  ReleaseRestorePublicGateResult,
  PublicationRefusalName,
} from '../publication/interface';
import type {
  InterlinkPort,
  CrossInstanceTransportPort,
  CreateLiveLinkInput,
  CreateCopyInput,
  ContinueCopyInput,
  ResolveReferenceInput,
  ResolveCapabilityLinkInput,
  PullLiveUpdateInput,
  ResyncLiveLinkInput,
  RevokeLiveLinkInput,
  RevalidateReferencesInput,
  RevalidateReferencesResult,
  IssueCapabilityLinkGrantInput,
  RevokeCapabilityLinkGrantInput,
  ListReferencesInput,
  ListReferencesResult,
  ListCapabilityLinkGrantsInput,
  ListCapabilityLinkGrantsResult,
  ReferenceRecord,
  ResolvedCapabilityLink,
  PullLiveUpdateResult,
  CapabilityLinkIssued,
  CapabilityLinkBinding,
  InterlinkCursor,
  CopyQuerySpec,
  PublishedCursor,
  TargetEndAccess,
  CrossInstanceCatalogPage,
  CrossInstanceChangePage,
} from '../interlink/interface';
import { derivePublicationDeletionGate } from '../publication/interface';
import type {
  DeploymentLicenceSurface,
  DeploymentMode,
  ValidatedDeploymentProfile,
  DeploymentProfileInput,
  ParityManifestEntry,
  InstanceRevisitPolicy,
  LicenceLintReport,
  ProcessSeamAudit,
  KeyEscrowPosture,
  DeletionRotationPosture,
  TenantDeletionCoordination,
  DiscoveryEvidenceVerdict,
} from '../deployment-licence/interface';

// Canonical P1 refusals owned by service-api (strata/canonical/refusals.json).
// P3 refusal names are not emitted in P1 and no P3 route exists (EX-07).
export type ServiceRefusalName =
  | 'validation_error'
  | 'unauthenticated'
  | 'forbidden'
  | 'licence_boundary_violation'
  | 'wiki_not_found'
  | 'route_not_found'
  | 'method_not_allowed'
  | 'snapshot_not_found'
  | 'snapshot_integrity_failed'
  | 'snapshot_conflict'
  | 'not_published'
  | 'encryption_lift_required'
  | 'publication_irreversible'
  | 'capability_invalid'
  | 'capability_revoked'
  | 'key_unavailable'
  | 'escrow_factor_required'
  | 'quarantined'
  | 'resync_required'
  | 'cursor_invalid'
  | 'upstream_unavailable'
  | 'rate_limited'
  | 'payload_too_large'
  | 'settings_ownership_conflict'
  | 'mcp_not_available'
  | 'internal_error';

export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: ServiceRefusalName;
      readonly field?: string;
      readonly subject?: string;
    };
```

### 5.1 Request, response, refusal and correlation envelopes (one transport contract)

**Transport ownership is unambiguous:** HTTP/MCP adapters own raw byte capture,
the `json_request_body_bytes_max` bound, JSON parsing, closed envelope-shape
validation, `requestId` assignment, correlation-id acceptance/fallback,
`correlation_id_bytes_max` enforcement and surface derivation. A pre-parse
failure is converted by the adapter into the same `ServiceEnvelope` refusal
shape without entering the pipeline. On success the adapter passes the parsed
request plus a `RawSizeProof` to `ServiceSurfacePort.handleRequest`; the
pipeline trusts only that proof and never re-parses raw bytes. All
`ServiceSurfacePort` operations return the same `ServiceEnvelope<T>` union.

```ts
export type ExternalSurface = 'http' | 'mcp';
export type ServiceHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

// External context is narrowed: adapters derive surface from transport and the
// external boundary rejects any attempt to supply surface: 'internal'.
export interface ExternalOperationContext {
  readonly requestId: string;
  readonly correlationId: string;
  readonly surface: ExternalSurface;
}

// Server-side/internal contexts (build/operator tooling only) still use the
// declared OperationContext surface:'internal'; they are never accepted from an
// external transport.
export type ServiceRequestContext = ExternalOperationContext;

export interface RawHttpRequest {
  readonly bytes: Uint8Array;
  readonly declaredLength?: number;
  readonly inboundCorrelationId?: string;
  readonly headers?: Readonly<Record<string, string>>; // never logged
}

export interface RawMcpInvocation {
  readonly bytes: Uint8Array;
  readonly declaredLength?: number;
  readonly inboundCorrelationId?: string;
  readonly toolName?: string; // checked against final §5.7 MCP tools; never logged verbatim
  readonly arguments?: unknown; // treated as body; never logged
}

// Proof produced only by the transport adapter after it bounded and parsed the
// raw body. The pipeline rejects missing/mismatched/over-bound proofs.
export interface RawSizeProof {
  readonly rawBytes: number;
  readonly maxBytes: number; // canonical json_request_body_bytes_max
  readonly bounded: true;
  readonly parsed: true;
}

export type AuthCredential =
  | { readonly kind: 'device_token'; readonly token: string }
  | { readonly kind: 'session'; readonly sessionRef: string }
  | { readonly kind: 'capability_token'; readonly token: string; readonly wikiId: string };

export interface PaginationInput {
  readonly limit?: number; // integer in [1, api_page_size_max]; default api_page_size_default
  readonly cursor?: string; // opaque cursor; owning port returns cursor_invalid when malformed
}

// Closed operation identifiers; each maps one-to-one to a ServiceComposition
// method, orchestrator method and final §5.7 HTTP route/MCP binding (where
// external). Internal-only deployment checks have no external binding.
export type ServiceOperationId =
  | 'composeBackupSnapshot'
  | 'composeListSnapshots'
  | 'composeVerifySnapshot'
  | 'composePruneSnapshots'
  | 'composeRestoreStore'
  | 'composeGetRestoreStatus'
  | 'composeReconcileRestore'
  | 'composeQuarantineWiki'
  | 'composeRebuildCatalog'
  | 'composeSyncCatalog'
  | 'composeGetCatalogState'
  | 'composeQueryPrivate'
  | 'composeQueryPublic'
  | 'composeExportSnapshot'
  | 'composeReadSettings'
  | 'composeReplaceSetting'
  | 'composeRetireSetting'
  | 'composeGetPublicationState'
  | 'composeTransitionPublication'
  | 'composeReprojectPublished'
  | 'composeCheckPublicationGate'
  | 'composePublicFactSheet'
  | 'composeGateCitation'
  | 'composePullPublishedChanges'
  | 'composeResyncPublishedFeed'
  | 'composePullNotificationBatches'
  | 'composeCheckPublicPublicationGate'
  | 'composeRequestDeletion'
  | 'composeRunDeletionSweep'
  | 'composeFinalizeWikiDeletion'
  | 'composeRecordTombstonePropagation'
  | 'composeGetDeletionSweepStatus'
  | 'composeCoordinateTenantDeletion'
  | 'composeInterlinkRevalidation'
  | 'composeCreateLiveLink'
  | 'composeCreateCopy'
  | 'composeContinueCopy'
  | 'composeResolveReference'
  | 'composeResolveCapabilityLink'
  | 'composePullLiveUpdate'
  | 'composeResyncLiveLink'
  | 'composeRevokeLiveLink'
  | 'composeIssueCapabilityLinkGrant'
  | 'composeRevokeCapabilityLinkGrant'
  | 'composeListReferences'
  | 'composeListCapabilityLinkGrants'
  | 'composeCrossInstanceCatalogPage'
  | 'composeCrossInstanceChanges'
  | 'composeCrossInstancePublicGate'
  | 'composeFetchTargetAuthority'
  | 'composeAdvertiseWiki'
  | 'composeWithdrawWiki'
  | 'composeGetDiscoveryRecord'
  | 'composeRecoverEscrowKey'
  | 'composeProvisionTenantWiki'
  | 'composeLiftWikiEncryption'
  | 'composeIssueRepositoryKeyCapability'
  | 'composeIssueCrossTenantCapabilityBinding'
  | 'composeVerifyCrossTenantCapabilityBinding'
  | 'composeRevokeCrossTenantCapabilityBinding'
  | 'composeDeploymentChecks' // internal build/operator only; never external route
  | 'composeCreateLocalAccount'
  | 'composeAuthenticateLocalAccount'
  | 'composeAuthenticateOidcCallback'
  | 'composeLinkOidcSubject'
  | 'composeEnrollDevice'
  | 'composeRevokeDevice'
  | 'composeEnrollSecondFactor'
  | 'composeRevokeSecondFactor'
  | 'composeGetTenantRecord'
  | 'composeSetWikiAclRow'
  | 'composeRevokeWikiAclRow'
  | 'composeGetAclRow'
  | 'composeIssueCapabilityGrant'
  | 'composeRevokeCapabilityGrant'
  | 'composeGetKeyRecord';

// Exact operation ids used on transport/pre-parse/startup logs when no
// composition method is resolved. They are not external routes/tools.
export type TransportLogOperation =
  | 'transport.preparse'
  | 'route.resolve'
  | 'startup.compose';

export interface ParsedServiceRequest {
  readonly ctx: ExternalOperationContext;
  readonly operation: ServiceOperationId;
  readonly method: ServiceHttpMethod;
  readonly credential?: AuthCredential; // never logged
  readonly targetWikiId?: string;
  readonly params?: Readonly<Record<string, unknown>>; // closed per operation; never logged
  readonly body?: unknown; // never logged
  readonly pagination?: PaginationInput;
  readonly receivedAt: string; // deterministic clock/time seam
}

// Alias retained for prose readability; it is the parsed request only.
export type ServiceRequest = ParsedServiceRequest;

export interface SuccessEnvelope<T = unknown> {
  readonly ok: true;
  readonly value: T;
  readonly correlationId: string;
  readonly requestId: string;
}

// Client-facing refusal. No detail, stack, raw path, token, body or internal
// error is present. httpStatus is looked up from canonical refusals.json.
export interface RefusalEnvelope {
  readonly ok: false;
  readonly refusal: ServiceRefusalName;
  readonly httpStatus: number;
  readonly field?: string;
  readonly subject?: string;
  readonly correlationId: string;
  readonly requestId: string;
}

// The single envelope type returned by every ServiceSurfacePort operation,
// success or refusal.
export type ServiceEnvelope<T = unknown> = SuccessEnvelope<T> | RefusalEnvelope;

export interface HandleServiceRequestInput {
  readonly request: ParsedServiceRequest;
  readonly rawProof: RawSizeProof;
}
```

Transport and correlation contract:

- **Adapters derive surface.** `HttpJsonAdapter` sets `surface: 'http'`;
  `McpAdapter` sets `surface: 'mcp'`. External payloads have no `surface` key;
  a payload/context attempting `surface: 'internal'` (or any non-external
  surface, or an extra `surface` field) is refused at the external boundary with
  `validation_error`, `field: 'surface'`, with no pipeline/port call and no
  mutation. Internal `OperationContext` with `surface: 'internal'` exists only
  for build/operator composition and is never accepted from transport.
- **Adapters own pre-parse.** Raw bytes are checked against
  `json_request_body_bytes_max` before JSON parsing; oversize returns
  `payload_too_large` (`field: 'body'`) via the envelope factory. Malformed JSON
  returns `validation_error` (`field: 'body'`). The adapter records a
  `RawSizeProof` only when bytes are within bound and parsed; pipeline rejects
  absent/forged/mismatched proofs with `validation_error` (`field: 'rawProof'`).
- **Ids.** `requestId` is generated once per inbound request by the adapter and
  is unique per request. `correlationId` is accepted from transport metadata
  only when its UTF-8 byte length is `<= correlation_id_bytes_max` and it
  matches the adapter's safe opaque-id grammar; otherwise a new correlation id is
  generated. An absent/invalid/oversize inbound correlation id never refuses the
  request and its raw value is never logged.
- Both ids appear in every `ServiceEnvelope` and every structured log record.
- Pre-parse refusals log with operation `transport.preparse`; route/method
  resolution logs with operation `route.resolve`; startup composition logs with
  `startup.compose`. No raw body, invalid header, token or route tool string is
  logged.

### 5.2 Authentication context and request authentication

```ts
export interface AuthContext {
  readonly principal: Principal; // accountId, authMethod, optional deviceId
  readonly authority: ResolvedAuthority; // opaque authorityRef; never logged
  readonly authMethod: AuthMethod;
  readonly sessionRef?: string; // server-side session reference; never logged
  readonly capabilityGrantId?: string; // server-side grant id; never logged
}

// Bound session context produced by the auth pipeline for pre-provisioning
// operations; never accepted as raw request input.
export interface SessionAuthContext {
  readonly ctx: ExternalOperationContext;
  readonly principal: Principal;
  readonly authMethod: AuthMethod;
  readonly sessionRef: string; // server-held bound session; never logged
  readonly expiresAt?: string;
}

export interface AuthenticateRequestInput {
  readonly ctx: ExternalOperationContext;
  readonly credential: AuthCredential;
  readonly targetWikiId?: string; // required for authority-scoped operations
}

export interface AuthorizeOperationInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly action: WikiAction;
  readonly resource?: string;
}
```

Authentication rules:

- Missing credential for a protected operation is `unauthenticated`.
- `device_token`: token length `<= device_token_bytes_max`; length/shape
  violation is `unauthenticated`; otherwise `IdentityPort.authenticateDeviceToken`
  obtains a session reference and `resolveAuthority` binds the target wiki.
- `session`: `resolveAuthority` validates the server-side session reference and
  binds the target wiki; an invalid/expired session is `unauthenticated`.
  `RequestAuthenticator.bindSession` returns `SessionAuthContext` for
  provisioning before any wiki exists.
- `capability_token`: length `<= capability_token_bytes_max`; malformed/oversize
  is `capability_invalid`; `IdentityPort.verifyCapabilityGrant` binds the target
  wiki. Unknown/tampered token is `capability_invalid`; revoked/expired row is
  `capability_revoked`.
- `authorizeAction` is always called with the resolved authority for the
  operation's declared `WikiAction`. A mismatched/invisible wiki is
  `wiki_not_found` (no cross-tenant existence oracle); missing role/scope on a
  visible wiki is `forbidden`.
- Owner-only identity reads (`getAclRow`, `getTenantRecord`, provisioning
  observation) require the owner-only `wiki.manage_acl` action at the outer
  gate before the identity read; editor/viewer callers receive `forbidden`
  before any read/port call. Provisioning observation uses
  `DeploymentLicenceSurface.verifyTenantProvisioning` as the dedicated
  observation rather than a weak preflight.
- **Secret handling split.** Credential/token/session/authority/capability
  material is never logged, never placed in error/refusal envelopes, never
  returned on subsequent reads/health/parity, and never stored by `service-api`.
  The only one-time return fields are enumerated in §6 invariant 3; each is
  returned exactly once to its authenticated/authorized caller where explicitly
  defined and is absent from logs, refusal envelopes and later reads.

### 5.3 `ServiceSurfacePort` operations

```ts
export interface GetHealthInput {
  readonly ctx: ExternalOperationContext;
}

export interface ServiceHealth {
  readonly status: 'ok' | 'degraded';
  readonly checkedAt: string;
  readonly deploymentMode: DeploymentMode;
  readonly parityClass: 'P1-PARITY';
  readonly dependencies: Readonly<Record<ServiceDependencyName, DependencyHealth>>;
}

export type ServiceDependencyName =
  | 'identity-tenancy'
  | 'gnosis-sync'
  | 'backup'
  | 'catalog'
  | 'publication'
  | 'interlink'
  | 'deployment-licence';

export interface DependencyHealth {
  readonly state: 'ready' | 'degraded' | 'unavailable' | 'configured';
  readonly lastRefusal?: ServiceRefusalName;
}

export interface GetReadinessInput {
  readonly ctx: ExternalOperationContext;
}

export interface ServiceReadiness {
  readonly ready: boolean;
  readonly checkedAt: string;
  readonly profileValid: boolean;
  readonly processSeam: 'separate_unmodified_process' | 'invalid';
  readonly dependencies: Readonly<Record<ServiceDependencyName, DependencyHealth>>;
}

export interface GetParitySurfaceInput {
  readonly ctx: ExternalOperationContext;
}

export type McpToolName =
  | 'health.get'
  | 'readiness.get'
  | 'parity.get'
  | 'backup.snapshot.write'
  | 'backup.snapshot.list'
  | 'backup.snapshot.verify'
  | 'backup.snapshot.prune'
  | 'restore.store'
  | 'restore.status'
  | 'restore.reconcile'
  | 'restore.quarantine'
  | 'catalog.rebuild'
  | 'catalog.sync'
  | 'catalog.state'
  | 'catalog.query.private'
  | 'catalog.query.public'
  | 'export.snapshot'
  | 'settings.read'
  | 'publication.state'
  | 'publication.transition'
  | 'publication.reproject'
  | 'publication.gate'
  | 'publication.public.factSheet'
  | 'publication.public.citationGate'
  | 'publication.public.gate'
  | 'publication.changes.pull'
  | 'publication.changes.resync'
  | 'publication.notifications.pull'
  | 'deletion.request'
  | 'deletion.sweep.run'
  | 'deletion.status'
  | 'deletion.finalize'
  | 'deletion.tombstonePropagation.record'
  | 'interlink.revalidate'
  | 'interlink.liveLink.create'
  | 'interlink.copy.create'
  | 'interlink.copy.continue'
  | 'interlink.reference.resolve'
  | 'interlink.capabilityLink.resolve'
  | 'interlink.liveUpdate.pull'
  | 'interlink.liveLink.resync'
  | 'interlink.liveLink.revoke'
  | 'interlink.reference.list'
  | 'crossInstance.published.catalogPage'
  | 'crossInstance.published.changes'
  | 'crossInstance.published.gate'
  | 'discovery.advertise'
  | 'discovery.withdraw'
  | 'discovery.get';

export type McpForm = 'not_available_security_carve_out' | 'exposed';
export type ExternalBindingKind = 'http_json' | 'internal_build_operator';

export interface D4ParityEntry {
  readonly operationClass: string; // logical class mapped to final route/tool below
  readonly availability: 'managed_and_self_instantiated';
  readonly parityClass: 'P1-PARITY' | 'P1-EXTERNAL';
  readonly externalBinding: ExternalBindingKind;
  readonly httpMethod?: ServiceHttpMethod;
  readonly httpRoute?: string;
  readonly mcpForm: McpForm;
  readonly mcpTool?: McpToolName;
  readonly refusal?: 'mcp_not_available';
}

export interface ParitySurfaceReport {
  readonly deploymentMode: DeploymentMode;
  readonly licence: 'AGPL-3.0-only';
  readonly featureParity: readonly ParityManifestEntry[];
  readonly d4: readonly D4ParityEntry[];
  readonly securityCarveOutRule: 'security_configuration_has_no_mcp_form';
  readonly securityCarveOutRefusal: 'mcp_not_available';
  readonly externalSurfaceStatus: 'enumerated_final';
}

export interface ServiceSurfacePort {
  handleRequest(
    input: HandleServiceRequestInput,
  ): Promise<ServiceEnvelope>;

  getHealth(input: GetHealthInput): Promise<ServiceEnvelope<ServiceHealth>>;

  getReadiness(input: GetReadinessInput): Promise<ServiceEnvelope<ServiceReadiness>>;

  getParitySurface(
    input: GetParitySurfaceInput,
  ): Promise<ServiceEnvelope<ParitySurfaceReport>>;
}
```

`handleRequest` dispatches `surface: 'http'` or `surface: 'mcp'` parsed
requests (with adapter-produced `RawSizeProof`) through the same pipeline and
always returns `ServiceEnvelope`. The frozen route registry in §5.7 maps every
`ServiceOperationId` to its exact HTTP method/path and, where non-security, its
exact MCP tool name and signature. Unknown route/operation or unknown tool
returns canonical `route_not_found` (404); wrong method returns
`method_not_allowed` (405); security-configuration operations return
`mcp_not_available` on MCP before any port call or mutation; `surface:'internal'`
is rejected at the adapter.

### 5.4 Composition operations (core orchestration)

`ServiceComposition` is an exported module contract of `service-api` (not a new
canonical provider port). Every operation returns `Promise<Outcome<T>>`, emits
the canonical boundary refusal log on refusal, and mutates no state on a
pre-flight refusal.

```ts
export interface ComposeBackupSnapshotInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string; // must equal auth.authority.wikiId
  readonly repositoryId?: RepositoryId;
  readonly posture: BackupPosture; // 'direct' or 'additive' (no hidden default)
  readonly expectedPreviousSnapshotId?: SnapshotId | null;
  readonly secondFactor?: SecondFactorProof; // owner second factor for D-28 client_escrow_wrapped; never logged; forwarded to backup secondFactor
}

export interface ComposeListSnapshotsInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly cursor?: SnapshotCursor;
  readonly limit?: number; // integer [1, api_page_size_max]; default api_page_size_default
}

export interface ComposeVerifySnapshotInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly snapshotId: SnapshotId;
  readonly expectedProvenance?: ExpectedProvenance;
  readonly secondFactor?: SecondFactorProof; // owner second factor for D-28 verify capability; never logged; forwarded to backup secondFactor
}

export interface ComposePruneSnapshotsInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly snapshotIds: readonly SnapshotId[]; // explicit_snapshots only
  readonly expectedLatestSnapshotId?: SnapshotId | null;
  readonly secondFactor?: SecondFactorProof; // owner second factor for D-28 prune capability; never logged; forwarded to backup secondFactor
}

export interface ComposeRestoreStoreInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext; // caller authority for wikiId (owner/key authority for D-28)
  readonly wikiId: string;
  readonly repositoryId?: RepositoryId;
  readonly restoreId: RestoreId; // system-restore authorization and idempotent replay id
  readonly snapshotId: SnapshotId;
  readonly scope: 'whole_store'; // only supported scope; per-wiki import absent (EX-06)
  readonly operatorSessionAuth: SessionAuthContext; // pipeline-bound operator-kind session; never raw sessionRef
  readonly keyAuthorities?: readonly ResolvedAuthority[]; // per-affected-wiki owner key.repository authorities; never fabricated
  readonly secondFactor?: SecondFactorProof; // owner factor for D-28 capability; never logged; identity field name; forwarded directly to backup secondFactor (legacy backup field escrowProof maps one-to-one to secondFactor)
}

export interface QuarantineStepResult {
  readonly wikiId: string;
  readonly state: 'quarantined' | 'pending' | 'refused';
  readonly refusal?: ServiceRefusalName;
  readonly publicExposureBlocked: boolean; // true for pending/refused until reconcile/barrier release
}

export interface RestoreOrchestrationResult {
  readonly restore?: RestoreResult; // absent while public-gate closure is still incomplete
  readonly restoreAuthorization: RestoreAuthorization; // operator/system authority covering every affected wiki
  readonly gateClosure: RestoreGateClosureDirective; // publication gates closed for every affected wiki
  readonly quarantine: readonly QuarantineStepResult[];
  readonly complete: boolean; // true iff every affected wiki is quarantined and all gates closed
  // Fail-closed barrier: every wiki not proven quarantined stays blocked from
  // public search until reconciled under valid authority.
  readonly blockedWikiIds: readonly string[];
}

export interface ComposeGetRestoreStatusInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly restoreId: RestoreId;
}

export interface ComposeReconcileRestoreInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly restoreId: RestoreId;
}

export interface ReconciliationOrchestrationResult {
  readonly restoreId: RestoreId;
  readonly wikiId: string;
  readonly state: 'reconciled' | 'partial';
  readonly backupState: 'reconciled' | 'pending';
  readonly catalogQuarantine: 'released' | 'quarantined';
  readonly publicGate: 'released' | 'closed';
  readonly lastRefusal?: ServiceRefusalName;
}

export interface ComposeQuarantineWikiInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly restoreRef?: string; // opaque restore reference; never a host path
}

export interface ComposeRebuildCatalogInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeSyncCatalogInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly since?: FeedCursor;
}

export interface ComposeGetCatalogStateInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeQueryPrivateInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly query: CatalogQuerySpec;
  readonly limit?: number;
  readonly cursor?: CatalogCursor;
}

export interface ComposeQueryPublicInput {
  readonly ctx: ExternalOperationContext;
  readonly auth?: AuthContext; // optional public caller; gate consultation below
  readonly wikiId: string;
  readonly query: CatalogQuerySpec;
  readonly limit?: number;
  readonly cursor?: CatalogCursor;
  readonly includeVectors?: boolean; // default false; D-06 vector-egress gate
}

export interface ComposeExportSnapshotInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly limit?: number; // [gnosis_export_page_limit_min, gnosis_export_page_limit_max]
}

export interface ComposeReadSettingsInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeReplaceSettingInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly settingKey: string;
  readonly schemaId: string;
  readonly version: number;
  readonly value: Readonly<Record<string, unknown>>; // opaque; never logged
}

export interface ComposeRetireSettingInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly settingKey: string;
  readonly schemaId: string;
}

export interface ComposeGetPublicationStateInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeTransitionPublicationInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly to: 'private' | 'published'; // reverse refuses publication_irreversible
  readonly step: PublicationTransitionStep; // request -> confirm -> cancel or complete
  readonly transitionId?: string; // required for confirm/cancel/complete
}

export interface ComposeReprojectPublishedInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeCheckPublicationGateInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly path: PublicationGatePath;
}

export interface ComposePublicFactSheetInput {
  readonly ctx: ExternalOperationContext;
  readonly wikiId: string; // authority-free public lookup; uniform not_published
}

export interface ComposeGateCitationInput {
  readonly ctx: ExternalOperationContext;
  readonly wikiId: string;
}

export interface ComposePullPublishedChangesInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly since?: FeedCursor;
  readonly limit?: number;
}

export interface ComposeResyncPublishedFeedInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext; // wiki.read authority
  readonly wikiId: string;
}

export interface ComposePullNotificationBatchesInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly limit?: number;
}

export interface ComposeCheckPublicPublicationGateInput {
  readonly ctx: ExternalOperationContext;
  readonly wikiId: string; // authority-free; no target authority
  readonly path: PublicPublicationGatePath; // searchability | reference | citation | vector_egress
}

export interface ComposeRequestDeletionInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly interlinkLimit?: number; // bounded first cleanup page
}

export interface ComposeRunDeletionSweepInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext; // fresh wiki.delete authority on every call
  readonly wikiId: string;
  readonly interlinkCursor?: InterlinkCursor;
  readonly interlinkLimit?: number;
}

export interface DeletionOrchestrationResult {
  readonly sweep: DeletionSweepStatus; // truthful tombstonePropagation/completionBlockedBy from publication
  // One bounded RevalidateReferencesResult page, or absent/refusal recorded in
  // interlinkRefusal (no tombstone/cursor mutation).
  readonly interlinkCleanup?: RevalidateReferencesResult;
  readonly interlinkNextCursor?: InterlinkCursor;
  readonly interlinkRefusal?: ServiceRefusalName;
}

export interface ComposeFinalizeWikiDeletionInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext; // fresh wiki.delete authority
  readonly wikiId: string;
}

export interface ComposeRecordTombstonePropagationInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext; // fresh wiki.delete authority
  readonly wikiId: string;
  readonly propagation: 'propagated' | 'recorded_lazy';
  readonly auditRef?: string; // required iff propagation = 'recorded_lazy'
}

export interface ComposeGetDeletionSweepStatusInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

// Cross-component tenant deletion coordination: service-api calls publication's
// derivePublicationDeletionGate(status) on the DeletionSweepStatus returned by
// PublicationPort.requestWikiDeletion/getDeletionSweepStatus, then passes the
// resulting publication-owned PublicationDeletionGate to
// DeploymentLicenceSurface.coordinateTenantDeletionRequest before identity
// requestTenantDeletion. The helper is the only gate constructor; caller-supplied
// gate booleans or a parallel gate type are never accepted.
export interface ComposeCoordinateTenantDeletionInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext; // wiki.delete authority; deployment-licence revalidates owner role
  readonly profile: ValidatedDeploymentProfile;
  readonly wikiId: string; // must equal auth.authority.wikiId
}

export interface ComposeInterlinkRevalidationInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly limit?: number;
  readonly cursor?: InterlinkCursor;
}

export interface ComposeAdvertiseWikiInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly advertiseVectors: boolean; // required; explicit local opt-out
}

export interface ComposeWithdrawWikiInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeGetDiscoveryRecordInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
}

export interface ComposeRecoverEscrowKeyInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly secondFactor?: SecondFactorProof; // never logged
}

export interface ComposeProvisionTenantWikiInput {
  readonly ctx: ExternalOperationContext;
  // Bound by the auth pipeline from the credential; raw sessionRef is never
  // accepted as a composition input or logged.
  readonly sessionAuth: SessionAuthContext;
  // Validated deployment profile and immutable region policy from
  // deployment-licence; placement is resolved from this profile only.
  readonly profile: ValidatedDeploymentProfile;
  readonly wikiName: string;
  readonly encryptionLevel?: EncryptionLevel; // default client_escrow_wrapped
  readonly acknowledgeNoEscrowHazard?: boolean;
  readonly requestedRegion?: string;
  // Required iff effective level is client_escrow_wrapped (including omitted
  // default); explicit caller material only, never logged, never synthesized
  // by service-api, and forwarded directly into
  // IdentityPort.provisionTenantWiki (declared input field escrowWrappedKey).
  readonly escrowWrappedKey?: string;
}

// Build/operator-only internal composition check; unexposed over HTTP/MCP
// (D-24). It accepts only the internal OperationContext (surface:'internal')
// produced by trusted build/operator tooling, not an ExternalOperationContext.
// No caller-supplied licence census or process-launch evidence is accepted:
// deployment-licence independently validates profile/notice/source-offer/
// module-graph/process evidence through its internal evidence source.
export interface ComposeDeploymentChecksInput {
  readonly ctx: OperationContext;
  readonly profile: DeploymentProfileInput;
}

export interface DeploymentChecksResult {
  readonly profile: ValidatedDeploymentProfile;
  readonly processSeam: ProcessSeamAudit;
  readonly licenceLint: LicenceLintReport;
}

export interface ComposeLiftWikiEncryptionInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext; // owner wiki.lift_encryption
  readonly wikiId: string;
  readonly confirmIrreversibleLift: boolean; // must be true
  readonly acknowledgeLiftHazard: boolean; // must be true
}

export interface ComposeIssueRepositoryKeyCapabilityInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext; // owner key.repository
  readonly wikiId: string;
  readonly operation: RepositoryKeyOperation;
  readonly expiresAt?: string;
  readonly secondFactor?: SecondFactorProof; // required for client_escrow_wrapped; never logged
}

export interface ComposeIssueCrossTenantCapabilityBindingInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext; // owner on public-level source wiki
  readonly sourceWikiId: string;
  readonly targetTenantId: string;
  readonly targetWikiId: string;
  readonly targetReference: string; // exact literal; never wildcard
  readonly scope: CapabilityBindingScope; // interlink.reference | interlink.live_pull
  readonly expiresAt?: string;
}

export interface ComposeVerifyCrossTenantCapabilityBindingInput {
  readonly ctx: ExternalOperationContext;
  readonly token: string; // opaque; stateful identity row lookup; never logged
  readonly targetTenantId: string;
  readonly targetWikiId: string;
  readonly targetReference: string;
  readonly scope: CapabilityBindingScope; // interlink.reference | interlink.live_pull
}

export interface ComposeRevokeCrossTenantCapabilityBindingInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext; // owner on source wiki
  readonly sourceWikiId: string;
  readonly bindingId: string;
}

export interface ComposeCrossInstanceCatalogPageInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext; // local caller authority; never target authority
  readonly targetWikiId: string;
  readonly query: CopyQuerySpec; // closed non-embedding public catalog query
  readonly limit?: number;
  readonly cursor?: CatalogCursor;
}

export interface ComposeCrossInstanceChangesInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly targetWikiId: string;
  readonly since?: PublishedCursor;
  readonly limit?: number;
  readonly targetAccess?: TargetEndAccess; // capability token/authority never logged
  readonly targetTenantId?: string; // exact target tenant for cross-tenant binding lookup
  readonly bindingScope?: CapabilityBindingScope; // interlink.reference | interlink.live_pull
}

export interface ComposeCrossInstancePublicGateInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly targetWikiId: string;
  readonly path: PublicPublicationGatePath; // authority-free published-wiki public gate
}

export interface ComposeFetchTargetAuthorityInput {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly targetWikiId: string;
  readonly targetTenantId?: string;
  readonly capabilityToken?: string; // bounded; never logged
  readonly bindingScope?: CapabilityBindingScope; // interlink.reference | interlink.live_pull
}

export interface ComposeInterlinkCommand<TPortInput> {
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly command: Omit<TPortInput, 'ctx' | 'authority'>;
}

export interface ComposeCapabilityResolveInput {
  readonly ctx: ExternalOperationContext;
  readonly sharedWikiId: string;
  readonly referenceId: string;
  readonly capabilityToken: string; // bounded by capability_token_bytes_max; never logged
}

export type PreAuthCommand<TOp extends (...args: never[]) => unknown> =
  Omit<Parameters<TOp>[0], 'ctx'>;
export type SessionCommand<TOp extends (...args: never[]) => unknown> =
  Omit<Parameters<TOp>[0], 'ctx' | 'authority' | 'sessionRef'>;
export type AuthorityCommand<TOp extends (...args: never[]) => unknown> =
  Omit<Parameters<TOp>[0], 'ctx' | 'authority'>;

// Exact facade used by request handlers and by API-IT/API-UT tests. Every
// method delegates to the matching orchestrator and emits operation id equal
// to its own method name in structured logs. Composition methods return
// Promise<Outcome<T>>; the transport envelope factory maps them to
// ServiceEnvelope for external callers.
export interface ServiceComposition {
  composeBackupSnapshot(input: ComposeBackupSnapshotInput): Promise<Outcome<SnapshotWriteOutcome>>;
  composeListSnapshots(input: ComposeListSnapshotsInput): Promise<Outcome<SnapshotPage>>;
  composeVerifySnapshot(input: ComposeVerifySnapshotInput): Promise<Outcome<SnapshotVerification>>;
  composePruneSnapshots(input: ComposePruneSnapshotsInput): Promise<Outcome<PruneResult>>;

  composeRestoreStore(input: ComposeRestoreStoreInput): Promise<Outcome<RestoreOrchestrationResult>>;
  composeGetRestoreStatus(input: ComposeGetRestoreStatusInput): Promise<Outcome<RestoreStatus>>;
  composeReconcileRestore(input: ComposeReconcileRestoreInput): Promise<Outcome<ReconciliationOrchestrationResult>>;
  composeQuarantineWiki(input: ComposeQuarantineWikiInput): Promise<Outcome<CatalogQuarantineState>>;

  composeRebuildCatalog(input: ComposeRebuildCatalogInput): Promise<Outcome<CatalogIndexState>>;
  composeSyncCatalog(input: ComposeSyncCatalogInput): Promise<Outcome<CatalogChangeSyncResult>>;
  composeGetCatalogState(input: ComposeGetCatalogStateInput): Promise<Outcome<CatalogStateView>>;
  composeQueryPrivate(input: ComposeQueryPrivateInput): Promise<Outcome<CatalogQueryResult>>;
  composeQueryPublic(input: ComposeQueryPublicInput): Promise<Outcome<CatalogQueryResult>>;
  composeExportSnapshot(input: ComposeExportSnapshotInput): Promise<Outcome<ExportPullResult>>;

  composeReadSettings(input: ComposeReadSettingsInput): Promise<Outcome<WikiSettingsView>>;
  composeReplaceSetting(input: ComposeReplaceSettingInput): Promise<Outcome<SettingsRecord>>;
  composeRetireSetting(input: ComposeRetireSettingInput): Promise<Outcome<RetiredSetting>>;

  composeGetPublicationState(input: ComposeGetPublicationStateInput): Promise<Outcome<PublicationRecord>>;
  composeTransitionPublication(input: ComposeTransitionPublicationInput): Promise<Outcome<PublicationRecord>>;
  composeReprojectPublished(input: ComposeReprojectPublishedInput): Promise<Outcome<PublicationRecord>>;
  composeCheckPublicationGate(input: ComposeCheckPublicationGateInput): Promise<Outcome<PublicationGateDecision>>;
  composePublicFactSheet(input: ComposePublicFactSheetInput): Promise<Outcome<PublicFactSheet>>;
  composeGateCitation(input: ComposeGateCitationInput): Promise<Outcome<CitationGateDecision>>;
  composePullPublishedChanges(input: ComposePullPublishedChangesInput): Promise<Outcome<PublishedChangeBatch>>;
  composeResyncPublishedFeed(input: ComposeResyncPublishedFeedInput): Promise<Outcome<FeedBaseline>>;
  composePullNotificationBatches(input: ComposePullNotificationBatchesInput): Promise<Outcome<NotificationBatchPage>>;
  composeCheckPublicPublicationGate(input: ComposeCheckPublicPublicationGateInput): Promise<Outcome<PublicationGateDecision>>;

  composeRequestDeletion(input: ComposeRequestDeletionInput): Promise<Outcome<DeletionOrchestrationResult>>;
  composeRunDeletionSweep(input: ComposeRunDeletionSweepInput): Promise<Outcome<DeletionOrchestrationResult>>;
  composeFinalizeWikiDeletion(input: ComposeFinalizeWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>>;
  composeRecordTombstonePropagation(input: ComposeRecordTombstonePropagationInput): Promise<Outcome<DeletionSweepStatus>>;
  composeGetDeletionSweepStatus(input: ComposeGetDeletionSweepStatusInput): Promise<Outcome<DeletionSweepStatus>>;
  composeCoordinateTenantDeletion(input: ComposeCoordinateTenantDeletionInput): Promise<Outcome<TenantDeletionCoordination>>;

  composeInterlinkRevalidation(input: ComposeInterlinkRevalidationInput): Promise<Outcome<RevalidateReferencesResult>>;
  composeCreateLiveLink(input: ComposeInterlinkCommand<CreateLiveLinkInput>): Promise<Outcome<ReferenceRecord>>;
  composeCreateCopy(input: ComposeInterlinkCommand<CreateCopyInput>): Promise<Outcome<ReferenceRecord>>;
  composeContinueCopy(input: ComposeInterlinkCommand<ContinueCopyInput>): Promise<Outcome<ReferenceRecord>>;
  composeResolveReference(input: ComposeInterlinkCommand<ResolveReferenceInput>): Promise<Outcome<ReferenceRecord>>;
  composeResolveCapabilityLink(input: ComposeCapabilityResolveInput): Promise<Outcome<ResolvedCapabilityLink>>;
  composePullLiveUpdate(input: ComposeInterlinkCommand<PullLiveUpdateInput>): Promise<Outcome<PullLiveUpdateResult>>;
  composeResyncLiveLink(input: ComposeInterlinkCommand<ResyncLiveLinkInput>): Promise<Outcome<ReferenceRecord>>;
  composeRevokeLiveLink(input: ComposeInterlinkCommand<RevokeLiveLinkInput>): Promise<Outcome<ReferenceRecord>>;
  composeIssueCapabilityLinkGrant(input: ComposeInterlinkCommand<IssueCapabilityLinkGrantInput>): Promise<Outcome<CapabilityLinkIssued>>;
  composeRevokeCapabilityLinkGrant(input: ComposeInterlinkCommand<RevokeCapabilityLinkGrantInput>): Promise<Outcome<CapabilityLinkBinding>>;
  composeListReferences(input: ComposeInterlinkCommand<ListReferencesInput>): Promise<Outcome<ListReferencesResult>>;
  composeListCapabilityLinkGrants(input: ComposeInterlinkCommand<ListCapabilityLinkGrantsInput>): Promise<Outcome<ListCapabilityLinkGrantsResult>>;
  composeCrossInstanceCatalogPage(input: ComposeCrossInstanceCatalogPageInput): Promise<Outcome<CrossInstanceCatalogPage>>;
  composeCrossInstanceChanges(input: ComposeCrossInstanceChangesInput): Promise<Outcome<CrossInstanceChangePage>>;
  composeCrossInstancePublicGate(input: ComposeCrossInstancePublicGateInput): Promise<Outcome<PublicationGateDecision>>;
  composeFetchTargetAuthority(input: ComposeFetchTargetAuthorityInput): Promise<Outcome<ResolvedAuthority>>;
  composeIssueCrossTenantCapabilityBinding(input: ComposeIssueCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingIssued>>;
  composeVerifyCrossTenantCapabilityBinding(input: ComposeVerifyCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingResolved>>;
  composeRevokeCrossTenantCapabilityBinding(input: ComposeRevokeCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingRecord>>;

  composeAdvertiseWiki(input: ComposeAdvertiseWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  composeWithdrawWiki(input: ComposeWithdrawWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;
  composeGetDiscoveryRecord(input: ComposeGetDiscoveryRecordInput): Promise<Outcome<DiscoveryAdvertisementRecord>>;

  composeRecoverEscrowKey(input: ComposeRecoverEscrowKeyInput): Promise<Outcome<EscrowRelease>>;
  composeProvisionTenantWiki(input: ComposeProvisionTenantWikiInput): Promise<Outcome<TenantWikiRecord>>;
  composeLiftWikiEncryption(input: ComposeLiftWikiEncryptionInput): Promise<Outcome<WikiEncryptionLift>>;
  composeIssueRepositoryKeyCapability(input: ComposeIssueRepositoryKeyCapabilityInput): Promise<Outcome<ScopedRepositoryKeyCapability>>;
  composeDeploymentChecks(input: ComposeDeploymentChecksInput): Promise<Outcome<DeploymentChecksResult>>;

  composeCreateLocalAccount(input: { readonly ctx: ExternalOperationContext; readonly command: PreAuthCommand<IdentityPort['createLocalAccount']> }): Promise<Outcome<AccountRecord>>;
  composeAuthenticateLocalAccount(input: { readonly ctx: ExternalOperationContext; readonly command: PreAuthCommand<IdentityPort['authenticateLocalAccount']> }): Promise<Outcome<AuthenticatedSession>>;
  composeAuthenticateOidcCallback(input: { readonly ctx: ExternalOperationContext; readonly command: PreAuthCommand<IdentityPort['authenticateOidcCallback']> }): Promise<Outcome<AuthenticatedSession>>;
  composeLinkOidcSubject(input: { readonly ctx: ExternalOperationContext; readonly sessionAuth: SessionAuthContext; readonly command: SessionCommand<IdentityPort['linkOidcSubject']> }): Promise<Outcome<OidcLinkRecord>>;
  composeEnrollDevice(input: { readonly ctx: ExternalOperationContext; readonly sessionAuth: SessionAuthContext; readonly command: SessionCommand<IdentityPort['enrollDevice']> }): Promise<Outcome<DeviceEnrollment>>;
  composeRevokeDevice(input: { readonly ctx: ExternalOperationContext; readonly sessionAuth: SessionAuthContext; readonly command: SessionCommand<IdentityPort['revokeDevice']> }): Promise<Outcome<DeviceRecord>>;
  composeEnrollSecondFactor(input: { readonly ctx: ExternalOperationContext; readonly sessionAuth: SessionAuthContext; readonly command: SessionCommand<IdentityPort['enrollSecondFactor']> }): Promise<Outcome<SecondFactorRecord>>;
  composeRevokeSecondFactor(input: { readonly ctx: ExternalOperationContext; readonly sessionAuth: SessionAuthContext; readonly command: SessionCommand<IdentityPort['revokeSecondFactor']> }): Promise<Outcome<SecondFactorRecord>>;
  composeGetTenantRecord(input: { readonly ctx: ExternalOperationContext; readonly auth: AuthContext; readonly command: AuthorityCommand<IdentityPort['getTenantRecord']> }): Promise<Outcome<TenantRecord>>;
  composeSetWikiAclRow(input: { readonly ctx: ExternalOperationContext; readonly auth: AuthContext; readonly command: AuthorityCommand<IdentityPort['setWikiAclRow']> }): Promise<Outcome<AclRow>>;
  composeRevokeWikiAclRow(input: { readonly ctx: ExternalOperationContext; readonly auth: AuthContext; readonly command: AuthorityCommand<IdentityPort['revokeWikiAclRow']> }): Promise<Outcome<AclRemoval>>;
  composeGetAclRow(input: { readonly ctx: ExternalOperationContext; readonly auth: AuthContext; readonly command: AuthorityCommand<IdentityPort['getAclRow']> }): Promise<Outcome<AclLookup>>;
  composeIssueCapabilityGrant(input: { readonly ctx: ExternalOperationContext; readonly auth: AuthContext; readonly command: AuthorityCommand<IdentityPort['issueCapabilityGrant']> }): Promise<Outcome<CapabilityGrantIssued>>;
  composeRevokeCapabilityGrant(input: { readonly ctx: ExternalOperationContext; readonly auth: AuthContext; readonly command: AuthorityCommand<IdentityPort['revokeCapabilityGrant']> }): Promise<Outcome<CapabilityGrantRecord>>;
  composeGetKeyRecord(input: { readonly ctx: ExternalOperationContext; readonly auth: AuthContext; readonly command: AuthorityCommand<IdentityPort['getKeyRecord']> }): Promise<Outcome<KeyRecord>>;
}
```

Operation-ID mapping: each `ServiceOperationId` literal equals its
`ServiceComposition` method name and maps to one orchestrator method:
`composeBackupSnapshot` → `BackupOrchestrator.writeSnapshot`;
`composeListSnapshots` → `BackupOrchestrator.listSnapshots`;
`composeVerifySnapshot` → `BackupOrchestrator.verifySnapshot`;
`composePruneSnapshots` → `BackupOrchestrator.pruneSnapshots`;
`composeRestoreStore`/`composeGetRestoreStatus`/`composeReconcileRestore`/
`composeQuarantineWiki` → `RestoreOrchestrator.restoreStore`/`getRestoreStatus`/
`reconcileRestore`/`quarantineWiki`;
`composeRebuildCatalog`/`composeSyncCatalog`/`composeGetCatalogState`/
`composeQueryPrivate`/`composeExportSnapshot` →
`CatalogOrchestrator.rebuild`/`sync`/`getState`/`queryPrivate`/`exportSnapshot`;
`composeQueryPublic` → `SearchOrchestrator.queryPublic`;
`composeReadSettings`/`composeReplaceSetting`/`composeRetireSetting` →
`SettingsOrchestrator.read`/`replace`/`retire`;
`composeGetPublicationState`/`composeTransitionPublication`/
`composeReprojectPublished`/`composeCheckPublicationGate`/
`composeCheckPublicPublicationGate`/`composePublicFactSheet`/
`composeGateCitation`/`composePullPublishedChanges`/
`composeResyncPublishedFeed`/`composePullNotificationBatches` →
`PublicationOrchestrator.getState`/`transition`/`reproject`/`checkGate`/
`checkPublicGate`/`getPublicFactSheet`/`gateCitation`/`pullChanges`/
`resyncFeed`/`pullNotifications`;
`composeRequestDeletion`/`composeRunDeletionSweep`/
`composeFinalizeWikiDeletion`/`composeRecordTombstonePropagation`/
`composeGetDeletionSweepStatus`/`composeCoordinateTenantDeletion` →
`DeletionSweepOrchestrator.requestDeletion`/`runSweep`/`finalize`/
`recordTombstonePropagation`/`getStatus`/`coordinateTenantDeletion`;
`composeInterlinkRevalidation` and the interlink `composeCreate*`/
`composeContinueCopy`/`Resolve*`/`Pull*`/`Resync*`/`Revoke*`/`Issue*`/`List*`
wrappers and `composeCrossInstance*`/`composeFetchTargetAuthority` →
`InterlinkOrchestrator.revalidate`/matching wrapper or `CrossInstanceTransportPort`;
`composeAdvertiseWiki`/`composeWithdrawWiki`/`composeGetDiscoveryRecord` →
`DiscoveryOrchestrator.advertise`/`withdraw`/`getRecord`;
`composeRecoverEscrowKey`/`composeProvisionTenantWiki`/`composeLiftWikiEncryption`/
`composeIssueRepositoryKeyCapability`/`composeIssueCrossTenantCapabilityBinding`/
`composeVerifyCrossTenantCapabilityBinding`/
`composeRevokeCrossTenantCapabilityBinding` and identity wrappers →
`IdentityOrchestrator`; `composeDeploymentChecks` →
`DeploymentOrchestrator.composeDeploymentChecks` (build/operator internal only).
Each method's declared action is: `wiki.read` for list/state/private query/
export/settings read/publication read/gate/feed/resync/notifications/restore
status/discovery read/interlink read/cross-instance local caller read; `key.repository` (owner)
preflight for backup snapshot write/verify/prune and restore caller authority
where repository-key capability issuance is needed (not weaker `wiki.write`;
editors refused); `wiki.write` for restore reconcile/quarantine/rebuild/sync/
settings write/interlink create/resolve/pull/revalidate/revoke link/tombstone
propagation cleanup; `wiki.publish` for transition/reproject/advertise; `wiki.delete` for
explicit prune/request deletion/run sweep/finalize/record tombstone propagation/
coordinate tenant deletion/withdraw; `wiki.manage_acl` for owner-only
`getAclRow`/`getTenantRecord`/provisioning observation and ACL mutations;
`wiki.manage_capabilities` for capability grant issue/revoke and capability-link
grant mutations; `key.recover` for escrow recovery; `key.repository` for
repository key capability issue; `wiki.lift_encryption` for
`composeLiftWikiEncryption`; `wiki.manage_acl` for owner-only `getKeyRecord`
metadata read; provisioning uses session auth (no wiki action) plus profile
placement; `composeVerifyCrossTenantCapabilityBinding` and
`composeFetchTargetAuthority` are token/authority resolution boundaries without a
local wiki action; `composeDeploymentChecks` is internal-only. Tests and logs use the exact
`compose*` operation IDs above; the transport pre-parse/route/startup log
operation IDs are `transport.preparse`, `route.resolve`, `startup.compose`.

Operation semantics (orchestration):

- **Backup snapshot (`D-28`, `VER-03`).** `composeBackupSnapshot` preflights
  owner `key.repository` authority (identity revalidates; editors/viewers
  refused `forbidden`, not weaker `wiki.write`), binds
  `wikiId === auth.authority.wikiId`, forwards `posture`,
  `expectedPreviousSnapshotId` and normalized `secondFactor` (matching identity
  field name; never logged) to `BackupRepositoryPort.writeSnapshot`, and
  propagates canonical snapshot refusals unchanged (`snapshot_not_found`,
  `snapshot_integrity_failed`, `snapshot_conflict`, `payload_too_large`,
  `upstream_unavailable`, `key_unavailable`, `escrow_factor_required`, etc.).
  Repository encryption is owned by backup through identity's `D-28` scoped
  `issueRepositoryKeyCapability`/`redeemRepositoryKeyCapability`; service-api
  never calls `redeemRepositoryKeyCapability`, never supplies/returns/logs raw
  key material or a passphrase, and accepts only the declared backup result.
  Additive `deferred` returns `ok:true` with a redacted deferral log; a defensive
  additive `upstream_unavailable` maps to the same deferred value (`EX-02`).
- **Snapshot list/verify/prune/status (`VER-03`).** `composeListSnapshots`
  authorizes `wiki.read`; `composeVerifySnapshot` and
  `composePruneSnapshots` preflight owner `key.repository` authority (not
  weaker `wiki.write`/`wiki.read`; editors refused) because repository-key
  capability issuance occurs, and forward normalized `secondFactor` directly to
  backup's `secondFactor` field (identity field name; any backup port field
  alias maps one-to-one to `secondFactor`; never logged). Validate limit against
  canonical page bounds; propagate `cursor_invalid` without restart and
  `snapshot_not_found`, `snapshot_integrity_failed`, `snapshot_conflict`,
  `payload_too_large`, `escrow_factor_required`/`key_unavailable` and other
  canonical backup refusals unchanged. External `composePruneSnapshots` accepts
  only explicit snapshot ids; `deleted_wiki_generations` is never externally
  callable (publication sweep drives it); an external attempt is
  `validation_error` `field:'mode'`.
- **Restore and quarantine (`D-27`, `VER-01`, `VER-02`, `VER-06`).**
  `composeRestoreStore` accepts only `scope:'whole_store'`
  (`validation_error` `field:'scope'` otherwise; `EX-06`), requires
  pipeline-bound `operatorSessionAuth` (operator-kind session) and caller
  owner `key.repository` authority bound to `wikiId`; missing/invalid operator
  session is `unauthenticated`; editor/viewer lacks `key.repository` ->
  `forbidden`. It first calls `BackupRepositoryPort.verifySnapshot` to obtain
  the exact snapshot manifest `affectedWikiIds` set (fallback `[wikiId]` only
  when manifest omits it) and then calls
  `IdentityPort.authorizeSystemRestore({ctx, sessionRef:
  operatorSessionAuth.sessionRef, restoreId, affectedWikiIds})`. Identity
  malformed/empty/duplicate set -> `validation_error` `field:
  'affectedWikiIds'`; local owner/non-operator/uncovered/expired restore ->
  `forbidden` `subject:'restore.authority'`; service-api propagates canonical
  refusals before any mutation: no restore record, activation, publication/
  catalog quarantine, or cross-tenant write. Service-api validates the returned
  `RestoreAuthorization` explicitly (`authorityKind:'system_operator'`,
  `state:'active'`, matching `restoreId`, unexpired, non-empty unique exact
  `affectedWikiIds`; malformed -> `validation_error` `field:
  'restoreAuthorization'`, shape-valid mismatch -> `forbidden`
  `subject:'restore.authority'`). Only then it calls
  `PublicationPort.closePublicGatesForRestore({ctx, restoreAuthorization,
  restoreId, affectedWikiIds})` with the identity `RestoreAuthorization` (never
  a local `ResolvedAuthority`/caller boolean; publication independently
  revalidates via `requireRestoreAuthority` semantics). A partial closure
  (`complete:false`) returns `ok:true` partial with `gateClosure` and
  `blockedWikiIds`; restoreStore is not called until retry closes all gates.
  Then service-api calls `BackupRepositoryPort.restoreStore` with `restoreId`,
  `operatorSessionRef` from the bound operator session, owner `key.repository`
  `authority`, optional resolved `keyAuthorities`, `secondFactor` (forwarded
  from service-api normalized field; no alias/raw proof), snapshot binding;
  backup revalidates the system/operator authority and atomically commits the
  restore record + durable backup `RestoreQuarantineDirective` before
  visibility. Service-api maps that backup directive to catalog's
  `CatalogRestoreQuarantineDirective` through an explicit validated mapper
  (`VER-02`): `directiveId` deterministic safe opaque directive id derived from
  `restoreId`, `restoreId` preserved, exact `affectedWikiIds` preserved, `issuedBy
  = restoreAuthorization.restoreAuthorityId`, `issuedAt = backup.persistedAt`
  (durability timestamp preserved), `restoreRef = backup.restoreId` (opaque,
  never path), `sourceWatermark = restoreResult.provenance.watermark`; requires
  backup `state:'quarantined'` + `durable:true` + valid `persistedAt`, exact
  equality of `restoreResult.restoreId`/`backup.restoreId`/authorization
  `restoreId`, exact equality of `restoreResult.affectedWikiIds`/
  `backup.affectedWikiIds`/authorization `affectedWikiIds`, and non-empty
  required catalog fields; any mismatch/gap refuses canonical
  `validation_error` `field:'restore.quarantine'` (or `forbidden`
  `subject:'restore.authority'` for coverage failure) with no catalog mutation
  and barrier kept. It then calls
  `CatalogPort.applyRestoreQuarantineDirective({ctx, authorization:
  restoreAuthorization, directive: catalogDirective})` for every affected wiki.
  Any gate/catalog apply refusal or pending step yields `ok:true` partial with
  `blockedWikiIds`/`publicExposureBlocked:true`, logs
  `restore.quarantine_pending`, and keeps the wiki in the fail-closed barrier
  (`quarantined` public block) until retry/reconcile; `complete:true` only when
  every affected wiki is quarantined and every gate closed. Never return a
  refusal envelope after restoreStore/gate closure mutated state. No
  cross-tenant DB transaction atomicity is claimed; no authority is fabricated.
  `composeReconcileRestore` requires owner-only `wiki.manage_acl` +
  `wiki.write` before any read/mutation; missing ACL (`getAclRow` `row:null`)
  returns `wiki_not_found` `subject:'acl'` keeping quarantine/barrier; then
  backup reconcile (`getRestoreStatus` skip done) -> catalog reconcile last ->
  `PublicationPort.releaseRestorePublicGate({ctx, authority, restoreId,
  wikiId})`; a quarantined/refused public gate keeps barrier and returns
  `ok:true` `state:'partial'`; release barrier only after all three succeed.
- **Catalog rebuild/sync/state/query (`D-23`, `D-25`, `D-26`).**
  `composeRebuildCatalog`/`composeSyncCatalog` authorize `wiki.write`;
  `resync_required` propagates with no mutation and caller rebuilds;
  `cursor_invalid` propagates without restart; client-encrypted
  `encryption_lift_required` propagates from catalog. `composeGetCatalogState`/
  `composeQueryPrivate` authorize `wiki.read`; private query returns plain
  tier-local count only inside the authorized tenant and no embeddings.
  `composeQueryPublic` is public search: validate closed query/limit shape and
  require explicit `wikiId` (`validation_error` `field:'wikiId'`; no tenant
  enumeration or cross-wiki fan-out), then check barrier (`quarantined`), call
  authority-free `PublicationPort.checkPublicAvailability({ctx, wikiId})`
  before catalog (uniform identical `not_published` for private/pending/
  deleting/deleted/tombstoned/unknown; citation/fact-sheet is never a
  substitute), record `publicationRevision`; when `includeVectors:true` call
  authority-free `PublicationPort.checkPublicPublicationGate({ctx, wikiId,
  path:'vector_egress'})` returning `PublicationGateDecision` (never
  `citation`; `not_published`/`encryption_lift_required`/`upstream_unavailable`
  propagate; no target authority required and no local-authority-only
  restriction), then call `CatalogPort.queryCatalogPublic` with closed query,
  limit, cursor and `includeVectors`. Public catalog contains only externally
  indexable published `public`-level rows; private wikis contribute nothing;
  `total` is the plain integer tier-local count returned unchanged; private
  wikis are not externally indexed and contribute nothing (`catalog_count_floor`
  is `not_applicable`); no local recomputation (`D-23`). After catalog returns, call
  `checkPublicAvailability({ctx, wikiId})` again and compare
  `publicationRevision`; if post-check refuses, is unavailable, or returns a
  different revision, discard the entire catalog result (rows and vectors) and
  return canonical `not_published` (never stale/partial). `D-25` client-encrypted
  wiki/index/publication/vector paths propagate `encryption_lift_required` from
  owners; no local private indexing or projection exists. No cross-instance
  tenant fan-out is performed by service-api.
- **Export/settings (`D-22`).** `composeExportSnapshot` authorizes `wiki.read`,
  validates `limit` against `gnosis_export_page_limit_min`/`max`, calls
  `GnosisExportPort.pullExportSnapshot` with `posture:'direct'`; large documents
  are handled by Gnosis pagination and there is no per-document/per-page byte
  cap (`gnosis_export_page_bytes_max` is `not_applicable`); inbound request
  envelopes remain bounded by `json_request_body_bytes_max`; total staging bounds
  `gnosis_export_staged_bytes_max`/`gnosis_export_pages_max` are owner-enforced
  and their refusals propagate unchanged with no false byte-bound promise.
  Settings wrappers authorize `wiki.read`/`wiki.write` and pass opaque values
  through unchanged; `settings_ownership_conflict` and canonical bounds
  propagate; values are never interpreted or logged.
- **Publication (`D-18`, `D-19`, `D-25`, `D-30`).**
  `composeTransitionPublication` authorizes `wiki.publish` and forwards
  `to`/`step`/`transitionId` unchanged; returns `Outcome<PublicationRecord>`.
  `to:'published'` with `step:'request'` creates the awaiting-confirmation
  transition; `step:'confirm'` moves to `cancellation_window` and sets
  `publishAfter = confirmedAt + publication_confirm_delay_seconds` (default
  86400); `step:'cancel'` before `publishAfter` leaves `state:'private'` and
  clears the transition; at/after `publishAfter` cancel refuses
  `publication_irreversible` `subject:'publication.confirm_delay'`;
  `step:'complete'` only at/after `publishAfter` publishes and coordinates
  projection; before `publishAfter` refuses `validation_error`
  `field:'publishAfter'`. Client-encrypted requests/confirm/complete refuse
  `encryption_lift_required` with no mutation; `published -> private` returns
  `publication_irreversible` (`EX-03`). `composeReprojectPublished` forwards to
  `reprojectPublishedWiki`. `composeCheckPublicationGate` authorizes
  `wiki.read` and returns `Outcome<PublicationGateDecision>`.
  `composeCheckPublicPublicationGate` is authority-free and accepts only
  `searchability`/`reference`/`citation`/`vector_egress`; citation is never a
  substitute for `vector_egress`; returns `Outcome<PublicationGateDecision>`
  or canonical refusal (`not_published`, `encryption_lift_required`).
  `composePublicFactSheet`/`composeGateCitation` are authority-free, return
  opaque descriptors/uniform `not_published`, and expose `citable` true only
  when fact sheet ready; they are never searchability/vector gates.
  `composePullPublishedChanges` authorizes `wiki.read` and returns
  `Outcome<PublishedChangeBatch>` from the real-time transactional database
  outbox stream (`change_event_max_delay_seconds = 0`); events carry
  `enqueuedAt`/`releasedAt`, outbox cursor/sequence and trigger metadata, no raw
  Gnosis payload; event-log rows/bytes are bounded by
  `publication_event_log_rows_max`/`publication_event_log_bytes_max`
  (owner-enforced 10000/67108864 baseline); malformed/foreign/unbound cursor ->
  `cursor_invalid`, pruned/below-floor cursor -> `resync_required`, both inert
  with no cursor advance; no local cache/delay/retention/caller override.
  `composeResyncPublishedFeed` authorizes `wiki.read` and calls
  `PublicationPort.resyncPublishedFeed` with no caller `since`/stale cursor;
  success returns `Outcome<FeedBaseline>`; refusal leaves stale head/event log
  untouched. `composePullNotificationBatches` authorizes `wiki.read` and
  returns `Outcome<NotificationBatchPage>` with batches whose `deliverAfter =
  createdAt + notification_batch_delay_seconds` (default 300) elapsed; batched
  notifications never delay the real-time stream.
- **Deletion orchestration (`D-17`, `D-29`).** `composeRequestDeletion`
  authorizes `wiki.delete`, calls `PublicationPort.requestWikiDeletion`
  (durable closure/tombstone, gate closed, `retentionWindowDays` =
  `retention_window_days` default 30, `earliestFinalizeAt`, sweep initialized),
  then one bounded page of `InterlinkPort.revalidateReferences` in canonical
  page bounds; cleanup failure is reported in `interlinkRefusal` on an `ok:true`
  composite result because deletion request already mutated state.
  `composeRunDeletionSweep` requires fresh `wiki.delete` authority every call,
  never stores/reuses authority, calls `PublicationPort.runDeletionSweep`, then
  one bounded interlink revalidation page; returned `DeletionOrchestrationResult`
  carries publication's truthful `tombstonePropagation`/`completionBlockedBy`
  and never claims completion beyond owned ports. `composeFinalizeWikiDeletion`
  requires fresh `wiki.delete`, calls `PublicationPort.finalizeWikiDeletion`;
  before `earliestFinalizeAt` publication refuses `forbidden`
  (`subject:'deletion.retention_window'`) with no mutation; at/after the window
  publication drives backup-generation purge, catalog/tenant deletion finalize
  and key/repository rotation; service-api never calls `destroyWikiKey`/
  `finalizeTenantDeletion` directly. `composeRecordTombstonePropagation`
  requires fresh `wiki.delete` and valid deletion record, forwards
  `propagation:'propagated'|'recorded_lazy'` and `auditRef` (required iff lazy),
  returns truthful `DeletionSweepStatus`; service-api composes the bounded
  interlink cleanup and records propagation/audit; no cross-tenant mutation is
  assumed. `composeCoordinateTenantDeletion` authorizes `wiki.delete`, obtains
  authoritative `DeletionSweepStatus` from publication, explicitly calls
  `derivePublicationDeletionGate(status)` (only gate constructor), passes the
  resulting `PublicationDeletionGate` to
  `DeploymentLicenceSurface.coordinateTenantDeletionRequest` before identity
  `requestTenantDeletion`; no caller gate booleans/parallel gate type.
- **Interlink (`D-25`, `D-26`, `D-29`, `VER-04`, `VER-05`).**
  `composeInterlinkRevalidation` authorizes `wiki.write`, binds wiki, validates
  limit/cursor, calls `InterlinkPort.revalidateReferences` one bounded page and
  returns `Outcome<RevalidateReferencesResult>`; never loops unboundedly or
  reads/mutates another tenant. Wrappers `composeCreateLiveLink`/
  `composeCreateCopy`/`composeContinueCopy`/`composeResolveReference`/
  `composeResolveCapabilityLink`/`composePullLiveUpdate`/`composeResyncLiveLink`
  return the concrete declared results (`ReferenceRecord`,
  `ResolvedCapabilityLink`, `PullLiveUpdateResult`) inside `Outcome<T>`; there is
  no blocked-pending union or defensive branch in service-api.
  Canonical interlink/cross-component refusals (`encryption_lift_required`,
  `not_published`, `capability_invalid`, `capability_revoked`,
  `resync_required`, `cursor_invalid`, `upstream_unavailable`, etc.) propagate
  unchanged with no record/content/delivery/cursor mutation. Source/target
  client-encrypted operations return `encryption_lift_required`; no Zodiac
  indexing/vectors. Live links carry `LiveLinkLeakDisclosure` `EX-04` with
  `eventDelivery:'real_time_outbox'`, `changeEventMaxDelaySeconds:0`,
  `notificationDelivery:'batched'`, configurable default 300; copies have
  `livenessChannel:'none'`, no `EX-04`, no vectors; `continueCopy` fetches one
  bounded next page (no unbounded loop); `resolveCapabilityLink` bounds the
  opaque token by `capability_token_bytes_max`, never logs it and propagates
  identity/target binding refusals; `interlink_delivery_retry_max` is
  owner-enforced and `EX-04` is carried unchanged. `composeCrossInstance*`
  wrappers require authenticated local caller `wiki.read`, validate bounded
  target/query/cursor/limit/path shape and delegate only to
  `CrossInstanceTransportPort` (`fetchPublishedCatalogPage`,
  `fetchPublishedChanges`, `checkPublicGate`);
  `ComposeCrossInstanceChangesInput`/`ComposeFetchTargetAuthorityInput` forward
  exact `targetTenantId`/`bindingScope` where supplied; public gates use
  `PublicPublicationGatePath` published-only paths and citation is never
  substituted for `vector_egress`; `composeFetchTargetAuthority` requires local
  authenticated caller plus bounded optional capability token, returns only
  declared `ResolvedAuthority`, never logs tokens, and is MCP-carved-out. No
  inbound push into NAT'd instances exists. `composeIssueCrossTenantCapabilityBinding`/
  `composeVerifyCrossTenantCapabilityBinding`/
  `composeRevokeCrossTenantCapabilityBinding` use identity's
  `CrossTenantCapabilityBindingIssued`/`CrossTenantCapabilityBindingResolved`/
  `CrossTenantCapabilityBindingRecord` and exact `bindingId`/target tenant/wiki/
  literal reference/scope fields; wrapper validates returned binding fields
  match requested source/target/scope and non-empty `bindingId` (mismatch ->
  redacted `internal_error`, no state leak), issue returns opaque token once
  never logged/stored, verify exact-target stateful row lookup, revoke retains
  revoked row; all MCP carved out and never replace publication gate/stateless
  JWT.
- **Discovery (`D-14`, `D-25`, `D-29`).** `composeAdvertiseWiki` requires
  `wiki.publish` and explicit `advertiseVectors` boolean (missing ->
  `validation_error` `field:'advertiseVectors'`); calls
  `DiscoveryPort.advertiseWiki` and returns
  `Outcome<DiscoveryAdvertisementRecord>`; client-encrypted ->
  `encryption_lift_required`, private/pending/deleting/deleted ->
  `not_published`, vector advertisement consults publication vector-egress gate.
  `composeWithdrawWiki` requires fresh `wiki.delete` and valid deletion state
  (never unpublish); `composeGetDiscoveryRecord` requires `wiki.read`; only
  `DiscoveryPort` is used, withdrawal failure remains `withdraw_pending`.
- **Escrow/provisioning/lift/repository-key/cross-tenant (`D-21`, `D-25`,
  `D-26`, `D-28`).** `composeRecoverEscrowKey` authorizes `key.recover`, calls
  `KeyCustodyPort.releaseEscrowKey` with optional second factor, propagates
  `escrow_factor_required`/`key_unavailable`/`forbidden`; wrapped material is
  returned once to the authorized caller and never logged. `composeProvisionTenantWiki`
  accepts only pipeline-bound `SessionAuthContext`, process-held validated
  `ValidatedDeploymentProfile`, and explicit `escrowWrappedKey`; it calls
  `DeploymentLicenceSurface.resolveTenantPlacement` (accepted `D-21`
  one-database-per-tenant shared-cluster posture, `instanceRevisitPolicy` with
  trigger `tenant_requires_own_region_and_own_blast_radius` and owner
  `deployment-licence`, `instanceProvisionedInP1:false`), validates
  `escrowWrappedKey` iff effective level is `client_escrow_wrapped` including
  omitted default (`validation_error` `field:'escrowWrappedKey'`), and forwards
  sessionRef/wikiName/level/hazard/escrowWrappedKey/region directly to
  `IdentityPort.provisionTenantWiki`; no separate `initializeWikiKey` call, no
  hidden key source. `composeLiftWikiEncryption` authorizes owner
  `wiki.lift_encryption`, requires both `confirmIrreversibleLift` and
  `acknowledgeLiftHazard` true (`validation_error` exact field otherwise, no
  mutation), calls `IdentityPort.liftWikiEncryption`, returns
  `WikiEncryptionLift`; client-encrypted wiki becomes `public`, old
  capabilities invalidated; MCP carved out. `composeIssueRepositoryKeyCapability`
  authorizes owner `key.repository`, calls
  `KeyCustodyPort.issueRepositoryKeyCapability` with optional owner second
  factor (required for `client_escrow_wrapped`), returns only opaque
  `ScopedRepositoryKeyCapability` with no raw key; `redeemRepositoryKeyCapability`
  is never exposed/called by service-api; MCP carved out.
  `composeIssueCrossTenantCapabilityBinding` authorizes owner on public-level
  source wiki and calls `IdentityPort.issueCrossTenantCapabilityBinding` with
  exact target tenant/wiki/literal reference/scope; client-encrypted source ->
  `encryption_lift_required`; token returned once, never logged/stored.
  `composeVerifyCrossTenantCapabilityBinding` bounds/forwards the opaque token
  with exact target/scope to `IdentityPort.verifyCrossTenantCapabilityBinding`
  (stateful row lookup; `capability_invalid`/`capability_revoked` propagated);
  `composeRevokeCrossTenantCapabilityBinding` authorizes owner and delegates;
  none replace the publication gate and all are MCP-carved-out security
  configuration.
- **Deployment/licence checks (build/operator-only, unexposed).**
  `composeDeploymentChecks` accepts only internal `OperationContext`
  (`surface:'internal'`) and `DeploymentProfileInput`; it calls
  `validateDeploymentProfile` -> `auditProcessSeam(profile: validatedProfile)`
  -> `runLicenceLint(ctx)` against the independent `LicenceEvidenceSource`. No
  caller census/launch/notice/module claim is accepted; never bound to HTTP/MCP
  (`D-24`); violations `licence_boundary_violation` (409), malformed
  profile/evidence `validation_error` exact field/subject, lint fault redacted
  `internal_error`; no raw source-offer/host path. `getHealth`/`getReadiness`/
  `getParitySurface` expose safe liveness/readiness/parity and final D4 entries
  only; they never invoke operator/business mutations.
- **Owner-only identity reads.** `composeGetTenantRecord`, `composeGetAclRow`
  and ACL/tenant observation require owner-only `wiki.manage_acl` at the outer
  gate before calling identity; provisioning observation uses
  `DeploymentLicenceSurface.verifyTenantProvisioning` with `wiki.manage_acl`;
  editor/viewer receive `forbidden` before any read/port call.
- **Unknown route/method/tool.** Unknown route/operation/tool returns canonical
  `route_not_found` (404, `field:'route'|'operation'`); wrong HTTP method on a
  registered route returns `method_not_allowed` (405, `field:'method'`); both
  are inert with structured log operation `route.resolve`.

### 5.5 Identity and interlink pass-through wrappers

The remaining declared port operations are exposed through the same envelope,
auth, carve-out and logging pipeline. Their command/result types are imported
from the dependency interface (input minus `ctx` and server-held
`authority`/`sessionRef`); they add no orchestration or sibling state. Exact
HTTP routes and MCP bindings are in §5.7.

| Wrapper group | Operations (delegated to declared port) | Required auth | MCP form |
| --- | --- | --- | --- |
| Account/session | `createLocalAccount`, `authenticateLocalAccount`, `authenticateOidcCallback`, `enrollDevice`, `revokeDevice`, `enrollSecondFactor`, `revokeSecondFactor`, `linkOidcSubject` | session / pre-auth as declared by `IdentityPort` | `mcp_not_available` (security configuration) |
| Tenancy/ACL | `provisionTenantWiki`, `getTenantRecord`, `setWikiAclRow`, `revokeWikiAclRow`, `getAclRow`, `coordinateTenantDeletion` | bound session/profile/owner-only `wiki.manage_acl` as declared | `mcp_not_available` (tenant/security configuration) |
| Capability/cross-tenant bindings | `issueCapabilityGrant`, `revokeCapabilityGrant`, `issueCrossTenantCapabilityBinding`, `verifyCrossTenantCapabilityBinding`, `revokeCrossTenantCapabilityBinding`, `issueCapabilityLinkGrant`, `revokeCapabilityLinkGrant`, `listCapabilityLinkGrants` | `wiki.manage_capabilities` / owner / opaque token as declared | `mcp_not_available` (security configuration) |
| Key custody/encryption | `getKeyRecord`, `recoverEscrowKey`, `issueRepositoryKeyCapability`, `liftWikiEncryption` | owner-only `wiki.manage_acl` for metadata read; `key.recover`; `key.repository`; `wiki.lift_encryption` | `mcp_not_available` (key/security configuration) |
| Interlink references | `createLiveLink`, `createCopy`, `continueCopy`, `resolveReference`, `resolveCapabilityLink`, `pullLiveUpdate`, `resyncLiveLink`, `revokeLiveLink`, `listReferences` | authority per `InterlinkPort`; capability token path for `resolveCapabilityLink` | `exposed` (exact tools in §5.7; grant mutations and grant list carved out) |
| Cross-instance transport | `crossInstanceCatalogPage`, `crossInstanceChanges`, `crossInstancePublicGate`, `fetchTargetAuthority` | authenticated local `wiki.read`; authority-free published-only gates; optional bounded capability token | `exposed` for catalog/changes/public gate; `mcp_not_available` for authority fetch (capability/authority security) |
| Deployment posture | `validateDeploymentProfile`, `resolveTenantPlacement`, `verifyTenantProvisioning`, `getKeyEscrowPosture`, `coordinateKeyRotation`, `runLicenceLint`, `auditProcessSeam`, `getDeletionRotationPosture`, `auditDiscoveryEvidence`, `composeDeploymentChecks` | build/operator-only internal composition; never externally exposed; tenant-scoped observation requires owner-only `wiki.manage_acl` | `mcp_not_available` (security/deployment configuration) |

`requestTenantDeletion` and `finalizeTenantDeletion` are not exposed as
independent external wrappers: tenant deletion is coordinated by
`composeCoordinateTenantDeletion` (publication
`derivePublicationDeletionGate(status)` -> deployment-licence gate validation
-> identity request) and publication deletion sweep
(`composeRequestDeletion`/`composeRunDeletionSweep`/`composeFinalizeWikiDeletion`);
before `retention_window_days` (default 30, configurable) finalize refuses
`forbidden` `subject:'deletion.retention_window'`. `destroyWikiKey`,
`initializeWikiKey` and `redeemRepositoryKeyCapability` are never called/exposed
by service-api; provisioning forwards explicit `escrowWrappedKey` directly to
`IdentityPort.provisionTenantWiki`; backup obtains its own scoped `D-28`
capability internally.

### 5.6 Security-configuration carve-out and D4 parity

Security configuration has no MCP form. On `surface:'mcp'`, the classifier
returns `mcp_not_available` before any port call or mutation for:

- any account, device, second-factor, OIDC-link, ACL, capability-grant or
  cross-tenant binding, tenant-lifecycle or key-custody/encryption-lift/
  repository-key operation (including reads/verifications such as
  `getAclRow`, `getTenantRecord`, `getKeyRecord`);
- any deployment/licence/process-seam/profile/region/operator check;
- any policy or settings mutation (`replaceSettingRecord`, `retireSettingKey`);
- any future crawler/embedding/security-policy configuration (P3 absent,
  `EX-07`).

The classifier fails closed: an operation class not positively identified as a
non-security P1 operation is carved out. Every non-security P1 operation has the
exact MCP tool and signature in §5.7 and `getParitySurface` reports
`externalSurfaceStatus:'enumerated_final'` with `http_json` bindings, `exposed`
tools or `not_available_security_carve_out` + `mcp_not_available`, and
`internal_build_operator` only for unexposed deployment checks. HTTP parity is
`P1-PARITY` for every P1 feature in managed and self-instantiated deployments
(`D-01`); operational defaults may differ only as `P1-MANAGED-OPS`.

### 5.7 Final external surface enumeration (`D-24`)

`ToolInput<T> = Omit<T, 'ctx' | 'auth' | 'sessionAuth' | 'operatorSessionAuth' | 'profile'>`.
HTTP path parameters and body fields map to the named composition input fields
(`wikiId`, `{snapshotId}`, `{restoreId}`, `{settingKey}`, `{referenceId}`,
`{bindingId}`, `{grantId}`, `{accountId}`, `{deviceId}`, `{secondFactorId}`,
`{tenantId}`, `{sourceWikiId}`, `{targetWikiId}`). Adapters derive `http`/`mcp`
surface and reject caller-supplied `internal`; MCP tool arguments are closed
shapes validated by the same operation bounds. `composeDeploymentChecks` has no
external route/tool and is internal-only.

| Operation / surface | HTTP method + route | MCP tool and exact signature | Carve-out / parity |
| --- | --- | --- | --- |
| `getHealth` | `GET /v1/health` | `health.get(input: {})` | exposed / `P1-PARITY` |
| `getReadiness` | `GET /v1/readiness` | `readiness.get(input: {})` | exposed / `P1-PARITY` |
| `getParitySurface` | `GET /v1/parity` | `parity.get(input: {})` | exposed / `P1-PARITY` |
| `composeCreateLocalAccount` | `POST /v1/auth/local-accounts` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeAuthenticateLocalAccount` | `POST /v1/auth/local-login` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeAuthenticateOidcCallback` | `POST /v1/auth/oidc/callback` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeLinkOidcSubject` | `POST /v1/auth/oidc/link` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeEnrollDevice` | `POST /v1/devices/enroll` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeRevokeDevice` | `POST /v1/devices/{deviceId}/revoke` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeEnrollSecondFactor` | `POST /v1/second-factors/enroll` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeRevokeSecondFactor` | `POST /v1/second-factors/{secondFactorId}/revoke` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeGetTenantRecord` | `GET /v1/tenants/{tenantId}` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeSetWikiAclRow` | `PUT /v1/wikis/{wikiId}/acl/{accountId}` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeRevokeWikiAclRow` | `DELETE /v1/wikis/{wikiId}/acl/{accountId}` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeGetAclRow` | `GET /v1/wikis/{wikiId}/acl/{accountId}` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeIssueCapabilityGrant` | `POST /v1/wikis/{wikiId}/capability-grants` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeRevokeCapabilityGrant` | `DELETE /v1/wikis/{wikiId}/capability-grants/{grantId}` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeGetKeyRecord` | `GET /v1/wikis/{wikiId}/key` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeRecoverEscrowKey` | `POST /v1/wikis/{wikiId}/escrow/recover` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeIssueRepositoryKeyCapability` | `POST /v1/wikis/{wikiId}/repository-key-capabilities` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeLiftWikiEncryption` | `POST /v1/wikis/{wikiId}/lift-encryption` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeIssueCrossTenantCapabilityBinding` | `POST /v1/wikis/{sourceWikiId}/cross-tenant-bindings` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeVerifyCrossTenantCapabilityBinding` | `POST /v1/cross-tenant-bindings/verify` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeRevokeCrossTenantCapabilityBinding` | `DELETE /v1/wikis/{sourceWikiId}/cross-tenant-bindings/{bindingId}` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeProvisionTenantWiki` | `POST /v1/tenants/provision` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeCoordinateTenantDeletion` | `POST /v1/wikis/{wikiId}/tenant-deletion` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeBackupSnapshot` | `POST /v1/wikis/{wikiId}/snapshots` | `backup.snapshot.write(input: ToolInput<ComposeBackupSnapshotInput>)` | exposed / `P1-PARITY` |
| `composeListSnapshots` | `GET /v1/wikis/{wikiId}/snapshots` | `backup.snapshot.list(input: ToolInput<ComposeListSnapshotsInput>)` | exposed / `P1-PARITY` |
| `composeVerifySnapshot` | `POST /v1/wikis/{wikiId}/snapshots/{snapshotId}/verify` | `backup.snapshot.verify(input: ToolInput<ComposeVerifySnapshotInput>)` | exposed / `P1-PARITY` |
| `composePruneSnapshots` | `DELETE /v1/wikis/{wikiId}/snapshots` | `backup.snapshot.prune(input: ToolInput<ComposePruneSnapshotsInput>)` | exposed / `P1-PARITY` |
| `composeRestoreStore` | `POST /v1/wikis/{wikiId}/restores` | `restore.store(input: ToolInput<ComposeRestoreStoreInput>)` | exposed / `P1-PARITY` |
| `composeGetRestoreStatus` | `GET /v1/wikis/{wikiId}/restores/{restoreId}` | `restore.status(input: ToolInput<ComposeGetRestoreStatusInput>)` | exposed / `P1-PARITY` |
| `composeReconcileRestore` | `POST /v1/wikis/{wikiId}/restores/{restoreId}/reconcile` | `restore.reconcile(input: ToolInput<ComposeReconcileRestoreInput>)` | exposed / `P1-PARITY` |
| `composeQuarantineWiki` | `POST /v1/wikis/{wikiId}/quarantine` | `restore.quarantine(input: ToolInput<ComposeQuarantineWikiInput>)` | exposed / `P1-PARITY` |
| `composeRebuildCatalog` | `POST /v1/wikis/{wikiId}/catalog/rebuild` | `catalog.rebuild(input: ToolInput<ComposeRebuildCatalogInput>)` | exposed / `P1-PARITY` |
| `composeSyncCatalog` | `POST /v1/wikis/{wikiId}/catalog/sync` | `catalog.sync(input: ToolInput<ComposeSyncCatalogInput>)` | exposed / `P1-PARITY` |
| `composeGetCatalogState` | `GET /v1/wikis/{wikiId}/catalog/state` | `catalog.state(input: ToolInput<ComposeGetCatalogStateInput>)` | exposed / `P1-PARITY` |
| `composeQueryPrivate` | `POST /v1/wikis/{wikiId}/catalog/query/private` | `catalog.query.private(input: ToolInput<ComposeQueryPrivateInput>)` | exposed / `P1-PARITY` |
| `composeQueryPublic` | `POST /v1/wikis/{wikiId}/catalog/query/public` | `catalog.query.public(input: ToolInput<ComposeQueryPublicInput>)` | exposed / `P1-PARITY` |
| `composeExportSnapshot` | `POST /v1/wikis/{wikiId}/export-snapshot` | `export.snapshot(input: ToolInput<ComposeExportSnapshotInput>)` | exposed / `P1-PARITY` |
| `composeReadSettings` | `GET /v1/wikis/{wikiId}/settings` | `settings.read(input: ToolInput<ComposeReadSettingsInput>)` | exposed / `P1-PARITY` |
| `composeReplaceSetting` | `PUT /v1/wikis/{wikiId}/settings/{settingKey}` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeRetireSetting` | `DELETE /v1/wikis/{wikiId}/settings/{settingKey}` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeGetPublicationState` | `GET /v1/wikis/{wikiId}/publication` | `publication.state(input: ToolInput<ComposeGetPublicationStateInput>)` | exposed / `P1-PARITY` |
| `composeTransitionPublication` | `POST /v1/wikis/{wikiId}/publication/transition` | `publication.transition(input: ToolInput<ComposeTransitionPublicationInput>)` | exposed / `P1-PARITY` |
| `composeReprojectPublished` | `POST /v1/wikis/{wikiId}/publication/reproject` | `publication.reproject(input: ToolInput<ComposeReprojectPublishedInput>)` | exposed / `P1-PARITY` |
| `composeCheckPublicationGate` | `POST /v1/wikis/{wikiId}/publication/gate` | `publication.gate(input: ToolInput<ComposeCheckPublicationGateInput>)` | exposed / `P1-PARITY` |
| `composePublicFactSheet` | `POST /v1/public/wikis/{wikiId}/fact-sheet` | `publication.public.factSheet(input: ToolInput<ComposePublicFactSheetInput>)` | exposed / `P1-PARITY` |
| `composeGateCitation` | `POST /v1/public/wikis/{wikiId}/citation-gate` | `publication.public.citationGate(input: ToolInput<ComposeGateCitationInput>)` | exposed / `P1-PARITY` |
| `composeCheckPublicPublicationGate` | `POST /v1/public/wikis/{wikiId}/publication-gate` | `publication.public.gate(input: ToolInput<ComposeCheckPublicPublicationGateInput>)` | exposed / `P1-PARITY` |
| `composePullPublishedChanges` | `GET /v1/wikis/{wikiId}/publication/changes` | `publication.changes.pull(input: ToolInput<ComposePullPublishedChangesInput>)` | exposed / `P1-PARITY` |
| `composeResyncPublishedFeed` | `POST /v1/wikis/{wikiId}/publication/changes/resync` | `publication.changes.resync(input: ToolInput<ComposeResyncPublishedFeedInput>)` | exposed / `P1-PARITY` |
| `composePullNotificationBatches` | `GET /v1/wikis/{wikiId}/publication/notifications` | `publication.notifications.pull(input: ToolInput<ComposePullNotificationBatchesInput>)` | exposed / `P1-PARITY` |
| `composeRequestDeletion` | `POST /v1/wikis/{wikiId}/deletion` | `deletion.request(input: ToolInput<ComposeRequestDeletionInput>)` | exposed / `P1-PARITY` |
| `composeRunDeletionSweep` | `POST /v1/wikis/{wikiId}/deletion/sweep` | `deletion.sweep.run(input: ToolInput<ComposeRunDeletionSweepInput>)` | exposed / `P1-PARITY` |
| `composeFinalizeWikiDeletion` | `POST /v1/wikis/{wikiId}/deletion/finalize` | `deletion.finalize(input: ToolInput<ComposeFinalizeWikiDeletionInput>)` | exposed / `P1-PARITY` |
| `composeRecordTombstonePropagation` | `POST /v1/wikis/{wikiId}/deletion/tombstone-propagation` | `deletion.tombstonePropagation.record(input: ToolInput<ComposeRecordTombstonePropagationInput>)` | exposed / `P1-PARITY` |
| `composeGetDeletionSweepStatus` | `GET /v1/wikis/{wikiId}/deletion/status` | `deletion.status(input: ToolInput<ComposeGetDeletionSweepStatusInput>)` | exposed / `P1-PARITY` |
| `composeInterlinkRevalidation` | `POST /v1/wikis/{wikiId}/interlink/revalidate` | `interlink.revalidate(input: ToolInput<ComposeInterlinkRevalidationInput>)` | exposed / `P1-PARITY` |
| `composeCreateLiveLink` | `POST /v1/wikis/{wikiId}/interlink/live-links` | `interlink.liveLink.create(input: ToolInput<ComposeInterlinkCommand<CreateLiveLinkInput>>)` | exposed / `P1-PARITY` |
| `composeCreateCopy` | `POST /v1/wikis/{wikiId}/interlink/copies` | `interlink.copy.create(input: ToolInput<ComposeInterlinkCommand<CreateCopyInput>>)` | exposed / `P1-PARITY` |
| `composeContinueCopy` | `POST /v1/wikis/{wikiId}/interlink/copies/{referenceId}/continue` | `interlink.copy.continue(input: ToolInput<ComposeInterlinkCommand<ContinueCopyInput>>)` | exposed / `P1-PARITY` |
| `composeResolveReference` | `POST /v1/wikis/{wikiId}/interlink/references/{referenceId}/resolve` | `interlink.reference.resolve(input: ToolInput<ComposeInterlinkCommand<ResolveReferenceInput>>)` | exposed / `P1-PARITY` |
| `composeResolveCapabilityLink` | `POST /v1/interlink/capability-links/resolve` | `interlink.capabilityLink.resolve(input: ToolInput<ComposeCapabilityResolveInput>)` | exposed / `P1-PARITY` |
| `composePullLiveUpdate` | `POST /v1/wikis/{wikiId}/interlink/references/{referenceId}/pull` | `interlink.liveUpdate.pull(input: ToolInput<ComposeInterlinkCommand<PullLiveUpdateInput>>)` | exposed / `P1-PARITY` |
| `composeResyncLiveLink` | `POST /v1/wikis/{wikiId}/interlink/references/{referenceId}/resync` | `interlink.liveLink.resync(input: ToolInput<ComposeInterlinkCommand<ResyncLiveLinkInput>>)` | exposed / `P1-PARITY` |
| `composeRevokeLiveLink` | `POST /v1/wikis/{wikiId}/interlink/references/{referenceId}/revoke` | `interlink.liveLink.revoke(input: ToolInput<ComposeInterlinkCommand<RevokeLiveLinkInput>>)` | exposed / `P1-PARITY` |
| `composeIssueCapabilityLinkGrant` | `POST /v1/wikis/{wikiId}/interlink/references/{referenceId}/capability-grants` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeRevokeCapabilityLinkGrant` | `DELETE /v1/wikis/{wikiId}/interlink/capability-grants/{bindingId}` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeListReferences` | `GET /v1/wikis/{wikiId}/interlink/references` | `interlink.reference.list(input: ToolInput<ComposeInterlinkCommand<ListReferencesInput>>)` | exposed / `P1-PARITY` |
| `composeListCapabilityLinkGrants` | `GET /v1/wikis/{wikiId}/interlink/capability-grants` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeCrossInstanceCatalogPage` | `POST /v1/cross-instance/published/{targetWikiId}/catalog-page` | `crossInstance.published.catalogPage(input: ToolInput<ComposeCrossInstanceCatalogPageInput>)` | exposed / `P1-PARITY` |
| `composeCrossInstanceChanges` | `GET /v1/cross-instance/published/{targetWikiId}/changes` | `crossInstance.published.changes(input: ToolInput<ComposeCrossInstanceChangesInput>)` | exposed / `P1-PARITY` |
| `composeCrossInstancePublicGate` | `POST /v1/cross-instance/published/{targetWikiId}/gate` | `crossInstance.published.gate(input: ToolInput<ComposeCrossInstancePublicGateInput>)` | exposed / `P1-PARITY` |
| `composeFetchTargetAuthority` | `POST /v1/cross-instance/published/{targetWikiId}/authority` | none (`mcp_not_available`) | security / `P1-PARITY` |
| `composeAdvertiseWiki` | `POST /v1/wikis/{wikiId}/discovery/advertise` | `discovery.advertise(input: ToolInput<ComposeAdvertiseWikiInput>)` | exposed / `P1-PARITY` |
| `composeWithdrawWiki` | `POST /v1/wikis/{wikiId}/discovery/withdraw` | `discovery.withdraw(input: ToolInput<ComposeWithdrawWikiInput>)` | exposed / `P1-PARITY` |
| `composeGetDiscoveryRecord` | `GET /v1/wikis/{wikiId}/discovery` | `discovery.get(input: ToolInput<ComposeGetDiscoveryRecordInput>)` | exposed / `P1-PARITY` |
| `composeDeploymentChecks` | none (internal build/operator only) | none (`mcp_not_available` if invoked) | internal / `P1-PARITY` |

## 6. Invariants

1. **Single composition boundary.** `service-api` integrates only through the
   declared ports (`IdentityPort`, `KeyCustodyPort`, `GnosisExportPort`,
   `BackupRepositoryPort`, `CatalogPort`, `PublicationPort`, `DiscoveryPort`,
   `InterlinkPort`, `CrossInstanceTransportPort`) and
   `DeploymentLicenceSurface`; no sibling internals, direct database access,
   Gnosis wire call or second publication/catalog truth exists.
2. **Auth only through `IdentityPort`.** Every protected request resolves
   authority and authorizes its `WikiAction` through `IdentityPort`; sibling
   ports receive `ResolvedAuthority` only. Operator restore composition requires
   pipeline-bound operator `SessionAuthContext` and `authorizeSystemRestore`
   covering every affected wiki; local owner authority never suffices alone.
   Missing ACL, revoked capability and revoked device take effect on the next
   verification.
3. **External context and oracle boundaries.** Adapters derive
   `ExternalOperationContext.surface` (`http` or `mcp`); an external payload or
   context claiming `surface:'internal'` (or any non-external surface/extra key)
   is refused `validation_error` (`field:'surface'`) before pipeline/port call,
   with no mutation. Internal `OperationContext` (`surface:'internal'`) is used
   only by trusted build/operator `composeDeploymentChecks`, never transport. A
   mismatched/invisible wiki is `wiki_not_found`; public fact-sheet/citation
   lookups return uniform `not_published`; public search calls
   `checkPublicAvailability` before and after catalog and compares
   `publicationRevision`.
4. **One-time secret returns versus never-log/no-refusal/subsequent-read.**
   The following fields are returned **exactly once** to their authenticated/
   authorized caller where explicitly defined: `DeviceEnrollment.deviceToken`,
   `CapabilityGrantIssued.token`, `CapabilityLinkIssued.token`,
   `CrossTenantCapabilityBindingIssued.token`, `AuthenticatedSession.sessionRef`,
   `EscrowRelease.wrappedKey`, and `TenantRecord.databaseId` (opaque locator).
   `ScopedRepositoryKeyCapability` is an opaque capability handle with no raw
   key. None are logged, placed in refusal/error envelopes, health/readiness/
   parity output or subsequent reads, and service-api never stores/caches them.
   `RepositoryKeyMaterial.keyMaterial` is never accepted, returned or logged by
   service-api; `redeemRepositoryKeyCapability` is internal to backup. All
   credentials/tokens/cookies/capability material/keys/paths/bodies/upstream
   payloads/stack traces are never logged or returned in refusal envelopes or
   subsequent reads.
5. **Canonical refusals only.** Every refusal name is in canonical P1 refusal
   set (including `snapshot_not_found`, `snapshot_integrity_failed`,
   `snapshot_conflict`, `licence_boundary_violation`, `route_not_found`,
   `method_not_allowed`, `settings_ownership_conflict`,
   `encryption_lift_required`); status is read from canonical `refusals.json`;
   no refusal name, limit key, fault point, vector or battery is invented.
6. **Refusal is inert.** Pre-flight validation, surface/internal rejection,
   authentication, authorization, carve-out, limit, timeout and gate refusals
   perform no state mutation and emit exactly one structured redacted boundary
   log. A failure after a port mutation is returned as an `ok:true`
   partial/status result, never as a refusal claiming no mutation.
7. **No uncaught throw.** Port rejections/exceptions and unexpected internal
   failures are caught at the boundary, logged as `internal_error` with a
   correlation id, and returned as a redacted `internal_error` refusal; no
   stack trace or unhandled rejection reaches a client.
8. **Additive degradation.** The additive backup path returns a deferred value
   recorded in a redacted log and never an error (`D-15`, `EX-02`); direct calls
   whose upstream is unavailable return `upstream_unavailable`. Remote local-only
   query fallback remains shell-side.
9. **Restore authority and fail-closed quarantine (`D-27`).** Whole-store restore
   only (`D-16`, `EX-06`). `composeRestoreStore` resolves the exact affected set
   from the verified snapshot manifest, obtains an active
   `RestoreAuthorization` from `IdentityPort.authorizeSystemRestore` for the
   operator-kind session covering every affected wiki (malformed/empty/duplicate
   -> `validation_error` `field:'affectedWikiIds'`; local-owner/non-operator/
   uncovered/expired -> `forbidden` `subject:'restore.authority'`), and refuses
   before any restore/publication/catalog mutation when authorization is
   missing/invalid/uncovered (`validation_error` `field:'restoreAuthorization'`
   for malformed shape; `forbidden` `subject:'restore.authority'` for wrong
   kind/state/expiry/restoreId/coverage); no record/activation/quarantine/
   publication mutation/cross-tenant write occurs on refusal and no authority is
   fabricated. It calls `PublicationPort.closePublicGatesForRestore({ctx,
   restoreAuthorization, restoreId, affectedWikiIds})` with that identity
   `RestoreAuthorization` (never local `ResolvedAuthority`/booleans) before
   calling `BackupRepositoryPort.restoreStore`, which atomically commits the
   restore record + durable backup `RestoreQuarantineDirective` before
   visibility. Service-api maps that directive explicitly and validates
   `restoreId`/exact `affectedWikiIds`/durable `persistedAt`/required catalog
   fields (`directiveId`, `issuedBy`, `issuedAt`, `restoreRef`,
   `sourceWatermark`) before calling
   `CatalogPort.applyRestoreQuarantineDirective` with that identity
   `RestoreAuthorization` and mapped catalog directive; mismatch/gap canonical
   refusal (`validation_error` `field:'restore.quarantine'` or `forbidden`
   `subject:'restore.authority'` coverage) with no catalog mutation/barrier
   kept. Any pending/refused gate or catalog step returns `ok:true` partial with
   `blockedWikiIds`/`publicExposureBlocked:true` and a fail-closed barrier
   (`quarantined` public block) until retry/reconcile. Reconcile preflights
   owner-only `wiki.manage_acl` + `wiki.write`, missing ACL `wiki_not_found`
   keeps quarantine/barrier, reconciles backup then catalog last then
   `releaseRestorePublicGate`; barrier releases only after all three succeed.
   Cross-tenant DB transaction atomicity is not claimed; quarantine is
   authority-independent until reconciliation.
10. **Publication is one-way, two-step and single-gated (`D-18`, `D-19`,
    `D-25`, `D-30`).** `service-api` owns no publication flag; transitions wire
    `request` -> `confirm` -> (`cancel` before `publishAfter` or `complete` at/
    after `publishAfter`) with `publication_confirm_delay_seconds` default 86400;
    cancel too late and reverse return `publication_irreversible`; no state is
    published before completion; client-encrypted attempts return
    `encryption_lift_required`; gates/feed/fact-sheet/vector paths consult
    publication; public search checks availability before/after catalog and
    discards on revision mismatch/refusal. Change events are the real-time
    database outbox stream (`change_event_max_delay_seconds = 0`, `releasedAt`
    on every event) bounded by publication event-log row/byte caps (10000/
    67108864 baseline) with pruned cursor `resync_required` and malformed cursor
    `cursor_invalid`; `resyncPublishedFeed` is explicit baseline reset with no
    caller cursor; notifications are batched (`notification_batch_delay_seconds`
    default 300) and never delay the stream. No service-api cache/cadence/
    retention override or blocked-decision policy log exists.
11. **Deletion sweep authority is fresh and tenant deletion gate is
    publication-derived (`D-17`, `D-29`).** Every request/sweep/finalize/
    tombstone-propagation/withdraw/cleanup call takes a fresh authority; no
    authority or credential is stored, reused or logged. `requestWikiDeletion`
    commits durable closure/tombstone, gate closure, 30-day default
    `retentionWindowDays`/`earliestFinalizeAt` and sweep steps; public withdrawal
    is immediate; `backup_generations` purge and `tenant_deletion_finalize`/key/
    repository rotation occur only at/after `earliestFinalizeAt`. Pre-window
    `composeFinalizeWikiDeletion` propagates `forbidden`
    `subject:'deletion.retention_window'` with no mutation; at/after window
    publication finalizes without service-api touching keys or tenant DBs.
    Sweep cleanup is bounded to one interlink page/call returning
    `RevalidateReferencesResult` or canonical refusal recorded inertly in
    `interlinkRefusal` on an ok composite (no tombstone/cursor mutation) and
    retried idempotently; done steps are not repeated. `composeRecordTombstonePropagation`
    records `propagated` or explicit lazy audit (`recorded_lazy` + auditRef)
    through publication; `DeletionSweepStatus`/result expose truthful
    `tombstonePropagation`/`completionBlockedBy`; no cross-tenant mutation or
    completion claim beyond publication. `composeCoordinateTenantDeletion`
    explicitly calls `derivePublicationDeletionGate(status)` on the
    authoritative `DeletionSweepStatus` and passes the resulting
    `PublicationDeletionGate` to deployment-licence before identity tenant
    deletion; no caller booleans/parallel gate type.
12. **Bounded transport and canonical limits (`D-22`, `D-23`, `D-30`).**
    Adapters own raw byte bound (`json_request_body_bytes_max`), JSON parse, id
    assignment and surface derivation; pipeline verifies `RawSizeProof`.
    Pagination respects `api_page_size_default`/`api_page_size_max`; tokens
    respect `capability_token_bytes_max`/`device_token_bytes_max`; correlation
    respects `correlation_id_bytes_max`; deadline `request_timeout_seconds`
    (30s default; route override may tighten only); rate limit
    `rate_limit_requests_per_minute` (600 baseline, configurable, no disable);
    log detail `log_detail_bytes_max`; export/change/interlink bounds
    (`gnosis_export_staged_bytes_max`, `gnosis_export_pages_max`,
    `gnosis_change_batch_events_max`, `gnosis_change_batch_bytes_max`,
    `interlink_delivery_retry_max`) are owner-enforced/propagated. Canonical
    accepted values read from `limits.json`: `retention_window_days=30`,
    `publication_confirm_delay_seconds=86400`,
    `change_event_max_delay_seconds=0`, `notification_batch_delay_seconds=300`,
    `publication_event_log_rows_max=10000`,
    `publication_event_log_bytes_max=67108864`.
    `gnosis_export_page_bytes_max` and `catalog_count_floor` are
    `not_applicable`: no per-page byte cap (Gnosis pagination handles large
    documents); private wikis are not externally indexed and contribute nothing
    (`catalog_count_floor` is `not_applicable`; `total` is a plain integer
    tier-local count). No unbounded loop, queue or
    recursive dispatch exists.
13. **Structured redacted logs and never-log list.** Every refusal emits one
    record with `level`, `subsystem:'service-api'`, `event`, `operation`
    (matching `ServiceOperationId` or `TransportLogOperation`), `refusal`,
    `correlationId`, `requestId`, `subject`/`field`, and redacted `detail` whose
    serialized size is `<= log_detail_bytes_max`. Never logged: passwords,
    device tokens, session references, capability tokens/material, cookies,
    Authorization headers, OIDC codes/assertions/provider subjects, second-factor
    proofs, plaintext/escrow-wrapped/repository keys or `keyMaterial`, raw host
    paths/DSNs/database/object locators, request bodies/param values, upstream
    payloads, stack traces to clients. One-time return fields are governed by
    invariant 4. The only non-refusal block diagnostic is
    no blocked-pending union or policy log exists; wrappers return concrete
    declared results or canonical refusals only.
14. **D4 parity, final surface and security carve-out (`D-24`).** Every P1
    feature is available in managed and self-instantiated deployments; no
    hosted-only capability. §5.7 is the final enumeration of HTTP routes and
    non-security MCP tools/signatures. Security configuration on MCP returns
    `mcp_not_available` before any port call or mutation; deployment/licence/
    operator checks are internal-only and unexposed; adapters reject caller
    `internal`; unknown route/tool returns `route_not_found`.
15. **Public search availability and vector gate (`D-23`, `D-25`, `D-26`).**
    Public search validates closed query/limit shape and `wikiId`, checks the
    barrier (`quarantined`), calls authority-free
    `PublicationPort.checkPublicAvailability({ctx, wikiId})` before and after
    catalog with `publicationRevision` compare/discard, and returns catalog's
    plain integer tier-local `total` unchanged. `public_catalog` contains only
    externally indexable published `public`-level rows; private wikis contribute
    nothing; `catalog_count_floor` is `not_applicable`. Vector egress
    (`includeVectors:true`) requires authority-free
    `checkPublicPublicationGate({ctx, wikiId, path:'vector_egress'})` returning
    `PublicationGateDecision`; citation/fact-sheet is never substituted; a
    `not_published`/`encryption_lift_required`/`upstream_unavailable` refusal
    propagates before catalog. Client-encrypted wiki/index/publication/vector
    paths propagate `encryption_lift_required`; lifting is identity-owned
    `liftWikiEncryption` with hazard/irreversible confirmation. No tenant
    enumeration/cross-wiki fan-out exists.
16. **Owner-only identity reads and provisioning (`D-21`, `D-25`, `D-28`).**
    `getAclRow`, `getTenantRecord` and provisioning observation require
    owner-only `wiki.manage_acl` before any read/port call; editor/viewer get
    `forbidden`. Provisioning accepts only bound `SessionAuthContext`, process
    `ValidatedDeploymentProfile`, and explicit `escrowWrappedKey` iff effective
    level is `client_escrow_wrapped` (including omitted default), forwards it
    directly to `IdentityPort.provisionTenantWiki` and makes no separate
    `initializeWikiKey` call; placement uses accepted `one_database_per_tenant_
    shared_cluster` and `instanceRevisitPolicy` (trigger
    `tenant_requires_own_region_and_own_blast_radius`, owner
    `deployment-licence`, `instanceProvisionedInP1:false`). No key material is
    synthesized or logged; repository-key capability issue returns only opaque
    handle and redeem is never exposed.
17. **Opaque settings.** Settings values/bookmarks are never interpreted, never
    logged, and never confused with a change-feed cursor; canonical
    `settings_ownership_conflict` and bounds refusals propagate unchanged.
18. **No false byte bound (`D-22`).** `gnosis_export_page_bytes_max` is
    `not_applicable`; pagination handles arbitrarily large documents and no
    per-page/per-document byte cap exists. Inbound envelope bound
    `json_request_body_bytes_max` and total staging bounds remain enforced;
    upstream `payload_too_large` propagates unchanged.
19. **Health/readiness are non-sensitive.** Health, readiness and parity
    responses carry no secrets, credentials, raw host paths, upstream payloads or
    aggregate counts and perform no business mutation.
20. **Deployment posture validated at root via independent evidence.** `composeDeploymentChecks`
    accepts only internal `OperationContext` (`surface:'internal'`) and
    `DeploymentProfileInput`, then calls `validateDeploymentProfile`,
    `auditProcessSeam` and `runLicenceLint` against the independent evidence
    source; no caller census/launch/notice/module claim is accepted. Violations
    fail closed `licence_boundary_violation`, malformed input `validation_error`,
    lint fault redacted `internal_error`; unexposed externally.
21. **External route/method resolution.** Unknown route/operation/tool is
    canonical `route_not_found` (404); wrong method on a registered route is
    `method_not_allowed` (405); neither mutates state or resolves a port call.
22. **Accepted decisions are fixed.** `D-17`–`D-30` are accepted on 2026-12-23
    and cannot be overridden by caller input or relaxed locally; no decision
    marker remains in this boundary.

## 7. Integration rules

- Siblings integrate only through declared ports; importing or reading sibling
  internals is a defect. `service-api` imports types and calls operations only
  from the dependency interfaces and canonical types.
- Every authority-scoped composition operation receives `AuthContext` derived
  from `IdentityPort`, checks `wikiId === auth.authority.wikiId` and authorizes
  the operation action through `IdentityPort`; ports revalidate as their own
  contracts require. A mismatch/invisible wiki is `wiki_not_found`.
- Public lookups legitimately lack private authority:
  `PublicationPort.checkPublicAvailability({ctx, wikiId})` is used before and
  after public catalog reads (revision compare/discard);
  `checkPublicPublicationGate({ctx, wikiId, path})` is authority-free for
  `searchability`/`reference`/`citation`/`vector_egress` and never substitutes
  citation for `vector_egress`; `getPublicFactSheet`/`gateCitation` serve
  citation only; `CatalogPort.queryCatalogPublic` reads the public catalog only.
  `service-api` never opens private catalog paths. Private wiki rows do not
  contribute to public catalog/aggregates; `catalog_count_floor` is `not_applicable` (`D-23`).
- `publication` remains the sole caller of `CatalogPort.projectPublicCatalog`
  with `decision:'published'` and sole orchestrator of `CatalogPort.deleteWikiCatalog`;
  `service-api` never exposes raw projection/indexing/catalog deletion as
  tenant-editable operations. Publication transition/request/confirm/cancel/
  complete, real-time outbox feed, resync baseline, batched notifications,
  deletion request/sweep/finalize/status, truthful `tombstonePropagation`/
  `completionBlockedBy`, durable tombstone, public gates and
  `derivePublicationDeletionGate` are consumed through `PublicationPort`.
- `backup` has no `CatalogPort` or `PublicationPort` edge. Restore quarantine
  orchestration is owned by service-api under `D-27`: verify manifest ->
  `authorizeSystemRestore` (operator session, exact affected set) ->
  `closePublicGatesForRestore({ctx, restoreAuthorization, restoreId,
  affectedWikiIds})` using identity's `RestoreAuthorization` (never local
  `ResolvedAuthority`) for all affected wikis -> `restoreStore` (atomically
  commits record + durable backup directive before visibility) -> validated
  mapping to `CatalogPort.RestoreQuarantineDirective` -> catalog
  `applyRestoreQuarantineDirective` with the identity
  `RestoreAuthorization`/mapped directive; partial gate/apply keeps fail-closed
  barrier until retry/reconcile; reconcile releases backup, catalog then
  publication gate last. No cross-tenant DB transaction atomicity is claimed.
  Backup entry operations requiring repository-key capability issuance
  (snapshot write/verify/prune and restore caller authority) preflight owner
  `key.repository` authority (not weaker `wiki.write`; editors refused) and
  forward normalized `secondFactor` to backup/identity; service-api never
  exposes `redeemRepositoryKeyCapability`, raw keys or `RepositoryKeyMaterial`.
- `interlink` has no publication callback; `service-api` composes bounded
  `InterlinkPort.revalidateReferences` pages during deletion request/sweep and
  exposes explicit revalidation for retries. Every wrapper returns concrete
  updated interlink result values (`ReferenceRecord`, `ResolvedCapabilityLink`,
  `PullLiveUpdateResult`, `RevalidateReferencesResult`) or propagates canonical
  refusals (`encryption_lift_required`, `not_published`, `capability_invalid`,
  `capability_revoked`, `resync_required`, `cursor_invalid`, etc.); no
  record/delivery/cursor/tombstone mutation on refusal; no
  `concrete updated interlink results`/blocked-pending union exists in service-api.
  `CrossInstanceTransportPort` is consumed for outbound published-only
  catalog/change/gate/authority operations with exact
  `targetTenantId`/`bindingScope` forwarding; public gates are authority-free
  using `PublicPublicationGatePath`, citation never substitutes for
  `vector_egress`, and no inbound push exists. Cross-tenant capability bindings
  are issued/verified/revoked through `IdentityPort` exact-target operations
  using `CrossTenantCapabilityBindingIssued`/`Resolved`/`Record` and exact
  `bindingId`/target fields, never local target rows/stateless
  JWT/publication-gate replacements.
- `DiscoveryPort` is the only Solomon path; `service-api` never advertises or
  withdraws through another component. `advertiseVectors` is explicit and
  missing is `validation_error`; client-encrypted `encryption_lift_required`;
  private/pending/deleting/deleted `not_published`; deletion withdrawal is
  truthful `withdraw_pending`/`withdrawn`, never unpublish.
- `DeploymentLicenceSurface` is composed at root for deployment profile,
  placement (accepted `D-21` instance revisit policy), posture, independent-
  evidence licence lint/process-seam checks and tenant-deletion coordination;
  violations canonical `licence_boundary_violation`; no provider port or sibling
  dependency edge. Build/operator checks use internal `ctx.surface:'internal'`
  only, accept no caller census/launch evidence and are unexposed over HTTP/MCP
  (`D-24`).
- `composeCoordinateTenantDeletion` calls publication's
  `derivePublicationDeletionGate(status)` on the `DeletionSweepStatus` returned
  by publication, then passes the resulting `PublicationDeletionGate` to
  `DeploymentLicenceSurface.coordinateTenantDeletionRequest` before identity
  tenant deletion; no caller booleans/parallel gate accepted.
- Provisioning forwards validated profile's immutable `regionPolicy`, bound
  session context and explicit `escrowWrappedKey` directly into
  `IdentityPort.provisionTenantWiki`; `composeLiftWikiEncryption` uses identity
  `liftWikiEncryption` with both confirmations and MCP carve-out; no post-
  provision `initializeWikiKey` call, no hidden key source.
- Accepted rulings are fixed; caller input cannot override `D-17`–`D-30`:
  retention 30 days default/configurable; two-step publication/cancel delay
  86400; outbox real-time events/300s batched notifications; embedding
  comparison absent (`EX-05`); DB-per-tenant shared cluster with revisit trigger;
  pagination handles large docs with no page byte cap; private wikis not
  externally indexed/`catalog_count_floor` is `not_applicable`; final HTTP/MCP enumeration + carve-out;
  client-encrypted backup-only until `liftWikiEncryption`; cross-instance
  transport/public gates/cross-tenant bindings; operator restore authority and
  fail-closed quarantine; scoped repository key capabilities; publication-owned
  tombstone/sweep completion; bounded event log rows/bytes.

## 8. Canonical refusal, limit, fault and vector references

- **Refusal names:** `ServiceRefusalName` is exactly the canonical P1 refusal
  census owned by `service-api` (including `snapshot_not_found`,
  `snapshot_integrity_failed`, `snapshot_conflict`,
  `licence_boundary_violation`, `route_not_found`, `method_not_allowed`,
  `settings_ownership_conflict`, `encryption_lift_required`). Upstream port
  refusals propagate unchanged when canonical; no other name is emitted. HTTP
  status mapping is read from `strata/canonical/refusals.json`.
- **Limits used (values/defaults from `strata/canonical/limits.json`):**
  `json_request_body_bytes_max` (inbound request body bound),
  `api_page_size_default`/`api_page_size_max` (pagination/feed/list/
  revalidation/notification page bounds), `capability_token_bytes_max`,
  `device_token_bytes_max`, `settings_record_bytes_max`/
  `settings_live_keys_max` (Gnosis settings pass-through),
  `gnosis_export_page_limit_min`/`gnosis_export_page_limit_max` (direct export
  item limit), `gnosis_export_staged_bytes_max`/`gnosis_export_pages_max`
  (total export staging bounds), `gnosis_change_batch_events_max`/
  `gnosis_change_batch_bytes_max`, `interlink_delivery_retry_max`,
  `log_detail_bytes_max`, `request_timeout_seconds`,
  `correlation_id_bytes_max`, `rate_limit_requests_per_minute`,
  `retention_window_days` (30 default, configurable),
  `publication_confirm_delay_seconds` (86400 default, configurable),
  `change_event_max_delay_seconds` (0, outbox stream),
  `notification_batch_delay_seconds` (300 default, configurable),
  `publication_event_log_rows_max` (10000 baseline),
  `publication_event_log_bytes_max` (67108864 baseline).
  `gnosis_export_page_bytes_max` and `catalog_count_floor` are
  `not_applicable` (D-22/D-23): no per-page byte cap; private wikis are not
  externally indexed and contribute nothing (`catalog_count_floor` is
  `not_applicable`). All values are single-sourced in `limits.json`; no
  hand-copied
  normative value is used.
- **Fault points:** `service-api` owns no canonical fault point; it propagates
  faults at canonical upstream points (`fault.identity.token_verify`,
  `fault.identity.grant_lookup`, `fault.identity.key_unwrap`,
  `fault.gnosis.export`, `fault.gnosis.changes`,
  `fault.backup.repository_write`, `fault.backup.repository_read`,
  `fault.backup.restore`, `fault.catalog.write`, `fault.catalog.query`,
  `fault.catalog.rebuild`, `fault.publication.event_emit`,
  `fault.publication.delete_sweep`, `fault.discovery.advertise`,
  `fault.interlink.delivery`, `fault.interlink.transport`,
  `fault.deployment.licence_lint`). `fault.gnosis.import` is reserved and never
  invoked in P1 (`D-16`, `EX-06`). No new fault point is invented.
- **Vectors owned or co-owned:** `AV-01`, `AV-02`, `AV-03`, `AV-04`, `AV-05`,
  `AV-06`, `AV-07`, `AV-10`, `AV-16`, `AV-17`, `AV-18` per
  `strata/canonical/registry.json`, with cross-component control participation
  for `AV-08`, `AV-09`, `AV-11`, `AV-12`, `AV-13`, `AV-14`, `AV-15`. Full mapping
  is in `L3/attack-surface.md`.
- **Accepted exceptions referenced narrowly:** `EX-01` (`client_no_escrow`
  hazard disclosure and `key_unavailable` only), `EX-02` (additive backup
  deferral only; direct calls return `upstream_unavailable`), `EX-03`
  (`publication_irreversible`/deletion sweep only), `EX-04` (live-link
  existence/liveness leak carried from interlink with real-time outbox, 0s
  max delay and batched notifications; copies no liveness/no `EX-04`), `EX-05`
  (embedding comparison absent; tests assert absence only), `EX-06` (whole-store
  restore and quarantine only until Gnosis import lands), `EX-07` (P3
  routes/features absent; tests assert absence only).

## 9. Dependencies, consumers and accepted rulings

- **Dependencies:** all seven components per canonical `registry.json`:
  `identity-tenancy` (`IdentityPort`, `KeyCustodyPort`), `gnosis-sync`
  (`GnosisExportPort`), `backup` (`BackupRepositoryPort`), `catalog`
  (`CatalogPort`), `publication` (`PublicationPort`, `DiscoveryPort`),
  `interlink` (`InterlinkPort`, `CrossInstanceTransportPort`) and
  `deployment-licence` (`DeploymentLicenceSurface`, non-port contract). No
  dependency cycle or back-edge is created.
- **Consumers:** external clients (shell, local Gnosis instance, published
  wiki peers, Solomon peers, operator tooling using deployment-seeded operator
  accounts), build/release tooling for licence checks, and deployment operators
  consuming health/readiness/parity. No sibling consumes `ServiceSurfacePort`
  as a library.
- **Accepted rulings applied:** `D-17` 30-day default configurable retention,
  soft-delete then hard-delete/key/repository rotation, pre-window finalize
  `forbidden` `subject:'deletion.retention_window'`; `D-18` two-step publication
  + 24h cancel delay wired through `composeTransitionPublication`; `D-19`
  real-time DB outbox change stream (`0s`) plus batched notifications (`300s`
  default) exposed through stream + `composePullNotificationBatches`; `D-20`
  embedding comparison absent (`EX-05`) and tested as absent; `D-21` keep
  one-DB-per-tenant shared cluster with revisit trigger/owner on profile,
  placement and observation; `D-22` pagination handles large documents,
  `gnosis_export_page_bytes_max` `not_applicable`; `D-23` private wikis not
  externally indexed, `catalog_count_floor` is `not_applicable`, plain tier-local totals; `D-24` final
  HTTP routes and non-security MCP tools with security carve-out and unexposed
  deployment checks; `D-25` client-encrypted backup-only, canonical
  `encryption_lift_required`, identity `liftWikiEncryption` exposed with
  hazard/irreversible confirmation; `D-26` `CrossInstanceTransportPort`,
  authority-free public gates, identity cross-tenant bindings, never citation
  for vector_egress; `D-27` operator `authorizeSystemRestore` covering every
  affected wiki, publication/catalog gate closure + durable directive before
  visibility, no cross-tenant atomicity; `D-28` identity-owned scoped
  repository key capability issue, redeem internal to backup only, no raw keys
  in service-api; `D-29` publication-owned durable tombstone/bounded
  propagation, truthful `tombstonePropagation`/`completionBlockedBy`, no
  cross-tenant mutation assumption; `D-30` event-log 10000 rows/67108864 bytes
  baseline, pruned cursor resync/rebuild.
- **Implementation constraints (no open architectural decision):** delayed or
  scheduled work (scheduled backup, retention-delayed sweep/finalize, cleanup
  retries) is caller/scheduler-driven with a fresh authority each invocation;
  service-api stores no authority, token, credential or key material. No
  decision marker remains open.

## Post-freeze additive inbound peer transport surface

`service-api` additionally serves the standalone cross-instance peer HTTP
contract (`src/interlink/transport/http-peer-contract.md`) under
`/v1/peer/published/{targetWikiId}/{catalog-page,changes,gate,authority,availability,baseline-reset}`.
This is a separate additive transport surface and does not alter the 78 user
HTTP routes / 49 exposed MCP tools. All requests are POST JSON with
`x-zodiac-peer-contract-version: 1`; peer auth is constant-time and fail-closed
unless an explicit unauthenticated opt-in is configured. Public probes collapse
unknown/private/client-encrypted/deleted identically to `not_published`; catalog
items are reconstructed from closed public fields with vectors stripped;
changes/baseline apply pre/post availability+revision fences; authority returns
a verified purpose-bound viewer target authority (any authoritative encryption
level passed to interlink for D-25 enforcement); baseline-reset is target-only.
Tests: `tests/service-api/peer-routes.test.ts`. Attack-vector anchors:
AV-02, AV-03, AV-05, AV-10, AV-17; batteries ATK-E2E-02/05/07/09.

<!-- BEGIN GENERATED canonical-reference -->
_Generated by `strata/tools/docs-generate.mjs` from `strata/canonical/*.json`. Do not hand-edit._

- **Product:** Zodiac — AGPL-3.0-only; managed service with self-instantiated parity.
- **Phases:** P1 (in-design) — Backup + remote search + cross-wiki interlinking for Gnosis-backed wikis; P3 (deferred).
- **Phases / components (8):** `identity-tenancy` (IDT, wave 0); `gnosis-sync` (SYN, wave 1); `backup` (BKP, wave 2); `catalog` (CAT, wave 2); `publication` (PUB, wave 4); `interlink` (ILK, wave 5); `deployment-licence` (DEP, wave 5); `service-api` (API, wave 6).
- **Pending decisions:** none.
- **Canonical censuses:** 30 refusals; 28 limits (pending keys: none).
- **Global attack vectors:** AV-01–AV-18 (18); **batteries:** ATK-E2E-01–ATK-E2E-10 (10).
- **Retired tokens:** 2 (names are not reproduced here; enforced by `docs-lint.mjs`).
<!-- END GENERATED canonical-reference -->
