# L3 — `identity-tenancy` implementation design

**Component:** `identity-tenancy` (prefix `IDT`, wave 0)
**Boundary contract:** `strata/L2/identity-tenancy/interface.md`
**Detailed plan:** `strata/L2/identity-tenancy/detailed-plan.md`
**Dependencies:** none. **Consumers:** `gnosis-sync`, `backup`, `catalog`,
`deployment-licence`, `publication`, `interlink`, `service-api` only through
`IdentityPort` and `KeyCustodyPort`.

This document is planned implementation design only; no production code is
authored during the design phase. Shared public types (`Outcome<T>`,
`OperationContext`, records, port interfaces) are declared in `interface.md`
and are not duplicated here beyond the implementation signatures that satisfy
them. Canonical names come from `strata/canonical/*.json`.

## 1. Scope, responsibilities and boundaries

`identity-tenancy` owns:

1. local accounts (plus deployment-seeded operator accounts), password
   verification, server-side sessions, per-device tokens and second-factor
   enrollment/verification;
2. OIDC relying-party authorization-start state (`beginOidcAuthorization`,
   single-use expiring state/nonce bound to browser binding and link
   session/account), callback verification and subject linking (no IdP);
3. wiki-as-tenancy records, one-database-per-tenant provisioning with
   compensation, escrow material at provisioning, optional region validated by
   the `deployment-licence` validated deployment profile (`D-12`, accepted
   `D-21`), tenant lookup and the `D-17`/`D-29` deletion lifecycle;
4. ACL rows with missing-row-reads-private (`D-08`), explicit owner-only reads
   (`getTenantRecord`, `getAclRow`), role/scope authorization with immediate
   authority revalidation, and explicit system/operator restore authority
   covering every affected wiki (`authorizeSystemRestore`, `D-27`); local-owner,
   uncovered, expired or non-operator restore requests refuse `forbidden` with
   `subject: 'restore.authority'`;
5. stateful within-wiki capability grants and explicit cross-tenant interlink
   capability binding rows (`D-26`) with opaque hashed tokens and provable
   revocation; no stateless JWT;
6. per-wiki encryption levels (`D-02`), backup-only client-encrypted posture
   and irreversible `liftWikiEncryption` (`D-25`), owner/provisioning-authorized
   `initializeWikiKey` with escrow material/no-escrow acknowledgement, escrow
   release via owner second factor, per-wiki repository key hierarchy and scoped
   backup key-material capabilities (`D-28`).

It does not own publication state/tombstone (`publication`), catalog tiers
(`catalog`), backup repository formatting (`backup`), Gnosis state, or the
external HTTP/MCP transport envelope (`service-api`). Under accepted `D-24`,
HTTP JSON API is canonical, MCP exposes non-security P1 operations only, and
identity/security-configuration operations remain fail-closed
`mcp_not_available`; external adapters derive `http`/`mcp` and reject
caller-supplied `internal`. It does not consume any provider port and must not
import sibling component internals.

## 2. Planned file/module map

```text
identity-tenancy/
  ports/identity-port.ts          IdentityPort interface (exported types only)
  ports/key-custody-port.ts       KeyCustodyPort interface (exported types only)
  auth/accounts.ts                AccountService: create local/operator seed, auth, sessions
  auth/device-tokens.ts           DeviceTokenService: enroll, verify, revoke
  auth/oidc-relying-party.ts      OidcRelyingParty: begin + callback/link, no IdP
  auth/oidc-authorization.ts      OidcAuthorizationStore: single-use state/nonce/binding
  auth/second-factor.ts           SecondFactorService: enroll, verify, revoke
  tenancy/tenant-registry.ts      TenantRegistry: tenant/wiki records, region, state machine
  tenancy/provisioning.ts         TenantProvisioner: DB provisioning + compensation
  tenancy/encryption-lift.ts      EncryptionLiftService: liftWikiEncryption
  authority/acl.ts                AclStore: read/upsert/remove, missing=private
  authority/authorizer.ts         Authorizer: resolve, authorize, revalidate, D-25 gating
  authority/restore-authority.ts  RestoreAuthorityService: authorizeSystemRestore
  capability/grants.ts            CapabilityGrantService: within-wiki issue/verify/revoke
  capability/cross-tenant-bindings.ts CrossTenantBindingService: issue/verify/revoke
  keys/key-records.ts             KeyRecordStore: initialize, get, destroy state/hierarchy
  keys/escrow.ts                  EscrowService: wrap storage, second-factor release
  keys/repository-keys.ts         RepositoryKeyService: hierarchy + scoped capability
  logging/redacted-events.ts      StructuredLogger: canonical redacted records
  storage/control-plane.ts        ControlPlaneStore adapter interfaces
  storage/tenant-db.ts            TenantDbRouter and TenantDb adapter interface
```

Internal modules may call one another inside this component; external
consumers see only the port interfaces.

