# L3 — `service-api` attack surface

**Component:** `service-api` (prefix `API`, wave 6)
**Design:** `strata/L2/service-api/L3/design.md`
**Boundary:** `strata/L2/service-api/interface.md`
**Global references:** `strata/L1/attack-surface-analysis.md`,
`strata/L1/e2e-test-plan.md`, canonical `strata/canonical/registry.json`
(`AV-01`–`AV-18`, `ATK-E2E-01`–`ATK-E2E-10`). This document never invents a
vector, battery, refusal, limit or decision.

> **External surface status — FINAL (`D-24`).** HTTP JSON routes and
> non-security MCP tool names/signatures are frozen in `interface.md` §5.7;
> security configuration is HTTP-only and returns `mcp_not_available` on MCP;
> deployment/licence/operator checks are internal-only and unexposed; adapters
> derive `http`/`mcp` and reject caller `internal`. Accepted rulings
> `D-17`–`D-30` are exact controls below; no decision marker is open.

## 1. Trust boundaries, assets and attacker capabilities

### 1.1 Boundaries

| Boundary | What crosses | Controls in `service-api` |
| --- | --- | --- |
| Untrusted client/shell ↔ HTTP/MCP adapters | Raw bytes, headers, cookies/credentials, correlation id, body/query | Adapter owns raw `json_request_body_bytes_max` bound before parse, JSON parse, `correlation_id_bytes_max` acceptance/fallback, surface derivation (`http`/`mcp`), `RawSizeProof`; exact §5.7 route/tool resolution; `surface:'internal'` rejected `validation_error` field `surface` |
| Parsed request ↔ pipeline | Parsed request + `RawSizeProof`; credential; operation/method/tool | Rate limit canonical `rate_limit_requests_per_minute`; exact route/method/tool `route_not_found`/`method_not_allowed`; carve-out; auth; authz; closed shape; deadline `request_timeout_seconds`; same `ServiceEnvelope` union |
| Request ↔ `IdentityPort` | Device/session/capability credentials; resolved authority; decisions | Token bounds; `IdentityPort` auth/verify/resolve/authorize; owner-only reads require `wiki.manage_acl`; operator session + `authorizeSystemRestore` covering every affected wiki; no stateless JWT; one-time returns split from never-log |
| `service-api` ↔ provider ports | Typed commands, resolved authority, canonical `Outcome` | Declared port interfaces only (incl. `CrossInstanceTransportPort`); no sibling internals; one boundary log; inert pre-flight refusals; post-mutation partial status |
| Public search ↔ publication/catalog | Target wikiId, query, vectors request, availability/vector checks | Barrier `quarantined`; pre/post `checkPublicAvailability` + `publicationRevision` compare/discard; authority-free `checkPublicPublicationGate('vector_egress')` real decision, never citation; private/deleting/deleted/client-encrypted identically `not_published`; public catalog only externally indexable published `public`-level rows; private wikis not externally indexed and contribute nothing; plain integer tier-local totals; `catalog_count_floor` is `not_applicable`; no fan-out |
| Restore ↔ identity/publication/backup/catalog | Whole-store restore, affected wikis, operator authority, public gates, quarantine/reconcile | D-27 (VER-01/02/06): verify manifest `affectedWikiIds` -> operator `authorizeSystemRestore` returning active `RestoreAuthorization` covering every affected wiki -> service-api validates authorization (malformed validation_error field restoreAuthorization; wrong kind/state/expiry/restoreId/coverage forbidden subject restore.authority) -> `closePublicGatesForRestore({restoreAuthorization, restoreId, affectedWikiIds})` with identity authorization (never local ResolvedAuthority/booleans) all affected -> `restoreStore` atomic record+durable backup directive before visibility -> validated mapping to catalog RestoreQuarantineDirective preserving restoreId/exact affectedWikiIds/persistedAt/required fields (mismatch/gap validation_error field restore.quarantine or forbidden coverage, no mutation) -> `applyRestoreQuarantineDirective` with active authorization + mapped directive; partial gate/apply fail-closed barrier; identity local owner/non-operator/uncovered/expired forbidden subject restore.authority no mutation; owner-only reconcile backup->catalog->`releaseRestorePublicGate`->barrier; missing ACL private; no cross-tenant DB atomicity claim |
| Deletion ↔ publication/interlink/deployment/identity | Deletion request/sweep/finalize/tombstone propagation, bounded cleanup, discovery, backup generations | Fresh authority per attempt; one bounded page/call; truthful `tombstonePropagation`/`completionBlockedBy`; pre-window finalize `forbidden` `subject:'deletion.retention_window'` no mutation; at/after window publication finalizes; publication-derived `PublicationDeletionGate` to deployment-licence before identity; no stored authority/token |
| Interlink/cross-instance ↔ publication/identity/catalog | References, updates, capability tokens, cross-tenant bindings, public gates, target authority | Published public-level only; concrete updated interlink result values (`ReferenceRecord`/`ResolvedCapabilityLink`/`PullLiveUpdateResult`/`RevalidateReferencesResult`) or canonical `encryption_lift_required`/`not_published`/`capability_invalid`/`capability_revoked`/`resync_required`/`cursor_invalid` refusals inert; no blocked-pending union; D-26 outbound `CrossInstanceTransportPort` published-only `PublicPublicationGatePath` four paths never citation-for-vector with exact targetTenantId/bindingScope; identity stateful binding issue/verify/revoke using `CrossTenantCapabilityBindingIssued`/`Resolved`/`Record` and exact bindingId/target fields, wrapper validates returned binding match/non-empty bindingId (mismatch redacted internal_error no leak), token once never logged/stored |
| Deployment/licence ↔ internal build/operator | Profile, process launch, census, parity, health/readiness | Startup fail-closed independent evidence; `licence_boundary_violation`; internal-only `composeDeploymentChecks` unexposed over HTTP/MCP; parity final safe; no caller census/launch accepted |
| Logs/telemetry | Structured records, correlation/request ids | Canonical schema; `detail` redacted allowlist `<= log_detail_bytes_max`; one-time returns never logged/refused/subsequent; `RepositoryKeyMaterial`/raw keys never accepted/returned/logged; no stack to clients |

