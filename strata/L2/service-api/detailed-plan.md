# L2 — `service-api` detailed plan

**Component:** `service-api` (prefix `API`, wave 6)
**Boundary:** composition root and external service surface; see
`interface.md` for the contract surface, types and invariants.
**Authority:** Canonical facts and accepted rulings `D-17`–`D-30` (2026-12-23)
live in `strata/canonical/` and `strata/L1/decisions.md`; this plan never
restates canonical censuses.

> **External surface status — FINAL (`D-24`).** HTTP JSON API is the canonical
> backend surface and all P1 HTTP methods/routes plus non-security MCP tools
> and exact signatures are frozen in `interface.md` §5.7. Security
> configuration has HTTP routes only and returns `mcp_not_available` on MCP;
> deployment/licence/operator checks are build/operator internal and unexposed.
> Adapters derive `http`/`mcp` and reject caller-supplied `internal`. All
> accepted rulings are applied exactly; no decision marker is open.

## 1. Composition and state model

`service-api` is stateless with respect to tenant business data. It holds no
tenant database, no catalog row, no publication flag, no key material, no
backup artifact and no session/credential store. Its only process state is:

- the branded `ValidatedDeploymentProfile` validated at startup through
  `DeploymentLicenceSurface.validateDeploymentProfile` (logical references
  only, no raw host paths) plus the returned `ProcessSeamAudit` /
  `LicenceLintReport` digest posture from the independent
  `LicenceEvidenceSource`; no caller-supplied census or launch declaration is
  accepted or retained. The profile carries accepted `D-21` instance revisit
  policy (`one_database_per_tenant_shared_cluster`, trigger
  `tenant_requires_own_region_and_own_blast_radius`, owner `deployment-licence`,
  `instanceProvisionedInP1:false`), `D-25` encryption-level capability posture
  and `D-28` repository key hierarchy posture;
- the frozen logical-operation/route registry mapping every
  `ServiceOperationId` to its exact HTTP method/path and non-security MCP tool
  binding from `interface.md` §5.7;
- ephemeral per-request context (adapter-derived `ExternalOperationContext`
  requestId/correlationId/surface, `RawSizeProof`, auth context, deadline/clock,
  redacted log context), discarded after the response;
- rate-limit counters keyed by a non-reversible key derived from caller
  credential/caller class (never raw token/cookie in a log or response; policy
  baseline `rate_limit_requests_per_minute` 600, deployment-configurable, no route
  may disable bounding);
- a fail-closed restore quarantine barrier of wiki ids not yet proven
  quarantined/public-gated (not a second publication truth and never a substitute
  for publication closure or catalog quarantine);
- last-observed dependency readiness state (canonical dependency name, state,
  optional canonical refusal name; no payloads, counts or paths).

No background queue, no inbound listener callback, no retained `ResolvedAuthority`
or `RestoreAuthorization`, no stored `sessionRef`/capability token, no stored
one-time return secret and no second publication/catalog truth is created. The
only one-time return fields are enumerated in `interface.md` §6 invariant 4;
they are returned once to the authorized caller, never logged, never in
refusal/error envelopes and never in subsequent reads. Delayed work (scheduled
backup, retention-delayed sweep/finalize, cleanup retries) is caller/scheduler-
driven with a fresh authority per invocation.

### 1.1 Modules and responsibilities

| Module | Responsibility |
| --- | --- |
| `transport/http-json-adapter.ts` | Own raw bytes, `json_request_body_bytes_max` bound, JSON parse, id/correlation (`correlation_id_bytes_max`), surface derivation (`http`), `RawSizeProof`, pre-parse `ServiceEnvelope`; final §5.7 routes |
| `transport/mcp-adapter.ts` | Own raw bytes/parse/ids/surface derivation (`mcp`), pre-parse envelope, fail-closed carve-out, final non-security tool dispatch (§5.7), unknown tool `route_not_found` |
| `transport/route-registry.ts` | Frozen operation -> HTTP method/route and MCP tool binding; wrong method `method_not_allowed`; unknown `route_not_found` |
| `transport/request-bounds.ts` | Operation-level closed shape/type/enum validation, canonical page/token bounds; adapter pre-parse bound proof verification; `validation_error`/`payload_too_large` |
| `transport/rate-limiter.ts` | Canonical `rate_limit_requests_per_minute` baseline (deploy-configurable, no disable) and `rate_limited` with no mutation |
| `transport/refusal-envelope.ts` | `Outcome` to `ServiceEnvelope` (`SuccessEnvelope`/`RefusalEnvelope`); canonical status lookup from `refusals.json`; same return type across all outcomes |
| `auth/request-auth.ts` | Credential shape/length validation; `IdentityPort` authentication/verification; `ResolvedAuthority`/`SessionAuthContext` binding; never logs credentials; operator session binding for restore |
| `auth/authorization-gate.ts` | `IdentityPort.authorizeAction` per operation action; owner-only `wiki.manage_acl` for ACL/tenant reads; mismatch/invisible `wiki_not_found` |
| `auth/security-carveout.ts` | Fail-closed MCP security-configuration classifier; returns `mcp_not_available` before any port call; rejects `surface:'internal'` at external boundary |
| `auth/session-context.ts` | Server-side `AuthContext`/`SessionAuthContext` handling with no secret logging or raw sessionRef composition input |
| `composition/service-composition-facade.ts` | Implements exact `ServiceComposition` facade; maps `ServiceOperationId`/method names to orchestrators |
| `composition/backup-orchestrator.ts` | Snapshot write/verify/prune preflight owner `key.repository` authority (editors refused) and forward normalized `secondFactor`/fence/posture; list/read; direct/additive deferral, snapshot refusal propagation; D-28 keys stay inside backup port |
| `composition/restore-orchestrator.ts` | Whole-store restore D-27: verify manifest affected set -> `authorizeSystemRestore` operator RestoreAuthorization -> validate RestoreAuthorization -> `closePublicGatesForRestore({restoreAuthorization,...})` all affected wikis -> `restoreStore` atomic record+durable backup directive -> validated mapper to catalog RestoreQuarantineDirective -> `applyRestoreQuarantineDirective` with authorization; fail-closed barrier/status; owner-only reconcile with backup, catalog then `releaseRestorePublicGate` last |
| `composition/catalog-orchestrator.ts` | Rebuild, change sync, catalog state, private query, export/settings wrappers; client-encrypted `encryption_lift_required` propagation |
| `composition/publication-orchestrator.ts` | State/transition request-confirm-cancel-complete/reproject/gates/fact-sheet/citation/real-time feed/resync/batched notifications/public gate; D-18/D-19/D-25/D-30 exact |
| `composition/deletion-sweep-orchestrator.ts` | Deletion request, sweep with fresh authority, finalize (D-17 pre-window forbidden), record tombstone propagation (D-29), status, bounded interlink cleanup; `composeCoordinateTenantDeletion` calls `derivePublicationDeletionGate(status)` and passes resulting `PublicationDeletionGate` to deployment-licence |
| `composition/interlink-orchestrator.ts` | Reference/capability pass-through including `continueCopy`, bounded revalidation; concrete updated interlink result values or canonical refusals; cross-instance transport wrappers with targetTenantId/bindingScope; identity cross-tenant binding exact target/bindingId; D-26/D-29 exact |
| `composition/search-orchestrator.ts` | Private search auth binding; public search availability pre/post with `publicationRevision` compare, authority-free `checkPublicPublicationGate('vector_egress')`, plain tier-local totals, single-tenant quarantine barrier |
| `composition/discovery-orchestrator.ts` | Solomon advertise/withdraw/record wrappers only; explicit `advertiseVectors`, client-encrypted refusal, truthful withdrawal |
| `composition/settings-orchestrator.ts` | Opaque settings pass-through and ownership conflict/bounds propagation |
| `composition/identity-orchestrator.ts` | Auth/account/device/ACL/capability/key wrappers, owner-only reads, provisioning with bound session/profile/region/explicit escrow material forwarded directly to `IdentityPort.provisionTenantWiki`, `liftWikiEncryption`, repository-key capability issue, cross-tenant binding issue/verify/revoke with identity `CrossTenantCapabilityBinding*`/`bindingId`/exact target fields; never `redeemRepositoryKeyCapability`/`initializeWikiKey`/`destroyWikiKey` |
| `composition/deployment-orchestrator.ts` | Startup profile validation, placement, posture, parity/health checks, independent-evidence licence/process audit, internal build/operator checks (unexposed) |
| `parity/d4-parity.ts` | P1 parity manifest, final D4 parity entries/routes/tools/carve-out matrix |
| `health/health-service.ts` | Liveness/readiness report from validated posture and observed states |
| `logging/redacted-log.ts` | Canonical structured log emission, `log_detail_bytes_max`-bounded allowlisted redacted detail |
| `errors/refusal-mapping.ts` | Canonical refusal names/status lookup, inert refusal construction |
| `bounds/limits-adapter.ts` | Canonical limit reads only from `limits.json` (including D-17/D-18/D-19/D-30 values; `not_applicable` D-22/D-23 keys) |

### 1.2 Request pipeline order (single transport contract)

**Adapter pre-parse stage (HTTP/MCP adapters own all raw handling):**

A1. **Derive surface.** Adapter sets `ExternalOperationContext.surface` from
    transport (`'http'` or `'mcp'`). External payloads have no `surface` key; an
    attempted `surface:'internal'` or extra `surface` field is rejected
    `validation_error` (`field:'surface'`) with no pipeline/port/mutation.
A2. **Assign ids.** Adapter generates `requestId`; accepts inbound
    `correlationId` only when UTF-8 bytes `<= correlation_id_bytes_max` and safe
    opaque-id grammar matches, otherwise generates a new one; raw invalid values
    are never logged/echoed. Pre-parse failures log with operation
    `transport.preparse`.
A3. **Body bound before parse.** Enforce `json_request_body_bytes_max` on raw
    bytes and declared length: oversize returns `payload_too_large` (413,
    `field:'body'`) without parsing/port call/mutation.
A4. **Parse and shape.** Malformed JSON returns `validation_error`
    (`field:'body'`). On success adapter produces `ParsedServiceRequest` plus
    `RawSizeProof` and passes both to `ServiceSurfacePort.handleRequest`.
A5. **Pre-parse envelope.** Adapter maps pre-parse failures to the same
    `ServiceEnvelope` refusal shape and emits one boundary log; no pipeline call.

