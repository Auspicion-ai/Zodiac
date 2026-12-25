# L3 — `identity-tenancy` unit tests

**Component:** `identity-tenancy` (prefix `IDT`, wave 0)
**Ports under test:** `IdentityPort`, `KeyCustodyPort`
**Companion designs:** `interface.md`, `detailed-plan.md`, `L3/design.md`

Canonical refusal names, limits, fault points, vectors and batteries are taken
from `strata/canonical/*.json`; no refusal name, limit key, vector ID or battery
ID is invented. Case IDs use the exact hyphenated form (`IDT-UT-nn`,
`IDT-IT-nn`); this file defines `IDT-UT-01`–`IDT-UT-87` and references the
registered `IDT-IT-01`–`IDT-IT-46` cases.

## 1. Harness and fixtures

- **Deterministic clock:** fixed default `2026-12-22T00:00:00Z`; advanceable for
  token/session/grant/binding/capability expiry, OIDC authorization-start
  expiry, and the 30-day default/configurable retention window (`D-17`).
- **Deterministic IDs and tokens:** sequential `IdSource` (`acct-`, `dev-`,
  `sess-`, `ten-`, `wiki-`, `grant-`, `binding-`, `key-`, `factor-`, `auth-`,
  `oidc-`, `restore-`, `lift-`) and fixed `TokenSource` bytes for reproducible
  token hashes/lengths.
- **Control-plane store fixture:** in-memory `ControlPlaneStore` with account
  (`kind: local | operator`), device, session, second-factor, OIDC-link,
  OIDC-authorization, tenant, wiki, authority, key, repository-key capability,
  cross-tenant binding and restore-authority records plus scripted failure/
  timeout injection. Operator accounts are seeded deployment-internal fixtures.
- **Tenant DB fixture:** per-tenant database adapter keyed by opaque
  `databaseId`, holding ACL rows and within-wiki capability grant rows. Two-tenant
  fixture: T1/W1 owned by A; T2/W2 owned by B.
- **Provisioning adapter seam:** records `createTenantDatabase` and
  `dropTenantDatabase`; supports failures after DB create, wiki/ACL create and
  key initialization. Region profile fixture is supplied by the
  `deployment-licence`-owned validated deployment profile; no local region list.
- **Canonical fault seam:** `FaultInjector` supports exactly
  `fault.identity.token_verify`, `fault.identity.grant_lookup`,
  `fault.identity.key_unwrap`.
- **OIDC relying-party stub / authorization store:** configured issuer/audience;
  `beginOidcAuthorization` persists hashed single-use expiring state/nonce/
  browser-binding records; fixtures for valid/replayed/expired/cross-session
  callbacks, bad signature, wrong issuer/audience, expired assertion, unlinked
  subject and provider timeout. No Zodiac IdP endpoint exists.
- **Second-factor stub:** deterministic verifier for `totp`, `webauthn`,
  `recovery_code`; valid, invalid and missing proof fixtures.
- **Repository key fixture (`D-28`):** deployment/repository master key
  hierarchy, per-wiki key records (`repositoryKeySource = client_owned` or
  `public_managed`), scoped capability records, and canary raw-key material.
- **Restore-authority fixture (`D-27`):** seeded operator-kind account/session,
  durable quarantine directive fixture, and affected-wiki list.
- **Rate-limit seam:** deterministic configured limiter (baseline
  `rate_limit_requests_per_minute`) injected into every operation.
- **Refusal-log helper:** every invalid invocation asserts exactly one
  structured host log with `level`, `subsystem = identity-tenancy`, `event`,
  `operation`, canonical `refusal`, `requestId`/`correlationId`,
  `subject`/`field`, redacted `detail` bounded by `log_detail_bytes_max`, and no
  secret canary. `internal_error` uses `error`; caller-caused refusals use `warn`.
- **No-mutation/no-throw helper:** snapshots all fixture stores before each
  invalid call, compares after, and fails on thrown errors or unhandled
  rejections. Canaries cover passwords, tokens, OIDC state/nonce/binding/code/
  assertion, proofs, escrow blobs, raw repository key material and DB locators.

## 2. Case table

### 2.1 Cross-boundary guards and shared refusal classes

