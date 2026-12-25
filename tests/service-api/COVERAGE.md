# `service-api` implementation coverage

**Component:** `service-api` (prefix API, wave 6)
**Status:** implemented under `src/service-api/`; in-memory/unit coverage plus
real loopback Node HTTP/HTTPS/mTLS and MCP HTTP/stdio transport tests under
`tests/service-api/`; SSE/streamable MCP sessions and real dependency/database/
process adapters remain tracked release-gate gaps.

## Implementation layout

- `src/service-api/index.ts` — public barrel; `createServiceApi`,
  `createServiceApiAsync`, `validateServiceApiConfig`, `ServiceApiStartupError`.
- `ports/service-surface-port.ts` — frozen `ServiceSurfacePort`,
  `ServiceEnvelope` / `RefusalEnvelope` / `RawSizeProof`,
  `ServiceOperationId`, `ExternalOperationContext`, auth/session contexts,
  health/readiness/parity and logging types.
- `ports/composition-operations.ts` — frozen `ServiceComposition` and every
  `Compose*Input`, orchestration result and command helper type.
- `transport/route-registry.ts` — exact frozen §5.7 HTTP method/path and MCP
  tool bindings for all 79 entries (76 compose operations + 3 surface
  operations; 49 exposed MCP tools; 30 security/ internal carve-out entries;
  `composeDeploymentChecks` internal-only).
- `transport/http-json-adapter.ts`, `transport/mcp-adapter.ts`,
  `transport/adapter-common.ts` — pure request/response adapters: raw byte
  bound before parse, JSON parse/depth/surface-key rejection,
  correlation-id byte cap/grammar fallback, request-id generation,
  `RawSizeProof`, pre-parse/route logs, surface derivation (`http`/`mcp`).
- `transport/node-http-server.ts` — real `node:http`/`node:https` server
  adapter wrapping a started `ServiceApi` (`createServiceHttpServer`/
  `startServiceHttpServer`):
  - **TLS/mTLS (`TRANSPORT-TLS-01`):** optional validated `tls` option
    (`key`/`cert` required non-empty string or Buffer; optional `ca` string/
    Buffer or non-empty array; `requestCert`/`rejectUnauthorized` booleans with
    no partial `rejectUnauthorized:true` without `requestCert:true`;
    `minVersion` only `TLSv1.2`/`TLSv1.3`; optional non-empty `passphrase`;
    closed key set). Invalid config fails construction with canonical
    `validation_error` field `tls*` and never leaks key/cert/passphrase text;
    valid config is pre-validated with `tls.createSecureContext`; `node:https`
    `createServer` is used when configured, `http` otherwise. TLS may bind
    non-loopback without `allowInsecureNonLoopback`; plain HTTP non-loopback
    still refuses unless explicitly opted in. Handle/controller expose
    `protocol: 'http'|'https'` and `secure`, handle `baseUrl`/`url` use
    `https://`; same-origin check uses `https://<Host>` on TLS; `tlsClientError`
    handshake failures destroy quietly without secret logging.

  - **Early bounded bodies (NODE-HTTP-01):** declared `Content-Length > max`
    rejects immediately without waiting for body/end; streamed/chunked bytes
    reject as soon as accumulated bytes exceed `json_request_body_bytes_max`;
    buffered chunks are discarded, response is canonical `payload_too_large`
    (413) with `Connection: close` and bounded drain/socket close; request and
    header timeouts use `request_timeout_seconds` (read timeout emits canonical
    `upstream_unavailable` 503); aborted requests log distinct
    `request.aborted` warn event and never become `internal_error`.
  - **Boundary rate limiting (NODE-HTTP-02):** every HTTP/MCP request charges
    the canonical caller-class bucket before body parse/JSON-RPC dispatch,
    including 405, malformed/oversize bodies, initialize/ping/tools/list,
    notifications, unknown methods and pre-adapter tools/call errors. A
    module-private caller-class proof in `transport/rate-limit-proof.ts` makes
    the pure adapters skip only the already-charged caller-class bucket while
    still charging parsed credential buckets, so transport/adapter/pipeline
    count once. Rate refusals emit one `warn/request.rate_limited` log with
    `detail:{httpStatus:429}`.
  - **CSRF/content-type/Origin/Host/cookie hardening (NODE-HTTP-03):**
    `application/json` required for requests with bodies and for all MCP POSTs;
    Host validated against configured `allowedHosts` or loopback bind aliases;
    Origin validated as same-origin (`http://<Host>`) or configured
    `allowedOrigins`; ambient `Cookie` credentials are stripped/never forwarded
    (non-ambient Authorization/X-Session-Ref/X-Capability-Token headers only);
    failures return canonical `validation_error`/`forbidden` with one log.
  - **Lifecycle (NODE-HTTP-04):** explicit idle/starting/running/closing/closed
    state; close before/during start rejects or aborts start; tracked sockets;
    bounded `shutdownGraceMs` (default 2000ms) destroys remaining connections;
    listen failure resets state/start promise so the same controller can retry.
  - **Serialization containment (NODE-HTTP-05):** HTTP/MCP writers check
    serialization/write outcomes; circular/BigInt response values log one
    `error/request.internal_error` with matching ids and return a redacted
    canonical `internal_error` envelope/JSON-RPC error; top-level catch logs
    with resolved request ids.
  - **Correlation (NODE-HTTP-06):** valid inbound correlation is resolved once
    per request context and used by every pre-adapter HTTP/MCP error and
    top-level catch; invalid/oversize values fall back without logging raw.
  - **MCP JSON-RPC profile (NODE-HTTP-07):** fixed advertised protocol version
    `2025-06-18` (client version never echoed); JSON-RPC codes `-32700` parse,
    `-32600` invalid request/batch/transport request-shape, `-32601` method not
    found/unknown tool, `-32602` invalid params/tool validation, `-32603`
    internal error, `-32001` payload_too_large, `-32002` rate_limited, `-32003`
    mcp_not_available, `-32000` other canonical refusals; HTTP status remains
    the canonical refusal status; refusals include canonical
    `{refusal,httpStatus,field?,subject?,correlationId,requestId}` in
    `error.data`; JSON-RPC batch arrays are explicitly rejected as `-32600`;
    valid notifications (including `notifications/initialized`) return HTTP
    `202 Accepted` with an empty body and no tool dispatch; `tools/call`
    success returns standard MCP `result:{content:[{type:'text',text:JSON}],
    structuredContent,isError:false}` where `structuredContent` is
    `{ok:true,value,correlationId,requestId}`; `tools/list` derives exact 49
    exposed tools/signatures with closed `inputSchema`
    (`additionalProperties:false`, operation allowed keys via
    `operationMcpInputSchema` in `transport/operation-schemas.ts`, optional
    transport `credential` property for composition tools). Non-POST MCP
    requests return canonical `method_not_allowed` envelope.
  - **Transport config/request-target (NODE-HTTP-09/10):** plain-HTTP bind on
    non-loopback hosts refused by default (`validation_error` field `host`
    subject `transport.insecure_bind`) unless `allowInsecureNonLoopback:true`;
    configure `allowedHosts`/`allowedOrigins` for trusted TLS proxy external
    names. Request targets must be origin-form (reject `//`, absolute-form,
    control/whitespace/backslash/hash); Host is validated structurally and
    against allowlist; `mcpPath` rejects invalid paths, `/v1` reserved prefix,
    and collisions with registered HTTP route patterns. Exported from the
    public `service-api` index without exposing internal dependencies.