**Pipeline stage (receives parsed request + `RawSizeProof` only):**

1. **Verify proof.** Absent/forged/mismatched/over-bound `RawSizeProof` returns
   `validation_error` (`field:'rawProof'`) inertly; pipeline never reads raw
   bytes or re-parses.
2. **Rate limit.** Evaluate canonical baseline
   `rate_limit_requests_per_minute` (600, deployment-configurable, no route may
   disable bounding) using a non-reversible key; exceed returns `rate_limited`
   (429), redacted log `request.rate_limited`, no port call/mutation.
3. **Route/method/tool resolve.** Registered route with wrong HTTP method returns
   `method_not_allowed` (405, `field:'method'`); unknown route/operation/tool
   returns `route_not_found` (404, `field:'route'|'operation'`); log operation
   `route.resolve`; no port call/mutation. Bindings are the frozen §5.7 table.
4. **Security-configuration carve-out.** If `surface:'mcp'` and the operation is
   security configuration or cannot be positively classified non-security,
   return `mcp_not_available` before authentication/port calls/mutation; log
   `subject:'mcp.security_configuration'`. Applies pre-auth too; deployment/
   licence/operator checks are internal-only and never external.
5. **Authenticate.** Unless pre-auth (local account creation/login, OIDC
   callback), validate credential shape/length then call `IdentityPort`
   (`authenticateDeviceToken`+`resolveAuthority`, `resolveAuthority` for session,
   `verifyCapabilityGrant` for capability token). Canonical refusals:
   `unauthenticated`, `capability_invalid`, `capability_revoked`,
   `wiki_not_found`; missing credential on protected op is `unauthenticated`.
   Bound `SessionAuthContext` is produced for provisioning and restore; no raw
   sessionRef is accepted at composition input. Credentials are never logged or
   placed in envelopes. Restore additionally requires an operator-kind session
   and `authorizeSystemRestore` coverage of every affected wiki; local owner
   authority never suffices.
6. **Authorize.** For every wiki-scoped operation call
   `IdentityPort.authorizeAction(ctx, authority, action, resource)` with the
   operation's declared action; propagate `forbidden`/`wiki_not_found`; bind
   `wikiId === authority.wikiId` (mismatch `wiki_not_found`); client-encrypted
   public/index/reference/cite/vector actions propagate
   `encryption_lift_required`. Owner-only reads (`getAclRow`, `getTenantRecord`,
   ACL/tenant observation) require `wiki.manage_acl` before the read/port call;
   editor/viewer get `forbidden`.
7. **Operation shape/bounds.** Closed operation input validation (missing/extra
   keys, wrong types, enum values, `limit` in canonical page bounds, settings
   shape, cursor presence, cross-tenant exact target/reference/scope, lift
   confirmations, restore scope) -> `validation_error` with exact `field`;
   token bounds -> `capability_invalid`/`unauthenticated`; settings bounds
   propagate `payload_too_large`/`validation_error`; snapshot/licence/route/
   method/settings-conflict refusals propagate canonical. No mutation.
8. **Deadline.** Enforce `request_timeout_seconds` (30s default; per-route
   override may tighten only). A port call exceeding the deadline returns
   `upstream_unavailable` on direct paths (additive backup maps to `deferred`)
   and logs `request.refused`; no unbounded wait/mutation.
9. **Compose.** Invoke exactly one `ServiceComposition.compose*` facade method
   (same name as `ServiceOperationId`) delegating to its orchestrator. Ports
   receive external context/resolved authority/validated input only. Canonical
   refusals including `encryption_lift_required`, `not_published`,
   `resync_required`, `cursor_invalid`, `capability_invalid`/`capability_revoked`
   propagate unchanged; interlink wrappers return concrete updated result values
   (`ReferenceRecord`/`ResolvedCapabilityLink`/`PullLiveUpdateResult`/
   `RevalidateReferencesResult`) or canonical refusals only; no blocked-pending/
   blocked-pending union or policy log exists (`VER-04`).
10. **Map outcome.** `ServiceSurfacePort` returns the same `ServiceEnvelope<T>`
    union for every outcome: `SuccessEnvelope` with `value` + ids, or
    `RefusalEnvelope` with canonical `refusal`/`httpStatus`/`field`/`subject` +
    ids and no detail/stack/path/token/body. One-time return fields follow
    `interface.md` §6 invariant 4; `RepositoryKeyMaterial` is never returned.
11. **Log and catch.** Exactly one structured boundary log on refusal; additive
    deferral/partial status logs defined redacted events. Any port throw/
    rejection is caught, logged `error/request.internal_error` with no raw
    error/path/stack/token/body, and returned redacted `internal_error`; no
    unhandled rejection escapes.

Ordering rationale: adapter bound/parse precedes pipeline; rate limit/proof
precede auth; carve-out precedes port calls; auth precedes authz; closed shape
validation precedes mutation; all pre-flight refusals are inert. Adapters own
all raw-byte handling and surface derivation; pipeline never parses raw JSON.

### 1.3 Rate limiting, body bounds and canonical limits

- **Body bound:** `json_request_body_bytes_max` (65536 baseline) enforced by
  adapter on raw byte stream and declared length before parse. Oversize is
  `payload_too_large`; no partial parse, no mutation, no body echo. No
  per-document/per-page export byte cap is promised: `gnosis_export_page_bytes_max`
  is `not_applicable` and Gnosis pagination handles large documents.
- **Pagination:** `api_page_size_default` (50) when omitted, `api_page_size_max`
  (100) max; invalid is `validation_error` (`field:'limit'`). Cursors are opaque
  to service-api; owning port returns `cursor_invalid` (malformed/foreign) or
  `resync_required` (pruned/below feed floor); boundary propagates unchanged
  without restart/clamp/advance.
- **Token bounds:** `capability_token_bytes_max` (4096), `device_token_bytes_max`
  (512); oversize/malformed capability -> `capability_invalid`; oversize/malformed
  device -> `unauthenticated`; never truncate/log tokens.
- **Rate limit:** canonical `rate_limit_requests_per_minute` (600 baseline,
  deployment-configurable, no route may disable bounding); canonical refusal
  `rate_limited` (429); non-reversible key, no request body/token/header
  persisted; invalid/disabled config at startup -> `validation_error`
  (`subject:'rate_limit.requests_per_minute'`). Logs `request.rate_limited`.
- **Correlation:** `correlation_id_bytes_max` (128); invalid/oversize inbound
  correlation is replaced by generated id (never refuses request, never logged
  raw).
- **Log detail:** `log_detail_bytes_max` (4096 serialized); redacted detail
  exceeding bound is dropped, never emitted oversized/raw.
- **Timeout:** `request_timeout_seconds` (30s default; per-route override may
  tighten only); invalid/zero/negative config -> `validation_error` startup
  (`subject:'transport.timeout'`); deadline exceed -> direct
  `upstream_unavailable` / additive backup `deferred`.
- **Settings/export/change/interlink/publication limits:** settings
  (`settings_record_bytes_max`, `settings_live_keys_max`), export item limits
  (`gnosis_export_page_limit_min`/`max`, total staging
  `gnosis_export_staged_bytes_max`/`gnosis_export_pages_max`), change bounds
  (`gnosis_change_batch_events_max`/`gnosis_change_batch_bytes_max`), interlink retry
  (`interlink_delivery_retry_max`), publication retention/brake/cadence/event-log
  (`retention_window_days` 30 default configurable,
  `publication_confirm_delay_seconds` 86400 default configurable,
  `change_event_max_delay_seconds` 0, `notification_batch_delay_seconds` 300
  default configurable, `publication_event_log_rows_max` 10000 baseline,
  `publication_event_log_bytes_max` 67108864 baseline) are owner-enforced or
  validated where on wrapper input (`limit`); refusals propagate canonical
  (`payload_too_large`/`validation_error`/`resync_required` as returned).
  `catalog_count_floor` is `not_applicable`: public catalog contains only
  externally indexable published `public`-level rows, private wikis are not
  externally indexed and contribute nothing, and `total` is a plain integer
  tier-local count with `catalog_count_floor` is `not_applicable`.

### 1.4 Correlation and request ids

Every request has server-generated `requestId` and `correlationId` propagated
from transport only when within `correlation_id_bytes_max` and safe grammar;
otherwise generated. Both appear in every `ServiceEnvelope` and every structured
log (`internal_error`, additive deferral, partial status included). The flow is
single-request; no detached background work. Inbound invalid/oversize id falls
back silently to generated id and raw value is never logged. Adapter logs
pre-parse refusals under operation `transport.preparse`; pipeline route/method/
tool failures under `route.resolve`; startup under `startup.compose`.

## 2. Orchestration flows

### 2.1 Authentication, authorization and identity wrappers

- Credentials: `device_token` is authenticated by
  `IdentityPort.authenticateDeviceToken` then bound with `resolveAuthority`;
  `session` is bound with `resolveAuthority`; `capability_token` is verified
  with `verifyCapabilityGrant`. `AuthContext` holds `principal`,
  `ResolvedAuthority`, optional server-side `sessionRef` and
  `capabilityGrantId`; none of the secret fields are logged or returned.
- Authorization: `authorizeAction` is invoked for every wiki-scoped operation
  with the declared `WikiAction`: reads (`wiki.read`), owner `key.repository`
  preflight for backup snapshot write/verify/prune and restore caller authority
  where repository-key capability issuance is needed (not weaker `wiki.write`;
  editors/viewers refused), `wiki.write` for restore reconcile/quarantine/
  catalog build/sync/settings/interlink writes, publish/advertise
  (`wiki.publish`), deletion/withdraw/finalize/tombstone propagation
  (`wiki.delete`), ACL (`wiki.manage_acl`), capability grants
  (`wiki.manage_capabilities`), escrow recovery (`key.recover`), repository key
  capability issue (`key.repository`), encryption lift
  (`wiki.lift_encryption`). Ports revalidate independently.
- Pass-through identity wrappers expose declared `IdentityPort` operations
  with input minus `ctx` and server-held `authority`/`sessionRef`. Operations
  requiring a session take `sessionRef` from `AuthContext`; capability-only
  contexts without session refuse session-only operations `forbidden` (no
  mutation). `requestTenantDeletion`/`finalizeTenantDeletion` are not exposed
  independently: tenant deletion is coordinated by
  `composeCoordinateTenantDeletion` and publication sweep
  (`composeRequestDeletion`/`composeRunDeletionSweep`/`composeFinalizeWikiDeletion`).
  `initializeWikiKey`, `destroyWikiKey` and `redeemRepositoryKeyCapability` are
  never called or exposed by service-api. All identity/key/ACL/capability/
  tenant/provisioning operations are security configuration and refuse
  `mcp_not_available` on MCP.