| ID | Target | Kind | Input / precondition | Expected outcome or canonical refusal | Structured log assertion | AV |
| --- | --- | --- | --- | --- | --- | --- |
| IDT-UT-01 | Every port operation on MCP surface (`D-24`) | Negative / origin | Invoke every `IdentityPort` and `KeyCustodyPort` operation with `ctx.surface = mcp`, including reads/verifications and all new operations (`liftWikiEncryption`, `authorizeSystemRestore`, cross-tenant bindings, repository capabilities, OIDC begin/auth, `verifyCapabilityGrant`, `getTenantRecord`, `getAclRow`, `getKeyRecord`, `resolveAuthority`, `authorizeAction`, `initializeWikiKey`) | Each refuses `mcp_not_available` before lookup/mutation; stores unchanged; no uncaught throw | For each call one `warn` log `refusal = mcp_not_available`, operation set, ids, redacted detail, no secrets | AV-17 |
| IDT-UT-02 | Shape/type guard across all ports | Negative / malformed | For every operation: missing required non-token key, unknown extra key, wrong scalar/array/null type, unknown enum value, deeply nested object where scalar expected (token fields covered by IDT-UT-16 and IDT-UT-61) | Each refuses `validation_error` offending `field`; no mutation | Each call one `warn` log `refusal = validation_error`, operation set, `field`, ids, redacted detail; no request body; no throw | AV-10 |
| IDT-UT-03 | Oversize/context/log bound guard | Negative / oversize | Serialized body over `json_request_body_bytes_max`; field-level oversize (`wikiName`, `label`, `secondFactor` proof, `targetReference`); `requestId`/`correlationId` over `correlation_id_bytes_max`; log detail over `log_detail_bytes_max` | Body over bound `payload_too_large`; field/context oversize `validation_error` offending field; redacted detail bounded/truncated to `log_detail_bytes_max`; no mutation | Each call one `warn` log with matching canonical refusal, operation set, `field`/size subject, ids, redacted detail <= `log_detail_bytes_max`; body/secret not logged | AV-10 |
| IDT-UT-04 | Cross-tenant, missing-ACL, mismatch and origin guard | Negative / origin-state | Across wiki-scoped ops (`getTenantRecord`, `resolveAuthority`, `authorizeAction`, `liftWikiEncryption`, `setWikiAclRow`, `revokeWikiAclRow`, `getAclRow`, `issueCapabilityGrant`, `revokeCapabilityGrant`, `issueCrossTenantCapabilityBinding`, `revokeCrossTenantCapabilityBinding`, `requestTenantDeletion`, `finalizeTenantDeletion`, `getKeyRecord`, `initializeWikiKey`, `issueRepositoryKeyCapability`, `destroyWikiKey`): foreign tenant/wiki, missing/removed ACL row, authority/wiki/tenant mismatch; caller-supplied `internal` surface rejected at external adapter | Each refuses `wiki_not_found`; no cross-tenant DB open/mutation; no existence disclosure; external caller `internal` surface rejected (forbidden/validation) | Each call one `warn` log `refusal = wiki_not_found` (or adapter refusal), operation set, subject/field wikiId/tenantId, ids, redacted detail; no host path/DSN | AV-02, AV-12 |
| IDT-UT-05 | Invalid session/authority guard | Negative / authority-state | Across session/authority-requiring operations: missing/expired session, revoked device session, unknown/expired `authorityRef`, mismatch between authority and operation | Each refuses `unauthenticated`; no authority or mutation | Each call one `warn` log `refusal = unauthenticated`, operation set, ids, redacted detail; no session ref/token | AV-16, AV-02 |
| IDT-UT-06 | Insufficient-role guard | Negative / authority | Across role-gated ops (`getTenantRecord`, `getAclRow`, `setWikiAclRow`, `revokeWikiAclRow`, `issueCapabilityGrant`, `revokeCapabilityGrant`, `issueCrossTenantCapabilityBinding`, `revokeCrossTenantCapabilityBinding`, `liftWikiEncryption`, `requestTenantDeletion`, `finalizeTenantDeletion`, `initializeWikiKey`, `issueRepositoryKeyCapability`, `releaseEscrowKey`, `destroyWikiKey`): viewer/editor/capability holder attempts owner-only action; owner-only reads; direct unauthorized `initializeWikiKey`; `authorizeSystemRestore` by local-owner/non-operator account | Each refuses `forbidden`; no mutation/release; no restore authority; `authorizeSystemRestore` uses `subject = restore.authority` | Each call one `warn` log `refusal = forbidden`, operation set, subject/field (restore.authority for restore), ids, redacted detail; no proof/token | AV-02, AV-05 |
| IDT-UT-07 | Unexpected failure and timeout guard | Negative / timeout | Control-plane store, tenant DB, key store and provisioning adapter timeouts/unexpected exceptions under `request_timeout_seconds` in representative ops | Each refuses `internal_error`; no partial mutation; no uncaught throw/unhandled rejection | Each call one `error` log `refusal = internal_error`, operation set, ids, redacted detail <= `log_detail_bytes_max`; no stack trace | AV-01 |
| IDT-UT-08 | Redaction canary sweep | Negative / redaction | Drive success/refusal paths across auth, OIDC auth-start, second factor, provisioning, ACL, within-wiki/cross-tenant capability, encryption lift, restore authority, key/escrow/repository capability and deletion with unique canaries | Canonical refusal only; no canary in logs, errors, refusal values, persisted plaintext or API envelopes; OIDC state/nonce/binding stored hashed; raw repository key never logged | Required schema fields, detail <= `log_detail_bytes_max`; zero canary occurrences | AV-01 |
| IDT-UT-09 | No-mutation/no-throw harness | Control | Snapshot all stores before every invalid case in this table | Snapshots identical after every refusal; no unhandled rejection/thrown error | Exactly one refusal log per refusal; no mutation audit log on refusal | — |
| IDT-UT-10 | Rate limits across all operations | Negative / rate | Exceed configured limiter (baseline `rate_limit_requests_per_minute`) on all 33 operations, including reads/verifications/revocations and all new lift/restore/binding/repository operations | Each refuses `rate_limited`; no account/device/session/factor/tenant/key/ACL/grant/binding/restore/lift mutation | Each call one `warn` log `refusal = rate_limited`, operation set, ids, redacted detail | AV-16, AV-05, AV-10 |

### 2.2 Accounts, sessions, devices, OIDC and second factors

