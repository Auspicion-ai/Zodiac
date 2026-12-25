# Zodiac implementation status

Session handoff: `HANDOFF.md` (prepared 2026-12-25).

Design corpus: frozen at G4 (2026-12-23), see `strata/README.md` and
`strata/L1/reviews/delegation-log.md`. Implementation follows the frozen L2/L3
contracts and waves; each unit requires tests, typecheck, and independent
adversarial review before being considered done.

## Project baseline

- Runtime: Node 26 native TypeScript (erasable syntax, no runtime deps).
- Typecheck: `npm run typecheck` (TypeScript, noEmit).
- Tests: `npm test` (Node built-in test runner).
- Design gate: `npm run lint:design` (must remain 0 errors; design is frozen).

## Units

| Wave | Component | Status | Notes |
| --- | --- | --- | --- |
| shared | runtime utilities (`src/shared/`) | in progress | canonical loader, Outcome, clock/id, validation, redacted logging |
| 0 | `identity-tenancy` (IDT) | DONE | 62 tests pass, typecheck + design lint clean; independent review verdict DONE after 4 passes; residual Medium/Low tracked below |
| 1 | `gnosis-sync` (SYN) | DONE | 80 SYN tests (142 total) pass, typecheck + design lint clean; independent review verdict DONE after 3 passes; residual Low tracked below |
| 2 | `backup` (BKP) | DONE | 79 BKP tests pass, typecheck + design lint clean; independent review verdict DONE; residual Medium/Low tracked below; real rustic_core/restic adapter gap tracked |
| 2 | `catalog` (CAT) | DONE | 89 CAT tests pass, typecheck + design lint clean; independent review verdict DONE; residual Medium/Low tracked below; real Postgres/pgvector adapter gap tracked |
| 5 | `deployment-licence` (DEP) | DONE | 84 DEP tests pass, typecheck + design lint clean; independent review verdict DONE; residual Low tracked below; real evidence adapter gap tracked |
| 4 | `publication` (PUB) | DONE | 83 PUB tests pass, typecheck + design lint clean; independent review verdict DONE; residual Medium/Low tracked below; Postgres/Solomon adapter gaps tracked |
| 5 | `interlink` (ILK) | DONE | 77 ILK tests pass, typecheck + design lint clean; independent review verdict DONE; residual Low tracked below; real durable store/remote transport adapter gaps tracked |
| 6 | `service-api` (API) | DONE | 76 API tests pass, typecheck + design lint clean; independent review verdict DONE; residual Medium/Low tracked below; real HTTP/MCP server adapters tracked gap |

## Tracked residual risks (identity-tenancy)

Accepted as bounded residual from implementation review pass 4 (no Blocker/High
open), with owners and recheck triggers:

- **IDT-REV4-01 (Medium)** — `dropTenantDatabase` idempotency/concurrency contract
  for finalization retry is assumed by in-memory adapter; owner identity-tenancy +
  tenant-cluster adapter; recheck trigger: real tenant-cluster adapter
  implementation.
- **IDT-REV4-02 (Medium)** — second-factor replay cache per-account cap/TTL and
  raw-proof digesting; recovery-code long-lived replay and normalized proof
  variants rely on verifier contract; owner identity-tenancy + production
  verifier integration; recheck trigger: production TOTP/WebAuthn/recovery
  verifier.
- **IDT-REV4-03 (Low)** — single-actor finalization recovery may strand deletion
  if the finalizer account is disabled/expired; owner L1 + identity-tenancy;
  recheck trigger: operator/owner recovery ruling.
- **IDT-REV4-04 (Low)** — durable finalization fence persists on timeout/refusal
  as a documented recovery artifact; owner L1 + identity-tenancy; recheck
  trigger: design delta/freeze review for recovery-fence note.
- **IDT-REV4-05 (Low)** — import-boundary guard is test/regex based and
  `wiring.ts` still exposes internal builders to relative imports; owner
  identity-tenancy + coordinator; recheck trigger: first sibling consumer wave.
- **IDT-REV4-06 (Low)** — config diagnostics do not validate all verifier method
  shapes; verifier material stored as returned; owner identity-tenancy +
  production verifier integration; recheck trigger: production verifier
  implementation.