- `transport/transport-common.ts`, `transport/mcp-json-rpc.ts` — shared
  transport/MCP JSON-RPC core refactored out of `node-http-server.ts`: server
  ids/constants, JSON-RPC codes/payload builders, canonical transport logging
  helpers, boundary caller-class rate check, tool descriptor/schema builder,
  and transport-agnostic `handleMcpJsonRpcBytes` covering
  `initialize`/`ping`/`tools/list`/`tools/call`/notifications/errors with
  identical bounds, carve-outs, logging and correlation behavior for HTTP and
  stdio.
- `transport/mcp-stdio-server.ts` — newline-delimited JSON-RPC 2.0 stdio
  adapter (`createMcpStdioServer`/`startMcpStdioServer`) over injected
  readable/writable streams (defaults `process.stdin`/`process.stdout`):
  bounded line bytes (`json_request_body_bytes_max`, rejects once as
  `payload_too_large` and discards until newline), depth/surface/argument byte
  bounds via the shared MCP core, exact 49 `tools/list`, `tools/call` through
  `api.mcpAdapter.handle`, silent notifications, canonical JSON-RPC errors,
  partial chunks across newlines, split multibyte UTF-8, invalid UTF-8 parse
  errors, CRLF/blank-line tolerance, multiple messages per chunk in order.
  Boundary caller-class rate accounting applies once to every non-blank line
  (normal, malformed, oversize, notification and `tools/call` paths; oversize
  lines charge and return canonical `-32002`/`rate_limited` when over budget);
  blank/whitespace-only lines are ignored before charging and consume no rate
  budget. Output backpressure is honored: `write()` returning false pauses
  input and waits for `drain`/close/error; pending work is bounded, and
  deferred input remains a byte buffer with a read offset (compacted/released
  only when drained, avoiding quadratic remainder copies) pumped on progress;
  input resumes when congestion clears. Permanent no-throw `error` guards
  remain attached to both input and output for the whole session lifetime
  (including after EOF/close) so late EPIPE errors and async write/end errors
  never become uncaught exceptions. EOF/close pauses and detaches input
  data/end/close listeners, drains deferred/partial lines and in-flight work
  within configurable `shutdownGraceMs` (default 2000ms), and resolves
  deterministically at the deadline. Once the deadline expires or output is
  broken/closed (output error/close stops input and finalizes `flush:false`),
  queued/unstarted tasks are dropped and never dispatched later; already
  in-flight handlers may settle after close with responses suppressed by the
  ended output. Session input error aborts cleanup and drops queued work.
  Output ends without `process.exit`; protocol output is injected-stream-only
  with all logs via `api.log` sink and no `console`/stdout writes or unhandled
  rejections. Shared `handleMcpJsonRpcBytes` is internal (not re-exported from
  the public index) and transports must perform the boundary caller-class
  check before calling it.
- `transport/request-pipeline.ts` — proof verification, rate limiting,
  route/method resolution, fail-closed MCP carve-out, authentication,
  authorization/binding, operation closed-shape validation, dispatch,
  envelope mapping, deadline/error boundary.
- `transport/request-bounds.ts`, `transport/operation-schemas.ts`,
  `transport/operation-dispatch.ts`, `transport/rate-limiter.ts`,
  `transport/refusal-envelope.ts` — bounds/schema validation, dispatch input
  construction, canonical rate limiter and refusal envelope helper.
- `transport/peer-transport.ts` — additive inbound cross-instance peer HTTP
  transport (`PeerTransportHandler`) implementing
  `src/interlink/transport/http-peer-contract.md` (D-26) as a separate transport
  surface, not a `RouteRegistry` user route: `POST application/json` under
  `/v1/peer/published/{targetWikiId}/catalog-page|changes|gate|authority|availability|baseline-reset`;
  closed target-only bodies (baseline-reset is target-only; old
  `targetAccess`/`targetTenantId`/`bindingScope`/`targetReference` fields are
  rejected fail-closed); contract-version header `1`; bounded body/depth (64);
  peer envelope `{ok:true,value}` / `{ok:false,refusal,field?,subject?}` with
  `x-zodiac-peer-contract-version: 1`.
  - **Fail-closed peer auth (PEER-REV-02/04/11):** default header/scheme aligns
    with the adapter contract (`authorization` + `Bearer`); `peerAuthToken`/
    `peerAuthHeader`/`peerAuthScheme` are all-or-nothing (header/scheme without
    token fails startup); no token configured refuses all peer routes
    `unauthenticated` (`subject:'peer.auth'`) unless explicit
    `allowUnauthenticatedPeer: true` on `createServiceApi`/Node server options;
    constant-time token comparison; header-level preflight rejects
    route/method/version/content-type/auth failures before reading the body;
    query strings and encoded dot/separator escapes are rejected; duplicate
    headers are detected via `rawHeaders`.
  - **Public no-oracle (PEER-REV-01/05):** all public-probe `not_published`
    refusals normalize to the exact peer envelope `{ok:false,refusal:'not_published'}`
    (no field/subject difference across unknown/private/client-encrypted/
    deleted/wrong-tenant); catalog-page, changes and baseline-reset wrap public
    reads with pre/post `checkPublicAvailability` + `publicationRevision` fence,
    discarding on availability refusal/revision drift/deletion; tombstone
    availability maps deleted/tombstoned records to `tombstoned:true` and
    short-circuits without calling `checkPublicAvailability` after the tenant
    match (DR-04).
  - **Closed dependency reconstruction (PEER-REV-09/10, DR-03):** catalog items
    are rebuilt from closed `CatalogItemView` fields with type checks (extra
    fields and vectors stripped; malformed -> redacted `internal_error`);
    authority route requires returned `ResolvedAuthority` to be viewer with
    safe logical ids/dates and expected shape, accepts all three authoritative
    `encryptionLevel` values (`public`/`client_escrow_wrapped`/
    `client_no_escrow`) unchanged so interlink/publication gates enforce
    `encryption_lift_required`, and rejects over-privileged/malformed results
    as `internal_error`; changes capability binding verifies exact target
    tenant/wiki/reference/scope and rejects returned-field mismatch; no tokens
    logged/URLs. `ServiceApi.peerTransport` is startup-gated like the other
    exposed entries; real publication service integration covers public
    gate/availability/feed/baseline fenced reads.