- Escrow recovery: `composeRecoverEscrowKey` authorizes `key.recover`, calls
  `KeyCustodyPort.releaseEscrowKey` with optional `SecondFactorProof`,
  propagates `escrow_factor_required`/`key_unavailable`/`forbidden`, returns
  wrapped material once without logging it. `client_no_escrow` hazard
  disclosure (`EX-01`) is surfaced on creation/provisioning metadata and
  key-loss refusal.
- Provisioning (`D-21`, `D-25`, `D-28`): `composeProvisionTenantWiki` accepts
  only pipeline-bound `SessionAuthContext`, process-held branded
  `ValidatedDeploymentProfile` and explicit `escrowWrappedKey`. It calls
  `DeploymentLicenceSurface.resolveTenantPlacement` using immutable
  `profile.regionPolicy`/requested region (accepted one-DB-per-tenant shared
  cluster; `instanceRevisitPolicy` trigger `tenant_requires_own_region_and_own_
  blast_radius`, owner `deployment-licence`, `instanceProvisionedInP1:false`),
  requires `escrowWrappedKey` iff effective `encryptionLevel` is
  `client_escrow_wrapped` including omitted default (missing/extra material ->
  `validation_error` `field:'escrowWrappedKey'`, no provision call), and
  forwards sessionRef/wikiName/level/hazard/escrowWrappedKey/region directly
  into `IdentityPort.provisionTenantWiki`. No separate post-provision
  `KeyCustodyPort.initializeWikiKey` call; no hidden key source; no key material
  logged/synthesized.
- Encryption lift (`D-25`): `composeLiftWikiEncryption` authorizes owner
  `wiki.lift_encryption`, requires both `confirmIrreversibleLift` and
  `acknowledgeLiftHazard` true (`validation_error` exact field otherwise, no
  mutation), calls `IdentityPort.liftWikiEncryption`, returns
  `WikiEncryptionLift`; conversion is irreversible to `public`, invalidates old
  client-level capabilities and clears escrow; subsequent public rules apply.
- Repository key capability (`D-28`): `composeIssueRepositoryKeyCapability`
  authorizes owner `key.repository`, calls
  `KeyCustodyPort.issueRepositoryKeyCapability` with optional owner second
  factor (required for `client_escrow_wrapped`), returns only opaque
  `ScopedRepositoryKeyCapability`; never raw key/`RepositoryKeyMaterial`, never
  logs key material; `redeemRepositoryKeyCapability` is backup-internal and not
  exposed. `public` uses explicit `public_managed`.
- Cross-tenant capability bindings (`D-26`):
  `composeIssueCrossTenantCapabilityBinding` authorizes owner on public-level
  source wiki, calls `IdentityPort.issueCrossTenantCapabilityBinding` with exact
  target tenant/wiki/literal reference/scope; client-encrypted source ->
  `encryption_lift_required`; returns opaque token once (never logged/stored).
  `composeVerifyCrossTenantCapabilityBinding` bounds/forwards token with exact
  target/scope to stateful `verifyCrossTenantCapabilityBinding`
  (`capability_invalid`/`capability_revoked` propagated);
  `composeRevokeCrossTenantCapabilityBinding` authorizes owner and delegates to
  `revokeCrossTenantCapabilityBinding`. None replace the publication gate.
- Owner-only identity reads: `composeGetAclRow`, `composeGetTenantRecord` and
  provisioning observation (`DeploymentLicenceSurface.verifyTenantProvisioning`)
  require owner-only `wiki.manage_acl` at the outer gate before any identity
  read/port call; editor/viewer receive `forbidden` inertly.
- Secret split: one-time return fields (`deviceToken`, capability `token`,
  capability-link `token`, cross-tenant binding `token`, `sessionRef`, escrow
  `wrappedKey`, `TenantRecord.databaseId`) are returned exactly once to the
  authorized caller where declared and never logged/in refusal envelopes/
  subsequent reads; other credential/token/key material is never returned.
  `ScopedRepositoryKeyCapability` is an opaque handle returned to owner; no raw
  key. service-api stores none of them.

### 2.2 Backup, restore and quarantine orchestration

- **Snapshot write (`VER-03`).** Validate `posture` (`direct`/`additive`),
  `expectedPreviousSnapshotId` shape and optional `secondFactor` shape (never
  logged); preflight owner `key.repository` authority through IdentityPort (not
  weaker `wiki.write`; editors refused); call
  `BackupRepositoryPort.writeSnapshot` with caller authority/bound wiki,
  posture/fence and normalized `secondFactor` directly to backup's
  `secondFactor` field (identity field name; legacy backup `escrowProof`/alias
  maps one-to-one to `secondFactor`; callers supply only `secondFactor`).
  Direct propagates `written` or canonical refusals including
  `snapshot_not_found`, `snapshot_integrity_failed`, `snapshot_conflict`,
  `upstream_unavailable`, `key_unavailable`, `escrow_factor_required`,
  `quarantined`, `payload_too_large`. Additive `deferred` returns `ok:true` with
  `backup.deferred` log; defensive additive `upstream_unavailable` maps to same
  deferred value; other refusals propagate. Backup source and repository key
  hierarchy (D-28) are internal to backup/identity; service-api supplies/logs no
  raw key/passphrase and never calls `redeemRepositoryKeyCapability`.
  `fault.backup.repository_write`/`fault.gnosis.export` are handled by owning port.
- **Snapshot list/verify/prune/status (`VER-03`).** List authorizes `wiki.read`;
  verify/prune preflight owner `key.repository` authority (not weaker
  `wiki.write`/`wiki.read`; editors refused) and forward normalized
  `secondFactor` to backup `secondFactor`; validate limit/cursor; propagate
  `cursor_invalid`, `escrow_factor_required`/`key_unavailable` and snapshot
  refusals unchanged; explicit prune only accepts named snapshot ids;
  `deleted_wiki_generations` externally is `validation_error` `field:'mode'`.
  `getRestoreStatus` authorizes `wiki.read`; no raw repository locator beyond
  opaque `RepositoryId`; one-time fields are not logged/returned in later reads.
- **Restore (`D-27`, `VER-01`, `VER-02`, `VER-06`).** Validate shape,
  `scope === 'whole_store'` (`validation_error` otherwise; `EX-06`), wiki
  binding, caller owner `key.repository` authority (editors/viewers refused) and
  pipeline-bound `operatorSessionAuth` (missing/invalid -> `unauthenticated`).
  Optional `secondFactor` shape validated (never logged; forwarded directly to
  backup `secondFactor`).
  1. Call `BackupRepositoryPort.verifySnapshot` to resolve the snapshot
     manifest's exact `affectedWikiIds` set (fallback `[wikiId]` only when
     manifest omits it); no mutation.
  2. Call `IdentityPort.authorizeSystemRestore({ctx, sessionRef:
     operatorSessionAuth.sessionRef, restoreId, affectedWikiIds})`. Identity
     malformed/empty/duplicate set -> `validation_error` `field:
     'affectedWikiIds'`; local owner/non-operator/uncovered/expired ->
     `forbidden` `subject:'restore.authority'`. Service-api propagates canonical
     refusals before any mutation: no restore record, activation, publication/
     catalog quarantine or cross-tenant write.
  3. Validate returned `RestoreAuthorization` (malformed shape ->
     `validation_error` `field:'restoreAuthorization'`; valid shape but
     `authorityKind !== 'system_operator'`, `state !== 'active'`, expired,
     `restoreId` mismatch, or non-empty unique `affectedWikiIds` not exact ->
     `forbidden` `subject:'restore.authority'`), no mutation on refusal.
  4. Call `PublicationPort.closePublicGatesForRestore({ctx,
     restoreAuthorization, restoreId, affectedWikiIds})` using the identity
     `RestoreAuthorization` — NEVER the caller's local `ResolvedAuthority` or
     caller booleans; publication independently revalidates via
     `requireRestoreAuthority` semantics. If `complete:false`, return `ok:true`
     partial with `gateClosure` and `blockedWikiIds` (no restoreStore call until
     retry closes all gates).
  5. Call `BackupRepositoryPort.restoreStore` with `restoreId`,
     `operatorSessionRef`, owner `key.repository` authority, optional resolved
     `keyAuthorities`, `secondFactor`, snapshot binding. Backup revalidates
     operator authority and atomically commits restore record + durable backup
     `RestoreQuarantineDirective` before restored data becomes visible.
  6. Map backup `RestoreQuarantineDirective` to catalog's
     `CatalogRestoreQuarantineDirective` through `RestoreDirectiveMapper`:
     validate backup `state:'quarantined'`, `durable:true`, valid `persistedAt`,
     non-empty `restoreId`/`affectedWikiIds`; require exact equality of
     `restoreResult.restoreId`/`backup.restoreId`/`restoreAuthorization.restoreId`
     and `restoreResult.affectedWikiIds`/`backup.affectedWikiIds`/
     `restoreAuthorization.affectedWikiIds`; map deterministic safe opaque
     `directiveId` from `restoreId`, preserve `restoreId` and exact
     `affectedWikiIds`, set `issuedBy = restoreAuthorization.restoreAuthorityId`,
     `issuedAt = backup.persistedAt` (durability timestamp preserved), `restoreRef
     = backup.restoreId` (opaque, never a path), `sourceWatermark =
     restoreResult.provenance.watermark`; any gap/mismatch canonical
     `validation_error` `field:'restore.quarantine'` (or `forbidden`
     `subject:'restore.authority'` for authorization coverage) with no catalog
     mutation and barrier kept.
  7. Call `CatalogPort.applyRestoreQuarantineDirective({ctx, authorization:
     restoreAuthorization, directive: catalogDirective})` for every affected
     wiki. Any pending/refused step returns `ok:true` partial with per-wiki
     `QuarantineStepResult`, `blockedWikiIds`/`publicExposureBlocked:true`, and
     `warn/restore.quarantine_pending`; fail-closed barrier blocks public search
     (`quarantined`) until retry/reconcile. `complete:true` only when every
     affected wiki is quarantined and every gate closed; never return refusal
     after restoreStore/gate closure succeeded.