### 1.2 Assets

- Credentials (device token, sessionRef, capability token), second-factor
  proofs, escrow/plaintext/repository keys, OIDC codes/assertions/subjects,
  opaque database locator (`TenantRecord.databaseId`), cross-tenant binding
  tokens, repository key capability handles.
- Private tenant/wiki content, catalog rows, vectors, publication state,
  deletion/sweep/tombstone state, fact sheets, backup metadata/restore/quarantine
  state, public gate decisions.
- Deployment profile, AGPL/source-offer posture, process-seam declaration,
  licence census; canonical refusal/log integrity and correlation ids.

### 1.3 Attacker profiles/preconditions

- **Unauthenticated internet caller** — transport reachable; probes malformed/
  oversized/unknown route/method/tool/credential, MCP carve-out, surface
  internal, rate limit, timeout, public search/vector egress, public gates.
- **Malicious/mistaken tenant member** — valid account/device/capability limited
  role/scope; attempts cross-tenant access, privilege escalation, unauthorized
  publication/deletion, ACL/key/capability/encryption-lift/cross-tenant binding
  changes, owner-only reads.
- **Revoked/stale capability/device/binding holder** — old token/session/grant/
  binding; replay.
- **Malicious published-wiki peer / cross-instance caller** — probes public
  search/fact sheet/feed/interlink/cross-instance transport for existence,
  liveness, cadence, private references, vectors, cross-wiki listing, inbound
  push.
- **Compromised upstream/storage operator** — manipulates backup/catalog/
  publication/identity fixtures, fault injection, provenance/metadata, tries
  quarantine/publication/gate bypass or secret/path/key smuggling.
- **Network/timing observer** — observes status/latency/count/event cadence.
- **Supply-chain/deployment attacker** — changes profile/census/process launch/
  config (rate/timeout/correlation/log bounds) to weaken boundary/AGPL posture.
- **Malformed-input attacker** — malformed JSON, wrong/missing/extra/nested keys,
  oversize body, invalid limit/cursor/token, internal surface, port rejection.

## 2. Local vector table

Every row maps to canonical `AV-xx` and `ATK-E2E-nn`; no local vector ID is
invented. Anchor cites L2 cases and L3 unit anchors; status covered unless noted.