- `transport/rate-limiter.ts` and `bounds/limits-adapter.ts` — all numeric
  limits read from `strata/canonical/limits.json`; allowed startup overrides
  only for timeout (tighten only) and rate-limit baseline policy. Publication
  owns D-17/D-18/D-19/D-30 retention/cadence/event-log configuration, so
  service-api rejects any retention/confirm-delay/notification-delay/event-log
  override with `validation_error` (subject = canonical limit key) and always
  reports canonical values; invalid startup config logs `startup.compose` and
  fails closed. Rate limiting always charges a stable bounded caller-class
  bucket (transport client key/remote-address hash, never requestId/token or
  raw anonymous identity) in addition to any parsed credential bucket;
  caller-class counts are never refunded when a credential appears, so
  rotating arbitrary invalid credentials still hits `rate_limited` and
  bounds IdentityPort authentication attempts. Adapter checks are marked with
  a module-private WeakSet proof (no caller-settable `rateLimitChecked` flag),
  enforced before adapter pre-parse/route/MCP carve-out and from
  `ServiceSurfaceController` surface operations, and limiter policy errors map
  to `validation_error` rather than `rate_limited`. Limiter buckets are
  bounded and LRU-evicted (`DEFAULT_RATE_LIMIT_MAX_BUCKETS = 1024`).
- `composition/deadline.ts` — operation-wide deadline/AbortSignal context;
  facade and orchestrators check deadlines before/after awaits, attach a
  non-enumerable `signal` to port inputs where supported, stop continuation
  after timeout, and return ambiguous/partial `ok:true` evidence for timed-out
  mutations (deferred only for proven additive backup deferral/refusal;
  refusal only for truly side-effect-free read-only operations, excluding
  local/OIDC authentication and escrow release which can create sessions or
  release key material).
- `auth/request-auth.ts`, `auth/authorization-gate.ts`,
  `auth/security-carveout.ts`, `auth/session-context.ts` — credential
  authentication via `IdentityPort`, capability token verification, owner-only
  read/role checks, fail-closed MCP security-configuration classifier.
- `composition/*.ts` — all orchestrators, `RestoreQuarantineBarrier`,
  `RestoreDirectiveMapper`, cross-tenant binding wrappers,
  `ServiceCompositionFacade` (single refusal log per refused facade call,
  operation-wide deadline/AbortSignal, complete read-only timeout
  classification, caught exceptions -> redacted `internal_error`),
  `create-service-api.ts` factory with startup validation on every path
  (`validateDeploymentProfile -> auditProcessSeam -> runLicenceLint`, no trust
  of `__brand`/caller `seamAudit`, async-gated hybrid API for sync callers and
  `createServiceApiAsync`), every exposed entry gated on startup completion
  (composition, adapters, pipeline, surface, health, parity, readiness,
  route registry, and gated public orchestrator methods only — raw
  orchestrator ports are not exposed; failed startup returns canonical
  refusal/throws on inspection entries and rejects as a thenable), and
  production fixture-marker guard.
- `surface/service-surface-controller.ts` — `ServiceSurfacePort`
  implementation (`handleRequest`, `getHealth`, `getReadiness`,
  `getParitySurface`).
- `health/health-service.ts`, `parity/d4-parity.ts`,
  `logging/redacted-log.ts`, `errors/refusal-mapping.ts`,
  `authority/id-generator.ts`, `composition/authority-supplier.ts`.

## Operations implemented

All 77 `ServiceOperationId` composition operations (the 76 frozen operations
plus the additive internal-only `composeVerifyTenantProvisioning`) are
implemented and exercised through `ServiceComposition` /
`ServiceCompositionFacade`:

- backup: `composeBackupSnapshot`, `composeListSnapshots`,
  `composeVerifySnapshot`, `composePruneSnapshots` (owner `key.repository`
  preflight, additive deferral, `secondFactor` forwarding, snapshot refusals);
- restore: `composeRestoreStore`, `composeGetRestoreStatus`,
  `composeReconcileRestore`, `composeQuarantineWiki` (D-27 operator
  `authorizeSystemRestore`, `RestoreAuthorization` validation, publication
  `closePublicGatesForRestore` before restore, validated backup->catalog
  directive mapping with forbidden `restore.authority` vs
  `validation_error`/`restore.quarantine` refusal preservation, fail-closed
  barrier, reconcile backup -> catalog -> publication gate last); external
  `composeGetRestoreStatus` projects only public status fields and never
  exposes durable `restoreAuthorization`/`restoreResult`/provenance/operator
  authority, which stay internal to the quarantine retry path;
- catalog/export/settings: `composeRebuildCatalog`, `composeSyncCatalog`,
  `composeGetCatalogState`, `composeQueryPrivate`, `composeQueryPublic`,
  `composeExportSnapshot`, `composeReadSettings`, `composeReplaceSetting`,
  `composeRetireSetting` (public search pre/post availability revision
  compare/discard, authority-free `vector_egress` gate, plain tier-local
  totals, embedding stripping when disabled, opaque settings, D-22/D-23);