| ID | Target | Kind | Input / precondition | Expected outcome or canonical refusal | Structured log assertion | AV |
| --- | --- | --- | --- | --- | --- | --- |
| IDT-UT-11 | `createLocalAccount` | Happy path | Valid `login`, `password`, `displayName` | Success active `AccountRecord` with `kind = local`; password stored as salted memory-hard verifier only | Success audit log operation, ids, subject accountId; no password | AV-01 |
| IDT-UT-12 | `createLocalAccount` | Negative / state | Login already exists | Refuses `validation_error`, `field = login`; existing account unchanged | `warn` log `refusal = validation_error`, `field = login`, operation set, ids, redacted detail | AV-10 |
| IDT-UT-13 | `authenticateLocalAccount` | Happy path | Valid login/password for active local or seeded operator account | Success `AuthenticatedSession` with opaque server-side `sessionRef` (not JWT), `principal.accountKind` preserved (operator/local) | Success audit log operation, ids, subject accountId; no password/session ref | AV-01 |
| IDT-UT-14 | `authenticateLocalAccount` | Negative / authority-state | Wrong password; disabled account; empty password; credential canary | Refuses `unauthenticated`; no session; canary absent from log/error | `warn` log `refusal = unauthenticated`, operation set, ids, redacted detail; no password | AV-16 |
| IDT-UT-15 | `authenticateDeviceToken` | Happy path | Active unexpired enrolled device token | Success session `authMethod = device_token`, `deviceId` set; `lastUsedAt` updated | Success audit log operation, ids, subject deviceId; no token/hash | AV-16 |
| IDT-UT-16 | `authenticateDeviceToken` | Negative / token-state | Missing/empty/wrong-type/malformed token, token over `device_token_bytes_max`, unknown/tampered/revoked/expired token | Each refuses `unauthenticated`; no session; `lastUsedAt` unchanged on failure | Each call one `warn` log `refusal = unauthenticated`, operation set, ids, redacted detail; token not logged | AV-16, AV-10 |
| IDT-UT-17 | `authenticateDeviceToken` | Negative / fault | Inject `fault.identity.token_verify` | Refuses `internal_error`; no session/mutation; succeeds after fault cleared | One `error` log `refusal = internal_error`, operation set, ids, redacted detail; no token | AV-16 |
| IDT-UT-18 | `beginOidcAuthorization` | Happy path | Valid `providerId`; `purpose = login` (no sessionRef) and `purpose = link` with valid session; opaque `browserBinding` | Success `OidcAuthorizationStart` with `authorizationId`, `state`, `nonce`, `expiresAt`; persisted hashed single-use expiring record bound to browser binding and link session/account | Success audit log operation, ids, subject authorizationId; no state/nonce/binding/provider tokens | AV-16, AV-01 |
| IDT-UT-19 | `beginOidcAuthorization` | Negative / shape-authority | Missing/wrong-type `providerId`/`purpose`/`browserBinding`; `link` without `sessionRef`; `link` with invalid/expired session; `login` with invalid extra session | Shape/missing sessionRef `validation_error` offending field; invalid link session `unauthenticated`; no authorization record | Each call one `warn` log matching canonical refusal, operation set, `field`/subject, ids, redacted detail | AV-16, AV-10 |
| IDT-UT-20 | `authenticateOidcCallback` | Happy path | Persisted `beginOidcAuthorization(purpose=login)` state/nonce; matching callback code/state/browserBinding | Success session `authMethod = oidc`; record consumed once; no provider tokens stored | Success audit logs operation, ids, subject accountId; no state/nonce/binding/code/assertion | AV-01 |
| IDT-UT-21 | `authenticateOidcCallback` | Negative / callback-state | Malformed/expired/unknown state, nonce mismatch, bad signature, wrong issuer/audience, expired assertion, unlinked valid subject, missing/mismatched browserBinding, replayed consumed state, expired authorization start, concurrent duplicate callback | Each refuses `unauthenticated`; no session/account/link mutation; state consumption atomic single-use; no replay | Each call one `warn` log `refusal = unauthenticated`, operation set, ids, redacted detail; state/nonce/binding/code/assertion absent | AV-16 |
| IDT-UT-22 | `authenticateOidcCallback` | Negative / timeout | Provider stub timeout/error after valid authorization start | Refuses `unauthenticated`; no session; no uncaught throw | One `warn` log `refusal = unauthenticated`, operation set, ids, redacted detail | AV-16 |
| IDT-UT-23 | `linkOidcSubject` | Happy path | Valid session; `beginOidcAuthorization(purpose=link, sessionRef)` persisted; matching link callback for unlinked subject | Success `OidcLinkRecord`; unique `(providerId, subject)`; state consumed once | Success audit log operation, ids, subject accountId; no state/nonce/code/assertion/subject | AV-01 |
| IDT-UT-24 | `linkOidcSubject` | Negative / state | Provider subject already linked to another account | Refuses `forbidden`; no link overwrite or account takeover | `warn` log `refusal = forbidden`, operation set, ids, redacted detail | AV-16 |
| IDT-UT-25 | `linkOidcSubject` | Negative / callback | Invalid session; bad callback state/assertion; wrong browserBinding; link start account/session mismatch; replayed state | Each refuses `unauthenticated`; no link | Each call one `warn` log `refusal = unauthenticated`, operation set, ids, redacted detail | AV-16 |
| IDT-UT-26 | `linkOidcSubject` | Edge / idempotency | Same account relinks same subject after fresh link authorization start | Idempotent success returning existing link; fresh state consumed once; no duplicate row | Success audit log; no secrets | — |
| IDT-UT-27 | `enrollDevice` | Happy path | Valid session; label | Success `DeviceEnrollment`: active device, opaque token once <= `device_token_bytes_max`, only `tokenHash` persisted | Success audit log operation, ids, subject deviceId; no token/hash | AV-16 |
| IDT-UT-28 | `enrollDevice` | Negative / authority | Missing/expired/revoked session | Refuses `unauthenticated`; no device/token | `warn` log `refusal = unauthenticated`, operation set, ids, redacted detail | AV-16 |
| IDT-UT-29 | `revokeDevice` | Happy path / boundary | Valid session owns active device; authenticate token; revoke again; concurrent auth after revoke | Revoke success `state = revoked`, `revokedAt`; follow-up/concurrent auth `unauthenticated`; double revoke idempotent preserving timestamp | Success audit logs; auth refusals `warn` log `refusal = unauthenticated`, operation set, ids, redacted detail | AV-16 |
| IDT-UT-30 | `revokeDevice` | Negative / authority | Other account's device; unknown `deviceId` | Other account `forbidden`; unknown device `validation_error` field deviceId; no mutation | Each call one `warn` log matching canonical refusal, operation set, subject/field, ids, redacted detail | AV-16, AV-10 |
| IDT-UT-31 | `enrollSecondFactor` | Happy path | Valid session; valid `totp`/`webauthn`/`recovery_code` proof | Success active `SecondFactorRecord`; only verifier stored; proof discarded | Success audit log operation, ids, subject secondFactorId; no proof/verifier | AV-01 |
| IDT-UT-32 | `enrollSecondFactor` | Negative / malformed | Unknown method; missing proof | Refuses `validation_error` offending field; no factor | `warn` log `refusal = validation_error`, `field` set, operation set, ids, redacted detail | AV-10 |
| IDT-UT-33 | `revokeSecondFactor` | Happy path / state | Valid session owns active factor; revoke; then `releaseEscrowKey` on escrow wiki | Factor `revoked`; after last factor revoked `releaseEscrowKey` refuses `escrow_factor_required`; no release | Success audit log; `warn` log `refusal = escrow_factor_required` for release | AV-01 |
| IDT-UT-34 | `revokeSecondFactor` | Negative / authority | Other account's factor; unknown factor id | Other account `forbidden`; unknown id `validation_error`; no mutation | Each call one `warn` log matching canonical refusal, operation set, subject/field, ids, redacted detail | AV-16, AV-10 |

### 2.3 Provisioning, region and tenant records