- **Quarantine retry.** `composeQuarantineWiki` authorizes `wiki.write`, calls
  `CatalogPort.applyRestoreQuarantineDirective`/`quarantineWikiCatalog`
  idempotently; success removes barrier; refusal keeps barrier blocked.
- **Reconcile.** Preflight owner-only `wiki.manage_acl` + `wiki.write` before
  any read/mutation; editor/viewer `forbidden` inertly. `getAclRow`; `row:null`
  -> `wiki_not_found` `subject:'acl'`, quarantine/barrier remain, missing ACL
  reads private. Read backup status and catalog state to skip done steps;
  apply/retry uses validated mapping if directive re-application is needed:
  1. backup `reconcileRestore` if quarantined;
  2. catalog `reconcileWikiQuarantine` last (fail-closed);
  3. publication `releaseRestorePublicGate({ctx, authority, restoreId,
     wikiId})` after catalog reconcile; a `quarantined`/refusal keeps barrier
     and returns `ok:true` `state:'partial'`.
  Barrier releases only after backup, catalog and publication public gate all
  succeed. Partial returns `ok:true` `state:'partial'`, `backupState`,
  `catalogQuarantine`, `publicGate`, canonical `lastRefusal`, logs
  `warn/reconcile.partial`; retry skips done backup step. No mutation claimed
  in refusal.

### 2.3 Sync and catalog rebuild orchestration

- `composeRebuildCatalog` authorizes `wiki.write`, calls
  `CatalogPort.rebuildCatalog` and returns `CatalogIndexState` or propagates
  canonical refusal (`upstream_unavailable`, `quarantined`,
  `encryption_lift_required`, `payload_too_large`, `key_unavailable`,
  `validation_error`). Quarantine stays.
- `composeSyncCatalog` authorizes `wiki.write`, calls
  `CatalogPort.syncCatalogChanges` with optional `FeedCursor`;
  `resync_required` propagates unchanged with no catalog/cursor mutation and
  caller invokes `composeRebuildCatalog`; `cursor_invalid`,
  `encryption_lift_required`, `upstream_unavailable` propagate.
- `composeGetCatalogState`/`composeQueryPrivate` authorize `wiki.read`; state
  has no payloads/counts; private query returns plain tier-local count and no
  embeddings; missing ACL private. No sibling table read.
- `composeExportSnapshot` authorizes `wiki.read`; validates limit in
  `gnosis_export_page_limit_min..max`; calls `pullExportSnapshot` with
  `posture:'direct'`; propagates `payload_too_large`/canonical refusals;
  `gnosis_export_page_bytes_max` is `not_applicable`, large documents are
  paginated by Gnosis, no write-side per-document cap; inbound envelope bound
  `json_request_body_bytes_max` and total staging `gnosis_export_staged_bytes_max`/
  `gnosis_export_pages_max` remain enforced/propagated with no false byte cap.
- Settings wrappers authorize `wiki.read`/`wiki.write`, pass opaque values
  through, propagate `settings_ownership_conflict`, `payload_too_large`/
  `validation_error`; values/bookmarks never logged and bookmark never accepted
  as feed cursor.

### 2.4 Publication, deletion sweep and interlink cleanup orchestration

- **Publication (`D-18`, `D-19`, `D-25`, `D-30`).**
  `composeGetPublicationState` authorizes `wiki.read`.
  `composeTransitionPublication` authorizes `wiki.publish`, forwards `to`,
  `step` (`request`/`confirm`/`cancel`/`complete`) and `transitionId` unchanged
  to `PublicationPort.transitionPublication`, returns
  `Outcome<PublicationRecord>`. `request` for `to:'published'` requires
  public-level (else `encryption_lift_required`) and creates
  `awaiting_confirmation` while state remains `private`; `confirm` moves to
  `cancellation_window` with `publishAfter = confirmedAt +
  publication_confirm_delay_seconds` (default 86400); `cancel` before
  `publishAfter` clears pending transition and keeps `private`; at/after
  `publishAfter` cancel refuses `publication_irreversible`
  `subject:'publication.confirm_delay'`; `complete` only at/after
  `publishAfter` commits `published` and coordinates projection (before ->
  `validation_error` `field:'publishAfter'`); reverse published->private
  `publication_irreversible` (`EX-03`). Client-encrypted request/confirm/complete
  refuse `encryption_lift_required` with no pending transition/projection.
  `composeReprojectPublished` forwards `reprojectPublishedWiki`.
  `composeCheckPublicationGate` authorizes `wiki.read` and returns
  `PublicationGateDecision`. `composeCheckPublicPublicationGate` is
  authority-free, accepts exactly `searchability`/`reference`/`citation`/
  `vector_egress` and returns `PublicationGateDecision`; never substitutes
  citation for `vector_egress`; not_published/encryption_lift_required propagate.
  `composePublicFactSheet`/`composeGateCitation` are authority-free, return
  opaque descriptor/uniform `not_published`, expose `citable` true only when
  ready, and are never searchability/vector gates.
  `composePullPublishedChanges` authorizes `wiki.read`, returns
  `Outcome<PublishedChangeBatch>` from the real-time transactional outbox
  stream (`change_event_max_delay_seconds=0`; every event has `releasedAt`);
  pruned/below-floor cursor -> `resync_required`, malformed/foreign/unbound ->
  `cursor_invalid`, both inert with no cursor advance; event log bounded by
  `publication_event_log_rows_max` 10000 / `publication_event_log_bytes_max`
  67108864 baseline; no cache/delay/retention/caller override.
  `composeResyncPublishedFeed` authorizes `wiki.read`, calls
  `resyncPublishedFeed` with no caller `since`/stale cursor, returns
  `Outcome<FeedBaseline>`; refusal leaves stale head/event log untouched.
  `composePullNotificationBatches` authorizes `wiki.read`, calls
  `pullNotificationBatches` with optional canonical limit, returns
  `Outcome<NotificationBatchPage>`; batches have `deliverAfter = createdAt +
  notification_batch_delay_seconds` (default 300) elapsed; batching never delays
  the real-time stream.
- **Deletion (`D-17`, `D-29`).** `composeRequestDeletion` authorizes `wiki.delete`
  with fresh authority, calls `PublicationPort.requestWikiDeletion` (durable
  closure/tombstone, gate closed, `retentionWindowDays`/`earliestFinalizeAt`,
  sweep initialised, discovery withdraw), then one bounded
  `InterlinkPort.revalidateReferences` page (`limit` canonical, no cursor
  first) and returns `DeletionOrchestrationResult` with sweep status,
  `interlinkCleanup`, next cursor and canonical `interlinkRefusal` on failure.
  Cleanup failure is `ok:true` composite/status with truthful `interlinkRefusal`,
  not refusal because deletion request mutated state; caller retries cleanup.
  `composeRunDeletionSweep` requires fresh `wiki.delete` every call; calls
  publication `runDeletionSweep` (idempotent, done skipped, failed retried,
  immediate steps execute, interlink fence via tombstone propagation, retention-
  gated finalize steps wait) then one bounded interlink revalidation page
  returning `RevalidateReferencesResult` or canonical refusal recorded inertly;
  result carries publication's truthful `tombstonePropagation`/
  `completionBlockedBy`; never claims completion beyond owned ports. Pre-flight
  refusal means zero interlink calls/inert refusal.
  `composeFinalizeWikiDeletion` requires fresh `wiki.delete`, calls
  `PublicationPort.finalizeWikiDeletion`; before `earliestFinalizeAt`
  publication refuses `forbidden` `subject:'deletion.retention_window'` with no
  mutation; at/after window publication purges backup generations, finalizes
  catalog/tenant deletion and key/repository rotation; service-api never calls
  `destroyWikiKey` or `finalizeTenantDeletion` directly.
  `composeRecordTombstonePropagation` requires fresh `wiki.delete` and existing
  deletion record, forwards `propagation:'propagated'|'recorded_lazy'` (and
  `auditRef` required iff lazy) to `PublicationPort.recordTombstonePropagation`,
  returns truthful `DeletionSweepStatus`; bounded interlink cleanup/revalidation
  remains composed separately; no cross-tenant mutation/atomicity assumed.
  `composeGetDeletionSweepStatus` authorizes `wiki.read` and returns truthful
  publication status including `tombstonePropagation`/`completionBlockedBy`.
- **Tenant deletion coordination (publication helper gate).**
  `composeCoordinateTenantDeletion` authorizes `wiki.delete`, calls
  `PublicationPort.requestWikiDeletion`/`getDeletionSweepStatus`, explicitly
  calls publication `derivePublicationDeletionGate(status)` (only gate
  constructor) to produce the branded `PublicationDeletionGate`, passes it to
  `DeploymentLicenceSurface.coordinateTenantDeletionRequest` with process
  profile/owner authority; deployment-licence validates gate and calls
  `IdentityPort.requestTenantDeletion`; service-api never calls
  `requestTenantDeletion` directly and accepts no caller gate booleans/parallel
  type. Publication refusal/block -> zero deployment/identity calls, inert
  refusal; deployment refusal (`validation_error` `deletionGate.*`, `forbidden`)
  propagates inert.