- publication: state, transition request/confirm/cancel/complete (client-
  encrypted early `encryption_lift_required`), reproject, gate checks, public
  fact-sheet/citation/public gate, real-time feed pull, feed resync, batched
  notifications, deletion request/sweep/finalize/tombstone-propagation/status,
  tenant-deletion coordination with explicit `derivePublicationDeletionGate`
  handoff to deployment-licence;
- interlink/cross-instance/discovery: bounded revalidation, live link/copy
  wrappers, capability link resolve/grants/list, cross-instance
  catalog/changes/public-gate/authority wrappers, discovery
  advertise/withdraw/read; all return concrete declared result values or
  canonical refusals;
- identity/account/device/ACL/capability/key: escrow recovery, provisioning
  with bound `SessionAuthContext` + validated profile placement + explicit
  escrow material (no `initializeWikiKey`), encryption lift confirmations,
  opaque repository key capability issue (no redeem/raw key), cross-tenant
  capability binding issue/verify/revoke with returned-binding validation,
  and every account/device/2FA/OIDC/ACL/capability/tenant/key wrapper;
- deployment: internal-only `composeDeploymentChecks` (profile-only
  independent-evidence chain), profile validation, seam audit and licence lint;
  internal-only `composeVerifyTenantProvisioning` (requires internal
  `ctx.surface:'internal'`, owner-only `wiki.manage_acl` preflight, full
  validated profile and full `TenantPlacement` brand/region-digest/isolation/
  revisit validation -> `DeploymentLicenceSurface.verifyTenantProvisioning`, no
  external HTTP/MCP binding, observation excludes databaseId).

Also implemented: `ServiceSurfacePort.getHealth`, `getReadiness`,
`getParitySurface`, `handleRequest`.

## Route / MCP enumeration

The registry was mechanically compared against `strata/L2/service-api/interface.md`
§5.7: all 78 HTTP method/route rows and all 49 non-security MCP tool names
match exactly; 30 entries are carved out/ internal with
`mcpForm:'not_available_security_carve_out'` and `refusal:'mcp_not_available'`
(`composeDeploymentChecks` is `externalBinding:'internal_build_operator'` with
no HTTP route or MCP tool). Security configuration on MCP returns
`mcp_not_available` before authentication/port calls; unknown tools return
`route_not_found`; adapters reject external `surface:'internal'` with
`validation_error` / `field:'surface'`.

**Additive peer transport surface (not part of the frozen user enumeration).**
The six `/v1/peer/published/{targetWikiId}/...` POST routes are implemented in
`transport/peer-transport.ts` and dispatched by `node-http-server.ts` before
user-route dispatch; they are NOT registered in `RouteRegistry`, do not add a
`ServiceOperationId`, and leave the 78 HTTP routes / 49 exposed MCP tools
unchanged. Peer protocol failures return canonical peer envelopes with
`route_not_found`/`method_not_allowed`/`validation_error`/`payload_too_large`/
`unauthenticated` (`subject:'peer.auth'`) and never log tokens.

## Tests

Run with `node --test tests/service-api` (entered through
`tests/service-api/index.js`). 127 tests pass; `npm run typecheck` clean;
`node strata/tools/docs-lint.mjs` 0 errors.

Test files:

- `surface-routing.test.ts` — registry exactness, parity surface, health/readiness/
  parity HTTP+MCP, MCP carve-out, pre-parse bounds/surface/correlation,
  forged proof, auth/capability/rate-limit/cross-tenant refusal, startup config
  validation, production guard, redaction helper bounds, hostile input.
- `composition-happy.test.ts` — every `compose*` operation via facade, restore
  ordering, no direct key initialization/redeem/destroy, no canary leak into
  logs, one-time return field behavior.
- `orchestration-boundaries.test.ts` — D-27 restore order/scope/authority/
  partial barrier, reconcile preflight/missing ACL/partial retry, deletion
  cleanup/tombstone/tenant-deletion gate, public search revision race and
  vector gate, backup deferral/timeout/snapshot refusals, provisioning/lift/
  repository-key/cross-tenant mismatch, publication transition/settings/export,
  discovery/interlink validation.
- `route-flows.test.ts` — happy-path success for every HTTP route (78 routes
  with path substitution) and every exposed MCP tool (49 tools).
- `validation-matrix.test.ts` — malformed envelope shapes/keys/types/enums,
  cursor/resync/capability/authority refusals, auth token bounds, internal
  surface, method/operation resolution, deep JSON, thrown port exception
  redaction, log emitter allowlist/one-time separation, MCP surface-key and
  hostile proxy arguments.
- `attack-vectors.test.ts` — explicit AV-01..AV-18 plus cross-instance
  target/scope forwarding and one-time token redaction checks.
- `review-fixes.test.ts` — adversarial review fixes API-REV-01..16: strict
  cross-instance local identity binding and no-action authority fetch,
  anonymous/stability/bucket-bounded rate limiting before pre-parse/route/MCP
  carve-out/surface operations, timeout abort and no continuation with
  ambiguous mutation evidence, startup profile/seam/licence fail-closed,
  D-27 gate refusal/partial fail-closed barrier, authenticate-authorize-shape
  order (including MCP envelope-only pre-pipeline), databaseId one-time and
  observation/coordination exclusion, MCP argument byte/depth bounds with
  non-empty raw bytes, path-authoritative wiki binding/conflict rejection/
  tenant local metadata, quarantine retry durable-status + mapper validation,
  nested authority strict validation, coordinate tenant deletion
  prevalidation/partial result, log sanitization and canonical step refusal
  mapping.
- `review-fixes-2.test.ts` — second re-review fixes API-REV2-01..09: durable
  restoreStatus evidence-only quarantine retry (no caller-supplied
  authorization/result, no fabrication, required opaque restoreRef and gap
  rejection with barrier), startup validation on all paths/forged-brand/null
  profile/caller seam ignored, pre-auth `localWikiId` validation with no remote
  fallback, identity-durable one-time databaseId across two API instances,
  explicit backup deadline signal and unproven additive timeout ambiguity,
  parsed body/MCP credential rate limiting with WeakSet proof and policy-error
  mapping, read-only timeout classification for tenant/key/ACL/verify
  observation, rejection of publication-owned overrides, and internal-surface/
  full-placement validation for tenant provisioning verification.