| Local vector (attacker capability/preconditions) | Global AV | Impact | Mitigation / canonical refusal | Unit test ID | Battery | Integration anchor / status |
| --- | --- | --- | --- | --- | --- | --- |
| Secret/credential/key/one-time field appears in logs, error/refusal envelopes, health/parity, subsequent reads or caught exception (any caller; fixture error with dummy secret/path/body/stack). | AV-01 | Credential/key/capability theft; host disclosure; tenant compromise | Adapter/pipeline redaction allowlist `<= log_detail_bytes_max`; refusal envelope no detail/stack/path; caught `internal_error`; one-time returns (`deviceToken`, grant/capability-link/cross-tenant binding `token`, `sessionRef`, `wrappedKey`, `databaseId`) returned exactly once to authorized caller where declared, absent logs/refusal/subsequent/health/parity and never stored; `ScopedRepositoryKeyCapability` opaque handle only; `RepositoryKeyMaterial`/raw keys never accepted/returned/logged and `redeemRepositoryKeyCapability` never exposed; never-log list enforced. | API-UT-02, API-UT-25, API-UT-27, API-UT-28, API-UT-55, API-UT-61, API-UT-73, API-UT-92, API-UT-93, API-UT-94 | ATK-E2E-01, ATK-E2E-08 | API-IT-03, API-IT-26, API-IT-27, API-IT-30, API-IT-32, API-IT-63, API-IT-67, API-IT-88, API-IT-106, API-IT-107, API-IT-108; covered |
| Cross-tenant access via `wikiId`/authority mismatch, caller locator, capability/binding token for another wiki, foreign reference/tenant record/restore set (low-privilege account/device; no tenant authority). | AV-02 | Reading/mutating another tenant's wiki/catalog/backup/references/tenant record/restore; tenant DB confusion | Authority only from IdentityPort; `bindWiki`/`wikiId===authority.wikiId`; `authorizeAction`; mismatch/invisible `wiki_not_found`; owner-only reads `wiki.manage_acl`; operator restore `authorizeSystemRestore` covering every affected wiki (local owner never suffices; forbidden subject restore.authority) and RestoreAuthorization validated/passed to publication; cross-tenant binding exact target/scope and returned bindingId validation; no sibling DB/tenant enumeration; no caller locator. | API-UT-26, API-UT-40, API-UT-41, API-UT-61, API-UT-62, API-UT-76, API-UT-93, API-UT-94, API-UT-96, API-UT-104, API-UT-106, API-UT-107 | ATK-E2E-01 | API-IT-42, API-IT-51, API-IT-53, API-IT-54, API-IT-87, API-IT-88, API-IT-106, API-IT-107, API-IT-108, API-IT-114, API-IT-116, API-IT-117; covered |
| Private-wiki existence/content oracle via public search/fact sheet/deletion window/vector response differences (unauth or published peer; private/unknown/deleting/deleted target; deletion race between gate and catalog). | AV-03 | Disclosure of private wiki existence/content; stale public rows/vectors after deletion | Pre `checkPublicAvailability({ctx, wikiId})` records `publicationRevision`; post check discards entire rows/vectors on refusal/unavailable/revision mismatch and returns `not_published`; uniform identical `not_published` for private/pending/deleting/deleted/tombstoned/unknown; barrier `quarantined`; no catalog fallback during outage; authority-free vector gate `checkPublicPublicationGate('vector_egress')` real decision never citation; client-encrypted `encryption_lift_required`; public catalog only externally indexable public-level rows; no fan-out/tenant enumeration. | API-UT-14, API-UT-18, API-UT-41, API-UT-43, API-UT-45, API-UT-58, API-UT-67, API-UT-69, API-UT-70, API-UT-80, API-UT-83, API-UT-84, API-UT-93, API-UT-95 | ATK-E2E-02 | API-IT-13, API-IT-14, API-IT-42, API-IT-53, API-IT-55, API-IT-62, API-IT-79, API-IT-80, API-IT-84, API-IT-85, API-IT-86, API-IT-95, API-IT-100, API-IT-105, API-IT-109, API-IT-112; covered |
| Aggregate count/search side-channel over private/public tiers or health/parity (public caller probing totals). | AV-04 | Inference of private matches/hidden corpus size | Public catalog contains only externally indexable published `public`-level rows; private wikis not externally indexed and contribute nothing; `catalog_count_floor` is `not_applicable`; `total` plain integer tier-local count unchanged; private wikis contribute nothing; no local recompute/suppression; no counts in health/readiness/parity/publication/fact sheets or logs. | API-UT-13, API-UT-14, API-UT-59, API-UT-69, API-UT-80, API-UT-101 | ATK-E2E-02 | API-IT-12, API-IT-13, API-IT-14, API-IT-70, API-IT-84, API-IT-86, API-IT-101, API-IT-112; covered |
| Capability-link replay/forgery/tampering/revocation bypass/cross-wiki/cross-tenant token or binding use, capability link grant revocation (holder of token or revoked grant/binding). | AV-05 | Unauthorized shared published-wiki/reference access; liveness/existence exposure | Capability token bounded `capability_token_bytes_max`; verified only via IdentityPort/InterlinkPort; cross-tenant binding stateful identity row exact target tenant/wiki/literal reference/scope; malformed/oversize `capability_invalid`; revoked/expired `capability_revoked`; token returned once on issue/cross-tenant issue, never log/refusal/subsequent/state; no stateless JWT; grant/binding mutations and grant list MCP carved out. | API-UT-38, API-UT-39, API-UT-61, API-UT-62, API-UT-92, API-UT-94, API-UT-95 | ATK-E2E-05 | API-IT-23, API-IT-40, API-IT-61, API-IT-68, API-IT-105, API-IT-109; covered |
| Unauthorized/accidental/repeated publication; `wiki.publish`/gate/brake/client-encrypted bypass; reverse transition hidden as unpublish; publish before delay completion (member/mistaken editor/MCP caller). | AV-06 | Irreversible unintended public exposure; policy bypass | `authorizeAction('wiki.publish')`; `composeTransitionPublication` wires request->confirm->cancel/complete with `publication_confirm_delay_seconds` 86400 default; complete before publishAfter `validation_error` field publishAfter; late cancel/reverse `publication_irreversible` (`subject:'publication.confirm_delay'` for late cancel); client-encrypted request/confirm/complete `encryption_lift_required`; public gates authority-free four paths never citation-for-vector; MCP carve-out; search/feed consult publication; no local brake state. | API-UT-16, API-UT-17, API-UT-49, API-UT-60, API-UT-69, API-UT-84, API-UT-93, API-UT-94 | ATK-E2E-03 | API-IT-16, API-IT-17, API-IT-66, API-IT-69, API-IT-100, API-IT-106, API-IT-113; covered |
| Public-to-private bypass or residual searchability/discovery/backup generation after deletion/partial sweep/tombstone gap (member/public peer; deletion race). | AV-07 | Deleted/private wiki still searchable/discoverable/citable; false deletion proof | Pre/post `checkPublicAvailability` with revision compare/discard; deletion commits durable closure/tombstone/gate before sweep; publication sweep drives catalog/discovery/backup/tenant steps; `composeFinalizeWikiDeletion` pre-window `forbidden` `subject:'deletion.retention_window'` no mutation, at/after publication finalizes backup generations/tenant/key-repository rotation; `composeRecordTombstonePropagation` propagated/recorded_lazy with truthful `tombstonePropagation`/`completionBlockedBy`; no cross-tenant mutation assumption; `composeCoordinateTenantDeletion` calls publication `derivePublicationDeletionGate(status)` and passes resulting `PublicationDeletionGate` to deployment-licence before identity request; restore gates closed via identity RestoreAuthorization + backup durable directive validated-mapped to catalog directive before visibility; cleanup concrete RevalidateReferencesResult or canonical refusal inert. | API-UT-19, API-UT-20, API-UT-45, API-UT-58, API-UT-60, API-UT-67, API-UT-70, API-UT-85, API-UT-90, API-UT-96, API-UT-97, API-UT-98, API-UT-104, API-UT-106 | ATK-E2E-03 | API-IT-19, API-IT-20, API-IT-21, API-IT-55, API-IT-56, API-IT-57, API-IT-61, API-IT-74, API-IT-78, API-IT-85, API-IT-96, API-IT-103, API-IT-111, API-IT-114, API-IT-116; covered |
| Solomon discovery bypass of publication flag, private advertisement, client-encrypted advertisement, missing withdrawal or vector advertisement against opt-out. | AV-08 | Private wiki discovered; vectors advertised without publication/opt-out | Only `DiscoveryPort`; `advertiseWiki` requires explicit `advertiseVectors`; private/pending/deleting/deleted `not_published`; client-encrypted `encryption_lift_required`; vector advertisement consults publication vector-egress gate; withdraw only deletion state fresh `wiki.delete`; no other path; failure `withdraw_pending`; no false withdrawn; MCP exposed exact tool only. | API-UT-23, API-UT-47, API-UT-60, API-UT-84 | ATK-E2E-04 | API-IT-24, API-IT-25, API-IT-49, API-IT-56, API-IT-81; covered |
| Live-link existence/liveness leak or cadence timing side-channel via feed/interlink/cross-instance pull (published peer; timing observer). | AV-09 | Remote published wiki existence/liveness/update timing; private reference inference | References only published public-level wikis via `InterlinkPort`; wrappers return concrete updated result values (`ReferenceRecord`/`ResolvedCapabilityLink`/`PullLiveUpdateResult`/`RevalidateReferencesResult`) or propagate canonical `encryption_lift_required`/`not_published`/`capability_*`/`resync_required`/`cursor_invalid` inertly with no record/tombstone/delivery/cursor mutation; no blocked-pending union; live link `EX-04` real-time outbox 0s + batched notifications 300s default; copy no liveness/no `EX-04`/no vectors; no inbound push; bounded revalidation/continueCopy; tombstones on gate closure; cross-instance outbound `CrossInstanceTransportPort` published-only `PublicPublicationGatePath` four paths with exact targetTenantId/bindingScope; no raw event/cadence override. | API-UT-19, API-UT-21, API-UT-22, API-UT-46, API-UT-88, API-UT-89, API-UT-90, API-UT-91, API-UT-94, API-UT-95, API-UT-100, API-UT-107 | ATK-E2E-05 | API-IT-19, API-IT-22, API-IT-23, API-IT-57, API-IT-68, API-IT-101, API-IT-102, API-IT-103, API-IT-105, API-IT-108, API-IT-109, API-IT-111, API-IT-117; covered |
| Malformed, oversized, recursive, wrong-shape, unknown route/method/tool or internal-surface input causing crash, resource exhaustion, leak or mutation (unauth/auth malformed attacker). | AV-10 | Crash, stack leak, state corruption, resource exhaustion | Adapter raw bound before parse (`payload_too_large`), JSON parse (`validation_error` field body), surface internal/extra `validation_error` field surface, correlation cap fallback; canonical `rate_limit_requests_per_minute` (`rate_limited`); exact §5.7 route/method/tool `route_not_found`/`method_not_allowed`; closed shape exact field; page/token bounds; timeout `request_timeout_seconds`; proof verify; port exceptions caught `internal_error`; no unbounded loop/body echo/mutation; D-22 pagination handles large docs/inbound envelope bound remains. | API-UT-02, API-UT-05, API-UT-24, API-UT-26, API-UT-31, API-UT-32, API-UT-33, API-UT-34, API-UT-35, API-UT-36, API-UT-42, API-UT-46, API-UT-48, API-UT-51, API-UT-52, API-UT-54, API-UT-55, API-UT-57, API-UT-63, API-UT-64, API-UT-66, API-UT-71, API-UT-72, API-UT-73, API-UT-74, API-UT-78, API-UT-81, API-UT-99, API-UT-102, API-UT-103 | ATK-E2E-07 | API-IT-33–50, API-IT-52, API-IT-59, API-IT-60, API-IT-63, API-IT-64, API-IT-67, API-IT-71, API-IT-76, API-IT-77, API-IT-79, API-IT-82, API-IT-89, API-IT-90, API-IT-92, API-IT-99, API-IT-109, API-IT-110; covered |
| Watermark drift/page splice/malformed cursor/resync_required misuse/stale feed baseline/oversized export/change batch/pruned event log corrupts backup/catalog/feed via wrapper pass-through. | AV-11 | Silent data gap, duplicate/spliced catalog/backup/feed state, resource exhaustion | Cursor bound to owning port; `cursor_invalid`/`resync_required` propagated no restart/append/mutation; caller rebuilds/resyncs; `composeResyncPublishedFeed` resets baseline from fresh upstream without caller cursor/stale `since`, refusal leaves stale head/event log untouched; event log bounded `publication_event_log_rows_max=10000`/`publication_event_log_bytes_max=67108864` baseline, pruned cursor `resync_required`; `gnosis_export_staged_bytes_max`/pages/change batch bounds owner-enforced/propagated; `gnosis_export_page_bytes_max` `not_applicable` no false byte cap; large docs paginated; no `/changes` direct call. | API-UT-12, API-UT-15, API-UT-36, API-UT-50, API-UT-63, API-UT-65, API-UT-78, API-UT-82, API-UT-103 | ATK-E2E-06 | API-IT-11, API-IT-29, API-IT-38, API-IT-58, API-IT-71, API-IT-92, API-IT-93, API-IT-94, API-IT-102, API-IT-113; covered |
| Restore quarantine bypass or missing ACL defaulting public via restore/reconcile/public probe (member/operator limited authority; unauthorized affected set; partial publication gate closure; catalog apply failure; restored published wiki before quarantine). | AV-12 | Restored rows exposed publicly/read with missing ACL; quarantine silently released; cross-tenant restore write | Whole-store only `EX-06`; D-27 operator `authorizeSystemRestore` covering every affected wiki (local owner/uncovered `forbidden` `subject:'restore.authority'` or validation field `affectedWikiIds` before any mutation, no record/activation/publication/catalog/quarantine/cross-tenant writes); publication `closePublicGatesForRestore` receives validated identity `RestoreAuthorization` (not local ResolvedAuthority) and closes all gates before restore; backup atomically commits restore record + durable quarantine directive before visibility; validated backup->catalog directive mapping preserves restoreId/exact affectedWikiIds/persistedAt/required fields (mismatch/gap canonical validation_error field restore.quarantine or forbidden coverage no mutation); catalog `applyRestoreQuarantineDirective` with active `RestoreAuthorization`+mapped directive; partial gate/apply returns ok partial barrier `quarantined` public block; reconcile preflights owner `wiki.manage_acl`+`wiki.write`, missing ACL `wiki_not_found` keeps quarantine/barrier, backup then catalog then `releaseRestorePublicGate`, barrier after all; no cross-tenant atomicity claim/fabricated authority. | API-UT-08, API-UT-09, API-UT-10, API-UT-43, API-UT-44, API-UT-67, API-UT-68, API-UT-76, API-UT-81, API-UT-96, API-UT-97, API-UT-98, API-UT-104, API-UT-106 | ATK-E2E-06 | API-IT-07, API-IT-08, API-IT-09, API-IT-53, API-IT-54, API-IT-62, API-IT-65, API-IT-80, API-IT-87, API-IT-112, API-IT-114, API-IT-116; covered |
| Backup repository tampering, provenance spoof, wrong/conflicting snapshot, unauthorized generation prune/restore, key material gap (compromised storage/upstream/malicious delete role). | AV-13 | Tampered/wrong snapshot activated; unauthorized deletion; key/material exposure | Wrappers delegate only to `BackupRepositoryPort`; `snapshot_not_found`/`snapshot_integrity_failed`/`snapshot_conflict` propagated canonical; no content/ciphertext/raw key/`RepositoryKeyMaterial` logged/returned; explicit prune snapshot ids + `wiki.delete`; external `deleted_wiki_generations` `validation_error`; no raw repo locator; D-28 per-wiki key hierarchy internal to backup/identity; backup entry write/verify/prune and restore caller preflight owner key.repository authority (editors refused) and forward normalized secondFactor to backup/identity; service-api issue capability opaque handle only, redeem never exposed/called; public explicit `public_managed`; pre-window purge/finalize forbidden deletion.retention_window. | API-UT-04, API-UT-06, API-UT-07, API-UT-08, API-UT-56, API-UT-75, API-UT-92, API-UT-97, API-UT-104, API-UT-105 | ATK-E2E-06 | API-IT-06, API-IT-07, API-IT-50, API-IT-74, API-IT-75, API-IT-83, API-IT-91, API-IT-107, API-IT-114, API-IT-115; covered |
| Licence-boundary/process-seam violation: non-open dependency, missing NOTICE/source offer, linked engine, hosted-only parity downgrade or lint fault via startup/deployment/parity. | AV-14 | AGPL/product boundary breach; hosted-only capability; service starts invalid | Internal `composeDeploymentChecks` accepts only internal `OperationContext` + `DeploymentProfileInput`; calls `validateDeploymentProfile` -> `auditProcessSeam(profile)` -> `runLicenceLint(ctx)` against independent evidence source (no caller census/launch/notice/module claims); violations `licence_boundary_violation` (409), malformed profile/evidence `validation_error`, lint fault redacted `internal_error`; unexposed HTTP/MCP (`D-24`); parity safe final; readiness false on violation; no raw source-offer path; P3/embedding comparison absent. | API-UT-01, API-UT-03, API-UT-29, API-UT-54, API-UT-77, API-UT-86, API-UT-87, API-UT-99 | ATK-E2E-08 | API-IT-01, API-IT-02, API-IT-31, API-IT-75, API-IT-82, API-IT-97, API-IT-98, API-IT-110; covered |
| Gnosis wire-contract misuse/engine-process compromise via service-api (direct wire/import/compile or malformed export/settings response). | AV-15 | Engine tampering, side-effectful reads, import bypass, secret/payload leak | Gnosis reached only via `GnosisExportPort`; no library/import; `fault.gnosis.import` unused; settings opaque pass-through; export side-effect free; payload/body never logged; large docs paginated no per-doc cap; unknown kinds/cursors handled by gnosis-sync; limits/refusals propagated canonical. | API-UT-15, API-UT-29, API-UT-56, API-UT-78, API-UT-102 | ATK-E2E-08 | API-IT-10, API-IT-29, API-IT-47, API-IT-52, API-IT-58, API-IT-92, API-IT-112; covered |
| Device-token/session theft, replay, enrollment abuse or secret in logs (stolen/expired/revoked token, oversize/tamper, MCP credential probe, operator session misuse). | AV-16 | Account takeover, unauthorized tenant access, session replay | Device token bounded `device_token_bytes_max`; auth only via IdentityPort; missing/invalid/expired `unauthenticated`; revoked refused next request; session/device tokens one-time return only where declared and never logged/refusal/subsequent; `SessionAuthContext` bound for provisioning and operator restore session no raw sessionRef input; operator restore requires operator-kind session + `authorizeSystemRestore`; MCP device/account carve-out; no stateless JWT. | API-UT-25, API-UT-37, API-UT-61, API-UT-62, API-UT-76, API-UT-81, API-UT-96 | ATK-E2E-01 | API-IT-03, API-IT-30, API-IT-39, API-IT-78, API-IT-88, API-IT-107; covered |
| MCP security-carve-out bypass/D4 parity violation: security config/unclassified op over MCP, alias/extra-key/unknown-tool confusion, internal surface injection, build/operator checks exposed or hidden tool. | AV-17 | Security/deployment/licence config, keys/ACL/policy changed via MCP; parity misrepresented; internal context bypass | Fail-closed classifier: security/unclassified MCP `mcp_not_available` before auth/port/mutation; final §5.7 exact non-security tools/signatures; unknown/removed tool `route_not_found`; wrong HTTP method `method_not_allowed`; adapter rejects `surface:'internal'`/extra surface `validation_error` field surface before pipeline; deployment/licence/operator checks internal-only unexposed; parity reports `externalSurfaceStatus:'enumerated_final'` with exact safe bindings/carve-out; settings policy writes carved out. | API-UT-03, API-UT-30, API-UT-53, API-UT-64, API-UT-71, API-UT-99 | ATK-E2E-09 | API-IT-02, API-IT-45, API-IT-69, API-IT-73, API-IT-81, API-IT-82, API-IT-89, API-IT-99, API-IT-100, API-IT-109; covered |
| Event-feed cadence/liveness timing side-channel or event-log unbounded retention through service-api cache/override/caller control. | AV-18 | Editing-time observation/liveness; storage amplification | `composePullPublishedChanges` serves real-time transactional outbox stream (`change_event_max_delay_seconds=0`, `releasedAt` present) bounded rows 10000/bytes 67108864; pruned cursor `resync_required`, malformed/foreign/unbound `cursor_invalid`; `composeResyncPublishedFeed` explicit baseline no caller since; `composePullNotificationBatches` batched notifications `notification_batch_delay_seconds=300` default never delay stream; no local cache/delay/retention/cadence/caller override; EX-04 disclosure unchanged; no raw event payload/cursor logged; concrete updated interlink result types/canonical refusals only (no blocked-pending union/policy log). | API-UT-18, API-UT-20, API-UT-60, API-UT-65, API-UT-80, API-UT-82, API-UT-84, API-UT-89, API-UT-100, API-UT-103 | ATK-E2E-10 | API-IT-18, API-IT-20, API-IT-57, API-IT-72, API-IT-93, API-IT-94, API-IT-102, API-IT-103, API-IT-104, API-IT-113; covered |