- **Interlink (`D-25`, `D-26`, `D-29`, `VER-04`, `VER-05`).**
  `composeInterlinkRevalidation` authorizes `wiki.write`, binds wiki, validates
  limit/cursor, calls `InterlinkPort.revalidateReferences` one bounded page;
  returns `Outcome<RevalidateReferencesResult>`; never loops unboundedly/cross-
  tenant. Wrappers `composeCreateLiveLink`/`composeCreateCopy`/`composeContinueCopy`/
  `composeResolveReference`/`composeResolveCapabilityLink`/`composePullLiveUpdate`/
  `composeResyncLiveLink` return concrete updated interlink values
  (`ReferenceRecord`, `ResolvedCapabilityLink`, `PullLiveUpdateResult`) inside
  `Outcome<T>`; no blocked-pending union or defensive branch exists. Canonical interlink/cross-component refusals
  (`encryption_lift_required`, `not_published`, `capability_invalid`,
  `capability_revoked`, `resync_required`, `cursor_invalid`,
  `upstream_unavailable`, failure `internal_error`) propagate unchanged with no
  record/tombstone/delivery/cursor mutation. Capability-link grant mutations are
  MCP carved out; `EX-04` returned unchanged with real-time outbox/batched
  notification disclosure; copies no liveness/no `EX-04`/no vectors;
  `continueCopy` fetches one bounded next page, never loops.
  `resolveCapabilityLink` bounds/never logs tokens and propagates
  `capability_invalid`/`capability_revoked`; `interlink_delivery_retry_max`
  owner-enforced; deletion completion truthful via publication `D-29`.
  Cross-tenant binding wrappers `composeIssueCrossTenantCapabilityBinding`/
  `composeVerifyCrossTenantCapabilityBinding`/
  `composeRevokeCrossTenantCapabilityBinding` use identity
  `CrossTenantCapabilityBindingIssued`/`Resolved`/`Record` and exact
  `bindingId`/source/target tenant/wiki/literal reference/scope; issue/verify/
  revoke validate returned binding fields match requested source/target/scope
  and non-empty `bindingId` (mismatch -> redacted `internal_error`, no state
  leak), token once never logged/stored, verify stateful exact-target row
  lookup; MCP carved out; never replaces publication gate/stateless JWT.
- **Cross-instance transport (`D-26`).** `composeCrossInstanceCatalogPage`,
  `composeCrossInstanceChanges` and `composeCrossInstancePublicGate` require
  local authenticated `wiki.read`, validate closed query/limit/cursor/path
  shape and delegate only to `CrossInstanceTransportPort` published-only
  outbound operations; `checkPublicGate` accepts only
  `PublicPublicationGatePath` (`searchability`/`reference`/`citation`/
  `vector_egress`) and never substitutes citation for `vector_egress`;
  `composeCrossInstanceChanges` forwards exact `targetTenantId`/`bindingScope`
  where supplied. `composeFetchTargetAuthority` requires local authenticated
  caller plus bounded optional capability token/targetTenantId/bindingScope and
  delegates to `fetchTargetAuthority`; tokens never logged; MCP carved out. No
  inbound push or cross-wiki tenant enumeration exists.
- **Discovery (`D-14`, `D-25`, `D-29`).** `composeAdvertiseWiki` requires
  `wiki.publish` and explicit `advertiseVectors` (missing ->
  `validation_error` `field:'advertiseVectors'`), calls
  `DiscoveryPort.advertiseWiki`, returns `DiscoveryAdvertisementRecord`;
  client-encrypted `encryption_lift_required`, private/pending/deleting/deleted
  `not_published`, vector advertisement consults publication vector-egress gate.
  `composeWithdrawWiki` requires fresh `wiki.delete` and deletion state (not
  unpublish); `composeGetDiscoveryRecord` requires `wiki.read`. Withdrawal
  failure remains `withdraw_pending`; never relabelled withdrawn.

### 2.5 Public and private search routing

- **Private search.** `composeQueryPrivate` requires `AuthContext`, binds
  `wikiId === authority.wikiId`, authorizes `wiki.read`, validates closed
  query/limit/cursor shape and calls `CatalogPort.queryCatalogPrivate`.
  Propagates `wiki_not_found`, `quarantined`, `encryption_lift_required`,
  `cursor_invalid`, `upstream_unavailable`, `validation_error`; private results
  have no embeddings and plain tier-local count only inside authorized tenant.
  Quarantine barrier/catalog quarantine fail closed.
- **Public search (`D-23`, `D-25`, `D-26`).** `composeQueryPublic` validates
  closed query/limit/cursor shape and `includeVectors` (default false); `wikiId`
  is required as the single target key (`validation_error` `field:'wikiId'`
  when missing; no cross-wiki fan-out/tenant enumeration). Checks:
  1. **Quarantine barrier.** Target in fail-closed restore barrier ->
     `quarantined` before publication/catalog.
  2. **Pre-query public availability.** Call authority-free
     `PublicationPort.checkPublicAvailability({ctx, wikiId})`; uniform
     `not_published` for private/pending/deleting/deleted/tombstoned/unknown;
     record `publicationRevision`; never catalog when unavailable; propagate
     refusal (`not_published`/`encryption_lift_required`/`upstream_unavailable`).
     Citation/fact-sheet never used as gate.
  3. **Vector egress gate.** If `includeVectors:true`, call authority-free
     `PublicationPort.checkPublicPublicationGate({ctx, wikiId,
     path:'vector_egress'})` returning `PublicationGateDecision`; never
     `citation`; private/pending/deleting/deleted/unknown `not_published`;
     client-encrypted `encryption_lift_required`; upstream refusal propagates;
     zero catalog calls on refusal.
  4. **Catalog query.** Only after gates allow call
     `CatalogPort.queryCatalogPublic` with `wikiId`, closed query, limit,
     cursor and `includeVectors`. Public catalog holds only externally
     indexable published `public`-level rows; private wikis are not externally
     indexed and contribute nothing (`catalog_count_floor` is `not_applicable`);
     `total` is a plain integer tier-local count returned unchanged.
  5. **Post-query availability/revision check.** Call
     `checkPublicAvailability({ctx, wikiId})` again; if post-check refuses/
     unavailable or `publicationRevision` differs, discard entire catalog result
     (rows and vectors) and return canonical `not_published` (never stale/
     partial).
  6. **Result.** Return catalog result unchanged including plain integer
     tier-local `total`; private wikis are not externally indexed and contribute
     nothing (`catalog_count_floor` is `not_applicable`); no local recomputation/
     suppression (`D-23`).
- **Direct query degradation.** Required port unavailable -> direct query
  `upstream_unavailable` (`EX-02` narrow rule); shell may degrade local-only;
  service-api does not invent partial cross-wiki/stale/private data. Catalog
  outage never skips gates.
- **Citation/fact sheet.** `composeGateCitation`/`composePublicFactSheet` call
  authority-free publication lookups; private/unknown/deleting/deleted all
  `not_published`; client-encrypted `encryption_lift_required`; no aggregate
  count; `citable` true only when ready; not searchability/vector gate; no
  tenant enumeration.

### 2.6 Deployment, licence, health and parity checks

- **Startup.** Root validates deployment profile with
  `DeploymentLicenceSurface.validateDeploymentProfile({ctx, profile})`; audits
  process seam with `auditProcessSeam({ctx, profile: validatedProfile})` and
  runs `runLicenceLint({ctx})` against independent evidence (no caller census/
  launch claims). Violations fail closed before serving with canonical
  `licence_boundary_violation` (409); malformed profile/evidence
  `validation_error`; `fault.deployment.licence_lint` `internal_error`. Invalid
  runtime rate-limit/timeout config -> `validation_error` exact subject
  (`rate_limit.requests_per_minute`, `transport.timeout`); no serving with
  invalid config. Parity manifest marks every P1 feature available in managed
  and self-instantiated modes (`D-01`); `P1-MANAGED-OPS` defaults do not remove
  capability.
- **Health.** `getHealth` liveness/read-only, no credential/business mutation;
  returns status, `checkedAt`, mode, `P1-PARITY`, per-dependency observed state
  (`ready`/`degraded`/`unavailable`/`configured`) and optional canonical
  `lastRefusal`; no secrets/tokens/raw paths/payloads/counts/one-time fields.
- **Readiness.** `getReadiness` reports profile validity, process-seam audit,
  dependency observed states; no business mutation/synthetic port calls; invalid
  profile/process seam/licence -> `ready:false` without sensitive detail.
- **Parity surface.** `getParitySurface` returns mode, AGPL licence, parity
  manifest, final D4 entries from `interface.md` §5.7 with exact HTTP route/tool
  binding, `exposed` or `not_available_security_carve_out`+`mcp_not_available`,
  `internal_build_operator` only for unexposed deployment checks,
  `externalSurfaceStatus:'enumerated_final'`; no secrets/tokens/raw paths and no
  hidden operations.
- **Deployment/licence checks (internal build/operator only).**
  `composeDeploymentChecks` accepts internal `OperationContext`
  (`surface:'internal'`) and `DeploymentProfileInput` only; calls
  `validateDeploymentProfile({ctx, profile})` then
  `auditProcessSeam({ctx, profile: validatedProfile})` and
  `runLicenceLint({ctx})` against independent evidence. No caller census,
  launch declaration, notice/source-offer/module-graph claim accepted; never
  external HTTP/MCP; no operator principal/WikiAction invented. Fail-closed:
  licence/process/notice/source-offer violation `licence_boundary_violation`
  (409), malformed profile/evidence `validation_error` exact field/subject,
  lint fault redacted `internal_error` (500); no raw path. Discovery evidence
  audit/rotation posture wrappers expose accepted `D-17`/`D-28` posture and
  refuse evidence advertising private/deleted wikis. Tenant-scoped observation
  uses `DeploymentLicenceSurface.verifyTenantProvisioning` with immutable
  placement and owner-only `wiki.manage_acl` outer gate (editor/viewer
  `forbidden`).

## 3. Failure handling

### 3.1 Upstream unavailable and deferral

| Situation | Direct path | Additive path |
| --- | --- | --- |
| Backup snapshot write, upstream/repository unavailable | `upstream_unavailable` refusal; no service-api mutation; redacted refusal log | `ok:true` `status:'deferred'`, `refusal:'upstream_unavailable'`; `backup.deferred` redacted log; no repository mutation |
| Backup snapshot verify/read/restore snapshot failure | canonical `snapshot_not_found` (404), `snapshot_integrity_failed` (409), `snapshot_conflict` (409) propagated unchanged; no mutation | same |
| Catalog rebuild/sync/query, publication gate/feed, discovery, interlink unavailable | canonical `upstream_unavailable` propagated unchanged; no fallback/stale data | Not additive; direct refusal; shell may degrade locally |
| Restore unauthorized/uncovered/expired/non-operator affected set (`D-27`, `VER-06`) | `forbidden` (403, `subject:'restore.authority'`) from `authorizeSystemRestore` or validated `RestoreAuthorization` coverage/kind/state/restoreId/expiry before activation; malformed/empty/duplicate set `validation_error` `field:'affectedWikiIds'`; malformed authorization `validation_error` `field:'restoreAuthorization'`; no restore record/activation/publication/catalog/quarantine mutation/cross-tenant writes; no transaction atomicity claim | n/a |
| Restore/restore status/reconcile unavailable after authorized single-tenant gate closure/restore | port refusal propagated; preflight refusal inert; after completed step return partial `ok:true` status with `lastRefusal` and barrier kept | n/a |
| Backup write/verify/prune/restore caller authority insufficient | editor/viewer or non-owner without `key.repository` -> `forbidden`; owner `key.repository` + valid `secondFactor` for `client_escrow_wrapped`; missing/invalid factor `escrow_factor_required`; unusable capability `key_unavailable`; no raw key logged/returned | same |
| Publication transition/gate/feed/resync/notification refusal | canonical refusal (`encryption_lift_required`, `not_published`, `publication_irreversible`, `resync_required`, `cursor_invalid`, `upstream_unavailable`) propagated inertly; no local override | n/a |
| Publication/deletion pre-window finalize | `forbidden` (403, `subject:'deletion.retention_window'`) no mutation | n/a |
| Deployment/log licence or process-seam/independent-evidence failure | `licence_boundary_violation` (409) fail-closed at startup/readiness/build; malformed profile/evidence `validation_error`; lint fault `internal_error`; internal-only unexposed | n/a |
| Unknown route/operation/tool or wrong method | `route_not_found` (404) / `method_not_allowed` (405); no port call/mutation | same |
| Request deadline exceeded (`request_timeout_seconds`) | direct `upstream_unavailable` (503) with no mutation; redacted refusal log | additive backup maps to `deferred` with `backup.deferred` log |
| Any port throws/rejects | boundary catches, logs `error/request.internal_error` (redacted), returns `internal_error`; no stack to client | same |