| ID | Target | Kind | Input / precondition | Expected outcome or canonical refusal | Structured log assertion | AV |
| --- | --- | --- | --- | --- | --- | --- |
| IDT-UT-35 | `provisionTenantWiki` | Happy path | Valid session; omit `encryptionLevel`; supply `escrowWrappedKey` | Success one tenant DB/wiki, owner ACL, key `client_escrow_wrapped`, `escrowPresent = true`, `repositoryKeySource = client_owned`, state active; default is backup-only until lift (`D-25`) | Success audit logs provision/key init; no password/key/blob | AV-01 |
| IDT-UT-36 | `provisionTenantWiki` | Happy path / hazard | Valid session; `client_no_escrow`, `acknowledgeNoEscrowHazard = true`, no blob | Success level `client_no_escrow`, `escrowPresent = false`, `repositoryKeySource = client_owned`; hazard ack recorded; `EX-01`; backup-only until lift | Success audit log includes level/acknowledgement; no key material | AV-01 |
| IDT-UT-37 | `provisionTenantWiki` | Negative / hazard | `client_no_escrow` missing/false `acknowledgeNoEscrowHazard` | Refuses `validation_error` field acknowledgeNoEscrowHazard; no mutation; `EX-01` | `warn` log `refusal = validation_error`, `field = acknowledgeNoEscrowHazard`, operation set, ids, redacted detail | AV-01 |
| IDT-UT-38 | `provisionTenantWiki` | Happy path / level | Valid session; `encryptionLevel = public`, no blob | Success level `public`, `escrowPresent = false`, `repositoryKeySource = public_managed`; explicit public handling | Success audit log with level `public`; no key material | — |
| IDT-UT-39 | `provisionTenantWiki` | Negative / enum-region | Unknown encryption level; missing `wikiName`; extra key; wrong type; region rejected by deployment-licence validated profile | Refuses `validation_error` offending `field`; no mutation | `warn` log `refusal = validation_error`, `field` set, operation set, ids, redacted detail | AV-10 |
| IDT-UT-40 | `provisionTenantWiki` | Accepted placement / `D-21` | Provision with no region and region R from deployment-licence validated profile; two tenants T1/T2 | One database per tenant on shared cluster (accepted `D-21`; no per-tenant instance unless trigger fires); absent region resolves to profile default; R persisted/echoed; no local region config duplicated; `databaseId` opaque | Success audit logs tenantId/region only; no database host path/DSN | AV-01 |
| IDT-UT-41 | `provisionTenantWiki` | Negative / authority | Missing/expired/revoked session | Refuses `unauthenticated`; no mutation | `warn` log `refusal = unauthenticated`, operation set, ids, redacted detail | AV-02 |
| IDT-UT-42 | `provisionTenantWiki` | Negative / failure | Provisioning adapter fails at DB create, ACL create or key init after valid escrow input | Refuses `internal_error`; compensation drops DB and removes tenant/wiki/ACL/key; no orphan | One `error` log `refusal = internal_error`, operation set, ids, redacted detail | AV-02 |
| IDT-UT-43 | `getTenantRecord` | Happy path | Owner authority matching tenant (owner-only read) | Success metadata with opaque `databaseId`, state, region; no secrets | Success audit log operation, ids, subject tenantId; no host path | AV-01 |
| IDT-UT-44 | `provisionTenantWiki` | Negative / escrow material | Default/`client_escrow_wrapped` without `escrowWrappedKey`; `client_no_escrow`/`public` with blob; body over `json_request_body_bytes_max` | Missing/wrong-level blob `validation_error` field escrowWrappedKey; over-bound body `payload_too_large`; no tenant/DB/wiki/ACL/key; never active escrow claim without blob | Each call one `warn` log matching canonical refusal, operation set, `field`/size subject, ids, redacted detail; no blob | AV-01, AV-10 |

### 2.4 Authority, ACL and authorization

| ID | Target | Kind | Input / precondition | Expected outcome or canonical refusal | Structured log assertion | AV |
| --- | --- | --- | --- | --- | --- | --- |
| IDT-UT-45 | `resolveAuthority` | Happy path | Valid session; existing ACL row owner/editor/viewer | Success `ResolvedAuthority` with server-side `authorityRef`, tenantId, wikiId, role, encryptionLevel, authMethod | Success audit log operation, ids, subject wikiId; no session ref | AV-02 |
| IDT-UT-46 | `resolveAuthority` | Negative / missing ACL | Missing ACL row, removed after session issuance, or other-tenant | Refuses `wiki_not_found`; no authority; reads private (`D-08`); under `D-27` still private even during restore/quarantine | `warn` log `refusal = wiki_not_found`, operation set, ids, subject wikiId, redacted detail | AV-12, AV-02 |
| IDT-UT-47 | `authorizeAction` | Happy path / role matrix | Viewer/editor/owner authorities; actions incl. new `wiki.index`, `wiki.reference`, `wiki.cite`, `wiki.vector_egress`, `wiki.lift_encryption`, `key.repository` | Viewer read allowed; editor read/write allowed; owner all actions allowed; decision names action/tenant/wiki | Success audit log for decisions where applicable; no secret fields | — |
| IDT-UT-48 | `authorizeAction` | Negative / `D-25` client-encrypted | Owner authority on `client_no_escrow`/`client_escrow_wrapped` wiki requests `wiki.publish`, `wiki.index`, `wiki.reference`, `wiki.cite`, `wiki.vector_egress`; backup read/write | Public/index/reference/cite/vector actions refuse `encryption_lift_required`; `wiki.read`/`wiki.write` backup path allowed; after lift public actions allowed; no mutation | Each refusal `warn` log `refusal = encryption_lift_required`, operation set, ids, subject wikiId/action, redacted detail | AV-03, AV-04, AV-06 |
| IDT-UT-49 | `authorizeAction` | Negative / capability-state | Authority derived from revoked within-wiki capability grant | Refuses `capability_revoked`; no authorization | `warn` log `refusal = capability_revoked`, operation set, ids, subject grantId, redacted detail | AV-05 |
| IDT-UT-50 | `setWikiAclRow` | Happy path | Owner authority; valid account; role editor | Success `AclRow` persisted/updated with timestamps/grantedBy | Success audit log operation, ids, subject wikiId/accountId | AV-02 |
| IDT-UT-51 | `setWikiAclRow` | Negative / state | Demote last owner to editor | Refuses `forbidden`; owner row unchanged; no mutation | `warn` log `refusal = forbidden`, operation set, ids, subject wikiId, redacted detail | AV-02 |
| IDT-UT-52 | `revokeWikiAclRow` | Happy path / idempotency | Owner removes existing non-last-owner row; then absent row | Success `removed = true`; second call `removed = false`; row absent; no refusal | Success audit logs; no refusal log | AV-02 |
| IDT-UT-53 | `revokeWikiAclRow` | Negative / state | Remove last owner row | Refuses `forbidden`; owner row remains | `warn` log `refusal = forbidden`, operation set, ids, subject wikiId, redacted detail | AV-02 |
| IDT-UT-54 | `getAclRow` | Happy path | Owner authority (`wiki.manage_acl`, owner-only read) requests existing row | Success `AclLookup` with row and `defaultVisibility = private` | Success audit log operation, ids, subject wikiId/accountId | — |
| IDT-UT-55 | `getAclRow` | Negative / missing row | ACL row absent after restore simulation (operator restore authority `D-27`) | Success `row = null`, `defaultVisibility = private`; no row synthesized; reads private (`D-08`) | Success audit log without refusal; no ACL synthesis | AV-12 |