## 3. Control assertions and negative verification

### 3.1 Happy-path/control assertions

- **Adapter/pipeline control:** raw bound/parse/surface derivation/correlation
  bytes/`RawSizeProof`; exact §5.7 route/tool resolution; same `ServiceEnvelope`
  union; internal surface rejected; success envelope value+ids; no forbidden
  fields/one-time leaks (API-UT-02/25/71/73/99; API-IT-03/32/73/89/99).
- **Backup/restore control:** direct `written`, additive deferred `ok:true`,
  list/verify/prune, whole-store operator-authorized restore order
  verifySnapshot->authorizeSystemRestore->validate RestoreAuthorization->
  closePublicGatesForRestore(identity RestoreAuthorization, never local authority)->
  restoreStore(secondFactor)->validated mapping to catalog directive->catalog apply;
  owner reconcile backup->catalog->releaseRestorePublicGate->barrier
  (API-UT-04–UT-10, UT-43/67/68/76/92/96/97/104/105/106; API-IT-04–IT-09,
  IT-26/27/53/62/80/87/107/114/115/116).
- **Catalog/search control:** rebuild/sync/state/private query; public search
  pre/post availability/revision discard, plain tier-local totals with private wikis
  not externally indexed (`catalog_count_floor` is `not_applicable`), authority-free
  public vector gate + disabled control, citation never
  vector, barrier checks (API-UT-11–UT-14, UT-58/59/67/69/70/80/83/84/101/102;
  API-IT-10–IT-15, IT-55/62/70/80/84–86/95/105).