## Tracked residual risks (gnosis-sync)

Accepted as bounded residual from implementation review pass 3 (no Blocker/High
open), with owners and recheck triggers:

- **SYN-RES-01 (Low)** — settings streaming cap under-counts worst-case JSON
  escaping for control-character bookmarks (5-char bookmark assumption vs 6x);
  owner gnosis-sync; recheck trigger: bookmark grammar/limits change.
- **SYN-RES-02 (Low)** — strict JSON clone rejects valid opaque plain-data keys
  named `constructor`/`prototype`/`toJSON`; should allow them in null-prototype
  clone while still rejecting callable/accessor/non-JSON values; owner
  gnosis-sync; recheck trigger: settings value grammar/opacity clarification.
- **SYN-RES-03 (Low)** — export loop does not pre-check exhausted normalized
  budget, allowing one extra raw page read before refusal; owner gnosis-sync;
  recheck trigger: D-22/raw guard changes.
- **SYN-RES-04 (Low)** — stale `maxResponseBytes` comment and unrecorded
  post-freeze design delta for `cursorSigningKey` (min 32 bytes/rotation),
  `WireResult` refusal variant, `maxResponseBytes`, settings log detail; owner
  coordinator + gnosis-sync; recheck trigger: wave-2 consumer contract
  integration/delta review.
- **SYN-RES-05 (Low)** — late-aborting fetch response body is not cancelled when
  abort wins race; owner gnosis-sync; recheck trigger: production fetch/process
  supervision integration.

## Tracked residual risks (catalog)

Accepted as bounded residual from catalog implementation review pass 2 (no
Blocker/High open), with owners and recheck triggers:

- **CAT-W2-D1 (Medium)** — reconcile refuses missing/drifted/stale directory
  entries, stranding D-27 quarantine directives for never-indexed wikis; owner
  catalog + restore orchestration; recheck trigger: real directory/identity
  composition D-27 tests.
- **CAT-W2-D2 (Medium)** — compensation misses directive release and stale-flag
  restoration on commit conflict; owner catalog storage/service; recheck
  trigger: real directory/directive adapter transaction semantics.
- **CAT-W2-D3 (Low)** — restore directive persists quarantine for
  tombstoned/deleted wikis and private refusal precedence reports quarantined;
  owner catalog/restore; recheck trigger: D-27 whole-store restore over deleted
  wikis.
- **CAT-W2-D4 (Low)** — direct `validateEmbedding(undefined)` returns empty
  vector; owner catalog validator; recheck trigger: validator API reuse.
- **CAT-W2-D5 (Low)** — real identity-bound restore verifier is fixture-only;
  outage maps to forbidden; owner identity/service-api/coordinator; recheck
  trigger: service-api/identity composition wave.
- **Adapter gap (release gate)** — real Postgres+pgvector adapter with FORCE RLS
  / roles / transactions not implemented; in-memory reference adapter only;
  CAT-IT-32/UT-61 classified partial until real adapter integration.

## Tracked residual risks (backup)

Accepted as bounded residual from backup implementation review pass 3 (no
Blocker/High open), with owners and recheck triggers:

- **BKP-REV2R-01 (Medium)** — `validateRestoreRecordState` does not bind primary
  `scopeTenants` entry to `record.tenantId`; owner backup; recheck trigger:
  durable record validator hardening.
- **BKP-REV2R-02 (Medium)** — fully reconciled replay returns quarantined-shaped
  result/directive while backup quarantine is released; service-api/catalog
  mapping must treat status/detail.reconciled as authoritative; owner backup +
  service-api + coordinator; recheck trigger: publication/service-api mapping
  delta.
- **BKP-REV2R-03 (Medium)** — invalid-proof restore oracle remains until
  identity exposes a non-mutating metadata second-factor verification operation;
  owner identity-tenancy + backup; recheck trigger: identity KeyCustodyPort
  update.
- **BKP-REV2R-04 (Medium)** — abort/signal enforcement is advisory for future
  production adapters/durable stores; encode pre-commit abort check/rollback and
  late-staging recovery in adapter contract; owner backup + production adapter
  implementers; recheck trigger: first real rustic_core/durable-store adapter.
