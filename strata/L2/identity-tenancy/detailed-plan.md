# L2 — `identity-tenancy` detailed plan

This plan is implementation-facing design within the boundary declared in
`interface.md`. It defines the state model, operations, failure handling,
persistence/security boundaries, test seams and observability. Canonical
names and censuses are referenced from `strata/canonical/*.json`; no production
code is authored in the design phase.

## 1. State model and store placement

`identity-tenancy` owns two persistence surfaces: an identity/key control
plane and one tenant database per tenant on the shared cluster (`D-12`). The
control plane stores identity and tenancy authority metadata only, never tenant
wiki content. Tenant databases hold per-wiki ACL rows and capability grant
rows. The split keeps account/device identity independent of any one tenant
database while ensuring deleting a tenant drops all tenant-scoped authority
and content in one step ("drop the database", `D-12`).

| Record | Store | Key fields | Notes |
| --- | --- | --- | --- |
| `AccountRecord` | Control plane | `accountId`, `login` (normalized unique), `passwordHash`, `displayName?`, `kind` (`local` or `operator`), `state`, timestamps | Local account (signup) or deployment-seeded operator account; password verifier only, never password. `accountId` is the principal ID. |
| `SessionRecord` | Control plane | `sessionRef` (opaque random), `accountId`, `authMethod`, `deviceId?`, `createdAt`, `expiresAt`, `revokedAt?` | Server-side session reference; not a JWT. |
| `DeviceRecord` | Control plane | `deviceId`, `accountId`, `label?`, `tokenHash`, `state`, `createdAt`, `lastUsedAt?`, `expiresAt?`, `revokedAt?` | Per-device token; plaintext returned once at enrollment only. |
| `SecondFactorRecord` | Control plane | `secondFactorId`, `accountId`, `method`, `verifier`, `state`, timestamps | `verifier` is enrollment material, never the proof. |
| `OidcLinkRecord` | Control plane | `providerId`, `subject`, `accountId`, `linkedAt` | Unique `(providerId, subject)`; relying-party link only. |
| `OidcAuthorizationRecord` | Control plane | `authorizationId`, `providerId`, `purpose`, `sessionRef?`, `accountId?`, `browserBindingHash`, `stateHash`, `nonceHash`, `createdAt`, `expiresAt`, `consumedAt?` | Single-use expiring authorization-start state; bound to originating browser binding (and session/account for `link`); never logged. |
| `TenantRecord` | Control plane | `tenantId`, `wikiId`, `region?`, `databaseId` (opaque), `state`, timestamps | One database per tenant; `databaseId` is not a host path/DSN. |
| `WikiRecord` | Control plane (authoritative tenancy metadata; mirrored into tenant DB for RLS context) | `wikiId`, `tenantId`, `name`, `encryptionLevel`, `state`, `createdAt` | One-to-one with `TenantRecord`; encryption level immutable. |
| `AclRow` | Tenant DB | `(wikiId, accountId)`, `role`, `createdAt`, `updatedAt`, `grantedBy` | Missing row = no authority = private (`D-08`). |
| `CapabilityGrantRecord` | Tenant DB + control-plane lookup index (token hash -> tenant/grant) | `grantId`, `wikiId`, `tenantId`, `tokenHash`, `scope`, `state`, `issuedByAccountId`, `issuedAt`, `expiresAt?`, `revokedAt?`, `revokedByAccountId?` | Within-wiki server-side row is authority; token hash index routes lookup only. |
| `CrossTenantCapabilityBindingRecord` | Control plane (identity-owned cross-tenant binding store + token hash index) | `bindingId`, `sourceTenantId`, `sourceWikiId`, `targetTenantId`, `targetWikiId`, `targetReference`, `scope`, `tokenHash`, `state`, `issuedByAccountId`, `issuedAt`, `expiresAt?`, `revokedAt?`, `revokedByAccountId?` | `D-26`; exact target identifiers/reference, no wildcards; opaque token hash only; publication gate remains publication-owned. |
| `KeyRecord` | Control plane key store (tenant-scoped) | `keyId`, `wikiId`, `tenantId`, `level`, `state`, `escrowPresent`, `escrowBlob?`, `repositoryKeyId`, `repositoryKeySource`, `repositoryKeyGeneration`, timestamps | Per-wiki data key + `D-28` repository key hierarchy metadata; client-owned vs `public_managed`; `escrowBlob` wrapped/opaque. |
| `RepositoryKeyCapabilityRecord` | Control plane key store (tenant-scoped) | `capabilityId`, `wikiId`, `tenantId`, `keyId`, `repositoryKeyId`, `operation`, `state`, `issuedAt`, `expiresAt`, `redeemedAt?`, `revokedAt?` | `D-28` scoped capability; raw key material never stored in metadata/logs/API envelopes. |
| `RestoreAuthorityRecord` | Control plane | `restoreAuthorityId`, `restoreId`, `operatorAccountId`, `affectedWikiIds` (exact set), `authorityKind`, `issuedAt`, `expiresAt`, `state` | `D-27`; system/operator restore authority covering every affected wiki; cross-tenant allowed only via operator authority. |
| `AuthorityRef` | Control plane (authority index) | `authorityRef`, `accountId`, `wikiId`, `tenantId`, `role`, `capabilityGrantId?`, `bindingId?`, `sessionRef?`, `issuedAt`, `expiresAt`, `revokedAt?` | Server-side reference backing `ResolvedAuthority`; revalidated on use. |