## 3. Planned implementation signatures

All port operations are asynchronous and return `Promise<Outcome<T>>` with the
public input types from `interface.md`. Named input aliases used below
(`CreateLocalAccountInput`, `LocalAccountAuthInput`,
`BeginOidcAuthorizationInput`, `OidcAuthInput`, `LinkOidcInput`,
`GetTenantRecordInput`, `RequestTenantDeletionInput`,
`FinalizeTenantDeletionInput`, `ResolveAuthorityInput`,
`AuthorizeActionInput`, `LiftWikiEncryptionInput`, `AuthorizeSystemRestoreInput`,
`SetWikiAclRowInput`, `RevokeWikiAclRowInput`, `GetAclRowInput`,
`IssueCapabilityGrantInput`, `VerifyCapabilityGrantInput`,
`RevokeCapabilityGrantInput`, `IssueCrossTenantBindingInput`,
`VerifyCrossTenantBindingInput`, `RevokeCrossTenantBindingInput`,
`InitializeWikiKeyInput`, `GetKeyRecordInput`, `ReleaseEscrowKeyInput`,
`IssueRepositoryKeyCapabilityInput`, `RedeemRepositoryKeyCapabilityInput`,
`DestroyWikiKeyInput`) are implementation aliases for the inline input shapes
declared on the ports in `interface.md`; they add no fields and no new refusal
names.