- **BKP-REV2R-05 (Low)** — new detail fields/seams/fence grammar/reconciled
  replay detail need L2/L3 delta record; owner coordinator + backup; recheck
  trigger: design delta review.
- **BKP-REV2R-06 (Low)** — import-boundary guard only scans src/backup and is
  regex-based; add repo-wide boundary lint/export map at service-api wave; owner
  coordinator + service-api; recheck trigger: service-api composition wave.
- **BKP-REV2R-07 (Low)** — durable record validator requires native Map and
  does not validate secondary scopeTenants against authority metadata; owner
  backup + durable-store implementer; recheck trigger: real durable store.
- **BKP-REV2R-08 (Low)** — zero-generation/prior-evidence sweep reports
  `repacked:true`/`residueVerified:true` as final-state evidence without work;
  owner backup + publication; recheck trigger: publication deletion-sweep
  consumer.
- **Adapter gap (release gate)** — real embedded `rustic_core` + stock `restic`
  oracle + S3-compatible fixture not implemented; in-memory reference adapter
  only, production composition guard fails closed; BKP-IT-30 and D-09 release
  gates remain tracked.

## Tracked residual risks (publication)

Accepted as bounded residual from publication implementation review pass 2 (no
Blocker/High open), with owners and recheck triggers:

- **PUB-REV4-D1 (Medium)** — public `getPublicationTombstone` still reveals
  existence/tenant of a deleted private-never-published wiki; restrict public
  tombstoned:true to previously-published records or record D-29/AV-03 narrow
  exception; owner publication + L1/architect; recheck trigger: D-29/AV-03
  interpretation in service-api wave.
- **PUB-REV4-D2 (Medium)** — authority-free public probes share an `anonymous`
  per-wiki rate bucket; wire caller/client key from service-api or document
  shared anonymous bucket + per-client service-api limiting; owner publication +
  service-api/coordinator; recheck trigger: service-api HTTP/MCP rate-limit
  composition.
- **PUB-REV4-D3 (Low)** — release retry after successful release is not
  idempotent and overlapping restore markers can linger; owner publication;
  recheck trigger: service-api retry semantics.
- **PUB-REV4-D4 (Low)** — unassigned restored publication records remain
  inaccessible to owning tenant after release; needs identity/restore-provided
  tenant assignment; owner publication + service-api/backup/coordinator; recheck
  trigger: real backup restore + publication store integration.
- **PUB-REV4-D5 (Low)** — reference store atomic notification rollback restores
  whole-state snapshot and can clobber concurrent other-wiki writes; owner
  publication; recheck trigger: production Postgres transactional adapter.
- **PUB-REV4-D6 (Low)** — residual mislabeled UT-85 test and internal-seam
  design deltas (`markNotificationDeliveries`, `AppendOutboxInput.since`,
  `releaseWikiRestoreClosure`, `LimitsAdapter.gnosisChangeBatch*`); owner
  publication + coordinator; recheck trigger: design delta review.
- **Implementation interpretation recorded:** authority-free public probes
  collapse private/unknown/deleting/deleted/client-encrypted records to
  identical `not_published` (D-25/AV-03 no-oracle); `encryption_lift_required`
  is reserved for authority-bearing operations.
- **Adapter gaps (release gates)** — real Postgres transactional store/outbox
  and real Solomon HTTP client not implemented; in-memory reference adapters
  only, production composition guard fails closed.

## Tracked residual risks (deployment-licence)

Accepted as bounded residual from deployment-licence implementation review pass 3 (no
Blocker/High open), with owners and recheck triggers:

- **DEP-REV2-07 (Low)** — post-freeze contract delta for publication runtime gate
  provenance (`verifyPublicationDeletionGate`/`isPublicationDeletionGate`,
  frozen gate/field binding) and required injected
  `verifyPublicationDeletionGate` seam not yet recorded in `strata/L2/L3`;
  owner coordinator + publication + deployment-licence; recheck trigger:
  design delta/freeze review.
- **DEP-RES-01 (Low)** — real filesystem/manifest/module-graph/process-launch
  `LicenceEvidenceSource` adapter remains a tracked release-gate gap; sealed
  production guard is fail-closed; owner deployment-licence + build/release
  tooling/coordinator; recheck trigger: build/release tooling wave.