- **Publication/deletion/discovery control:** two-step publish request/confirm/
  cancel/complete; gates/fact sheet/citation/real-time outbox feed/resync/batched
  notifications; deletion request/sweep/finalize pre-window forbidden/record
  tombstone propagation/status truthful; advertise explicit boolean/withdraw/read
  (API-UT-16–UT-23, UT-49/60/65/84/86–90/97/98/100/103; API-IT-16–IT-25,
  IT-56/57/61/66/69/72/74/93/94/103/104/111/113).
- **Interlink/cross-instance/settings/export/identity/provision/lift/key/
  deployment control:** wrappers delegate/live-link EX-04 real-time+batched/copy
  no liveness; cross-instance published-only public gates; settings opaque; export
  owner-enforced total bounds + large docs pagination; identity wrappers/one-time
  returns; escrow recovery warning; provisioning bound session/profile D-21
  instanceRevisitPolicy/explicit escrow; lift both confirmations irreversible;
  repository key opaque issue only; deployment checks internal-only unexposed/
  parity safe (API-UT-15, UT-27–UT-29, UT-60–UT-63, UT-74–UT-78, UT-81/82/91–99/102;
  API-IT-26–IT-31, IT-47/52/63/69/71/75/76/82/87/88/91/92/100/101/105/106/107/108/109/112).