```ts
type Clock = { now(): Date };
type TokenSource = { randomOpaqueToken(bytes: number): string };
type IdSource = { next(prefix: string): string };

interface StructuredLogger {
  refusal(entry: {
    level: 'warn' | 'error';
    event: string;
    operation: string;
    refusal: IdentityRefusalName;
    requestId: string;
    correlationId: string;
    subject?: string;
    field?: string;
    detail: Readonly<Record<string, string | number | boolean>>; // redacted
  }): void;
  audit(entry: {
    level: 'info';
    event: string;
    operation: string;
    requestId: string;
    correlationId: string;
    subject?: string;
    detail: Readonly<Record<string, string | number | boolean>>; // redacted
  }): void;
}

interface AccountService {
  createLocalAccount(input: CreateLocalAccountInput): Promise<Outcome<AccountRecord>>;
  authenticateLocalAccount(input: LocalAccountAuthInput): Promise<Outcome<AuthenticatedSession>>;
  verifyPassword(accountId: string, password: string): Promise<boolean>;
  issueSession(accountId: string, method: AuthMethod, deviceId?: string): Promise<AuthenticatedSession>;
  getActiveSession(sessionRef: string, now: Date): Promise<AuthenticatedSession | null>;
}

interface DeviceTokenService {
  enrollDevice(input: EnrollDeviceInput): Promise<Outcome<DeviceEnrollment>>;
  authenticateDeviceToken(input: { ctx: OperationContext; token: string }): Promise<Outcome<AuthenticatedSession>>;
  revokeDevice(input: RevokeDeviceInput): Promise<Outcome<DeviceRecord>>;
  isDeviceActive(deviceId: string, now: Date): Promise<boolean>;
}

interface OidcAuthorizationStore {
  begin(providerId: string, purpose: OidcAuthorizationPurpose, browserBinding: string, sessionRef: string | undefined, now: Date): Promise<OidcAuthorizationStart>;
  consume(providerId: string, purpose: OidcAuthorizationPurpose, callback: OidcCallbackPayload, sessionRef: string | undefined, now: Date): Promise<Outcome<{ authorizationId: string; accountRef?: string }>>;
}

interface OidcRelyingParty {
  beginOidcAuthorization(input: BeginOidcAuthorizationInput): Promise<Outcome<OidcAuthorizationStart>>;
  authenticateOidcCallback(input: OidcAuthInput): Promise<Outcome<AuthenticatedSession>>;
  linkOidcSubject(input: LinkOidcInput): Promise<Outcome<OidcLinkRecord>>;
  verifyCallback(providerId: string, callback: OidcCallbackPayload): Promise<Outcome<{ providerId: string; subject: string }>>;
}

interface SecondFactorService {
  enrollSecondFactor(input: EnrollSecondFactorInput): Promise<Outcome<SecondFactorRecord>>;
  revokeSecondFactor(input: RevokeSecondFactorInput): Promise<Outcome<SecondFactorRecord>>;
  verifyOwnerSecondFactor(accountId: string, proof: SecondFactorProof | undefined, now: Date): Promise<Outcome<{ secondFactorId: string }>>;
}

interface TenantRegistry {
  provisionTenantWiki(input: ProvisionTenantWikiInput): Promise<Outcome<TenantWikiRecord>>;
  getTenantRecord(input: GetTenantRecordInput): Promise<Outcome<TenantRecord>>;
  requestTenantDeletion(input: RequestTenantDeletionInput): Promise<Outcome<TenantRecord>>;
  finalizeTenantDeletion(input: FinalizeTenantDeletionInput): Promise<Outcome<TenantRecord>>;
}

interface EncryptionLiftService {
  liftWikiEncryption(input: LiftWikiEncryptionInput): Promise<Outcome<WikiEncryptionLift>>;
}

interface AclStore {
  readAclRow(tenantId: string, wikiId: string, accountId: string): Promise<AclRow | null>;
  upsertAclRow(input: SetWikiAclRowInput): Promise<Outcome<AclRow>>;
  removeAclRow(input: RevokeWikiAclRowInput): Promise<Outcome<AclRemoval>>;
  getAclRow(input: GetAclRowInput): Promise<Outcome<AclLookup>>;
  countOwners(tenantId: string, wikiId: string): Promise<number>;
}

interface Authorizer {
  resolveAuthority(input: ResolveAuthorityInput): Promise<Outcome<ResolvedAuthority>>;
  authorizeAction(input: AuthorizeActionInput): Promise<Outcome<AuthorizationDecision>>;
  requireRole(authority: ResolvedAuthority, action: WikiAction, now: Date): Promise<Outcome<ResolvedAuthority>>;
  canPerform(role: Role | 'capability_read' | 'capability_write', action: WikiAction): boolean;
  requiresEncryptionLift(authority: ResolvedAuthority, action: WikiAction): boolean;
}

interface RestoreAuthorityService {
  authorizeSystemRestore(input: AuthorizeSystemRestoreInput): Promise<Outcome<RestoreAuthorization>>;
  affectedWikiIdsComplete(record: RestoreAuthorityRecord, affectedWikiIds: string[]): boolean;
}

interface CapabilityGrantService {
  issueCapabilityGrant(input: IssueCapabilityGrantInput): Promise<Outcome<CapabilityGrantIssued>>;
  verifyCapabilityGrant(input: VerifyCapabilityGrantInput): Promise<Outcome<CapabilityGrantResolved>>;
  revokeCapabilityGrant(input: RevokeCapabilityGrantInput): Promise<Outcome<CapabilityGrantRecord>>;
}

interface CrossTenantBindingService {
  issueCrossTenantCapabilityBinding(input: IssueCrossTenantBindingInput): Promise<Outcome<CrossTenantCapabilityBindingIssued>>;
  verifyCrossTenantCapabilityBinding(input: VerifyCrossTenantBindingInput): Promise<Outcome<CrossTenantCapabilityBindingResolved>>;
  resolveCrossTenantTargetAuthority(input: { ctx: OperationContext; token: string; targetTenantId: string; targetWikiId: string; targetReference: string; scope: CapabilityBindingScope }): Promise<Outcome<ResolvedAuthority>>;
  revokeCrossTenantCapabilityBinding(input: RevokeCrossTenantBindingInput): Promise<Outcome<CrossTenantCapabilityBindingRecord>>;
}

interface KeyRecordStore {
  initializeWikiKey(input: InitializeWikiKeyInput): Promise<Outcome<KeyRecord>>;
  getKeyRecord(input: GetKeyRecordInput): Promise<Outcome<KeyRecord>>;
  markDestroyRequested(tenantId: string, wikiId: string, at: Date): Promise<KeyRecord>;
  destroyWikiKey(input: DestroyWikiKeyInput): Promise<Outcome<KeyRecord>>;
}

interface EscrowService {
  releaseEscrowKey(input: ReleaseEscrowKeyInput): Promise<Outcome<EscrowRelease>>;
}

interface RepositoryKeyService {
  issueRepositoryKeyCapability(input: IssueRepositoryKeyCapabilityInput): Promise<Outcome<ScopedRepositoryKeyCapability>>;
  redeemRepositoryKeyCapability(input: RedeemRepositoryKeyCapabilityInput): Promise<Outcome<RepositoryKeyMaterial>>;
  invalidateCapabilities(wikiId: string, at: Date): Promise<void>;
}

interface IdentityPort {
  createLocalAccount(input: CreateLocalAccountInput): Promise<Outcome<AccountRecord>>;
  authenticateLocalAccount(input: LocalAccountAuthInput): Promise<Outcome<AuthenticatedSession>>;
  authenticateDeviceToken(input: { ctx: OperationContext; token: string }): Promise<Outcome<AuthenticatedSession>>;
  beginOidcAuthorization(input: BeginOidcAuthorizationInput): Promise<Outcome<OidcAuthorizationStart>>;
  authenticateOidcCallback(input: OidcAuthInput): Promise<Outcome<AuthenticatedSession>>;
  linkOidcSubject(input: LinkOidcInput): Promise<Outcome<OidcLinkRecord>>;
  enrollDevice(input: EnrollDeviceInput): Promise<Outcome<DeviceEnrollment>>;
  revokeDevice(input: RevokeDeviceInput): Promise<Outcome<DeviceRecord>>;
  enrollSecondFactor(input: EnrollSecondFactorInput): Promise<Outcome<SecondFactorRecord>>;
  revokeSecondFactor(input: RevokeSecondFactorInput): Promise<Outcome<SecondFactorRecord>>;
  provisionTenantWiki(input: ProvisionTenantWikiInput): Promise<Outcome<TenantWikiRecord>>;
  getTenantRecord(input: GetTenantRecordInput): Promise<Outcome<TenantRecord>>;
  resolveAuthority(input: ResolveAuthorityInput): Promise<Outcome<ResolvedAuthority>>;
  authorizeAction(input: AuthorizeActionInput): Promise<Outcome<AuthorizationDecision>>;
  liftWikiEncryption(input: LiftWikiEncryptionInput): Promise<Outcome<WikiEncryptionLift>>;
  authorizeSystemRestore(input: AuthorizeSystemRestoreInput): Promise<Outcome<RestoreAuthorization>>;
  setWikiAclRow(input: SetWikiAclRowInput): Promise<Outcome<AclRow>>;
  revokeWikiAclRow(input: RevokeWikiAclRowInput): Promise<Outcome<AclRemoval>>;
  getAclRow(input: GetAclRowInput): Promise<Outcome<AclLookup>>;
  issueCapabilityGrant(input: IssueCapabilityGrantInput): Promise<Outcome<CapabilityGrantIssued>>;
  verifyCapabilityGrant(input: VerifyCapabilityGrantInput): Promise<Outcome<CapabilityGrantResolved>>;
  revokeCapabilityGrant(input: RevokeCapabilityGrantInput): Promise<Outcome<CapabilityGrantRecord>>;
  issueCrossTenantCapabilityBinding(input: IssueCrossTenantBindingInput): Promise<Outcome<CrossTenantCapabilityBindingIssued>>;
  verifyCrossTenantCapabilityBinding(input: VerifyCrossTenantBindingInput): Promise<Outcome<CrossTenantCapabilityBindingResolved>>;
  resolveCrossTenantTargetAuthority(input: { ctx: OperationContext; token: string; targetTenantId: string; targetWikiId: string; targetReference: string; scope: CapabilityBindingScope }): Promise<Outcome<ResolvedAuthority>>;
  revokeCrossTenantCapabilityBinding(input: RevokeCrossTenantBindingInput): Promise<Outcome<CrossTenantCapabilityBindingRecord>>;
  requestTenantDeletion(input: RequestTenantDeletionInput): Promise<Outcome<TenantRecord>>;
  finalizeTenantDeletion(input: FinalizeTenantDeletionInput): Promise<Outcome<TenantRecord>>;
}

interface KeyCustodyPort {
  initializeWikiKey(input: InitializeWikiKeyInput): Promise<Outcome<KeyRecord>>;
  getKeyRecord(input: GetKeyRecordInput): Promise<Outcome<KeyRecord>>;
  releaseEscrowKey(input: ReleaseEscrowKeyInput): Promise<Outcome<EscrowRelease>>;
  issueRepositoryKeyCapability(input: IssueRepositoryKeyCapabilityInput): Promise<Outcome<ScopedRepositoryKeyCapability>>;
  redeemRepositoryKeyCapability(input: RedeemRepositoryKeyCapabilityInput): Promise<Outcome<RepositoryKeyMaterial>>;
  destroyWikiKey(input: DestroyWikiKeyInput): Promise<Outcome<KeyRecord>>;
}

interface FaultInjector {
  // canonical fault point IDs only:
  // fault.identity.token_verify, fault.identity.grant_lookup, fault.identity.key_unwrap
  shouldFail(faultPoint: string, operation: string): boolean;
}

interface ProvisioningAdapter {
  createTenantDatabase(tenantId: string, region?: string): Promise<{ databaseId: string }>;
  dropTenantDatabase(databaseId: string): Promise<void>;
}

interface DeploymentProfileSource {
  validatedRegionPolicy(): { defaultRegion?: string; allowedRegions(profile: string): boolean };
}
```