## Tracked residual risks (interlink)

Accepted as bounded residual from interlink implementation review pass 4 (no
Blocker/High/Medium open), with owners and recheck triggers:

- **ILK-R-32 (Low)** — `resolveReference` source-gate closure early handling
  covers active live links but not active copies with invalid targetAccess;
  handle source closure uniformly before target validation; owner interlink;
  recheck trigger: interlink lifecycle tests.
- **ILK-R-33 (Low)** — transport authority-mode authorization accepts any
  `{ok:true}` identity outcome without validating decision fields
  (allowed/action/tenant/wiki); validate AuthorizationDecision; owner interlink;
  recheck trigger: transport/identity integration.
- **Adapter gaps (release gates)** — real durable tenant store, real remote
  HTTP cross-instance transport, durable external-mutation outbox remain
  unimplemented; deterministic in-memory reference adapters only.

## Tracked residual risks (service-api)

Accepted as bounded residual from service-api implementation review pass 3 (no
Blocker/High open), with owners and recheck triggers:

- **API-REV4-01 (Medium)** — `composeGetTenantRecord` is read-only-classified but
  a timeout can consume identity's one-time `databaseId` disclosure and return
  `upstream_unavailable`; make timeout ambiguous/partial or add durable
  disclosure acknowledgement/retry semantics; owner service-api + identity-
  tenancy; recheck trigger: identity durable identity-store persistence delta.
- **API-REV4-02 (Medium)** — public `pipeline.deps` and adapter/surface `.pipeline`
  fields expose raw provider ports/startup-gating bypass; make pipeline deps
  private and avoid exposing raw pipeline/adapter objects; owner service-api;
  recheck trigger: service-api boundary hardening/release integration.
- **API-REV4-03 (Low)** — backup BKP-REV2-03 shared-deadline test was weakened
  when flaky real-time assertion was removed; assert shared deadline
  deterministically with injected clock seam; owner backup; recheck trigger:
  next backup delta review.
- **API-REV4-04 (Low)** — third-pass service-api deltas recorded in
  `strata/L1/reviews/implementation-deltas.md`; owner coordinator.
- **Adapter gaps (release gates)** — real HTTP/MCP server/listener transports
  and real production adapters across components (Postgres/RLS/pgvector,
  rustic_core/restic, Solomon HTTP, durable identity/publication/interlink
  stores, filesystem/process licence evidence) remain unimplemented; in-memory
  deterministic reference adapters + production guards are used.

## Post-freeze delta register

Post-freeze implementation additive seams/evidence fields and the new
`interlink_copy_max_pages`/`interlink_copy_max_bytes` canonical limits are
recorded in `strata/L1/reviews/implementation-deltas.md` (generated/linted);
publication gate provenance/freeze and deployment-licence injected verifier
seam, interlink `getRemoteAvailability`/required authority-fetch fields,
identity encryptionLevel revalidation and other implementation deltas are
documented there for delta review.

## Post-freeze rule

Design changes are delta-only and must route contract gaps back to the owning
layer (L1/canonical or component L2/L3) with regenerate + lint + delta review.
No implementation may silently invent refusal/limit names or cross-boundary
behavior.

## Production adapter phase (2026-12-24)

- **deployment-licence**: sealed filesystem/process `LicenceEvidenceSource` implemented; independent review found 3 High (guard accessor/Proxy bypass, forgeable engine process identity, env/mapping modification blind spots) + 7 Medium/1 Low; second hardening pass in progress. Default repo lacks NOTICE/SOURCE_OFFER so production profile/lint fail closed until those files exist or paths configured.
- **service-api**: Node HTTP/MCP server adapters implemented and accepted (independent review verdict DONE; 88 API tests pass). Residual Low: single-shot MCP HTTP JSON-RPC profile (no SSE/stdio/session affinity, tool refusals as JSON-RPC errors), generic MCP inputSchema/CORS residual, parser-level clientError observability, delta recorded. TLS terminator external; plain non-loopback bind refused unless explicit opt-in.
- **deployment-licence**: production filesystem/process `LicenceEvidenceSource` accepted (independent review verdict DONE; 101 DEP tests pass, full suite 666 pass). Residual Medium/Low tracked below. Default repo lacks NOTICE/SOURCE_OFFER so production checks fail closed until supplied or configured.
- **service-api**: Node HTTP/MCP server adapters accepted (review verdict DONE; 88 API tests pass). Residual Low: single-shot MCP HTTP JSON-RPC profile/no SSE/stdio, generic MCP inputSchema/CORS, parser-level clientError observability, delta recorded.