### 2.5 Within-wiki capability grants

| ID | Target | Kind | Input / precondition | Expected outcome or canonical refusal | Structured log assertion | AV |
| --- | --- | --- | --- | --- | --- | --- |
| IDT-UT-56 | `issueCapabilityGrant` | Happy path | Owner authority; scope `read`; future/no expiry | Success active `CapabilityGrantRecord` and opaque token once <= `capability_token_bytes_max`; only hash stored | Success audit log operation, ids, subject grantId; no token/hash | AV-05 |
| IDT-UT-57 | `issueCapabilityGrant` | Negative / shape-edge | Unknown scope; past/malformed `expiresAt` | Refuses `validation_error` offending field; no grant/token | `warn` log `refusal = validation_error`, `field` set, operation set, ids, redacted detail | AV-05, AV-10 |
| IDT-UT-58 | `verifyCapabilityGrant` | Happy path | Active unexpired `read` and `write` grant tokens on own wiki | Success `CapabilityGrantResolved`; `read` viewer-equivalent, `write` editor-equivalent; never owner-only actions | Success audit log operation, ids, subject grantId/wikiId; no token/hash | AV-05 |
| IDT-UT-59 | `verifyCapabilityGrant` | Negative / token | Missing/empty/malformed/oversize token, unknown/tampered token, token for different wiki, non-token shape errors | Token variants `capability_invalid`; non-token shape `validation_error` offending field; no authority; rows unchanged | Each call one `warn` log matching canonical refusal, operation set, `field`/subject, ids, redacted detail; token not logged | AV-05, AV-10 |
| IDT-UT-60 | `verifyCapabilityGrant` | Negative / state | Revoked grant row; expired grant row after clock advance | Refuses `capability_revoked`; no authority; row unchanged | `warn` log `refusal = capability_revoked`, operation set, ids, subject grantId, redacted detail | AV-05 |
| IDT-UT-61 | `verifyCapabilityGrant` | Negative / fault | Inject `fault.identity.grant_lookup` | Refuses `internal_error`; no authority/mutation; succeeds after fault cleared | One `error` log `refusal = internal_error`, operation set, ids, redacted detail; no token/hash | AV-05 |
| IDT-UT-62 | `revokeCapabilityGrant` | Happy path / race | Owner revokes active grant; immediately verify; revoke again | Row `revoked` with `revokedAt`/`revokedByAccountId`; post-commit verify refuses `capability_revoked`; double revoke idempotent preserving timestamp | Success audit logs; post-commit verify `warn` log `refusal = capability_revoked` | AV-05 |
| IDT-UT-63 | `revokeCapabilityGrant` | Negative / reference | Unknown `grantId` | Refuses `validation_error` field grantId; no mutation | `warn` log `refusal = validation_error`, `field = grantId`, operation set, ids, redacted detail | AV-10 |

### 2.6 Cross-tenant interlink capability bindings (`D-26`)

| ID | Target | Kind | Input / precondition | Expected outcome or canonical refusal | Structured log assertion | AV |
| --- | --- | --- | --- | --- | --- | --- |
| IDT-UT-64 | `issueCrossTenantCapabilityBinding` + `verifyCrossTenantCapabilityBinding` + `revokeCrossTenantCapabilityBinding` | Happy path / lifecycle | Owner A on public-level source W1; exact target tenant/wiki/reference/scope; token opaque <= max; verify with exact target/scope; revoke; revert verify; revoke again | Issue returns active binding row with exact target and opaque token once; verify succeeds; revoke retains `revoked` row with timestamps; post-revoke verify refuses `capability_revoked`; double revoke idempotent; no stateless JWT; publication gate remains publication-owned | Success audit logs for issue/revoke; post-revoke `warn` log `refusal = capability_revoked`; no token/hash in logs | AV-05, AV-02 |
| IDT-UT-65 | `issueCrossTenantCapabilityBinding` / `revokeCrossTenantCapabilityBinding` | Negative / source-shape | Source client-encrypted (either client level); unknown scope; past/malformed `expiresAt`; wildcard/empty `targetReference`; unknown `bindingId` | Client-encrypted source `encryption_lift_required`; shape/past/empty/wildcard/unknown binding `validation_error` offending field; no binding/token created or mutated | Each call one `warn` log matching canonical refusal, operation set, `field`/subject, ids, redacted detail | AV-05, AV-10 |
| IDT-UT-66 | `verifyCrossTenantCapabilityBinding` | Negative / token-state | Missing/malformed/oversize/unknown/tampered token; wrong target tenant/wiki/reference/scope; revoked/expired binding; fault `fault.identity.grant_lookup` | Token/target/scope mismatch `capability_invalid`; revoked/expired `capability_revoked`; fault `internal_error` fail closed; no authority/binding mutation | Each call one `warn`/`error` log with matching canonical refusal, operation set, subject/field, ids, redacted detail; token absent | AV-05, AV-10 |

### 2.7 System/operator restore authority (`D-27`)

| ID | Target | Kind | Input / precondition | Expected outcome or canonical refusal | Structured log assertion | AV |
| --- | --- | --- | --- | --- | --- | --- |
| IDT-UT-67 | `authorizeSystemRestore` | Happy path | Seeded operator-kind account/session; non-empty unique `affectedWikiIds` covering every affected wiki (including cross-tenant W1/W2); `restoreId`; repeat same active set | Success `RestoreAuthorization` with `authorityKind = system_operator`, exact `affectedWikiIds`, `restoreId`, timestamps; persisted `RestoreAuthorityRecord`; repeat active same `restoreId`/set idempotent success; cross-tenant allowed only through operator authority | Success audit log operation, ids, subject restoreAuthorityId/restoreId; no secrets | AV-12, AV-02 |
| IDT-UT-68 | `authorizeSystemRestore` | Negative / authority-shape | Local owner session (non-operator); non-operator account; uncovered/unknown affected wiki not covered by valid restore authority; expired/revoked restore authority/context for same `restoreId`; invalid session; empty/duplicate/malformed `affectedWikiIds` | Local owner/non-operator/uncovered/expired restore requests refuse `forbidden` with `subject = restore.authority` and no restore authority record/mutation; invalid session `unauthenticated`; empty/duplicate/malformed `validation_error` offending field `affectedWikiIds` | Each call one `warn` log matching canonical refusal, operation set, `subject = restore.authority` (or `field = affectedWikiIds` for validation), ids, redacted detail | AV-02, AV-10 |