## 4. Module responsibilities and invariants

- **`auth/accounts.ts`** — validates account input, hashes passwords with a
  memory-hard verifier, enforces unique normalized login, issues server-side
  sessions, rejects disabled accounts. `createLocalAccount` always creates
  `kind = local`; operator-kind accounts (`D-27` restore authority) are
  deployment-seeded internal principals only, never external signup. Sessions
  preserve `principal.accountKind`. Never logs or returns password material.
- **`auth/device-tokens.ts`** — generates opaque token bytes bounded by
  `device_token_bytes_max`, stores `tokenHash` only, verifies via
  `fault.identity.token_verify`, checks active/expiry state, revokes by account.
- **`auth/oidc-relying-party.ts` / `auth/oidc-authorization.ts`** —
  `beginOidcAuthorization` persists a single-use expiring `state`/`nonce` record
  bound to hashes of the presented `browserBinding` and, for `link`, the
  originating session/account. Callback verification consumes the matching
  record atomically (provider, purpose, state, browser binding, session/account,
  expiry) and verifies assertion claims (issuer, audience, signature, expiry);
  replay, expiry, cross-session or mismatched binding refuse `unauthenticated`.
  Maps `(providerId, subject)` to one account, refuses collision/link takeover
  with `forbidden`, and stores no provider tokens. State/nonce/browser
  binding/code/assertion are never logged or stored plaintext. No IdP endpoint
  exists in this module or service.