## Production adapter residuals

- **DEP-EV-RES-01 (Medium)** — module-graph scanner misses indirect require aliases/destructured/bracket/dynamic property forms and `from` binding edge; owner deployment-licence; recheck trigger: scanner hardening pass.
- **DEP-EV-RES-02 (Medium)** — missing `/proc/<pid>/maps` or `fd` for engine/explicit service treated as empty instead of fail-closed; owner deployment-licence; recheck trigger: proc inspection hardening.
- **DEP-EV-RES-03 (Medium)** — unconfigured neutral service (no marker/expected path) not subject to service map/env enforcement; require explicit service executable in production composition or fail closed; owner deployment-licence + composition owner; recheck trigger: production composition wiring.
- **DEP-EV-RES-04 (Low)** — AGPL body hash accepts arbitrary trailing text after END OF TERMS; owner deployment-licence; recheck trigger: licence evidence format update.
- **DEP-EV-RES-05 (Low)** — default system-library allowlist not exhaustive for every distro; configure allowed maps per deployment; owner deployment ops + deployment-licence; recheck trigger: first real deployment evidence run.
- **DEP-EV-RES-06 (Low)** — residual fd-target/digest path races and rejected accessor getter side effect; owner deployment-licence; recheck trigger: security hardening pass.
- **DEP-EV-RES-07 (Low)** — remaining test coverage gaps named in review; owner deployment-licence; recheck trigger: next hardening pass.
- **Production release gates remaining:** NOTICE/SOURCE_OFFER files absent in repo root; real Postgres/pgvector/RLS stores, embedded `rustic_core` + stock `restic` oracle + S3 fixture, real Solomon/remote HTTP transport, durable identity/publication/interlink stores. Current reference adapters fail closed in production composition until replaced.
Both remain behind frozen port/surface boundaries with deterministic loopback tests and fail-closed production guards.

## Next production adapter pass (2026-12-24)

- Added repository `NOTICE` and written `SOURCE_OFFER` files (AGPL-3.0-only, separate unmodified Gnosis process) so production licence/profile checks can pass once engine identity is configured.
- **publication**: production `HttpSolomonClient` accepted (review verdict DONE; 94 PUB tests pass); residual Low: double-encoded path edge, benign encoded-dot rejection, malformed response status getter cleanup, SSRF/DNS deployment responsibility. Documented HTTP contract in `src/publication/discovery/solomon-http-contract.md`. Remaining gaps: live Solomon endpoint/auth alignment, deployment TLS/network policy, durable Postgres publication store.
- **interlink**: production `HttpCrossInstanceTransportAdapter` accepted (review verdict DONE; 93 ILK tests pass; full suite 692 pass). Residual Medium: no in-repo inbound peer routes/gateway in service-api (release gate), partial secret-prefix scrubbing hardening. Residual Low: production guard only checks omitted transport with environment flag, IPv4-mapped loopback detection edge, test isolation, COVERAGE delta wording. Standalone peer contract documented in `src/interlink/transport/http-peer-contract.md`; TLS/mTLS/live peer interop tracked.
- **publication**: production `HttpSolomonClient` accepted (review verdict DONE; 94 PUB tests pass). Residual Low: double-encoded path edge, benign encoded-dot rejection, malformed response status getter cleanup, SSRF/DNS deployment responsibility. HTTP contract documented in `src/publication/discovery/solomon-http-contract.md`. Remaining gaps: live Solomon endpoint/auth alignment, deployment TLS/network policy, durable Postgres publication store.
- **Repository licence files**: added `NOTICE` and `SOURCE_OFFER`; production licence evidence adapter can pass once engine executable identity and proc/env expectations are supplied/configured. Real engine process supervision and deployment `/proc` policy remain release gates.

## Inbound peer support pass (2026-12-24)