### 1.1 Tenant and provisioning state machine

```text
provisioning ──commit──► active ──requestTenantDeletion──► deletion_requested
                              │                                    │
                              └──── (finalize after 30-day         ▼
                                     default window, D-17) ──► deleted
```

- `provisionTenantWiki` creates the tenant record in `provisioning`, provisions
  the database, creates the wiki and owner ACL row, mints a provisioning-bound
  owner `ResolvedAuthority`, initializes the key record with
  `initializeWikiKey` under that authority, then commits `active`. Any step
  failure compensates and leaves no `provisioning` row. The default level
  `client_escrow_wrapped` is backup-only until `liftWikiEncryption` (`D-25`).
- **Escrow material at provisioning:** resolved level `client_escrow_wrapped`
  (including when `encryptionLevel` is omitted because it is the default)
  requires client-supplied `escrowWrappedKey`. A `client_escrow_wrapped` key
  record is never created active with `escrowPresent: true` absent a stored
  blob; missing/wrong-level blob input returns `validation_error` field
  `escrowWrappedKey` with no mutation. `client_no_escrow` requires
  `acknowledgeNoEscrowHazard === true` (`EX-01`). `public` stores no escrow and
  has explicit `public_managed` repository key handling.
- `requestTenantDeletion` requires `owner` authority for the tenant's wiki,
  moves `active → deletion_requested`, stamps `deletionRequestedAt`, and marks
  the key record `pending_destroy` (via internal key custody, not a second
  write path). It does not drop the database. Under `D-29`, publication owns
  the durable cross-tenant deletion tombstone and revalidation/propagation
  state; identity records only local tenant/key state and never reports
  tombstone propagation or sweep completion.
- `finalizeTenantDeletion` is bound by `retention_window_days = 30` default
  configurable (`D-17`). Before the window elapses or without a prior deletion
  request it refuses `forbidden` with `subject = 'deletion.retention_window'`
  and no mutation. After the window it drops the tenant database, marks
  tenant/wiki `deleted`, and transitions the key record to `destroyed` (key
  hierarchy/material destroyed and capabilities invalidated). Hard-delete
  timing/rotation follows `D-17`; cross-tenant tombstone/sweep completion
  follows `D-29` (publication-owned).
- `region` is optional; its allowed values come from the
  `deployment-licence`-owned validated deployment profile. Absent means the
  deployment default selected by that policy source; `identity-tenancy` stores
  and echoes the selected value and does not duplicate region configuration.
  Accepted `D-21`: one database per tenant on the shared cluster; per-tenant
  instances are not provisioned unless the revisit trigger (own region and own
  blast radius) fires.

### 1.2 Device, session and second-factor state

```text
DeviceRecord: active ──revokeDevice──► revoked
              active ──expiresAt passed──► treated as invalid at auth
SessionRecord: issued ──expiresAt/revoked──► unusable (unauthenticated)
SecondFactor: active ──revokeSecondFactor──► revoked
```

- Enrolling a device returns the opaque token once. Only `tokenHash` is
  persisted. Verification hashes the presented token, looks up the device row
  and checks `state === 'active'` and expiry at the injected clock.
- Sessions are short-lived server-side rows. Resolving authority creates an
  `AuthorityRef` bound to the session or capability grant. Every
  `authorizeAction` re-checks the referenced session/grant row, the device row
  where applicable, and the current ACL row, so revocation is effective without
  waiting for a cache TTL.
- Second-factor enrollment stores only verifier material; the proof is consumed
  for verification and discarded. No active second factor makes escrow release
  refuse `escrow_factor_required`; it never destroys a key.
- **OIDC authorization-start state:** `beginOidcAuthorization` persists a
  single-use expiring `state`/`nonce` record bound to hashes of the presented
  `browserBinding` and, for `link`, the originating session/account. The
  callback must present matching provider, purpose, `state`, `browserBinding`
  and (for `link`) session/account; the record is consumed once atomically
  before/with code exchange. Replayed, expired, cross-session or mismatched
  callbacks refuse `unauthenticated` with no session/link mutation. State,
  nonce, browser binding, code and assertion are never logged or stored
  plaintext.
- **Operator accounts and restore authority (`D-27`):** operator accounts are
  deployment-seeded internal principals (`AccountRecord.kind = 'operator'`),
  never created via external HTTP/MCP signup. `authorizeSystemRestore` requires
  an operator session, rejects malformed/empty/duplicate `affectedWikiIds` with
  `validation_error`, and persists a `RestoreAuthorityRecord` whose exact
  `affectedWikiIds` set covers every affected wiki; cross-tenant restore is
  allowed only through this operator/system authority. Local-owner, uncovered
  (any requested wiki not covered by a valid system/operator restore authority),
  expired (expired/revoked restore authority for the same `restoreId` or
  expired/revoked operator restore context) or non-operator restore requests
  refuse canonical `forbidden` with `subject: 'restore.authority'` and no
  mutation. A valid active authority for the same `restoreId`/set is idempotent.
  Missing/invalid credentials remain `unauthenticated`. Backup commits restore
  record + durable quarantine directive before activation; publication/catalog
  close public gates for every affected wiki before visibility; quarantine is
  authority-independent until reconcile; missing ACL rows still read private.