- **`auth/second-factor.ts`** — enrolls/revokes owner second-factor records with
  verifier material only; `verifyOwnerSecondFactor` returns
  `escrow_factor_required` when proof is missing/invalid or no active factor
  exists. Proofs are never logged.
- **`tenancy/tenant-registry.ts` / `provisioning.ts`** — enforces one wiki per
  tenant and one tenant database per tenant on the shared cluster (`D-12`);
  accepted `D-21` keeps that shape (revisit only if own-region/own-blast-radius
  trigger fires). Explicit/default level (`client_escrow_wrapped` default,
  backup-only until lifted per `D-25`); `client_escrow_wrapped` requires
  client `escrowWrappedKey` before an active key exists; `client_no_escrow`
  requires acknowledgement; optional `region` validated through the
  `deployment-licence`-owned validated deployment profile (no duplicated region
  list); compensating drop of tenant DB and control-plane rows on failure.
  `requestTenantDeletion` records local soft-delete only; `finalizeTenantDeletion`
  enforces `retention_window_days = 30` default configurable (`D-17`): before the
  window refuses `forbidden` with `subject = 'deletion.retention_window'` and no
  mutation; after window drops tenant DB/keys. Publication owns cross-tenant
  tombstone/revalidation and sweep-completion reporting (`D-29`); identity never
  claims global sweep completion.
- **`tenancy/encryption-lift.ts`** — `liftWikiEncryption` (`D-25`): owner-only
  (`wiki.lift_encryption`), both `confirmIrreversibleLift === true` and
  `acknowledgeLiftHazard === true`, only client-encrypted levels; converts
  wiki/key level to `public`, sets `repositoryKeySource = public_managed` with a
  fresh generation, clears escrow material, invalidates old client-level
  capabilities, records `liftId` irreversible; re-lift/already-public refuses
  `validation_error`. After lift normal public rules apply; before lift
  `authorizeAction`/consumers refuse `encryption_lift_required`.
- **`authority/acl.ts` / `authorizer.ts`** — ACL store in the tenant DB; missing
  row yields `wiki_not_found` for authority and `row: null,
  defaultVisibility: 'private'` for lookup (`D-08`). `getTenantRecord` and
  `getAclRow` are owner-only reads; `getKeyRecord` is metadata for any visible
  wiki role. Role matrix: viewer read; editor read/write; owner all including
  `wiki.publish`, `wiki.index`, `wiki.reference`, `wiki.cite`,
  `wiki.vector_egress`, `wiki.lift_encryption`, `key.repository`; capability
  read maps to viewer, capability write to editor, never owner-only actions.
  `authorizeAction` revalidates authority reference, session/grant and ACL row
  on every call and applies the `D-25` encryption gate: client-encrypted public/
  index/reference/cite/vector actions return `encryption_lift_required`.
- **`authority/restore-authority.ts`** — `D-27` `authorizeSystemRestore`
  requires an operator-kind session (deployment-seeded), `restoreId`, and
  non-empty unique `affectedWikiIds`; malformed/empty/duplicate input refuses
  `validation_error`; returns and persists `RestoreAuthorization`/
  `RestoreAuthorityRecord` covering the exact set, allowing cross-tenant restore
  only via this system/operator authority. Local-owner, uncovered (requested
  wiki not covered/unknown under valid restore authority), expired (expired or
  revoked restore authority/context for the same `restoreId`) or non-operator
  restore requests refuse `forbidden` with `subject: 'restore.authority'` and
  no mutation; an active authority for the same `restoreId`/set is idempotent.
  Missing/invalid credentials remain `unauthenticated`. Missing ACL remains
  private; quarantine enforcement is authority-independent until reconcile;
  cross-tenant DB transaction atomicity is not claimed.
- **`capability/grants.ts`** — opaque token hashing,
  `capability_token_bytes_max` bound, server-side row state, expiry via injected
  clock, provable revoked rows, hash-index lookup with
  `fault.identity.grant_lookup` fail-closed. Token bytes never persisted/logged.
- **`capability/cross-tenant-bindings.ts`** — `D-26` explicit target bindings:
  owner authority on source wiki (and source level must be `public`, else
  `encryption_lift_required`), exact `targetTenantId`/`targetWikiId`/literal
  `targetReference` (wildcard/empty refused), `interlink.reference` or
  `interlink.live_pull` scope; opaque token hash stored; verify requires exact
  token + target + scope (`capability_invalid` on mismatch, `capability_revoked`
  on revoked/expired); revoke retains row/timestamps; no tenant enumeration, no
  stateless JWT, publication gate remains publication-owned.