- `review-fixes-3.test.ts` — third re-review fixes REV3-01..05: caller-class
  bucket always enforced alongside parsed credential buckets with rotating
  arbitrary credentials bounded for HTTP/MCP/direct pipeline; all exposed API
  entries startup-gated (raw orchestrators, health, parity, readiness, route
  registry, adapters, composition, pipeline, thenable surface) before
  validation and after failed startup; quarantine retry exact forbidden
  `restore.authority` vs `validation_error` `restore.quarantine` refusal
  mapping with barrier blocked/no catalog mutation; local/OIDC authentication
  and escrow recovery timeout as ambiguous/partial rather than read-only; and
  external restore-status projection stripping durable evidence/provenance.
- `peer-routes.test.ts` — real loopback Node server + `HttpCrossInstanceTransportAdapter`
  end-to-end tests for all six peer operations with token-only default
  `authorization: Bearer` auth; capability binding verification/revocation/
  returned-field mismatch propagation; authority-mode `targetAccess`
  fail-closed; deep-equal no-oracle `not_published` envelope equality across
  unknown/private/client-encrypted/deleted/wrong-tenant; tombstone/availability
  and tenant mismatch; catalog/changes/baseline availability deletion race and
  revision drift discard; cursor/resync refusal propagation; fail-closed
  startup config negatives, no-token refusal and explicit
  `allowUnauthenticatedPeer` opt-in; malformed/oversize/depth/version/
  content-type/query/malformed-percent/dot-path/duplicate-header/early-auth/
  unknown/method errors; peer rate limiting and body-read timeout; direct
  handler closed-body extra keys every op, limit bounds, baseline target-only
  negatives/orphans, authority overprivileged/malformed responses, malformed
  catalog item internal_error and closed item reconstruction; token non-leak
  checks; real publication service integration for public gate/availability/
  feed/baseline; frozen 78 HTTP / 49 MCP enumeration unchanged.
- `node-tls.test.ts` — real loopback `node:https` TLS/mTLS tests with committed
  self-signed test fixtures under `tests/service-api/fixtures/` (backdated
  2020-2040 validity, CA + server cert for localhost/127.0.0.1 SAN + client
  cert + untrusted client + encrypted server key): fixture validity/SAN
  assertions; HTTPS health happy path via `https.request` with CA validation
  and `protocol`/`secure`/`baseUrl`/`url` handle info; https same-origin vs
  http origin refusal; untrusted server cert rejection (missing CA validation);
  mTLS CA-trusted client success with `ca` array vs missing client cert
  handshake failure vs untrusted client cert failure; optional client certs
  with `requestCert:true`/`rejectUnauthorized:false`; DER-buffer CA acceptance;
  TLS `minVersion` floor enforcement; encrypted key passphrase good/bad;
  plaintext HTTP to HTTPS no downgrade with no `tlsClientError` log;
  non-loopback plain HTTP refusal vs TLS non-loopback start/health; closed
  invalid-config matrix (missing/empty key/cert, bad ca/booleans/minVersion/
  passphrase/unknown keys, malformed CA, key/cert mismatch, malformed PEM)
  with canonical field errors and no raw key/cert/passphrase leakage into
  errors or logs.
- `mcp-stdio.test.ts` — injected-stream MCP stdio tests (no child process or
  external network): initialize fixed version, ping, exact 49-tool
  `tools/list`, silent notifications, `tools/call` success (standard
  content/structuredContent, no device-token leak) + adapter validation
  refusal + all 30 carve-outs `-32003`/`mcp_not_available`/no port call +
  unknown tool `-32601`; malformed JSON `-32700`; streamed oversize line
  `-32001` discard-until-newline recovery; EOF while discarding; deep args
  `-32600`; batch/surface/id-type/unknown-method canonicals; partial chunks
  across CRLF newline; split multibyte UTF-8 and invalid UTF-8; multiple
  messages per chunk in order; blank/whitespace-line ignore with no rate
  charge; EOF trailing-line flush and handle/output cleanup; close-time
  partial/in-flight flush bounded by `shutdownGraceMs` with queued mutations
  dropped after deadline; output error/close stops input and drops queued
  dispatch; mid-session input error cleanup; large multi-line chunk under
  slow backpressure (1000 ordered responses); caller-class rate limit on
  normal/malformed/oversize lines and single charge on `tools/call`;
  permanent EPIPE/error guards after EOF/close and during close; slow/gated
  writable backpressure pause/resume and bounded pending queue; stdout-only
  JSON-RPC lines with logs confined to `api.log` sink and real
  process.stdout/console purity; invalid injected options including
  `shutdownGraceMs`.
- `node-server.test.ts` — real loopback Node HTTP/MCP server adapter tests
  aligned to NODE-HTTP-01..10: exact health/readiness/parity/auth envelopes and
  headers/logs; declared oversize no-body immediate 413; chunked oversize first
  chunk 413 without terminator; aborted partial body distinct
  `request.aborted`; content-type text/plain/missing/wrong on HTTP and MCP;
  cross-origin/same-origin/trusted Origin; Host mismatch/allowlist; cookie-only
  auth stripping; origin-form rejection of `//`, absolute-form, control chars;
  invalid/colliding `mcpPath` and custom path; non-loopback insecure bind
  refusal/opt-in; boundary rate limiting on every HTTP/MCP bypass path with
  once-counted valid HTTP/MCP calls; hardcoded frozen 49-tool list and all 30
  security-carveout names with exact `-32003`/`mcp_not_available`/no port
  calls/logs; MCP fixed protocol version, 202 notifications, ping, closed
  `inputSchema`; tools/call standard `content`/`structuredContent` result,
  unknown tool `-32601`, malformed `-32700`, batch/deep `-32600`, oversize
  `-32001`, pre-adapter invalid params `-32602` with correlation echo and
  invalid-correlation fallback; circular/BigInt HTTP and MCP serialization
  failures returning redacted `internal_error` with matching error log ids;
  close-before-start, close-during-start, listen-failure retry, bounded shutdown
  grace with active request; 12-way concurrent requests and clean close.

Deterministic fakes live in `tests/service-api/harness.ts` (scripted in-memory
ports, deterministic clock/ids, memory log sink, validated profile/seam
fixtures). No test uses external network, database, filesystem secrets or real
keys; the node-server tests use only loopback TCP sockets.