- **MCP control:** security config MCP always `mcp_not_available`; exact final
  non-security tool names/signatures dispatch; unknown/removed tool
  `route_not_found`; wrong HTTP method `method_not_allowed`; HTTP reaches
  wrapper per binding; internal deployment checks no route/tool (API-UT-30/53/64/99;
  API-IT-45/73/82/99).

### 3.2 Malformed/invalid negative verification

Every malformed/invalid case in `API-IT-33`–`API-IT-50`, `API-IT-52`–`52`,
`API-IT-54`, `API-IT-58`–`60`, `API-IT-63`–`64`, `API-IT-67`–`68`, `API-IT-71`,
`API-IT-75`–`79`, `API-IT-82`–`93`, `API-IT-99`–`100`, `API-IT-105`–`111` and
invalid unit rows (`API-UT-26`, `31`–`54`, `56`–`58`, `60`–`64`, `66`–`81`,
`86`–`87`, `92`–`99`, `102`–`103`) asserts:

1. exact canonical refusal name and canonical status from `refusals.json`
   (including `route_not_found` 404, `method_not_allowed` 405,
   `snapshot_not_found` 404, `snapshot_integrity_failed`/`snapshot_conflict`/
   `licence_boundary_violation`/`settings_ownership_conflict`/
   `publication_irreversible`/`forbidden` 409, `encryption_lift_required` as
   canonical);