- **`keys/key-records.ts` / `escrow.ts`** — immutable per-wiki level (until
  `liftWikiEncryption`); `initializeWikiKey` requires owner/provisioning authority
  bound to `tenantId`/`wikiId`, requires `escrowWrappedKey` iff
  `client_escrow_wrapped`, requires no-escrow acknowledgement for
  `client_no_escrow`; key records carry `repositoryKeyId`,
  `repositoryKeySource` (`client_owned`/`public_managed`) and
  `repositoryKeyGeneration`; `releaseEscrowKey` requires owner role + active
  second factor + `fault.identity.key_unwrap`; server never decrypts.
  `destroyWikiKey` before window refuses `forbidden` subject
  `deletion.retention_window` with no mutation; after window destroys escrow/
  repository material and invalidates capabilities; key access thereafter
  `key_unavailable`. `EX-01` covers `client_no_escrow`.
- **`keys/repository-keys.ts`** — `D-28` per-wiki hierarchy (deployment/
  repository master key + per-wiki key). `issueRepositoryKeyCapability` requires
  owner `key.repository` authority, active key, and for `client_escrow_wrapped`
  the `secondFactor` field carrying the active owner second-factor proof; public
  uses explicit `public_managed`; returns opaque scoped handle with no raw key.
  Backup/service-api callers that write, verify or prune a repository must carry
  owner `key.repository` authority and forward `secondFactor` for
  `client_escrow_wrapped`; they never bypass the owner/second-factor gate.
  `redeemRepositoryKeyCapability` requires `surface: 'internal'` (HTTP
  `forbidden`, MCP `mcp_not_available`), exact capability/wiki/operation/active
  key, fault-closed `key_unwrap`; returns in-memory `RepositoryKeyMaterial`
  never logged or API-enveloped. Lift/destroy/rotation invalidates capabilities.
- **`logging/redacted-events.ts`** — emits structured logs with canonical fields
  and detail bounded by `log_detail_bytes_max`.
- **`storage/*`** — control-plane and tenant-DB adapters; tenant routing uses the
  resolved `tenantId` and rejects mismatched wiki/tenant (`wiki_not_found`).
  `databaseId` is opaque and never a raw host path/DSN in logs or errors.

**State transitions:**

- `TenantRecord`: `provisioning → active → deletion_requested → deleted`;
  `finalizeTenantDeletion` before `retention_window_days` (default 30,
  configurable, `D-17`) refuses `forbidden` subject `deletion.retention_window`;
  after window hard-deletes; publication owns tombstone/sweep completion
  (`D-29`).
- `DeviceRecord`: `active → revoked`; expired tokens fail auth `unauthenticated`.
- `SecondFactorRecord`: `active → revoked`.
- `OidcAuthorizationRecord`: `issued → consumed` atomically; expired/replayed/
  cross-session attempts refuse `unauthenticated`.
- `CapabilityGrantRecord`: `active → revoked` on revoke or expiry at verify.
- `CrossTenantCapabilityBindingRecord`: `active → revoked`; expiry invalid at
  verify; exact target/scope match required (`D-26`).
- `RestoreAuthorityRecord`: `active` covering exact `affectedWikiIds` (`D-27`).
- `KeyRecord`: `active → pending_destroy → destroyed`; level transitions from
  client-encrypted to `public` only through irreversible `liftWikiEncryption`
  (`D-25`); hierarchy metadata `D-28`.
- `AclRow`: upsert changes role/timestamp; invariant at least one owner for
  active wiki; removal of last owner refused; missing row reads private under
  all restore/quarantine states.

## 5. Validation order and refusal contract

Deterministic order for every operation (matching `detailed-plan.md` §2):

1. context/input shape: required/extra keys, types, enums, bounds, context ids
   over `correlation_id_bytes_max` → `validation_error`; body over
   `json_request_body_bytes_max` → `payload_too_large`; token fields use their
   token refusal (device token → `unauthenticated`, capability token →
   `capability_invalid`);
2. surface guard: every `IdentityPort`/`KeyCustodyPort` operation (mutations and
   security-configuration reads/verifications) with `surface: 'mcp'` →
   `mcp_not_available`; external adapters derive `http`/`mcp` and reject
   caller-supplied `internal` (`D-24`, accepted);
3. rate limiter on every operation (`rate_limit_requests_per_minute` baseline)
   → `rate_limited`;
4. credential/session/authorization-start/assertion verification →
   `unauthenticated` (including OIDC single-use state/nonce/browser-binding and
   link session/account mismatch, replay or expiry);
5. tenant/wiki resolution/visibility → `wiki_not_found`;
6. authority/role/scope (including revalidation, owner/provisioning authority
   for `initializeWikiKey`, operator-kind check for `authorizeSystemRestore`) →
   `forbidden`, or `unauthenticated`/`capability_revoked` for invalidated
   reference;