### 1.3 ACL state and missing-row semantics

- An ACL row is the only grant of wiki authority. There is no implicit owner,
  wildcard or public default.
- **Missing ACL row:** `resolveAuthority` and `authorizeAction` return
  `wiki_not_found` (no visibility/existence disclosure; reads private).
  `getAclRow` returns `row: null` with `defaultVisibility: 'private'`.
- **Invariant:** an `active` wiki has at least one `owner` row. Removing or
  demoting the last owner is refused with `forbidden` and no mutation.
- ACL rows live in the tenant database. A restore that omits an ACL row leaves
  the affected wiki without that row, so the affected principal reads private
  (`D-08`); no reconciliation path may synthesize a public row. Under accepted
  `D-27`, `authorizeSystemRestore` provides system/operator authority covering
  every affected wiki so backup/catalog/publication/service-api close gates and
  apply quarantine before visibility; missing ACL always reads private and
  quarantine remains authority-independent until reconciliation.
- **Owner-only reads:** `getTenantRecord` and `getAclRow` require matching
  `owner` authority (`getAclRow` additionally `wiki.manage_acl`);
  `getKeyRecord` is a metadata read permitted for any visible wiki role.

### 1.4 Capability grant state

```text
issued active ──revokeCapabilityGrant──► revoked (revokedAt, revokedBy retained)
       │
       └──expiresAt passed──► verification returns capability_revoked
```

- A grant token is an opaque random bearer value bounded by
  `capability_token_bytes_max`. Only its hash is stored. The token format is not
  a signed/JWT envelope and carries no trusted claims.
- `verifyCapabilityGrant` hashes the presented token, resolves the grant row
  through the token-hash index, checks that `wikiId` matches, checks
  `state === 'active'` and `expiresAt`, then derives a capability-scoped
  `ResolvedAuthority` (`read → viewer`, `write → editor`). Owner-only actions
  are never reachable through a capability link.
- Unknown/malformed/oversized/mismatched token is `capability_invalid`; a valid
  row that is revoked or expired is `capability_revoked`. Revocation retains the
  row so the revocation is provable.
- `fault.identity.grant_lookup` fails closed: no authority is issued and the
  refusal is `internal_error`, never a default allow.
- **Cross-tenant interlink capability bindings (`D-26`):** besides within-wiki
  grants, identity owns server-side `CrossTenantCapabilityBindingRecord` rows
  for published-wiki interlink. `issueCrossTenantCapabilityBinding` requires
  owner authority matching a public-level source wiki (client-encrypted source
  refuses `encryption_lift_required`), explicit exact `targetTenantId`,
  `targetWikiId`, literal `targetReference` (no wildcards) and scope
  (`interlink.reference` or `interlink.live_pull`); it generates an opaque
  token stored only as a hash. `verifyCrossTenantCapabilityBinding` resolves by
  token hash and requires exact target tenant/wiki/reference/scope match;
  malformed/unknown/mismatched tokens are `capability_invalid`, revoked/expired
  rows are `capability_revoked`, and `fault.identity.grant_lookup` fails closed
  as `internal_error`. `revokeCrossTenantCapabilityBinding` retains the row
  with `revokedAt`/`revokedByAccountId`. Neither binding lookup nor revocation
  enumerates tenants or replaces the publication-owned authority-free
  published-wiki gate; callers scope operations to published wikis and
  `service-api`/`interlink` enforce that precondition.

### 1.5 Key record and escrow state

```text
active ──requestTenantDeletion──► pending_destroy ──finalize after D-17──► destroyed
```

- `initializeWikiKey` requires an owner/provisioning `ResolvedAuthority` bound
  to `tenantId`/`wikiId` (provisioning mints that authority for the new
  tenant/wiki; direct calls without authority are refused) and stores one key
  record per wiki with immutable `level`:
  - `client_no_escrow`: `escrowPresent: false`, no `escrowBlob`; requires
    `acknowledgeNoEscrowHazard === true` or refuses `validation_error`; the
    server cannot decrypt. Recovery attempts refuse `key_unavailable` (`EX-01`).
  - `client_escrow_wrapped` (default): `escrowPresent: true`, opaque
    `escrowBlob` required from `escrowWrappedKey` at creation; the server cannot
    decrypt. Active record without blob is impossible.
  - `public`: `escrowPresent: false`, unencrypted/no escrow; no key material.
- `releaseEscrowKey` is the owner recovery release boundary. Validation order:
  input shape → surface guard → rate limit → authority (`owner` on wiki) →
  level/key state (`client_escrow_wrapped` and `active`, else `key_unavailable`)
  → active owner second factor (`escrow_factor_required` when missing/invalid)
  → `fault.identity.key_unwrap` → return wrapped material. The server returns the
  wrapped blob only; it never unwraps to plaintext. Missing key/escrow or fault
  is `key_unavailable`.