## Attack-vector coverage (AV-01–AV-18)

| AV | Covered by |
| --- | --- |
| AV-01 | secret redaction, one-time return separation, thrown error redaction (`surface-routing`, `validation-matrix`, `attack-vectors`, `composition-happy`) |
| AV-02 | cross-tenant wiki mismatch/bind, owner-only reads (`surface-routing`, `validation-matrix`, `attack-vectors`, `orchestration-boundaries`) |
| AV-03 | public availability pre/post revision discard, uniform `not_published`, barrier (`orchestration-boundaries`, `attack-vectors`, `route-flows`) |
| AV-04 | plain tier-local totals, private embeddings stripped, no health/parity counts, D-23 `not_applicable` (`orchestration-boundaries`, `attack-vectors`) |
| AV-05 | capability token bounds/revocation, cross-tenant binding token handling (`validation-matrix`, `orchestration-boundaries`, `attack-vectors`) |
| AV-06 | publication two-step wiring, client-encrypted `encryption_lift_required`, reverse `publication_irreversible` (`orchestration-boundaries`, `attack-vectors`, `route-flows`) |
| AV-07 | deletion request/sweep/finalize retention window, tombstone propagation, tenant deletion gate, restore barrier (`orchestration-boundaries`, `attack-vectors`) |
| AV-08 | discovery explicit `advertiseVectors`, publication/client-encrypted refusals (`orchestration-boundaries`, `attack-vectors`) |
| AV-09 | concrete interlink results, live-link/copy disclosures, bounded revalidation/cleanup (`composition-happy`, `orchestration-boundaries`, `attack-vectors`) |
| AV-10 | raw byte bound, malformed JSON, surface rejection, deep JSON, rate limit, timeout, route/method/operation refusals, startup limits (`surface-routing`, `validation-matrix`, `orchestration-boundaries`, `attack-vectors`) |
| AV-11 | cursor/resync propagation, feed baseline resync (`orchestration-boundaries`, `validation-matrix`, `attack-vectors`) |
| AV-12 | D-27 restore authorization/gate/directive mapping/barrier/reconcile (`orchestration-boundaries`, `attack-vectors`) |
| AV-13 | snapshot refusals propagation, owner `key.repository` preflight, no key material (`composition-happy`, `orchestration-boundaries`, `attack-vectors`) |
| AV-14 | internal deployment checks, licence boundary refusal, unexposed HTTP/MCP (`surface-routing`, `attack-vectors`) |
| AV-15 | Gnosis only through export port, opaque settings, export posture direct (`composition-happy`, `attack-vectors`) |
| AV-16 | device token bounds, session binding, one-time session behavior (`surface-routing`, `validation-matrix`, `attack-vectors`) |
| AV-17 | fail-closed MCP carve-out, internal surface rejection, exact final tools (`surface-routing`, `validation-matrix`, `attack-vectors`) |
| AV-18 | real-time outbox timing (`enqueuedAt === releasedAt`), batched notification delay, D-19/D-30 canonical caps (`orchestration-boundaries`, `attack-vectors`) |

## Node HTTP/MCP profile and hardening delta (NODE-HTTP-01..10)

This is an implementation delta for the coordinator to record; frozen L2/L3
surface enumeration and canonical censuses are unchanged.

- **MCP HTTP JSON-RPC profile:** single-shot `POST <mcpPath>` (default `/mcp`),
  JSON media type only, server advertises only protocol version `2025-06-18`
  (returns that version even if client offers another). Supported methods:
  `initialize`, JSON-RPC notifications (`202 Accepted`, empty body, no tool
  dispatch), `ping`, `tools/list`, `tools/call`. Batch arrays are rejected as
  invalid request (`-32600`). Non-POST returns canonical `method_not_allowed`
  envelope (405). JSON-RPC error codes/status map above; HTTP status matches the
  canonical refusal status; tool errors/refusals return canonical refusal data
  in `error.data` rather than `isError` results (documented profile choice).
  Success `tools/call` returns `{content:[{type:'text',text}], structuredContent,
  isError:false}`. `tools/list` returns closed input schemas from
  `operationMcpInputSchema`.
- **Transport security posture:** cookie auth is deliberately unavailable
  (stripped); Host/Origin/content-type/origin-form target checks protect both
  HTTP and HTTPS listeners. Native TLS/mTLS (`node:https` with validated
  key/cert/CA/requestCert/rejectUnauthorized/minVersion/passphrase) is
  supported and may bind non-loopback directly; plain HTTP non-loopback bind
  still requires explicit `allowInsecureNonLoopback:true` and must not be
  exposed directly. Configure `allowedHosts`/`allowedOrigins` for external
  names (same-origin is `https://<Host>` on TLS listeners).
- **Rate accounting:** the HTTP node boundary and MCP stdio adapter charge the
  canonical caller-class bucket once for every request/line (including
  malformed and oversize stdio lines) before parsing; adapters receive
  module-private proof that the caller-class charge occurred so only
  credential buckets are charged by adapters and pipeline skips duplicate
  checks.
- **Body/timeout/lifecycle behavior:** oversize bodies reject immediately with
  bounded drain/close; `server.headersTimeout`, `server.requestTimeout`,
  `server.timeout` and body-read timeout derive from
  `request_timeout_seconds`; close grace defaults to 2000ms and destroys
  remaining sockets; listen failure resets the controller for retry.

## Adapter and integration gaps (tracked)

- **Inbound peer transport implemented (`transport/peer-transport.ts`,
  `node-http-server.ts`, `create-service-api.ts`) and peer review fixes
  PEER-REV-01..11 applied.** Six additive
  `/v1/peer/published/{targetWikiId}/...` POST routes match
  `src/interlink/transport/http-peer-contract.md` for the stock service-api peer
  and are end-to-end tested with `HttpCrossInstanceTransportAdapter`; baseline
  contract is target-only per the review ruling (interlink adapter update
  expected). Remaining tracked gaps: (a) peer TLS/mTLS/network allowlisting
  remains deployment-side (same external terminators as HTTP); (b) real durable
  dependency adapters remain tracked below (real publication service public
  probes/feed/baseline are integration-tested; real identity durable cross-tenant
  binding store remains a dependency release gate exercised through declared
  `IdentityPort` contract tests).