`fault.gnosis.import` is never called. Upstream `payload_too_large`,
`quarantined`, `encryption_lift_required`, `key_unavailable`,
`escrow_factor_required`, `not_published`, `publication_irreversible`,
`resync_required`, `cursor_invalid`, `capability_*`,
`settings_ownership_conflict`, `rate_limited` propagate unchanged with no
service-api mutation. `snapshot_*` refusals propagate unchanged.

### 3.2 Partial sweep retry with fresh authority

- Every `composeRunDeletionSweep`, `composeFinalizeWikiDeletion`,
  `composeRecordTombstonePropagation`, `composeWithdrawWiki`,
  `composeInterlinkRevalidation` retry and `composeQuarantineWiki` call takes an
  `AuthContext` freshly derived from the request credential through
  `IdentityPort`. service-api never caches, persists or reuses authority across
  calls and rejects expired/revoked credentials through canonical auth refusal
  before any port call.
- `PublicationPort.runDeletionSweep` returns step states (`pending`/`done`/
  `failed`, attempts, last canonical refusal, `blockedBy`) and truthful
  `tombstonePropagation`/`completionBlockedBy`. service-api does not re-run done
  steps or invent retry count/backoff; each retry is explicit with fresh
  authority. A failed step keeps truthful status; nothing labelled complete
  until publication reports complete and all blockers clear.
- `composeFinalizeWikiDeletion` before `earliestFinalizeAt` refuses `forbidden`
  `subject:'deletion.retention_window'` with no mutation; at/after window
  publication drives `deleted_wiki_generations` backup prune/rotation and
  `finalizeTenantDeletion`/hard-delete. Service-api never calls
  `destroyWikiKey`/`finalizeTenantDeletion` directly.
- `composeRecordTombstonePropagation` records `propagated` or explicitly
  audited `recorded_lazy` (auditRef validated safe ref) through publication;
  no interlink callback; truthful completion fields returned. Event-log
  retention/compaction and 10000/67108864 bounds are owner-side and never
  locally overridden; pruned cursors return `resync_required`.

### 3.3 Quarantine propagation (`D-27`)

- Unauthorized restore (`D-27`, `VER-06`): malformed/empty/duplicate
  `affectedWikiIds` from identity `authorizeSystemRestore` -> `validation_error`
  `field:'affectedWikiIds'`; local-owner/non-operator/uncovered/expired ->
  `forbidden` `subject:'restore.authority'`; malformed `RestoreAuthorization`
  -> `validation_error` `field:'restoreAuthorization'`; valid-shape wrong
  kind/state/expiry/restoreId/coverage -> `forbidden` `subject:
  'restore.authority'`. All before any restore record, activation,
  public-gate/catalog quarantine mutation or cross-tenant write; local owner
  never suffices; service-api propagates canonical refusals and log assertions
  exactly, fabricates no authority and claims no cross-tenant transaction
  atomicity.
- Authorized restore: operator `authorizeSystemRestore` returns active
  `RestoreAuthorization` covering every affected wiki; service-api validates it
  and passes that identity `RestoreAuthorization` (never local
  `ResolvedAuthority`) to publication `closePublicGatesForRestore`, closing all
  public gates before visibility; backup commits restore record + durable
  quarantine directive atomically before visibility; validated mapping of backup
  directive to catalog `RestoreQuarantineDirective` preserves restoreId/exact
  affectedWikiIds/durable persistedAt/required fields (`directiveId`,
  `issuedBy`, `issuedAt`, `restoreRef`, `sourceWatermark`), mismatch/gap
  `validation_error` `field:'restore.quarantine'` (or `forbidden`
  `subject:'restore.authority'` coverage) with no catalog mutation; catalog
  `applyRestoreQuarantineDirective` uses active `RestoreAuthorization` + mapped
  directive. Any pending/refused gate or catalog step returns `ok:true` partial
  with `blockedWikiIds`/`publicExposureBlocked:true`; barrier blocks public
  search `quarantined` before publication/catalog until retry/reconcile succeeds;
  `complete` true only when all gates closed and all affected wikis quarantined.
- While catalog reports quarantine or barrier blocks, private/public queries/
  mutations refuse `quarantined` (or `not_published` where publication
  availability refuses); missing ACL reads private and never releases quarantine.
- Reconcile preflights owner-only `wiki.manage_acl` + `wiki.write` (editor/viewer
  `forbidden` before read); missing ACL `wiki_not_found` keeps quarantine/
  barrier; reconciles backup then catalog then `releaseRestorePublicGate`;
  barrier release only after all three; preflight refusal mutates nothing;
  partial failure returns `ok:true` partial, never false success.

### 3.4 Refusal mapping and partial-success rule

- Refusal names map to HTTP statuses by lookup in canonical
  `strata/canonical/refusals.json`; unknown/unexpected names are never emitted
  (defensive fallback `internal_error`, logged).
- A refusal is returned only when the operation did not mutate state before
  failing (pre-flight validation/surface-internal rejection/auth/authorization/
  carve-out/limit/timeout/gate/port preflight refusal). Once a port mutation has
  succeeded (for example `restoreStore`, public gate closure,
  `requestWikiDeletion`, first reconcile step), later step failure is returned
  as an `ok:true` status/partial result carrying the canonical refusal value for
  the failed step; client retries idempotently and barrier/quarantine stays in
  place.
- No wildcard expectations or synthetic success: deferred backup is
  `status:'deferred'` not `written`; failed discovery stays `withdraw_pending`;
  a not-yet-quarantined wiki is not `quarantined`; a refused public gate is not allowed.

## 4. Persistence and security boundaries

- **No tenant persistence.** service-api reads/writes no tenant database,
  catalog table, publication record, backup repository or key store directly.
  All state changes go through ports that own the relevant transaction and
  authorization.
- **Transport boundary.** HTTP/MCP adapters own raw byte bound/parse/id/
  correlation handling/surface derivation and pass parsed request +
  `RawSizeProof` to pipeline; they never reflect raw bodies/headers/tokens and
  return the same `ServiceEnvelope` union. External payloads cannot declare
  `surface:'internal'`; rejected `validation_error` `field:'surface'` before
  pipeline/port call. Final route/tool names are exactly `interface.md` §5.7;
  transport credentials are secret and never logged.
- **Auth boundary.** All credential handling goes through `IdentityPort`; no
  stateless JWT authority, no re-implemented roles/ACL defaults, no caller-
  supplied `wikiId`/`tenantId` over `ResolvedAuthority`; mismatch
  `wiki_not_found`. Cross-tenant capability bindings are stateful identity rows
  with exact target/reference/scope, never stateless JWT or gate replacement.
  Operator restore requires operator-kind session and `authorizeSystemRestore`
  covering every affected wiki; local owner authority never suffices.
- **Publication boundary.** No second publication truth; service-api never calls
  `CatalogPort.projectPublicCatalog` or exposes raw projection; deletion gate
  closure owned by publication; public search uses `checkPublicAvailability`
  before/after catalog with revision compare/discard; vector egress uses
  authority-free `checkPublicPublicationGate('vector_egress')` and never
  citation; public catalog contains only externally indexable published
  `public`-level rows with plain tier-local totals and no external private contribution; client-
  encrypted paths propagate `encryption_lift_required`; events are real-time
  outbox stream (`0s`) and notifications batched (`300s` default) separate.
- **Restore/quarantine boundary.** `D-27`: operator `authorizeSystemRestore`
  authority validated covering every affected wiki; publication gate closure
  for every affected wiki through identity `RestoreAuthorization` (never local
  authority), backup durable record+directive atomic commit before visibility,
  explicit validated mapping to catalog directive preserving restoreId/exact
  affectedWikiIds/persistedAt/required fields, catalog directive apply with
  active authorization, fail-closed barrier for partial gate/catalog steps,
  owner-only reconcile with backup/catalog/publication gate last, missing ACL
  private, no fabricated authority/no cross-tenant atomicity claim, no raw
  backup key material/service-api key source.
- **Process boundary.** Gnosis reached only through `GnosisExportPort`; no
  engine import, direct wire call, compilation or import (`fault.gnosis.import`
  unused).
- **Rate-limit storage.** Counters hold only non-reversible keys/counts; no
  tokens/request bodies/PII persisted. Baseline canonical
  `rate_limit_requests_per_minute` 600, deployment-configurable, never disabled.
- **Secret handling.** Credentials/passwords/session/capability tokens, second-
  factor proofs, escrow wrapped material, repository keys/`RepositoryKeyMaterial`,
  OIDC codes/assertions/subjects and raw log detail stay out of logs, refusal/
  error envelopes and persisted service state. One-time return fields
  (`deviceToken`, grant/capability-link/cross-tenant binding tokens,
  `sessionRef`, `wrappedKey`, `TenantRecord.databaseId`) are returned exactly
  once to authorized caller where declared and absent from logs/refusal/
  subsequent reads/health/parity. `ScopedRepositoryKeyCapability` is opaque
  handle only. Log `detail` uses allowlisted redacted scalars bounded by
  `log_detail_bytes_max`; oversized/unexpected values dropped, never echoed.