- **Repository key hierarchy and scoped capability (`D-28`):** each key record
  carries `repositoryKeyId`, `repositoryKeySource` (`client_owned` for
  `client_no_escrow`/`client_escrow_wrapped`; `public_managed` for `public`) and
  `repositoryKeyGeneration`; the hierarchy combines a deployment/repository
  master key with the per-wiki key. `issueRepositoryKeyCapability` requires
  owner `key.repository` authority and an active key; for
  `client_escrow_wrapped` it requires the `secondFactor` field carrying the
  active owner second-factor proof (`escrow_factor_required` when missing/
  invalid); for `public` it documents explicit `public_managed` handling; it
  returns an opaque capability handle with no raw key material. Backup/service-
  api callers that write, verify or prune a repository must carry owner
  `key.repository` authority and forward `secondFactor` for
  `client_escrow_wrapped`; they must never bypass the owner/second-factor gate.
  `redeemRepositoryKeyCapability` is in-process
  backup-only (`surface: 'internal'`; HTTP `forbidden`; MCP `mcp_not_available`),
  checks capability state/expiry/wiki/operation (invalid/mismatched
  `capability_invalid`, revoked/expired `capability_revoked`), checks active
  key state (`key_unavailable`, `fault.identity.key_unwrap` fail-closed), and
  returns in-memory key material that is never logged or placed in API
  envelopes. Client-owned levels remain client-owned and Zodiac makes no claim
  of server decryption of client content; the capability exists only so backup
  can write/verify/restore client-side-encrypted restic repositories through
  the ruled hierarchy. Rotation/destruction (`D-17`) and `liftWikiEncryption`
  (`D-25`) invalidate prior capabilities.
- **Encryption lift (`D-25`):** `liftWikiEncryption` requires owner authority
  (`wiki.lift_encryption`), both `confirmIrreversibleLift === true` and
  `acknowledgeLiftHazard === true`, and a `client_no_escrow` or
  `client_escrow_wrapped` wiki; otherwise `validation_error`/`forbidden` with no
  mutation. It converts wiki/key level to `public`, sets repository key source
  `public_managed` with a fresh generation, clears escrow material, invalidates
  old client-level capabilities, and records the irreversible lift. After lift,
  normal public-level publication/catalog/index/reference/citation/vector rules
  apply; before lift, `authorizeAction` and consumers refuse public/index/
  reference/cite/vector operations with `encryption_lift_required`.
- `destroyWikiKey` transitions `pending_destroy → destroyed` only under the
  deletion lifecycle and after the `D-17` retention window; before the window it
  refuses `forbidden` with `subject = 'deletion.retention_window'` and no
  mutation. Destruction removes/zeros escrow and repository key material and
  invalidates capabilities; later key access is `key_unavailable`. Destroying an
  active tenant's key is `forbidden` with no mutation. Identity records local
  state only; publication owns cross-tenant tombstone/sweep completion (`D-29`).

## 2. Operations and validation order

Every operation applies the same deterministic validation order:

1. **Context and input shape** — missing required key, extra key, wrong type,
   wrong enum or out-of-bounds field → `validation_error`, except token fields
   whose canonical refusal is token-specific (device token →
   `unauthenticated`, capability token → `capability_invalid`). A serialized
   request/record body over `json_request_body_bytes_max` → `payload_too_large`.
   Context `requestId`/`correlationId` are required non-empty strings bounded by
   `correlation_id_bytes_max` and must not contain secret material.
2. **Surface guard** — under `D-24`, HTTP JSON is canonical and MCP exposes
   non-security P1 operations only; every `IdentityPort`/`KeyCustodyPort`
   operation (mutations and security-configuration reads/verifications)
   invoked with `surface: 'mcp'` → `mcp_not_available`, no lookup/mutation.
   External adapters derive `http`/`mcp` and reject caller-supplied `internal`.
3. **Rate limit** — every operation applies the configured limiter (baseline
   `rate_limit_requests_per_minute`; deployment-configurable, never disabled);
   exceeded → `rate_limited`, no mutation.
4. **Credential/session authentication** — missing/expired/invalid session,
   device token or disabled account → `unauthenticated`; OIDC authorization
   start/callback state, nonce, browser binding, purpose/session binding or
   assertion failure → `unauthenticated`.
5. **Tenant/wiki resolution** — unknown, other-tenant or ACL-invisible wiki →
   `wiki_not_found` (no existence oracle; missing ACL reads private).
6. **Authority and scope** — insufficient role/scope on a visible wiki →
   `forbidden`; revalidated authority reference that became invalid →
   `unauthenticated` (or `capability_revoked` for a revoked capability).
   `initializeWikiKey` requires owner/provisioning authority bound to
   `tenantId`/`wikiId`; a direct call without such authority is refused.
7. **State and domain checks** — level/key state (`key_unavailable`), client-
   encrypted public/index/reference/cite/vector actions or client-encrypted
   cross-tenant binding issuance (`encryption_lift_required`), missing escrow
   material or no-escrow acknowledgement/lift confirmations
   (`validation_error`), second factor (`escrow_factor_required`), duplicate
   login / invalid references (`validation_error`), last-owner/lifecycle
   restrictions (`forbidden`, including pre-window finalization/destroy with
   `subject: 'deletion.retention_window'`).