### 2.8 Tenant deletion lifecycle (`D-17`, `D-29`)

| ID | Target | Kind | Input / precondition | Expected outcome or canonical refusal | Structured log assertion | AV |
| --- | --- | --- | --- | --- | --- | --- |
| IDT-UT-69 | `requestTenantDeletion` | Happy path / idempotency | Owner authority on active tenant T; repeat request | Success local state `deletion_requested`, `deletionRequestedAt` set, key `pending_destroy`; tenant DB not dropped; idempotent repeat preserves timestamp; no cross-tenant tombstone or sweep-completion claim (publication owns tombstone/revalidation under `D-29`) | Success audit logs operation, ids, subject tenantId; no DB locator; no cross-tenant claim | AV-02, AV-07 |
| IDT-UT-70 | `finalizeTenantDeletion` | Happy path (`D-17`) | Owner authority; state `deletion_requested`; configured window elapsed (default `retention_window_days = 30`, configurable) | Success tenant DB dropped once, tenant/wiki `deleted`, key `destroyed`; later key access `key_unavailable`; local deletion only, no global tombstone claim | Success audit log operation, ids, subject tenantId; no database locator | AV-02, AV-07 |
| IDT-UT-71 | `finalizeTenantDeletion` | Negative / window-state | Before the 30-day default/configurable retention window elapses; or no prior deletion request; or non-owner | Refuses `forbidden` with `subject = 'deletion.retention_window'` (window case); no prior request/non-owner `forbidden`; no DB drop/state change; no mutation | `warn` log `refusal = forbidden`, operation set, subject `deletion.retention_window` (or tenantId for other cases), ids, redacted detail | AV-02, AV-07 |
| IDT-UT-72 | `destroyWikiKey` | Happy path / state | Owner/finalizer; `pending_destroy`; window elapsed; then idempotent repeat | Success `destroyed`, escrow/repository key material removed, capabilities invalidated; later release/redeem `key_unavailable`; idempotent on destroyed; pre-window/active tenant refuses `forbidden` with `subject = 'deletion.retention_window'` for window case and no mutation | Success audit log operation, ids, subject keyId/wikiId; pre-window refusal `warn` log `refusal = forbidden`, `subject = deletion.retention_window`; no key material | AV-01, AV-02, AV-07 |

### 2.9 Key custody, escrow, repository hierarchy and encryption lift

| ID | Target | Kind | Input / precondition | Expected outcome or canonical refusal | Structured log assertion | AV |
| --- | --- | --- | --- | --- | --- | --- |
| IDT-UT-73 | `initializeWikiKey` | Happy path | Owner/provisioning `ResolvedAuthority` bound to tenantId/wikiId; `client_escrow_wrapped`; wrapped blob | Success active `KeyRecord`, `escrowPresent = true`, `repositoryKeySource = client_owned`, `repositoryKeyId`, `repositoryKeyGeneration = 1`; blob stored opaque not logged | Success audit log operation, ids, subject keyId/wikiId; no blob | AV-01 |
| IDT-UT-74 | `initializeWikiKey` | Happy path / levels | Owner/provisioning authority; no-escrow with ack true/no blob; public with no blob | Active records `escrowPresent = false`; `client_no_escrow` source `client_owned`; `public` source `public_managed` explicit; no key material | Success audit logs with level/source; no key material | — |
| IDT-UT-75 | `initializeWikiKey` | Negative / level-hazard-oversize | Valid authority; `client_escrow_wrapped` without blob; no-escrow/public with blob; `client_no_escrow` missing ack; unknown level; missing ids; extra key; wrong type; blob over route/body bounds | `validation_error` offending field (`escrowWrappedKey` / `acknowledgeNoEscrowHazard` / `level`); body over `json_request_body_bytes_max` `payload_too_large`; no record; `EX-01` for missing ack | Each call one `warn` log matching canonical refusal, `field`/subject, operation set, ids, redacted detail; blob not logged | AV-10, AV-01 |
| IDT-UT-76 | `initializeWikiKey` | Negative / authority-origin | No authority shape; invalid/expired authority; non-owner; cross-tenant/mismatch; direct internal/HTTP call without provisioning authority; MCP surface | Missing `validation_error`; invalid/expired `unauthenticated`; non-owner/direct unauthorized `forbidden`; cross-tenant/mismatch `wiki_not_found`; MCP `mcp_not_available`; no record/mutation | Each call one `warn` log matching canonical refusal, operation set, `field`/subject, ids, redacted detail | AV-02, AV-01, AV-17 |
| IDT-UT-77 | `initializeWikiKey` | Edge / state | Valid authority; repeat same level existing wiki; then different level | Same level idempotent success returns existing record; different level `validation_error`; no change | Success log for idempotent; `warn` log `refusal = validation_error` for mismatch | — |
| IDT-UT-78 | `getKeyRecord` | Happy path | Any visible wiki role with metadata-only authority | Success metadata level, state, `escrowPresent`, repository key id/source/generation; never key/escrow blob | Success audit log operation, ids, subject wikiId/keyId; no key material | AV-01 |
| IDT-UT-79 | `releaseEscrowKey` | Happy path | Owner authority; escrow-wrapped active key; active owner second factor; valid proof | Success `EscrowRelease` with level `client_escrow_wrapped` and wrapped blob only; no plaintext; no mutation | Success audit log operation, ids, subject keyId/wikiId; no wrapped blob/proof | AV-01 |
| IDT-UT-80 | `releaseEscrowKey` | Negative / no-escrow / fault-state | `client_no_escrow` or `public`; key `pending_destroy`/`destroyed`; inject `fault.identity.key_unwrap` | Refuses `key_unavailable`; no release/mutation; `EX-01` for no-escrow | Each call one `warn` log `refusal = key_unavailable`, operation set, ids, subject keyId/wikiId, redacted detail | AV-01 |
| IDT-UT-81 | `releaseEscrowKey` | Negative / factor | Missing second factor; invalid proof; no active second factor enrolled | Refuses `escrow_factor_required`; no release/mutation | `warn` log `refusal = escrow_factor_required`, operation set, ids, subject keyId, redacted detail; no proof | AV-01 |
| IDT-UT-82 | `issueRepositoryKeyCapability` | Happy path (`D-28`) | Owner `key.repository` `ResolvedAuthority`; escrow-wrapped active key + valid `secondFactor` field; no-escrow active key; public active key; backup/service-api write/verify/prune callers carry owner authority and forward `secondFactor` | Success opaque `ScopedRepositoryKeyCapability` handles with no raw key in envelope; escrow level source `client_owned`, public source explicit `public_managed`; capability bound to wiki/key/operation/expiry; no bypass path around owner authority or `secondFactor` | Success audit logs operation, ids, subject capabilityId; no raw key/proof | AV-01 |
| IDT-UT-83 | `issueRepositoryKeyCapability` | Negative / factor-state | Owner `key.repository` authority; escrow-wrapped with missing/invalid `secondFactor`; inactive/destroyed key; unknown operation; malformed input; non-owner; cross-tenant/mismatch | Missing/invalid `secondFactor` `escrow_factor_required`; inactive/destroyed key `key_unavailable`; malformed/unknown operation `validation_error`; non-owner `forbidden`; cross-tenant/mismatch `wiki_not_found`; no capability created; no bypass of owner/second-factor gate | Each call one `warn` log matching canonical refusal, operation set, `field`/subject, ids, redacted detail | AV-01, AV-02 |
| IDT-UT-84 | `redeemRepositoryKeyCapability` | Happy path (`D-28`) | Internal backup surface (`ctx.surface = internal`); valid active capability; exact wiki/operation; active key | Success `RepositoryKeyMaterial` for exact wiki/operation in-process only; no logging or API envelope of raw key; redemption recorded | Success audit log operation, ids, subject capabilityId/wikiId; no key material/canary | AV-01 |
| IDT-UT-85 | `redeemRepositoryKeyCapability` | Negative / surface-token-state | HTTP surface (`forbidden`); malformed/unknown/wrong wiki/operation capability (`capability_invalid`); revoked/expired capability (`capability_revoked`); destroyed/lifted key or `fault.identity.key_unwrap` (`key_unavailable`) | Refuses canonical refusal per variant; no raw material returned or logged; no mutation on refusal | Each call one `warn` log matching canonical refusal, operation set, `field`/subject, ids, redacted detail; no key material | AV-01, AV-10 |
| IDT-UT-86 | `liftWikiEncryption` | Happy path (`D-25`) | Owner authority (`wiki.lift_encryption`); `client_no_escrow` or `client_escrow_wrapped` wiki; `confirmIrreversibleLift = true`, `acknowledgeLiftHazard = true` | Success `WikiEncryptionLift`: previous level, level `public`, fresh `repositoryKeyId`/generation, `repositoryKeySource = public_managed`, `escrowPresent = false`, escrow cleared/invalidated, old client-level capabilities invalidated, `irreversible: true`; subsequent public/index/reference/cite/vector authorization allowed under public rules | Success audit log includes previous/new level/irreversibility and no key/escrow material | AV-01, AV-03 |
| IDT-UT-87 | `liftWikiEncryption` | Negative / confirm-state | Missing/false `confirmIrreversibleLift` or `acknowledgeLiftHazard`; wiki already `public`; non-owner; cross-tenant/mismatch; malformed input | Missing/false confirmations `validation_error` offending field; already public `validation_error`; non-owner `forbidden`; cross-tenant `wiki_not_found`; no mutation | Each call one `warn` log matching canonical refusal, operation set, `field`/subject, ids, redacted detail | AV-10, AV-02 |