- **publication**: authority-free published-only public feed read + baseline read operations added (100 PUB tests pass; typecheck/design lint clean).
- **identity-tenancy**: `resolveCrossTenantTargetAuthority` added (62 IDT tests pass; typecheck/design lint clean) verifying exact cross-tenant binding and returning scoped viewer target authority.
- **service-api**: inbound peer routes implemented, reviewed, and residual-fixed (99 API tests pass). Additive peer surface under `/v1/peer/published/...` (not altering 78 user routes/49 MCP tools): fail-closed peer auth + explicit opt-in, default `authorization: Bearer`, uniform no-oracle `not_published` envelopes, pre/post availability/revision fences, target-only baseline-reset, closed catalog item reconstruction, viewer/authoritative-encryption target authority, early auth/pre-parse peer envelopes. Residual Low: unauthenticated callers may still probe static route/method/version/content-type distinctions before auth (`DR-06`, accepted). Live TLS/mTLS/peer network integration remains deployment release gate.

## Durable store pass (2026-12-24, in progress)

- **publication**: real `PostgresPublicationStore` (`pg`, MIT) accepted (independent review verdict DONE; 141 publication tests default 118 pass/23 skipped; full suite with live PG17 783/783 pass; default 760 pass/23 skipped; typecheck/design lint clean). Durable transactional outbox/feed with bounded cursor bindings (current + safe previous head, bounded pruned cap, linear byte budget), notification batches bounded per architect ruling by existing D-30 caps (oldest delivered pruned first; pending overflow refused `payload_too_large` field `notificationBatch`; events remain durable in outbox), discovery, deletion and self-enforcing restore closure/markers (overlapping restores stay quarantined until last marker released); sealed exact-instance production guards for store/Solomon; schema-scoped init lock, READ COMMITTED + bounded lock/statement timeouts, sanitized read failures, owned-pool error listener; canonical JSON-safe input contract (both stores reject undefined/NaN/Infinity/BigInt/cyclic/non-plain/accessor/NUL inputs with validation_error and canonical clones; string ids/cursors enforced before mutation); hostile Proxy `batchIds` traps fail closed. **PGPUB-F08 resolved:** live Postgres CI workflow added (`.github/workflows/ci.yml`, pgvector PG17 service, `ZODIAC_TEST_POSTGRES_URL`); **PGPUB-F09 resolved:** shared `json-safe` contract + JSF-R01/R02/R04 Low hardening applied and JSF-R05 hostile batchIds Proxy regression fixed/verified. **JSF-R03 resolved:** CI workflow pins actions to full SHAs (v4.4.0) and Postgres image to a digest with read-only permissions, no persisted credentials, and loopback port mapping. Remaining residuals: deliveredAt metadata appended after save-time byte cap can briefly exceed cap until next save/prune (service uses fixed ISO time; direct callers can pass longer strings, bounded by rows cap); deployment DB roles/RLS/TLS/WAL policy operator-owned.

## Current production release gates

- Real Postgres/pgvector/RLS storage adapters (publication durable store implemented; identity/catalog/interlink stores remain) and durable external-mutation outbox; deployment DB roles/RLS/TLS/WAL policy.
- Embedded `rustic_core` + stock `restic` oracle + S3-compatible backup fixture.
- Live cross-instance/Solomon/remote network integration (TLS/mTLS/egress policy) and deployed peer gateway validation; inbound peer routes are implemented/tested in service-api.
- Real engine process supervision/executable identity configuration and deployment `/proc` policy for licence evidence.
- Optional MCP streaming/SSE session transport (stdio and single-shot HTTP JSON-RPC implemented), parser-level HTTP clientError observability, and CORS/preflight if required by deployed clients; mTLS client-cert-to-principal mapping if required.


## Transport hardening pass (2026-12-24)

- **service-api**: TLS/mTLS server support and MCP stdio transport accepted (review verdict DONE; 127 API tests pass; full suite 742 pass). Residual Low: streamable HTTP/SSE MCP sessions/Mcp-Session-Id; output close-only test/per-instance stream guards/shared-stream deferred append edge; stdio in-flight handler may settle after close with responses suppressed (no AbortSignal through frozen adapter); mTLS cert subjects not mapped to service principals; HTTP query folding/cookie sessions unchanged.