8. **Fault seam, deadline and commit** — canonical fault points fail closed as
   defined below; operations run under the `request_timeout_seconds` deadline;
   only after all checks pass is state mutated. Unexpected adapter, timeout or
   storage failures map to `internal_error` with a redacted log and no uncaught
   throw or unhandled rejection. `authorizeSystemRestore` requires an operator-
   kind session and exact unique `affectedWikiIds`; local-owner, uncovered,
   expired or non-operator restore requests refuse `forbidden` with
   `subject: 'restore.authority'` and no mutation.

Every operation can emit `validation_error`, `rate_limited`, `payload_too_large`,
`mcp_not_available` and `internal_error` for the cross-cutting checks above;
the table lists the complete refusal set per operation, including those
cross-cutting names.

| Operation | Authority / precondition | Refusals it can emit | Canonical fault point | Mutates |
| --- | --- | --- | --- | --- |
| `createLocalAccount` | none (rate-limited signup) | `validation_error`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | control plane |
| `authenticateLocalAccount` | login+password | `validation_error`, `unauthenticated`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | session + lastUsedAt on success |
| `authenticateDeviceToken` | opaque device token | `validation_error`, `unauthenticated`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | `fault.identity.token_verify` | lastUsedAt on success |
| `beginOidcAuthorization` | provider config; `browserBinding`; link requires valid session | `validation_error`, `unauthenticated`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | control plane auth-start state |
| `authenticateOidcCallback` | matching single-use auth-start state + relying-party callback | `validation_error`, `unauthenticated`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | consume auth-start state; session on success |
| `linkOidcSubject` | valid session + matching single-use link auth-start state | `validation_error`, `unauthenticated`, `forbidden`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | consume state; control plane link |
| `enrollDevice` | valid session | `validation_error`, `unauthenticated`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | control plane device |
| `revokeDevice` | valid session, own device | `validation_error`, `unauthenticated`, `forbidden`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | control plane device |
| `enrollSecondFactor` | valid session | `validation_error`, `unauthenticated`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | control plane factor |
| `revokeSecondFactor` | valid session, own factor | `validation_error`, `unauthenticated`, `forbidden`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | control plane factor |
| `provisionTenantWiki` | valid session; level explicit/default; `escrowWrappedKey` iff escrow-wrapped; no-escrow ack; region via deployment-licence policy seam | `validation_error`, `unauthenticated`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — (provisioning seam) | control plane + tenant DB + key store |
| `getTenantRecord` | owner authority matching tenant (owner-only read) | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | none |
| `resolveAuthority` | valid session | `validation_error`, `unauthenticated`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | none (may create authority ref) |
| `authorizeAction` | resolved authority; client-encrypted public/index/reference/cite/vector actions require lift | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `capability_revoked`, `encryption_lift_required`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | none |
| `liftWikiEncryption` | owner (`wiki.lift_encryption`); client-encrypted wiki; both confirmations true | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | wiki/key level -> `public`, repository key generation, escrow/capabilities invalidated |
| `authorizeSystemRestore` | operator-kind account session; exact unique `affectedWikiIds` covering every affected wiki (`D-27`); local-owner/uncovered/expired/non-operator → `forbidden` `subject = 'restore.authority'` | `validation_error`, `unauthenticated`, `forbidden`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | restore authority record |
| `setWikiAclRow` | owner (`wiki.manage_acl`) | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | tenant DB ACL |
| `revokeWikiAclRow` | owner (`wiki.manage_acl`) | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | tenant DB ACL |
| `getAclRow` | owner (`wiki.manage_acl`; owner-only read) | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | none |
| `issueCapabilityGrant` | owner (`wiki.manage_capabilities`) | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | tenant DB grant + index |
| `verifyCapabilityGrant` | opaque capability token | `validation_error`, `capability_invalid`, `capability_revoked`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | `fault.identity.grant_lookup` | none |
| `revokeCapabilityGrant` | owner (`wiki.manage_capabilities`) | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | tenant DB grant row |
| `issueCrossTenantCapabilityBinding` | owner on public-level source wiki; exact target tenant/wiki/reference/scope (`D-26`) | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `encryption_lift_required`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | control-plane binding row + token hash |
| `verifyCrossTenantCapabilityBinding` | opaque token + exact target tenant/wiki/reference/scope; published-wiki gate owned by publication | `validation_error`, `capability_invalid`, `capability_revoked`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | `fault.identity.grant_lookup` | none |
| `revokeCrossTenantCapabilityBinding` | owner on source wiki | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | binding row revoked |
| `requestTenantDeletion` | owner (`wiki.delete`) | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | local soft-delete control plane + key state |
| `finalizeTenantDeletion` | owner (`wiki.delete`); window elapsed (`retention_window_days=30` default, `D-17`); pre-window refusal subject `deletion.retention_window` | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | drops tenant DB + key store after window |
| `initializeWikiKey` | owner/provisioning authority bound to tenantId/wikiId; level/escrow/hazard rules | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | key store |
| `getKeyRecord` | any visible wiki role (metadata read) | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | none |
| `releaseEscrowKey` | owner (`key.recover`); active factor | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `key_unavailable`, `escrow_factor_required`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | `fault.identity.key_unwrap` | none |
| `issueRepositoryKeyCapability` | owner (`key.repository`); active key; `client_escrow_wrapped` requires `secondFactor` proof; public explicit `public_managed` (`D-28`); backup/service-api write/verify/prune callers carry owner authority and forward `secondFactor`, never bypass | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `key_unavailable`, `escrow_factor_required`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | capability record (no raw key) |
| `redeemRepositoryKeyCapability` | internal backup only (`surface: internal`); valid capability exact wiki/operation; active key; HTTP `forbidden`; MCP `mcp_not_available` | `validation_error`, `forbidden`, `capability_invalid`, `capability_revoked`, `key_unavailable`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | `fault.identity.key_unwrap` | capability redemption marker; in-process key return |
| `destroyWikiKey` | owner (`key.destroy`) or deletion finalizer; `pending_destroy` after window (`D-17`); pre-window refusal subject `deletion.retention_window` | `validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`, `rate_limited`, `payload_too_large`, `mcp_not_available`, `internal_error` | — | key store destroyed; capabilities invalidated |