## 3. Cross-cutting malformed-input matrix coverage

| Required invalid input category | Cases |
| --- | --- |
| Wrong shape/type | IDT-UT-02, 12, 19, 25, 30, 32, 34, 39, 44, 57, 59, 63, 65, 66, 68, 75, 76, 83, 85, 87 |
| Missing/extra key | IDT-UT-02, 19, 30, 32, 34, 39, 44, 57, 59, 65, 68, 75, 76, 83, 87 |
| Edge values (duplicate, expiry, replay, idempotency, last owner, absent row, pre-window, already public) | IDT-UT-12, 14, 16, 19, 21, 26, 29, 33, 37, 42, 44, 46, 51, 52, 53, 55, 57, 59, 60, 63, 65, 66, 69, 70, 71, 72, 75, 77, 80, 81, 83, 85, 87 |
| Oversize / depth / timeout | IDT-UT-02, 03, 07, 16, 44, 59, 75, 83, 85; depth in 02; timeout in 07; token/binding bounds in 16/59/66 |
| Wrong state / authority / origin | IDT-UT-01, 04, 05, 06, 12, 14, 16, 17, 19, 21, 22, 24, 25, 28, 29, 30, 32, 33, 34, 37, 39, 41, 44, 46, 48, 49, 51, 53, 55, 57, 59, 60, 61, 62, 63, 65, 66, 68, 71, 72, 75, 76, 77, 80, 81, 83, 85, 87 |
| Error-log assertion on every malformed/invalid case | Every Negative row above carries an explicit single-log assertion with canonical refusal, `field`/`subject`, ids and redacted detail; IDT-UT-08, IDT-UT-09 and IDT-UT-03 sweep schema, redaction, bounds and no-mutation/no-throw globally |

## 4. Integration-test review

Reviews every L2 `IDT-IT-01`–`IDT-IT-46` case in `integration-cases.md` for
happy path, malformed/invalid input, error-log assertions and attack-vector
mappings.