2. exactly one boundary structured log with `level` (`warn` 4xx/deferral, `error`
   `internal_error`), `subsystem:'service-api'`, exact `event`, exact
   `operation`, exact `refusal`, both ids, `subject`/`field`, allowlisted
   redacted `detail` `<= log_detail_bytes_max`;
3. no mutation before refusal (state snapshots unchanged); post-mutation partial
   failures return `ok:true` partial status + barrier kept, never refusal;
4. no uncaught throw/unhandled rejection; port exception redacted
   `internal_error` no stack/path/token/body;
5. no wildcard expectations; one-time return fields returned once only where
   declared and absent logs/refusal/subsequent/health/parity; no raw key/
   `RepositoryKeyMaterial` returned/logged.

### 3.3 Error-log verification

- `RedactedLogEmitter` emits exactly one boundary record per refusal with full
  canonical fields; `assertNoForbiddenFields`/`assertOneTimeReturnAbsent` pass
  on logs/envelopes (API-UT-02/61/73/99; invalid L2 log assertions).
- Additive deferral logs `backup.deferred` (`warn`, refusal
  `upstream_unavailable`, both ids, `detail:{deferred:true}`, no secret/path/
  body) with no error (API-UT-05/57; API-IT-04/52).
- Partial/retry logs `restore.quarantine_pending`, `reconcile.partial`,
  `sweep.step_failed`, `interlink.cleanup_pending` carry safe step/refusal ids
  only (API-UT-43/68/90; API-IT-53/56/62/80/103).
- No blocked-pending union or policy log exists in
  service-api; interlink wrappers return concrete results or canonical refusals
  (API-UT-21/89/90/94/107; API-IT-22/101/102/103/108/117).
- Pre-window finalize logs `forbidden` `subject:'deletion.retention_window'`;
  D-25 client-encrypted paths log `encryption_lift_required`; D-27 unauthorized
  restore logs `forbidden` `subject:'restore.authority'` with zero mutation.
- Caught exception logs `error/request.internal_error` redacted (API-UT-55;
  API-IT-67).

## 4. Accepted exceptions (narrow references only)

| Exception | Narrow surface in `service-api` | How cited/asserted | Owner / recheck trigger |
| --- | --- | --- | --- |
| `EX-01` | `client_no_escrow` hazard disclosure/provisioning and key-loss `key_unavailable` only | API-UT-28/81, API-IT-26/63/76 assert warning or `key_unavailable`/missing acknowledgement refusal for that level; no escrow/recovery promise | `identity-tenancy` (level/enforcement), `service-api` (surface); recheck any escrow/key-recovery/key-sharing proposal for this level |
| `EX-02` | Additive backup path deferral only (`D-15`) | API-UT-05/57/72, API-IT-04/52/59/90 assert additive deferred `ok:true`, direct `upstream_unavailable`; narrow additive only; direct calls still `upstream_unavailable` | `backup`, `gnosis-sync`, `service-api`; recheck availability/backup guarantee wording |
| `EX-03` | Published wiki one-way/`publication_irreversible` and deletion sweep only (`D-03`) | API-UT-16/19/20/49, API-IT-16/19/20/66/69/74 assert irreversible/sweep/deletion exit only; D-18 two-step/cancel delay exact | `publication`, `service-api`; recheck D-03/D-18 ruling or hide/unpublish request |
| `EX-04` | Live-link and published-wiki change-feed surfaces between published peers carried from interlink only | API-UT-22/91/95, API-IT-23/102 assert live-link `EX-04` + real-time outbox 0s + batched notifications 300s; copy `livenessChannel:'none'` no `EX-04`; no inbound push | `interlink`, `publication` (service-api does not widen); recheck D-19 ruling/reference model change |
| `EX-05` | Compacted-embedding comparison absent; no route/feature/oracle (`D-20`) | API-UT-79, API-IT-110 assert absence only; no comparison endpoint/oracle; public stored-vector search with `vector_egress` gate remains distinct | `catalog`, `deployment-licence`; recheck any embedding comparison research landing (opt-in/rate-limited non-adaptive only) |
| `EX-06` | Whole-store restore only until Gnosis import; no per-wiki import surface (`D-16`) | API-UT-08/43/44/96, API-IT-07/53/54/62/80/91 assert scope whole_store only, operator authority/gates/quarantine/barrier, no import, `fault.gnosis.import` unused | `backup`, `gnosis-sync`; recheck Gnosis import proposal/landing |
| `EX-07` | P3 crawl/mine/embedding features/refusal names absent in P1 | API-UT-52, API-IT-77 assert absence only and `route_not_found`, no P3 route/refusal; not license to omit P1 behavior | L1 coordinator (`service-api` absence); recheck P3 activation |

No broad wildcard masks any surface; exceptions are narrow.

## 5. Accepted rulings, limits and residual constraints