Role and scope matrix (owner includes all actions):

| Role / scope | `wiki.read` | `wiki.write` | `manage_acl` / `manage_capabilities` / `publish` / `index` / `reference` / `cite` / `vector_egress` / `lift_encryption` / `delete` / `key.recover` / `key.repository` / `key.destroy` |
| --- | --- | --- | --- |
| `viewer` / capability `read` | allow | `forbidden` | `forbidden` |
| `editor` / capability `write` | allow | allow | `forbidden` |
| `owner` | allow | allow | allow (client-encrypted public/index/reference/cite/vector actions still require encryption lift) |

`authorizeSystemRestore` is not a wiki-role action: it requires an
operator-kind account session and an exact unique `affectedWikiIds` set.

## 3. Failure handling, races and recovery

- **Fault points** (canonical `faultPoints` in `contracts.json`):
  - `fault.identity.token_verify`: device-token verification fails closed;
    refusal `internal_error`, error-severity redacted log, no session, no
    mutation, no uncaught throw.
  - `fault.identity.grant_lookup`: capability lookup fails closed; refusal
    `internal_error`, error-severity redacted log, no authority issued, no
    mutation. It must never degrade to allow or to a stateless token check.
  - `fault.identity.key_unwrap`: escrow release and repository key-material
    redemption fail closed; refusal `key_unavailable`, warn-severity redacted
    log, no wrapped/raw key material released, no mutation.
- **Provisioning compensation:** escrow-material, level and hazard validation
  happen before any mutation; key initialization requires the provisioning-bound
  owner authority and a valid escrow blob for `client_escrow_wrapped`. If
  database creation, wiki/ACL creation or key initialization fails after an
  earlier step, the adapter drops the newly created tenant database and removes
  control-plane rows in reverse order. A failed provisioning returns
  `internal_error` (or `validation_error` for pre-validation failures) and
  leaves no tenant/wiki/ACL/key record. Test-level provisioning faults use the
  adapter seam; there is no canonical fault point for provisioning.
- **Races:**
  - Revoke-vs-verify: `revokeCapabilityGrant` commits row state `revoked`;
    concurrent `verifyCapabilityGrant` resolves by row state and, after commit,
    returns `capability_revoked`. No stale allow cache is permitted.
  - Revoke-vs-auth: after `revokeDevice` commits, `authenticateDeviceToken`
    returns `unauthenticated`.
  - ACL-vs-authorize: `authorizeAction` re-reads the ACL row and authority
    reference; after ACL removal the next call returns `wiki_not_found`, after
    role reduction `forbidden`.
  - OIDC authorization-start replay: state consumption is atomic; a concurrent
    or repeated callback presenting the same state after consumption refuses
    `unauthenticated` with no second session/link. Cross-session/browser-binding
    or expired state refuses `unauthenticated`.
  - Cross-tenant binding revoke-vs-verify: `revokeCrossTenantCapabilityBinding`
    commits `revoked`; concurrent verification returns `capability_revoked`.
  - Provisioning retries: a failed provisioning leaves no partial record;
    because `provisionTenantWiki` has no caller-supplied idempotency key, a
    retried request after a committed success creates a new tenant; callers
    must not retry an ambiguous response without an explicit reconciliation
    read. (External surface/reconciliation is enumerated by `D-24`; identity's
    external operations remain fail-closed on MCP.)
- **Crash/recovery:** state mutations are transactional per store; cross-store
  provisioning uses the compensation path. `requestTenantDeletion` and
  `finalizeTenantDeletion` are resumable by state and idempotent on the terminal
  state under `D-17`; before the 30-day default/configurable window elapses,
  finalization refuses `forbidden` with `subject = 'deletion.retention_window'`
  and no mutation. Under `D-29`, publication owns cross-tenant tombstone
  propagation and sweep-completion reporting; identity records local state
  only. Missing ACL rows after restore remain missing (private); no repair job
  grants access. Under `D-27`, `authorizeSystemRestore` is the explicit system/
  operator authority covering every affected wiki; quarantine remains
  authority-independent until reconciliation and cross-tenant DB transaction
  atomicity is not assumed.

## 4. Security and persistence boundaries

- **Tenant database isolation:** `tenantId` is resolved from the session's ACL
  lookup or capability grant, never from an unverified client field. The router
  opens only the database bound to that `tenantId` and verifies the requested
  `wikiId` maps to it; a mismatch is `wiki_not_found` (no cross-tenant
  confusion). Control-plane records expose only an opaque `databaseId`, never a
  host path, DSN or credential (AV-01, AV-02).