- **Node HTTP/HTTPS/mTLS and MCP HTTP/stdio servers implemented
  (NODE-HTTP-01..10, TRANSPORT-TLS-01, MCP-STDIO-01).** `node-http-server.ts`
  provides real `node:http`/`node:https` listeners wrapping a started
  `ServiceApi` for HTTP JSON and `POST /mcp` JSON-RPC 2.0; `mcp-stdio-server.ts`
  provides newline-delimited JSON-RPC 2.0 over injected stdio streams (default
  `process.stdin`/`process.stdout`). Remaining tracked gaps: (a) real
  client-certificate identity mapping/authorization (TLS validates client cert
  trust at handshake only; certificate subject is not bound to service
  principals—use existing credential headers/capability/session auth); (b) no
  long-lived SSE/streamable MCP session transport—`/mcp` is single-shot with no
  server session state or `Mcp-Session-Id`, and stdio is one-shot per line; (c)
  HTTP query-string parameters are not folded into the JSON body by this
  wrapper—clients pass path parameters and JSON fields per the frozen envelope
  contract; (d) cookie-based browser sessions are not accepted (ambient
  credentials are stripped; clients use non-ambient headers or an explicit
  future CSRF design); (e) stdio client identity is a fixed caller-class rate
  key (no per-connection credential metadata beyond the JSON-RPC arguments).
- **No real dependency implementations are created here.** Identity, backup
  (rustic_core/restic), catalog (Postgres/pgvector), publication
  (Postgres/Solomon), interlink (durable store/remote HTTP transport),
  gnosis-sync (wire client), and deployment-licence (filesystem/process
  evidence source) are injected ports/surfaces. In-memory fakes exist only
  under `tests/service-api/`. The production composition guard rejects ports
  structurally marked as fixtures/reference/in-memory/fake/mock/test but does
  not independently verify real network/database implementations.
- **Deployment-licence wiring.** `service-api` consumes the declared
  `DeploymentLicenceSurface` and passes publication-derived
  `PublicationDeletionGate` values; the caller must inject a deployment
  licence surface wired with publication's runtime
  `verifyPublicationDeletionGate` seam (DEP-REV2-07 / implementation delta).
- **Catalog restore verifier.** `CatalogPort.applyRestoreQuarantineDirective`
  receives the identity `RestoreAuthorization`; the production catalog
  composition must inject its identity-bound `RestoreAuthorizationVerifier`
  seam (CAT-W2-D5; fixture only in this wave).
- **Identity durable identity-store restart (REV3-06 tracked residual,
  recheck trigger).** One-time `databaseId` disclosure relies on identity's
  durable state (`TenantRecord.databaseId` optional after first disclosure);
  `service-api` intentionally keeps no in-process ledger. Restart-durable
  identity-store behavior remains owned by identity-tenancy and is tracked as
  a residual; recheck when identity's durable store restart integration lands
  (trigger: identity restart test covering optional `databaseId`).

## Cross-component issues to route to coordinator

1. **Additive cross-instance contract delta (APPLIED, coordinator to record):**
   all cross-instance inputs require explicit `localWikiId` (validated before
   authentication/shape, never falling back to remote `targetWikiId`) used to
   resolve/authorize the local caller; `ComposeCrossInstanceChangesInput`
   accepts `targetReference` (required for `targetAccess.mode:'capability'`
   and forwarded unchanged, no `targetWikiId` fallback);
   `ComposeFetchTargetAuthorityInput` requires exact
   `localWikiId/targetWikiId/targetTenantId/targetReference/capabilityToken/bindingScope`
   and performs no local `wiki.read` action.
2. **Additive internal composition delta (APPLIED, coordinator to record):**
   `composeVerifyTenantProvisioning` added to `ServiceOperationId` /
   `ServiceComposition` with no HTTP/MCP route/tool and internal-surface/full
   placement validation; `composeQuarantineWiki` requires `restoreRef` and
   durable backup `RestoreStatus.restoreAuthorization/restoreResult` with no
   caller-supplied retry evidence or fabrication; `composeCoordinateTenantDeletion`
   returns `TenantDeletionCoordinationResult` partial status; timeout ambiguity
   fields are additive `ok:true` evidence. Dependency deltas (already recorded
   by coordinator): backup `RestoreStatus.restoreAuthorization/restoreResult`
   and `signal?: AbortSignal` on mutating backup inputs; identity optional
   one-time-disclosed `TenantRecord.databaseId`. Publication remains sole
   owner of D-17/D-18/D-19/D-30 retention/cadence/event-log configuration and
   service-api rejects those overrides.
   Third-round re-review deltas (REV3): rate limiting always enforces a stable
   caller-class bucket in addition to parsed credential keys (no caller-class
   refund, rotating arbitrary credentials bounded); startup completion gates
   every exposed API entry and failed-startup objects refuse/throw; quarantine
   retry preserves `forbidden`/`restore.authority` for wrong kind/state/expiry/
   id/coverage and `validation_error`/`restore.quarantine` for malformed/gap;
   local/OIDC authentication and escrow release are mutating timeout-ambiguous
   operations (not read-only); `composeGetRestoreStatus` returns a public
   status projection without durable authorization/result/provenance/operator
   authority. REV3-06 identity durable identity-store restart remains tracked
   residual/recheck under identity-tenancy ownership.
3. **Authority resolution for operations with no payload `wikiId`:** routes
   with a wiki path are path-authoritative (conflicting body values are
   rejected); `composeGetTenantRecord` requires explicit transport
   `localWikiId` (rejecting missing/conflicting metadata), and
   `composeGetKeyRecord`/`composeRecoverEscrowKey` use their wiki path. Body
   `targetWikiId` is never accepted as an undeclared alias for local
   authority resolution.
4. **`interface.md` import paths:** the frozen interface imports sibling
   `../<component>/interface` modules that do not exist in the implementation;
   `service-api` imports only the declared public port files
   (`*/ports/*-port.ts`) and `deployment-licence/interface.ts`, matching the
   implementation convention.
5. **PUB-REV4-D1 / PUB-REV4-D2 and restore tenant assignment (PUB-REV4-D4)**
   remain publication/coordinator decisions; `service-api` propagates public
   lookups and gates unchanged and adds caller-client rate limiting at the
   transport boundary.