| Integration case | Classification | Unit coverage and gap |
| --- | --- | --- |
| `IDT-IT-01` | Covered | IDT-UT-35 (default escrow provisioning with blob), IDT-UT-43 (tenant record), IDT-UT-73 (escrow key init), IDT-UT-44 (missing-blob refusal), IDT-UT-36 (backup-only default). |
| `IDT-IT-02` | Covered | IDT-UT-36 (no-escrow acknowledgement), IDT-UT-74 (keyless record), IDT-UT-48 (client-encrypted public actions refuse). |
| `IDT-IT-03` | Covered | IDT-UT-37 (`validation_error`, no mutation, log assertion). |
| `IDT-IT-04` | Covered | IDT-UT-38 (public level/public_managed), IDT-UT-74, IDT-UT-80 (release `key_unavailable`). |
| `IDT-IT-05` | Covered | IDT-UT-39, IDT-UT-40 cover deployment-licence validated profile and accepted `D-21` one DB per tenant posture. |
| `IDT-IT-06` | Covered | IDT-UT-11, IDT-UT-13, IDT-UT-15, IDT-UT-27, IDT-UT-29, IDT-UT-16. |
| `IDT-IT-07` | Covered | IDT-UT-18, IDT-UT-20, IDT-UT-23, IDT-UT-08 (authorization-start OIDC/link/redaction). |
| `IDT-IT-08` | Covered | IDT-UT-45, IDT-UT-47 (authority resolution and role matrix incl. new actions). |
| `IDT-IT-09` | Covered | IDT-UT-46, IDT-UT-55, IDT-UT-67 (missing ACL private after operator restore authority). |
| `IDT-IT-10` | Covered | IDT-UT-56, IDT-UT-58, IDT-UT-62 (issue/verify/revoke). |
| `IDT-IT-11` | Covered | IDT-UT-60 (expiry `capability_revoked`). |
| `IDT-IT-12` | Covered | IDT-UT-59 (malformed/oversize/unknown/tampered/wrong wiki). |
| `IDT-IT-13` | Covered | IDT-UT-79, IDT-UT-81, IDT-UT-08 (factor gate and redaction). |
| `IDT-IT-14` | Covered | IDT-UT-06, IDT-UT-79 (non-owner `forbidden` for release). |
| `IDT-IT-15` | Covered | IDT-UT-80 (no-escrow `key_unavailable`, `EX-01`). |
| `IDT-IT-16` | Covered | IDT-UT-80 (public keyless release refusal). |
| `IDT-IT-17` | Covered | IDT-UT-69, IDT-UT-70, IDT-UT-71, IDT-UT-72 (30-day default/configurable window, pre-window `forbidden` subject `deletion.retention_window`, post-window drop, `D-29` local state only). |
| `IDT-IT-18` | Covered | IDT-UT-42 (compensation across DB/ACL/key init), IDT-UT-07. |
| `IDT-IT-19` | Covered | IDT-UT-37, IDT-UT-39, IDT-UT-03, IDT-UT-44 (malformed provisioning and log assertions). |
| `IDT-IT-20` | Covered | IDT-UT-16 (device-token missing/malformed/oversize/unknown/revoked/expired). |
| `IDT-IT-21` | Covered | IDT-UT-14, IDT-UT-10 (credential failure and rate limit). |
| `IDT-IT-22` | Covered | IDT-UT-21, IDT-UT-22, IDT-UT-25 (OIDC malformed/state/replay/assertion/unlinked). |
| `IDT-IT-23` | Covered | IDT-UT-04, IDT-UT-06, IDT-UT-46, IDT-UT-53, IDT-UT-65, IDT-UT-68 (cross-tenant non-disclosure). |
| `IDT-IT-24` | Covered | IDT-UT-51, IDT-UT-53 (last-owner invariant). |
| `IDT-IT-25` | Covered | IDT-UT-06, IDT-UT-57, IDT-UT-63 (unauthorized issue/revoke). |
| `IDT-IT-26` | Covered | IDT-UT-17 (token verify fault fail-closed). |
| `IDT-IT-27` | Covered | IDT-UT-61 (grant lookup fault fail-closed). |
| `IDT-IT-28` | Covered | IDT-UT-80 (key unwrap fault `key_unavailable`). |
| `IDT-IT-29` | Covered | IDT-UT-10 (rate limits across all 33 operations). |
| `IDT-IT-30` | Covered | IDT-UT-01 (all-operation MCP guard, exact `D-24` fail-closed). |
| `IDT-IT-31` | Covered | IDT-UT-62 (revoke/verify race, no stale allow). |
| `IDT-IT-32` | Covered | IDT-UT-29 (revoke/authenticate race, immediate `unauthenticated`). |
| `IDT-IT-33` | Covered | IDT-UT-02, IDT-UT-03, IDT-UT-16, IDT-UT-59, IDT-UT-75, IDT-UT-83, IDT-UT-85. |
| `IDT-IT-34` | Covered | IDT-UT-08, IDT-UT-14, IDT-UT-16, IDT-UT-18, IDT-UT-31, IDT-UT-35, IDT-UT-43, IDT-UT-56, IDT-UT-69, IDT-UT-73, IDT-UT-79, IDT-UT-82, IDT-UT-84, IDT-UT-86. |
| `IDT-IT-35` | Covered | IDT-UT-72 (destroy outside lifecycle/pre-window forbidden). |
| `IDT-IT-36` | Covered | IDT-UT-43, IDT-UT-06, IDT-UT-04 (owner-only tenant record read and redaction). |
| `IDT-IT-37` | Covered | IDT-UT-46, IDT-UT-55, IDT-UT-67 (missing ACL private after operator restore; no default public). |
| `IDT-IT-38` | Covered | IDT-UT-44 (escrow-material requirement/body bound), IDT-UT-35 (happy blob forwarding), IDT-UT-37. |
| `IDT-IT-39` | Covered | IDT-UT-76, IDT-UT-75, IDT-UT-73, IDT-UT-74 (authority/direct-call/cross-tenant/hazard cases). |
| `IDT-IT-40` | Covered | IDT-UT-18, IDT-UT-19, IDT-UT-20, IDT-UT-21 (authorization-start success, replay, cross-session, expiry). |
| `IDT-IT-41` | Covered | IDT-UT-67, IDT-UT-68, IDT-UT-46, IDT-UT-55 (system/operator restore authority, non-operator forbidden, missing ACL private, fail-closed quarantine). |
| `IDT-IT-42` | Covered | IDT-UT-64, IDT-UT-65, IDT-UT-66, IDT-UT-59 (cross-tenant binding lifecycle and negatives). |
| `IDT-IT-43` | Covered | IDT-UT-82, IDT-UT-83, IDT-UT-84, IDT-UT-85, IDT-UT-78 (repository key hierarchy/scoped capability/redaction). |
| `IDT-IT-44` | Covered | IDT-UT-69, IDT-UT-71, IDT-UT-72 (local deletion state only, publication-owned tombstone, pre-window refusal). |
| `IDT-IT-45` | Covered | IDT-UT-10, IDT-UT-03 (rate limits on every operation including reads/verifications/revocations). |
| `IDT-IT-46` | Covered | IDT-UT-48, IDT-UT-86, IDT-UT-87, IDT-UT-35, IDT-UT-36 (client-encrypted backup-only, `encryption_lift_required`, irreversible lift with confirmations, public rules after lift). |

**Missing L2 recommendations:** none for the ruled P1 scope. The previously
recorded OIDC provider outage is covered by the provider-timeout stub in
IDT-UT-22 and `IDT-IT-22`; concurrent provisioning and restart persistence
remain soak-level coverage in the L1 E2E plan, not missing IDT L2 cases.

**Summary:** all 46 reviewed integration cases are covered at unit level and
have exact accepted expectations.