## 5. Bounds, limits and fault points

### 5.1 Canonical limits used

| Limit key | Use in `service-api` |
| --- | --- |
| `json_request_body_bytes_max` | Adapter raw request body bound before parse; oversize `payload_too_large` |
| `api_page_size_default` | Default page size for list/search/feed/notification/revalidation pagination |
| `api_page_size_max` | Maximum page size; out-of-range `validation_error` `field:'limit'` |
| `capability_token_bytes_max` | Capability token input bound; oversize/malformed `capability_invalid` |
| `device_token_bytes_max` | Device token input bound; oversize/malformed `unauthenticated` |
| `settings_record_bytes_max` | Forwarded to Gnosis settings pass-through; no local reinterpretation |
| `settings_live_keys_max` | Forwarded to Gnosis settings pass-through; no local reinterpretation |
| `gnosis_export_page_limit_min` | Direct export wrapper minimum `limit` validation |
| `gnosis_export_page_limit_max` | Direct export wrapper maximum `limit` validation |
| `gnosis_export_staged_bytes_max` | Owner-enforced total staged export bound; refusals propagated |
| `gnosis_export_pages_max` | Owner-enforced export page bound; refusals propagated |
| `gnosis_change_batch_events_max` | Owner-enforced change batch event bound; refusals propagated |
| `gnosis_change_batch_bytes_max` | Owner-enforced change batch byte bound; refusals propagated |
| `interlink_delivery_retry_max` | Owner-enforced interlink delivery retry bound; refusals propagated |
| `log_detail_bytes_max` | Redacted log `detail` serialized cap (4096 bytes); oversize dropped |
| `request_timeout_seconds` | Default external request deadline (30s); route override may tighten only; timeout -> `upstream_unavailable`/additive deferred |
| `correlation_id_bytes_max` | Inbound correlation id byte cap (128); oversize/invalid replaced, raw never logged |
| `rate_limit_requests_per_minute` | Canonical rate-limit baseline (600/min); deployment-configurable, no route may disable bounding |
| `retention_window_days` | D-17 30-day default configurable soft-delete window; pre-window finalize `forbidden` `subject:'deletion.retention_window'` |
| `publication_confirm_delay_seconds` | D-18 86400-second default configurable cancellation delay; publish only at/after `publishAfter` |
| `change_event_max_delay_seconds` | D-19 0 seconds: real-time transactional outbox stream |
| `notification_batch_delay_seconds` | D-19 300-second default configurable batched notifications; never delays stream |
| `publication_event_log_rows_max` | D-30 10000 baseline per-wiki event-log row cap; pruned cursor `resync_required` |
| `publication_event_log_bytes_max` | D-30 67108864 baseline per-wiki event-log byte cap; pruned cursor `resync_required` |
| `gnosis_export_page_bytes_max` | `not_applicable` (D-22): no per-page/per-document byte cap; Gnosis pagination handles large docs |
| `catalog_count_floor` | `not_applicable` (D-23): private wikis are not externally indexed and contribute nothing; plain integer tier-local totals |

All canonical limit values are read from `strata/canonical/limits.json`; no
numeric override/default is hand-copied. Invalid startup config (zero/negative
timeout or rate-limit policy that disables bounding) is `validation_error` with
exact `subject`; no serving with invalid config.

### 5.2 Fault points

`service-api` owns no canonical fault point. It observes/propagates faults at
canonical upstream points: `fault.identity.token_verify` (authentication),
`fault.identity.grant_lookup` (capability/cross-tenant binding verification),
`fault.identity.key_unwrap` (escrow/repository key capability boundary),
`fault.gnosis.export`/`changes`, `fault.backup.repository_write`/`read`/
`restore`, `fault.catalog.write`/`query`/`rebuild`,
`fault.publication.event_emit`/`delete_sweep`,
`fault.discovery.advertise`, `fault.interlink.delivery`/`transport`,
`fault.deployment.licence_lint`. `fault.gnosis.import` is reserved and never
invoked (`D-16`, `EX-06`). Boundary catches port exceptions as redacted
`internal_error` and maps additive backup availability to `deferred`; no new
fault point is invented.

## 6. Test seams

- **Deterministic clock/id seams.** Inject `Clock` and `IdGenerator` into the
  boundary so `requestId`, `correlationId` fallback, `receivedAt`, `checkedAt`
  and deferral/partial/outbox/notification timestamps are fixed in tests.
- **Port fixture seams.** In-process fixtures implement every consumed port
  through its declared interface only (never internals) with deterministic
  responses/canonical `Outcome` refusals; scripted `IdentityPort` resolves
  authorities/authorizations and supports operator-kind sessions, cross-tenant
  binding rows, encryption lift, repository-key capability issuance; scripted
  `CatalogPort` returns plain tier-local totals and quarantine results; scripted
  `PublicationPort`/`DiscoveryPort` records gates, transitions,
  `pendingTransition` phases, outbox events, notification batches, tombstone
  propagation, sweep/finalize steps and advertisements; scripted `InterlinkPort`
  and `CrossInstanceTransportPort` return concrete updated interlink results
  (`ReferenceRecord`/`ResolvedCapabilityLink`/`PullLiveUpdateResult`/
  `RevalidateReferencesResult`) or canonical refusals without mutation on
  refusal; identity fixture supports operator `authorizeSystemRestore`,
  `RestoreAuthorization` malformed/mismatch/expired fixtures, cross-tenant
  binding issue/verify/revoke exact fields, and backup secondFactor/escrow
  factor propagation.
- **Canonical fault injection.** Upstream faults injected at canonical
  `faultPoints` inside fixtures (`fault.identity.token_verify`/`grant_lookup`,
  `fault.gnosis.export`, `fault.backup.repository_write`/`restore`,
  `fault.catalog.query`/`rebuild`, `fault.publication.event_emit`/
  `delete_sweep`, `fault.discovery.advertise`, `fault.interlink.delivery`/
  `transport`, `fault.deployment.licence_lint`) surfaced as canonical refusals/
  deferral; no invented fault ID.
- **Transport harness.** Adapters tested directly with raw bytes/headers/
  envelopes: exact §5.7 route/tool resolution, surface derivation,
  `surface:'internal'` rejection, raw bound before parse, malformed JSON,
  correlation byte cap, `RawSizeProof`, `route_not_found`/`method_not_allowed`,
  and same `ServiceEnvelope` return shape for success/refusal. Captures
  envelopes/log records/state snapshots.
- **Composition facade seam.** Tests invoke `ServiceComposition.compose*`
  methods (operation id = method name) and assert delegation to named
  orchestrators; service-api never bypasses facade in tests.
- **Config seams.** Branded `ValidatedDeploymentProfile` fixture (including
  accepted `instanceRevisitPolicy`, encryption capability posture and
  repository key hierarchy posture) plus independent `LicenceEvidenceSource`
  fixtures returning `ProcessSeamAudit`/`LicenceLintReport` digests (no caller
  census/launch accepted); canonical limit fixtures including D-17/D-18/D-19/
  D-30 values and `not_applicable` D-22/D-23 keys; invalid config fixtures
  assert startup `validation_error` exact subject and no serving.
- **Restore/gate/barrier seam.** Identity operator-kind session fixture and
  `authorizeSystemRestore` coverage/refusals (forbidden subject
  restore.authority vs validation_error fields affectedWikiIds/
  restoreAuthorization); backup snapshot manifest with `affectedWikiIds`;
  publication `closePublicGatesForRestore({ctx, restoreAuthorization, restoreId,
  affectedWikiIds})` assertion that identity `RestoreAuthorization` (not local
  `ResolvedAuthority`) is passed, complete/partial/refusal; backup restore
  record+durable directive; `RestoreDirectiveMapper` mapping and mismatch/gap
  fixtures (missing durable/persistedAt, affectedWikiIds/restoreId mismatch,
  missing catalog required fields) asserting canonical refusal/no catalog
  mutation; catalog directive apply success/failure; reconcile backup/catalog/
  publication gate order; barrier public search failure. Publication availability
  fixture switching revision/refusal before/after catalog; catalog call counters
  assert discard/no residual rows/vectors/fallback.
- **Publication/feed/notification/deletion seam.** D-18 request/confirm/cancel/
  complete fixtures with deterministic clock (`publishAfter`), D-19 outbox
  events with `enqueuedAt`/`releasedAt` and notification batches with
  `deliverAfter`; D-30 row/byte cap fixture and pruned cursor; D-29 tombstone
  propagation/lazy audit; publication `DeletionSweepStatus` ->
  `derivePublicationDeletionGate(status)` -> `PublicationDeletionGate` fixture
  with deployment-licence/identity call counters; D-17 window before/at/after
  finalize fixture.
- **D-25/D-26/D-28 seams.** Client-encrypted identity/catalog/publication/
  interlink fixtures returning `encryption_lift_required`; `liftWikiEncryption`
  fixture requiring both confirmations; cross-tenant binding issue/verify/
  revoke fixture with exact target/scope and token one-time; `CrossInstanceTransportPort`
  published-only catalog/change/gate/authority fixtures with authority-free
  gates and no citation-for-vector substitution; repository key capability
  fixture asserting opaque handle only and no `redeem`/raw key exposure.
- **No real secrets.** Fixture tokens/passwords/second-factor proofs/escrow
  blobs/opaque databaseId are fixed dummy strings; tests assert one-time return
  fields returned exactly once to authorized caller and absent from logs,
  refusal envelopes, health/parity and subsequent reads.
- **External route/MCP binding seam.** `route-registry.ts` is tested against the
  exact §5.7 table: every non-security operation resolves to its exact HTTP
  method/route and MCP tool/signature; every security operation is HTTP-only
  and returns `mcp_not_available`; internal deployment checks have no external
  route/tool; unknown route/tool `route_not_found`, wrong method
  `method_not_allowed`.

## 7. Observability and redaction

### 7.1 Structured log schema

Every boundary log record carries the canonical schema fields:

```ts
export interface ServiceLogRecord {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly subsystem: 'service-api';
  readonly event: string; // e.g. 'request.refused', 'request.rate_limited',
                          // 'backup.deferred', 'restore.quarantine_pending',
                          // 'reconcile.partial', 'sweep.step_failed',
                          // 'request.internal_error'
  readonly operation: string; // ServiceOperationId literal (compose* method
                              // name) or TransportLogOperation
                              // ('transport.preparse'|'route.resolve'|'startup.compose')
  readonly refusal?: ServiceRefusalName;
  readonly correlationId: string;
  readonly requestId: string;
  readonly field?: string;
  readonly subject?: string;
  readonly detail?: Readonly<Record<string, string | number | boolean | null>>; // serialized <= log_detail_bytes_max
}
```

Refusal severity: 4xx client/refusal cases use `level:'warn'` (including
`rate_limited`, `payload_too_large`, `validation_error`, `route_not_found`,
`method_not_allowed`, `snapshot_not_found`, `snapshot_integrity_failed`,
`snapshot_conflict`, `licence_boundary_violation`, `encryption_lift_required`,
auth/capability/forbidden/not_published/quarantined/resync/cursor/settings
conflict); additive deferral uses `warn` with `event:'backup.deferred'` and
canonical `refusal:'upstream_unavailable'`; `internal_error`/unexpected failures
use `error`. Every invalid case asserts the refusal record has
`subsystem:'service-api'`, exact `operation`, exact canonical `refusal`, present
`correlationId` and `requestId`, `field`/`subject` where applicable, and redacted
`detail` (`<= log_detail_bytes_max` 4096 bytes) containing no secret/body/path.
Upstream ports may emit their own records; correlation ids tie them.

### 7.2 Redaction, one-time returns and never-log list

`logging/redacted-log.ts` builds `detail` from a fixed allowlist of safe scalar
keys (e.g. `httpStatus`, `routeClass`, `attempt`, `step`, `deferred:true`,
`partial:true`) bounded by `log_detail_bytes_max`; oversize detail is dropped.
It never serializes request/response objects, headers, query text, upstream
payloads or error objects.

**One-time returns (returned exactly once to authenticated/authorized caller
where declared):** `DeviceEnrollment.deviceToken`, capability grant `token`,
capability-link `token`, cross-tenant binding `token`,
`AuthenticatedSession.sessionRef`, escrow recovery `wrappedKey`, and
`TenantRecord.databaseId` (opaque locator). They are never logged, never in
error/refusal envelopes, never in health/readiness/parity, never in subsequent
reads, and never stored/cached by service-api. `ScopedRepositoryKeyCapability`
is an opaque capability handle returned to owner; no raw key.

**Never logged / never in refusal or error envelopes / never in subsequent reads
or health/parity:** passwords, device tokens, session references, capability
tokens/material, OIDC codes/assertions/provider subjects, second-factor proofs,
cookies, Authorization headers, raw `authorityRef`/`capabilityGrantId` values;
plaintext/escrow-wrapped/repository keys, `RepositoryKeyMaterial`, key metadata
secrets, backup repository ciphertext; raw host paths, DSNs, database/object
locators, object-store URLs/host names; request/response bodies, param values,
raw query text, settings values, embeddings/vectors, upstream payloads/events,
stack traces to clients; any raw correlation id that failed grammar/
`correlation_id_bytes_max` (only generated id logged).

Client `RefusalEnvelope` carries only `ok:false`, canonical `refusal`, canonical
`httpStatus`, `field`/`subject`, `correlationId`, `requestId`. It never carries
`detail`, stack, upstream errors, raw paths or one-time return fields.
`SuccessEnvelope` carries only the operation result value (already shaped by
owning port, subject to one-time-return rules) plus ids; health/readiness/parity
are safe posture fields only (no secrets, counts or paths).

### 7.3 Operational events

- Refusal log on every failed request (`event:'request.refused'` with `refusal`,
  `field`/`subject`); `request.rate_limited` for 429;
  `request.internal_error` for caught exceptions.
- Deferral log `backup.deferred` on additive backup deferral (redacted
  `detail:{deferred:true}`, canonical `refusal:'upstream_unavailable'`).
- Partial/retry logs `restore.quarantine_pending`, `reconcile.partial`,
  `sweep.step_failed`, `interlink.cleanup_pending` with canonical refusal and
  safe step identifiers only; barrier-blocked public search logs
  `request.refused`/`quarantined`; missing ACL reconcile logs `request.refused`/
  `wiki_not_found` `subject:'acl'`; pre-window finalize logs `request.refused`/
  `forbidden` `subject:'deletion.retention_window'`.
- Parity/readiness/startup events: profile validation/process-seam/licence
  outcome (safe booleans/mode/refusal; `licence_boundary_violation` on failure),
  no logical source-offer raw path; build gate consumes `runLicenceLint`
  deterministic report directly.
- No log contains numeric aggregate counts, private wiki existence hints, raw
  event/cursor cadence details or event-log observations beyond what port
  returns; no blocked-pending union or policy decision-id log
  exists in service-api. No log contains one-time return fields, secondFactor
  proofs, raw key material or operator sessions.

## 8. Accepted rulings and implementation constraints

- **D-17:** `retention_window_days=30` default configurable; soft-delete
  window; at/after window hard-delete/key/repository rotation; pre-window
  `finalizeWikiDeletion` refuses `forbidden` `subject:'deletion.retention_window'`
  no mutation; `composeFinalizeWikiDeletion` exposes exact proxy.
- **D-18:** two-step confirmation plus cancellation delay
  `publication_confirm_delay_seconds=86400` default; `composeTransitionPublication`
  wires `request`/`confirm`/`cancel`/`complete`; publish only at/after
  `publishAfter`; no publication before completion; cancel/complete refusal
  exact.
- **D-19:** change events real-time transactional database outbox stream
  (`change_event_max_delay_seconds=0`, `releasedAt` present); batched
  notifications (`notification_batch_delay_seconds=300` default) exposed via
  separate `composePullNotificationBatches`; never delay stream; `EX-04`
  disclosure carried.
- **D-20:** embedding comparison absent (`EX-05`); no route/feature/oracle; tests
  assert absence only.
- **D-21:** one database per tenant on shared cluster; revisit trigger
  `tenant_requires_own_region_and_own_blast_radius` and owner
  `deployment-licence`; `instanceProvisionedInP1:false`; profile/placement/
  observation carry policy; no per-tenant instance provisioning.
- **D-22:** `gnosis_export_page_bytes_max` is `not_applicable`; pagination
  handles arbitrarily large documents; no per-page/per-document byte cap;
  inbound envelope `json_request_body_bytes_max` and total staging
  `gnosis_export_staged_bytes_max`/`gnosis_export_pages_max` remain enforced.
- **D-23:** private wikis are not externally indexed and contribute nothing;
  `catalog_count_floor` is `not_applicable`; public query returns only externally
  indexable published `public`-level rows with plain integer tier-local totals.
- **D-24:** final HTTP JSON routes and non-security MCP tools/signatures in
  `interface.md` §5.7; security configuration MCP `mcp_not_available`;
  deployment/licence/operator checks internal-only unexposed; adapters derive
  `http`/`mcp` and reject caller `internal`.
- **D-25:** client-encrypted wikis backup-only; client owns vector indexing;
  cannot publish/index/reference/cite/discover/vector-egress until lift; all
  owners/service-api propagate canonical `encryption_lift_required`;
  `composeLiftWikiEncryption` exposes identity lift with hazard/irreversible
  confirmation.
- **D-26:** consume `CrossInstanceTransportPort` + publication authority-free
  `searchability`/`reference`/`citation`/`vector_egress` public gates + identity
  cross-tenant binding issue/verify/revoke; never substitute citation for
  `vector_egress`; published-only; no cross-wiki fan-out.
- **D-27 (`VER-01`/`VER-02`/`VER-06`):** operator `authorizeSystemRestore`
  covering every affected wiki (malformed/empty/duplicate `validation_error`
  field affectedWikiIds; local owner/non-operator/uncovered/expired `forbidden`
  subject restore.authority); service-api validates returned
  `RestoreAuthorization` and passes it to publication
  `closePublicGatesForRestore` (never local `ResolvedAuthority`/booleans);
  backup durable directive explicitly validated/mapped to catalog
  `RestoreQuarantineDirective` preserving restoreId/exact affectedWikiIds/
  persistedAt/required catalog fields (mismatch/gap canonical refusal no
  mutation); publication/catalog public gates closed + durable quarantine
  directive before visibility; no cross-tenant DB transaction atomicity claim;
  reconcile releases backup, catalog then publication gate last.
- **D-28 (`VER-03`):** identity-owned per-wiki repository key hierarchy;
  backup entry write/verify/prune and restore caller preflight owner
  `key.repository` authority (not weaker `wiki.write`; editors refused) and
  forward normalized `secondFactor` to backup/identity (never logged);
  `composeIssueRepositoryKeyCapability` returns opaque
  `ScopedRepositoryKeyCapability`; `redeemRepositoryKeyCapability` internal to
  backup only; service-api never bypasses/returns/logs raw keys or
  `RepositoryKeyMaterial`; public uses `public_managed`.
- **D-29:** publication-owned durable tombstone consulted by every interlink
  access; bounded propagation/audit via `recordTombstonePropagation`; deletion
  cleanup composes one bounded interlink page; result exposes truthful
  `tombstonePropagation`/`completionBlockedBy`; no cross-tenant mutation
  assumption.
- **D-30:** publication event log bounded by rows 10000/bytes 67108864 baseline;
  pruning/compaction; pruned bound cursor -> `resync_required`; service-api
  resync proxy exact and no local retention/cadence override.
- **Implementation constraints:** delayed/scheduled work is caller/scheduler-
  driven with fresh authority each call; service-api stores no authority/token/
  credential/key material; no decision marker remains open.

## Post-freeze additive inbound peer transport (D-26)

The peer gateway handler (`transport/peer-transport.ts`) parses target-only
closed bodies, enforces contract version, content-type, safe origin-form paths,
bounded body/depth/timeouts, early peer auth preflight, and canonical peer
envelopes. It delegates only to declared ports: publication public
gates/availability/tombstone/public feed/baseline, catalog public query,
identity cross-tenant binding verification and target-authority resolution.
Availability/revision fences discard results on concurrent deletion/revision
drift; no private/client-encrypted data or vectors are returned. Peer route
tests run against a real loopback Node HTTP server using the interlink HTTP
transport adapter end-to-end; live TLS/mTLS/network deployment remains a release
gate (see `strata/L1/reviews/implementation-deltas.md`).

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