- **D-17/D-18/D-19/D-30:** `retention_window_days=30` default configurable;
  pre-window finalize `forbidden` `subject:'deletion.retention_window'` no
  mutation; two-step publish with `publication_confirm_delay_seconds=86400`
  default; real-time outbox change stream 0s and batched notifications 300s
  default separate; event-log rows 10000/bytes 67108864 baseline with pruned
  cursor `resync_required` (API-IT-16/18/20/66/69/72/74/93/94/104/111/113,
  API-UT-16/20/49/60/65/78/82/97/100/103).
- **D-20/D-21/D-22/D-23:** embedding comparison absent (`EX-05`); keep one DB per
  tenant on shared cluster with revisit trigger
  `tenant_requires_own_region_and_own_blast_radius` owner `deployment-licence`
  (`instanceProvisionedInP1:false`); `gnosis_export_page_bytes_max`
  `not_applicable` pagination handles large docs with no page byte cap; private
  wikis not externally indexed, `catalog_count_floor` is `not_applicable`, plain
  integer tier-local totals (API-IT-27/29/70/71/110/112,
  API-UT-15/28/59/78/79/101/102).
- **D-24:** final HTTP routes and non-security MCP tools/signatures in
  `interface.md` §5.7; security configuration HTTP-only/MCP `mcp_not_available`;
  deployment/licence/operator checks internal-only unexposed; adapters derive
  `http`/`mcp` and reject `internal` (API-IT-02/31/45/73/82/97/99,
  API-UT-03/29/30/53/64/99).
- **D-25:** client-encrypted backup-only, client owns vector indexing,
  canonical `encryption_lift_required` on publish/index/reference/cite/discover/
  vector paths, owner `liftWikiEncryption` with hazard/irreversible confirmation
  (API-IT-100/101/106/112, API-UT-93/88/69).
- **D-26:** consume `CrossInstanceTransportPort`, publication authority-free
  public gates four paths (never citation for `vector_egress`), identity
  cross-tenant binding issue/verify/revoke; published-only outbound/no inbound
  push (API-IT-84/105/108/109, API-UT-80/94/95).
- **D-27 (VER-01/02/06):** operator `authorizeSystemRestore` covering every
  affected wiki returning active RestoreAuthorization; malformed/empty/duplicate
  affectedWikiIds -> validation_error affectedWikiIds; local-owner/non-operator/
  uncovered/expired -> forbidden subject restore.authority; service-api validates
  returned authorization (malformed validation_error restoreAuthorization;
  wrong kind/state/expiry/restoreId/coverage forbidden subject restore.authority)
  and passes it to publication closePublicGatesForRestore (never local
  ResolvedAuthority/booleans); backup durable directive validated-mapped to
  catalog RestoreQuarantineDirective preserving restoreId/exact affectedWikiIds/
  persistedAt/required fields (mismatch/gap canonical refusal no mutation);
  fail-closed barrier; reconcile backup->catalog->publication gate->barrier; no
  cross-tenant DB atomicity claim (API-IT-07/53/62/80/114/116, API-UT-08/09/10/
  43/67/68/96/104/106).
- **D-28 (VER-03):** identity-owned per-wiki repository key hierarchy;
  backup write/verify/prune and restore caller preflight owner `key.repository`
  authority (not weaker wiki.write; editors refused) and forward normalized
  `secondFactor` to backup/identity (never logged); service-api
  `composeIssueRepositoryKeyCapability` returns opaque `ScopedRepositoryKeyCapability`
  only; `redeemRepositoryKeyCapability` internal to backup never exposed/called;
  no raw key/`RepositoryKeyMaterial` in envelope/log/state; public explicit
  `public_managed` (API-IT-26/107/115, API-UT-28/92/105).
- **D-29:** publication-owned durable tombstone/bounded propagation; deletion
  cleanup one bounded page returning concrete RevalidateReferencesResult or
  canonical refusal inertly recorded; `composeRecordTombstonePropagation`
  propagated/recorded_lazy with auditRef iff lazy; truthful
  `tombstonePropagation`/`completionBlockedBy`; no blocked-pending union;
  no cross-tenant mutation/atomicity assumption (API-IT-19/21/22/57/103/111,
  API-UT-19/20/21/90/98).
- **Residual implementation constraints (no open decision):** delayed/scheduled
  work is caller/scheduler-driven with fresh authority per call; service-api
  stores no authority/token/credential/key material; no decision marker,
  hidden route/tool or unruled policy remains.

## Post-freeze additive inbound peer surface

| Vector | Global AV / battery | Control | Tests |
| --- | --- | --- | --- |
| Peer availability/gate/catalog/changes existence or tenant oracle | AV-03 / ATK-E2E-02 | Uniform `not_published` peer envelope with no field/subject differences across unknown/private/client-encrypted/deleted/wrong-tenant; public no-oracle collapse; no private events/embeddings | `tests/service-api/peer-routes.test.ts` |
| Peer auth bypass / partial config fail-open / token leak | AV-17, AV-01 / ATK-E2E-09 | Fail-closed startup validation, constant-time token compare, explicit opt-in only, token never logged/URL; early header preflight before body read | `tests/service-api/peer-routes.test.ts` |
| Unverified capability/baseline/orphan fields / over-privileged authority | AV-05 / ATK-E2E-05 | Baseline-reset target-only; changes capability exact target binding verification; authority route requires purpose-bound viewer/public shape, safe ids/dates, target match; interlink enforces encryption_lift_required for non-public | `tests/service-api/peer-routes.test.ts` |
| Peer hostile input / body DoS / path or encoding abuse | AV-10 / ATK-E2E-07 | Bounded body/depth/timeout, early oversize rejection, origin-form paths only, encoded dot/separator/control rejection, duplicate auth/version rejection, peer-envelope pre-parse errors | `tests/service-api/peer-routes.test.ts` |