- **Secret handling:** passwords use a memory-hard password verifier with a
  per-account salt; device and capability tokens are random opaque values
  stored as hashes; OIDC authorization-start state/nonce/browser-binding are
  persisted only as hashes, single-use and expiring, and OIDC provider
  tokens/assertions are verified and discarded, not persisted; second-factor
  proofs are verified and discarded; escrow blobs are stored as supplied wrapped
  material and never decrypted server-side.
- **No plaintext per-wiki key:** `client_no_escrow` and
  `client_escrow_wrapped` satisfy `serverCanDecrypt: false`. `releaseEscrowKey`
  returns only wrapped material to the owner after the second factor. `public`
  is unencrypted and keyless. `initializeWikiKey` requires owner/provisioning
  authority bound to tenant/wiki and refuses active `client_escrow_wrapped`
  keys without a wrapped blob. Under `D-28`, the per-wiki repository key
  hierarchy combines a deployment/repository master key with the per-wiki key;
  `client_owned` levels remain client-owned, `public` uses explicit
  `public_managed` handling, `issueRepositoryKeyCapability` returns only an
  opaque scoped handle, and `redeemRepositoryKeyCapability` is internal backup-
  only returning in-memory material that is never logged or placed in API
  envelopes.
- **Owner-only reads and region source:** `getTenantRecord` and `getAclRow`
  require owner authority; `getKeyRecord` exposes metadata to any visible wiki
  role. Optional `region` values are validated by the `deployment-licence`-owned
  validated deployment profile; identity stores/echoes only and does not
  duplicate region configuration. Accepted `D-21` keeps one DB per tenant on the
  shared cluster; per-tenant instances are not provisioned unless the revisit
  trigger fires.
- **Transport surface guard:** under `D-24`, HTTP JSON API is canonical and MCP
  exposes non-security P1 operations only; external adapters derive `http`/`mcp`
  surface and reject caller-supplied `internal`. Every
  `IdentityPort`/`KeyCustodyPort` operation — including security-configuration
  reads and verifications (`getTenantRecord`, `getAclRow`, `getKeyRecord`,
  `resolveAuthority`, `authorizeAction`, `verifyCapabilityGrant`,
  `verifyCrossTenantCapabilityBinding`, `issueRepositoryKeyCapability`,
  `redeemRepositoryKeyCapability`, authentication operations) — refuses on the
  MCP surface with `mcp_not_available` before any lookup or mutation.
- **Input and resource bounds:** token fields are bounded by
  `device_token_bytes_max` and `capability_token_bytes_max`; structured input
  payloads and escrow blobs are bounded by `json_request_body_bytes_max`
  (over-bound bodies refuse `payload_too_large`); context ids are bounded by
  `correlation_id_bytes_max`; redacted log detail is bounded by
  `log_detail_bytes_max`; operations run under `request_timeout_seconds`; rate
  limiting uses `rate_limit_requests_per_minute` (every operation, never
  disabled). Unexpected extra keys and over-deep/nested shapes are refused
  before storage access. No unbounded loops, recursive traversals or
  caller-controlled database locators are accepted.
- **Restore/quarantine (`D-27`):** `authorizeSystemRestore` requires an
  operator-kind session and an exact unique `affectedWikiIds` set covering every
  affected wiki, persists `RestoreAuthorityRecord`, and returns
  `RestoreAuthorization`; local-owner, uncovered, expired or non-operator
  restore requests refuse `forbidden` with `subject: 'restore.authority'` and no
  mutation. Missing ACL rows always read private and never default public;
  backup commits restore record + durable quarantine directive before activation
  and publication/catalog close public gates for every affected wiki before
  visibility; quarantine enforcement is authority-independent until reconcile;
  cross-tenant database transaction atomicity is not claimed.
- **Cross-tenant capability bindings (`D-26`):** within-wiki capability grants
  remain tenant/wiki scoped; cross-tenant published-wiki interlink uses explicit
  binding rows (`CrossTenantCapabilityBindingRecord`) with exact source/target
  tenant/wiki/reference/scope, opaque hashed tokens, owner issue/revoke
  authority on a public-level source wiki, and token+exact-target verification.
  No wildcard binding, no tenant enumeration, no stateless JWT, and no
  replacement of the publication-owned authority-free publication gate; a token
  against another wiki/target returns `capability_invalid`.
- **Encryption lift and backup-only client levels (`D-25`):** client-encrypted
  wikis are backup/restore-only; identity refuses public/index/reference/cite/
  vector actions with `encryption_lift_required` until `liftWikiEncryption`
  converts the wiki/key level to `public` after owner authority + both
  confirmations; old escrow and client-level capabilities are invalidated and
  the lift is irreversible.
- **Audit/revocation evidence:** revoked capability grants retain their rows
  with `revokedAt`/`revokedByAccountId`; revoked devices retain `revokedAt`;
  ACL changes retain `grantedBy`/`updatedAt`; key destruction retains
  `destroyRequestedAt`/`destroyedAt`. These are the provable revocation and
  deletion-boundary records.

## 5. Canonical limits, decisions and fault reference