7. state/domain checks → `key_unavailable`, `escrow_factor_required`,
   `encryption_lift_required` (client-encrypted public/index/reference/cite/
   vector actions and client-encrypted cross-tenant binding issuance),
   `validation_error` (duplicate login/invalid reference, missing escrow blob,
   missing hazard/lift confirmations, already-public lift, empty/duplicate
   affectedWikiIds/wildcard target), `forbidden` (last owner/lifecycle, pre-window
   finalization/destroy with `subject: 'deletion.retention_window'`, HTTP
   repository key redemption, local-owner/uncovered/expired/non-operator restore
   requests with `subject: 'restore.authority'`);
8. canonical fault seam, `request_timeout_seconds` deadline and commit → fail
   closed (`fault.identity.token_verify` and `fault.identity.grant_lookup` →
   `internal_error`; `fault.identity.key_unwrap` → `key_unavailable`);
   unexpected adapter/timeout errors → `internal_error`.

Canonical refusal names emitted by this component are only:
`validation_error`, `unauthenticated`, `forbidden`, `wiki_not_found`,
`encryption_lift_required`, `capability_invalid`, `capability_revoked`,
`key_unavailable`, `escrow_factor_required`, `rate_limited`,
`payload_too_large`, `mcp_not_available`, `internal_error`. No other refusal
name is invented or emitted; HTTP mapping is canonical.

**Structured log fields (required):** `level`, `subsystem`
(`identity-tenancy`), `event`, `operation`, `refusal` (present on every refusal),
`correlationId`/`requestId`, `subject` and/or `field`, and redacted `detail`
bounded by `log_detail_bytes_max`. Refusals log at `warn`; `internal_error` logs
at `error`. Success audit events use the same shape without `refusal`. **Never
logged:** passwords, device tokens or hashes, capability/binding tokens or
hashes, OIDC state/nonce/browser binding/codes/assertions/tokens, second-factor
proofs/verifiers, escrow wrapped blobs, raw repository key material, plaintext
key material, raw session refs, raw database locators/host paths/DSNs, request
bodies, and stack traces to clients.

**No-mutation/no-throw:** every refusal returns before commit or rolls back
transactional work; the refusal outcome does not mutate any store and no
exception escapes an operation (unexpected errors convert to `internal_error`
with a redacted log). This is asserted for every malformed case in
`unit-tests.md`.

## 6. Happy-path and malformed behavior summary

- **Happy path:** create account → authenticate local/device → OIDC
  `beginOidcAuthorization` then callback/link → provision tenant/wiki (one DB,
  owner ACL, escrow blob for `client_escrow_wrapped` or explicit `public`) →
  resolve authority → authorize action (client-encrypted public actions refuse
  `encryption_lift_required`; owner can `liftWikiEncryption` with confirmations
  to irreversibly convert to `public`) → within-wiki capability issue/verify/
  revoke or cross-tenant interlink binding issue/verify/revoke → enroll/verify
  second factor → release escrow or issue/redeem scoped repository capability
  for backup → operator `authorizeSystemRestore` for restore authority →
  request/finalize tenant deletion after the 30-day default window.
- **Malformed/invalid:** missing/extra keys, wrong types/enums, over-deep
  shapes, oversize fields/tokens/escrow blob/context (body over bound
  `payload_too_large`), bad/replayed/expired OIDC authorization state, missing
  escrow material/no-escrow acknowledgement/lift confirmations, pre-window
  finalization (`forbidden` subject `deletion.retention_window`), local-owner/
  uncovered/expired/non-operator restore authorization (`forbidden` subject
  `restore.authority`), wildcard/empty cross-tenant targets, wrong surface/
  origin, invalid state/authority/tenant, or rate-limit breach all return the
  canonical refusal before mutation, emit one redacted structured log, and do
  not throw. A missing ACL row always behaves as private (`wiki_not_found` /
  `row: null` with `defaultVisibility: 'private'`), including during restore/
  quarantine.

## 7. Attack-vector mapping