6. **Inbound peer transport delta (APPLIED, coordinator to record in
   `strata/L1/reviews/implementation-deltas.md` and update L2/L3 +
   `http-peer-contract.md`):** additive peer HTTP transport surface owned by
   service-api under
   `/v1/peer/published/{targetWikiId}/catalog-page|changes|gate|authority|availability|baseline-reset`
   (`POST application/json`, target-only closed bodies, contract version header
   `1`, default peer auth header/scheme `authorization` + `Bearer`, optional
   constant-time auth via `peerAuthToken`/`peerAuthHeader`/`peerAuthScheme` on
   `createServiceApi` and Node server options, fail-closed no-token refusal
   unless explicit `allowUnauthenticatedPeer: true`; exposed as startup-gated
   `ServiceApi.peerTransport` and dispatched before user routes in
   `node-http-server.ts`). Peer routes are not user `RouteRegistry` entries and
   do not change the frozen 78 HTTP route / 49 MCP enumeration. Route reads use
   publication public gate/availability/feed/baseline/tombstone, catalog
   `queryCatalogPublic` with `includeVectors:false` and closed item
   reconstruction, and identity
   `verifyCrossTenantCapabilityBinding`/`resolveCrossTenantTargetAuthority`;
   `changes` verifies capability target binding exactly and rejects
   authority-mode `targetAccess`; catalog/changes/baseline wrap reads with
   pre/post public availability + revision fences; all public-probe
   `not_published` refusals share the identical envelope shape;
   availability maps tombstone/availability and requires `targetTenantId`
   match; baseline-reset is target-only (no `targetAccess`/`targetTenantId`/
   `bindingScope`/`targetReference`); tokens are never logged/URLs. Review fixes
   PEER-REV-01..11 applied; coordinator to update L2/L3,
   `implementation-deltas.md`, and the interlink peer contract target-only
   baseline shape.


## Transport TLS/mTLS and MCP stdio implementation delta (coordinator note)

This is an additive implementation delta for the coordinator to record; the
frozen 78 HTTP route / 49 exposed MCP tool enumeration and canonical censuses
are unchanged.

- **New public exports (`src/service-api/index.ts`):**
  `createMcpStdioServer`, `startMcpStdioServer`, `McpStdioServerOptions`,
  `McpStdioServerHandle`, `ServiceTlsOptions`. Shared
  `handleMcpJsonRpcBytes`/`McpJsonRpcContext`/`McpJsonRpcOutcome`
  (`transport/mcp-json-rpc.ts`) are internal-only (NOT re-exported) so direct
  consumers cannot bypass boundary caller-class rate charging; HTTP and stdio
  both charge the canonical bucket before invoking the shared core.
- **`ServiceHttpServerOptions.tls`** accepts validated
  `{key, cert, ca?, requestCert?, rejectUnauthorized?, minVersion?, passphrase?}`
  (key/cert required; closed key set; partial/invalid config refused as
  `ServiceApiStartupError` `validation_error` field `tls*`). `node:https` is
  used when `tls` is present; TLS non-loopback binds do not require
  `allowInsecureNonLoopback`. `ServiceHttpServerHandle`/controller carry
  `protocol`/`secure`; handle `baseUrl` and `url` are `https://...` on TLS.
  Key/cert/CA/passphrase material is never logged or included in errors;
  `tlsClientError` handshakes are torn down quietly.
- **`createMcpStdioServer(api, options)`** attaches to injected
  `input`/`output` streams immediately (defaults `process.stdin`/`stdout`) and
  returns `{protocol:'mcp-stdio', transport:'stdio', closed, start(), close()}`;
  `start()` is idempotent. JSON-RPC dispatch is shared with HTTP via internal
  `handleMcpJsonRpcBytes` (no duplicated initialize/ping/tools/list/tools/call/
  notification/error/schema/bounds logic). Lines are bounded by
  `json_request_body_bytes_max`; oversize lines charge the caller-class rate
  limit and return one canonical `-32001`/`payload_too_large` (or `-32002`/
  `rate_limited` when over budget) and discard bytes until the next newline.
  Every non-blank line (including malformed/oversize/tools-call) charges
  exactly one caller-class bucket; blank/whitespace-only lines are ignored
  before charging. Output backpressure is honored with drain awaiting, input
  pause/resume, and bounded deferred input using a byte buffer + read offset
  (compacted only when drained); permanent no-throw error listeners stay
  attached to input/output after teardown (EPIPE safe). `shutdownGraceMs`
  (default 2000ms) bounds EOF/close drain/partial-line/in-flight flush
  deterministically; queued/unstarted tasks are dropped once the deadline
  expires or output breaks/closes/input errors, and output error/close stops
  input and finalizes `flush:false` (in-flight handlers may settle later with
  output suppressed). Input is paused/stopped and output ended without
  `process.exit`, console/stdout writes, or uncaught throws.
- **Fixtures:** committed self-signed test certs/keys with backdated
  notBefore/notAfter 2020-2040 (CA, server with
  `DNS:localhost`/`IP:127.0.0.1` SAN, trusted client, untrusted client, and
  encrypted server key) live under `tests/service-api/fixtures/`; tests are
  deterministic and require no external network or child process.
- **Tests added:** `node-tls.test.ts` (10 cases) and `mcp-stdio.test.ts` (18
  cases); `tests/service-api/index.js` updated; 127 tests pass, typecheck
  clean, docs-lint 0 errors.
- **Second fix pass (F09–F12, coordinator to record in implementation-deltas):
  queued/unstarted stdio tasks drop after close/flush deadline and on output
  broken/close/input error; output error/close stops input and finalizes
  `flush:false`; mid-session input error aborts cleanup; deferred input uses a
  byte buffer + read offset (no quadratic remainder copies); DER-buffer CA is
  normalized to PEM for Node TLS; test counts corrected above (10 TLS / 18
  stdio, 127 total). In-flight handlers may settle after close; their output
  is suppressed and no cancellation/AbortSignal is wired through the frozen
  adapter contract yet.
- **Remaining transport gaps:** streamable HTTP/SSE MCP sessions and
  `Mcp-Session-Id`, mTLS client-certificate-to-principal authorization mapping,
  and HTTP query-parameter folding remain tracked release-gate gaps.