- Limits used: `device_token_bytes_max`, `capability_token_bytes_max`,
  `json_request_body_bytes_max` (baseline request/escrow body bound),
  `correlation_id_bytes_max` (context ids), `log_detail_bytes_max` (redacted log
  detail), `request_timeout_seconds` (request deadline),
  `rate_limit_requests_per_minute` (deployment-configurable baseline; every
  operation bounded) and `retention_window_days = 30` (configurable soft-delete
  default per `D-17`). Limits owned by other components (gnosis export/change
  limits, settings limits, `publication_*`, `interlink_delivery_retry_max`,
  `notification_batch_delay_seconds`) are not consumed here. Under `D-23`
  private wikis are excluded externally with no count floor; under `D-25`
  client-encrypted wikis are backup-only.
- Decisions applied: `D-17` (30-day configurable retention; soft-delete then
  hard-delete/key rotation), `D-21` (one DB per tenant accepted; revisit trigger
  only), `D-24` (HTTP JSON canonical, non-security MCP, identity fail-closed
  `mcp_not_available`), `D-25` (client-encrypted backup-only; lift operation;
  `encryption_lift_required`), `D-26` (cross-tenant capability bindings),
  `D-27` (system/operator restore authority and fail-closed quarantine),
  `D-28` (repository key hierarchy and scoped capability), `D-29` (publication-
  owned tombstone; local deletion state only), plus `D-01`, `D-02`, `D-08`,
  `D-11`, `D-12`.
- Accepted hazard: `EX-01` for `client_no_escrow` passphrase loss; the level is
  explicit, acknowledgement is enforced at provisioning and key init, and
  recovery returns `key_unavailable`.

## 6. Test seams and fixtures

- **Clock seam:** deterministic clock injected into token/session/grant expiry,
  OIDC authorization-start expiry, `requestTenantDeletion`/
  `finalizeTenantDeletion` window arithmetic, and log timestamps.
- **ID and token seam:** deterministic ID generator and fixed token bytes for
  reproducible cases; production values remain opaque random values.
- **Storage seams:** in-memory or fixture Postgres control-plane store and
  per-tenant database adapter with scripted failure/timeout injection,
  including database-drop observation for deletion proof and an
  `OidcAuthorizationRecord` store for single-use/replay assertions.
- **Provisioning seam:** tenant-cluster adapter with scripted failures after
  each provisioning step to verify compensation; region policy seam fixture
  supplied by the `deployment-licence`-owned policy source (no local region list
  duplicated).
- **OIDC relying-party stub:** configured issuer/audience with scripted valid,
  bad-signature, expired, malformed-state/nonce/browser-binding and unavailable
  responses, plus authorization-start records; no Zodiac IdP endpoint exists.
- **Second-factor stub:** deterministic verifier for `totp`, `webauthn` and
  `recovery_code` proofs, plus valid/invalid/missing proof fixtures.
- **Rate-limit seam:** deterministic configured limiter (baseline
  `rate_limit_requests_per_minute`) injected into every operation, including
  reads/verifications/revocations.
- **Restore-authority/quarantine fixture (`D-27`):** seeded operator-kind
  account/session and durable quarantine directive fixture; tests assert
  `authorizeSystemRestore` covers every affected wiki and local-owner,
  uncovered, expired or non-operator restore requests reject with `forbidden`
  `subject: 'restore.authority'`, and missing ACL/read/gate closure stays
  fail-closed before quarantine completion.
- **Repository key fixture (`D-28`):** seeded deployment/repository master key
  hierarchy plus client-owned and public-managed per-wiki key fixtures; asserts
  scoped capabilities, `client_escrow_wrapped` second-factor gate, public
  explicit handling, and no raw key in logs or API envelopes.
- **Canonical fault injector:** driven by the three `fault.identity.*` fault
  points; provisioning/storage failures use the documented adapter seams.
- **Log sink and canaries:** captures structured host log records and asserts
  required fields, detail bounded by `log_detail_bytes_max`; unique canary
  values for password, device token, capability token, OIDC state/nonce/code/
  assertion/browser binding, second-factor proof, escrow blob and DB locator
  must never appear in logs, refusal values or client-visible errors.
- **No-mutation/no-throw harness:** snapshots all stores before each refusal,
  compares after, and fails on thrown errors or unhandled rejections.

## 7. Observability

Every refusal emits one structured host log record with the canonical schema
fields: `level`, `subsystem` (`identity-tenancy`), `event`, `operation`,
`refusal`, `correlationId`/`requestId`, `subject` and/or `field`, and redacted
`detail` whose serialized size is bounded by `log_detail_bytes_max`. Success
audit events use the same fields without `refusal` for security-relevant
changes (account/device/second-factor/OIDC auth-start/link, ACL mutation,
within-wiki and cross-tenant capability issue/revoke, encryption lift, restore
authorization, key init/release refusal/destroy, repository capability issue/
redeem, tenant provision/deletion). Refusals caused by caller input use `warn`
(`internal_error` uses `error` for internal failures and unexpected exceptions).
Never logged: passwords, device tokens, capability tokens or their hashes, OIDC
state, nonce, browser binding, codes/assertions or tokens, second-factor proofs
or verifiers, escrow wrapped blobs, raw repository key material, plaintext key
material, raw database locators/host paths, request bodies, raw session refs,
and stack traces to clients. Logging
must not change outcome or state on refusal.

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