| Global vector | Implementation controls in this component | Cases |
| --- | --- | --- |
| `AV-01` | Redacted logs/errors, hashed tokens/passwords/OIDC auth-start/binding state, wrapped-only escrow with required client blob and owner/provisioning authority, repository key hierarchy with scoped capability and no raw key logging/envelope, opaque database locators | IDT-UT-07, IDT-UT-08, IDT-UT-11, IDT-UT-13, IDT-UT-18, IDT-UT-23, IDT-UT-31, IDT-UT-35, IDT-UT-36, IDT-UT-37, IDT-UT-40, IDT-UT-43, IDT-UT-56, IDT-UT-64, IDT-UT-67, IDT-UT-73, IDT-UT-74, IDT-UT-75, IDT-UT-78, IDT-UT-79, IDT-UT-80, IDT-UT-81, IDT-UT-82, IDT-UT-83, IDT-UT-84, IDT-UT-85, IDT-UT-86, IDT-UT-03; IDT-IT-34 |
| `AV-02` | Tenant DB derived from resolved `tenantId`, wiki/tenant match check, `wiki_not_found` non-disclosure, owner-only reads, last-owner invariant, compensation, owner/provisioning key authority, cross-tenant binding exact target rules | IDT-UT-04, IDT-UT-05, IDT-UT-06, IDT-UT-41, IDT-UT-42, IDT-UT-44, IDT-UT-45, IDT-UT-46, IDT-UT-50–53, IDT-UT-55, IDT-UT-63, IDT-UT-64, IDT-UT-65, IDT-UT-66, IDT-UT-67, IDT-UT-68, IDT-UT-69, IDT-UT-70, IDT-UT-71, IDT-UT-72, IDT-UT-76, IDT-UT-80, IDT-UT-83, IDT-UT-87; IDT-IT-05, IDT-IT-23, IDT-IT-24, IDT-IT-36, IDT-IT-39, IDT-IT-41, IDT-IT-42, IDT-IT-44 |
| `AV-03` | Client-encrypted wikis backup-only; `authorizeAction` and consumers return `encryption_lift_required` until irreversible owner lift (`D-25`) | IDT-UT-48, IDT-UT-86, IDT-UT-87; IDT-IT-46 |
| `AV-04` | Client-encrypted wikis not indexed; explicit `D-25` lift before public/index rules; public level explicit `public_managed` | IDT-UT-48, IDT-UT-86; IDT-IT-46 |
| `AV-05` | Server-side within-wiki and cross-tenant binding rows, opaque hash lookup, `capability_invalid`/`capability_revoked`, fail-closed lookup fault, immediate revocation, rate-limited reads/revocations | IDT-UT-06, IDT-UT-10, IDT-UT-49, IDT-UT-56–66; IDT-IT-10, IDT-IT-11, IDT-IT-12, IDT-IT-25, IDT-IT-27, IDT-IT-31, IDT-IT-42, IDT-IT-45 |
| `AV-06` | Client-encrypted publication blocked until owner lift confirmation (`D-25`); role/lifecycle authorization | IDT-UT-48, IDT-UT-86, IDT-UT-87; IDT-IT-46 |
| `AV-07` | Tenant deletion local soft-delete; pre-window `forbidden` subject `deletion.retention_window`; post-window DB drop/key destruction (`D-17`); publication-owned tombstone (`D-29`) | IDT-UT-69, IDT-UT-70, IDT-UT-71, IDT-UT-72; IDT-IT-17, IDT-IT-44 |
| `AV-12` | Missing ACL row → `wiki_not_found` / `defaultVisibility: private`; no ACL synthesis; operator restore authority covering affected wikis (`D-27`); missing ACL private under restore/quarantine | IDT-UT-04, IDT-UT-46, IDT-UT-55, IDT-UT-67, IDT-UT-68; IDT-IT-09, IDT-IT-37, IDT-IT-41 |
| `AV-16` | Per-device opaque hashed tokens, revocation immediate, OIDC authorization-start single-use state/nonce/browser-binding and assertion checks, enrollment/auth rate limits, fail-closed token fault | IDT-UT-05, IDT-UT-10, IDT-UT-14, IDT-UT-16, IDT-UT-17, IDT-UT-19, IDT-UT-21, IDT-UT-22, IDT-UT-24, IDT-UT-25, IDT-UT-27, IDT-UT-28, IDT-UT-29, IDT-UT-30, IDT-UT-31–34; IDT-IT-06, IDT-IT-20, IDT-IT-21, IDT-IT-22, IDT-IT-26, IDT-IT-32, IDT-IT-40, IDT-IT-45 |
| `AV-17` | All-operation MCP surface guard returns `mcp_not_available` before lookup/mutation; external adapters derive `http`/`mcp` and reject caller-supplied `internal` (`D-24`) | IDT-UT-01, IDT-UT-19, IDT-UT-76; IDT-IT-30, IDT-IT-39 |
| `AV-10` | Shape/type/extra-key/depth/oversize/context/log bounds, body-bound `payload_too_large`, rate limits across all ports, wildcard/empty target refusal, no uncaught throw/unhandled rejection | IDT-UT-02, IDT-UT-03, IDT-UT-07, IDT-UT-10, IDT-UT-16, IDT-UT-30, IDT-UT-32, IDT-UT-34, IDT-UT-39, IDT-UT-44, IDT-UT-57, IDT-UT-59, IDT-UT-63, IDT-UT-65, IDT-UT-66, IDT-UT-68, IDT-UT-75, IDT-UT-83, IDT-UT-85, IDT-UT-87; IDT-IT-19, IDT-IT-20, IDT-IT-33, IDT-IT-38, IDT-IT-45 |
