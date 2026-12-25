# L2 — `identity-tenancy` interface contract

**Component:** `identity-tenancy` (prefix `IDT`, wave 0)
**Provides:** `IdentityPort`, `KeyCustodyPort`
**Consumes:** nothing
**Authority:** Canonical facts live in `strata/canonical/contracts.json`,
`refusals.json`, `limits.json`, `registry.json`, and `decisions.json`; binding
rulings live in `strata/L1/decisions.md`. This document defines the boundary
surface within those facts and does not restate the censuses.

## 1. Boundary and goals

`identity-tenancy` is the authority and custody boundary for Zodiac:

- **Wiki is tenancy.** A wiki is the tenancy unit; each `Tenant` has one
  database on the shared cluster (`D-12`, `D-21` accepted), per-tenant/per-wiki
  data keys and an optional region from the `deployment-licence` validated
  deployment profile. In P1 each tenant maps one-to-one to one wiki ("wiki =
  tenancy"); per-tenant instances are not provisioned unless the `D-21` revisit
  trigger (own region and own blast radius) fires.
- **Local accounts and per-device tokens.** Local accounts are created,
  authenticated with a memory-hard password verifier, and issue opaque
  per-device tokens shown once and stored only as hashes. Revoking a device
  takes effect on the next authentication. Operator accounts used for system
  restore authority are deployment-seeded internal principals, never created
  through external HTTP/MCP signup.
- **OIDC as a relying party only.** OIDC providers are configured relying-party
  clients; Zodiac ships no identity provider, issues no OIDC assertions, and
  never stores provider refresh/access tokens. `beginOidcAuthorization` persists
  a single-use expiring `state`/`nonce` record bound to the originating browser
  binding (and to the account/session for `link`); callbacks consume it once and
  refuse replay, expiry and cross-session/mismatched-binding use.
- **Stateful capability links and cross-tenant bindings.** Capability links are
  opaque bearer tokens backed by server-side grant rows. Unknown, malformed or
  tampered tokens are `capability_invalid`; rows that are revoked or expired are
  `capability_revoked`. Stateless JWT trust is refused (`D-11`). Under `D-26`,
  identity owns explicit cross-tenant capability grant-row bindings for
  published-wiki interlink: issue/bind to an exact target tenant/wiki/reference,
  verify by opaque token and exact target scope, and revoke provably; no
  wildcard target, no stateless JWT, and no publication-gate replacement.
- **Per-wiki key custody, escrow and backup key hierarchy.** Each wiki has an
  explicit encryption level from canonical `encryptionLevels`: `client_no_escrow`,
  `client_escrow_wrapped` (default) or `public` (`D-02`). The server cannot
  decrypt client-encrypted levels; `client_escrow_wrapped` releases only
  escrow-wrapped material to the owner after the owner's second factor.
  `client_no_escrow` key loss is the accepted hazard `EX-01`.
  `client_escrow_wrapped` provisioning and `initializeWikiKey` require
  client-supplied wrapped escrow material (`escrowWrappedKey`); no active key
  record may claim `escrowPresent: true` without a stored blob. `initializeWikiKey`
  requires owner/provisioning authority bound to the tenant/wiki. Under `D-28`,
  `KeyCustodyPort` owns the per-wiki repository key hierarchy (deployment/
  repository master key plus per-wiki key) and scoped encryption/decryption
  key-material capabilities for backup; client-side levels remain client-owned
  and Zodiac makes no claim of server decryption of client content, escrow
  release requires the owner's second factor, public-level handling is explicit
  (`public_managed`), and raw keys are never logged or placed in API envelopes.
- **Client-encrypted wikis are backup-only (`D-25`).** `client_no_escrow` and
  `client_escrow_wrapped` wikis are backup/restore-only and client-owned for
  vector indexing; Zodiac does not index them privately or externally, store or
  compute vectors, publish, reference, cite, discover or egress vectors for
  them until encryption is lifted. Attempts return canonical
  `encryption_lift_required`. `liftWikiEncryption` is the explicit owner-only,
  hazard/irreversibility-confirmed operation that converts the wiki and key
  record to `public`, after which normal public-level rules apply.
- **Tenant provisioning contract.** Provisioning creates the tenant record,
  the tenant database, the wiki, the owner ACL row and the initial key record
  with compensation so a failure leaves no orphan tenant boundary. `region` is
  optional and validated against the `deployment-licence`-owned deployment
  profile; `identity-tenancy` stores and echoes the selected value only and does
  not duplicate region configuration.
- **Restore posture and operator restore authority.** A missing ACL row grants
  no authority and reads private (`D-08`); it never defaults public. Under
  `D-27`, `authorizeSystemRestore` requires a system/operator principal and
  returns a scoped restore authorization covering every affected wiki, so
  backup/catalog/publication/service-api can close public gates and quarantine
  all affected wikis before restored data becomes visible; quarantine remains
  authority-independent until reconciliation and cross-tenant DB transaction
  atomicity is not claimed. Local-owner, uncovered, expired or non-operator
  restore requests refuse canonical `forbidden` with
  `subject: 'restore.authority'` (missing/invalid credentials remain
  `unauthenticated`; malformed/empty/duplicate input remains `validation_error`).
- **Deletion retention and tombstone boundary.** Under `D-17`,
  `retention_window_days = 30` default configurable; tenant deletion is a
  truthful soft-delete window followed by hard-delete (tenant database drop) and
  key destruction. Under `D-29`, publication owns the durable cross-tenant
  deletion tombstone and revalidation/tombstone-propagation state; identity
  records local deletion state and never claims tombstone propagation or global
  sweep completion.

Out of scope: the publication flag and publication transitions (owned by
`publication`), catalog visibility tiers with external private exclusion (no
count floor) and client-encrypted backup-only indexing (`catalog`, `D-23`,
`D-25`), backup repository formatting and snapshot writes (`backup`), Gnosis
state (the engine is authority), and external HTTP/MCP route enumeration
(`service-api`, ruled by `D-24`: HTTP JSON API is canonical, non-security MCP
tools exist, and identity/security-configuration operations fail closed with
`mcp_not_available`; external adapters derive `http`/`mcp` and reject
caller-supplied `internal`).

## 2. Use cases

| Use case | Flow | Boundary |
| --- | --- | --- |
| UC-1 Create account and device | `createLocalAccount` → `authenticateLocalAccount` → `enrollDevice` → `authenticateDeviceToken` | Local accounts, per-device tokens |
| UC-2 OIDC relying-party sign-in | `beginOidcAuthorization(purpose=login)` → `authenticateOidcCallback`; account linking uses `beginOidcAuthorization(purpose=link, sessionRef)` → `linkOidcSubject` | Relying party only; no IdP; single-use expiring state/nonce bound to browser/session |
| UC-3 Provision a wiki tenant | `provisionTenantWiki` chooses explicit level (default `client_escrow_wrapped`, backup-only until lifted), supplies `escrowWrappedKey` iff resolved level is `client_escrow_wrapped`, optional region from the `deployment-licence` validated profile, owner ACL and key record | D-02, D-12, D-21 accepted, D-25, D-28 |
| UC-4 Resolve and authorize | `resolveAuthority` then `authorizeAction` for a wiki action | Missing ACL reads private; client-encrypted public/index/reference/cite/vector actions refuse `encryption_lift_required` |
| UC-5 Share by capability link | `issueCapabilityGrant` → `verifyCapabilityGrant` → `revokeCapabilityGrant`; cross-tenant interlink bindings use `issueCrossTenantCapabilityBinding` → `verifyCrossTenantCapabilityBinding` → `revokeCrossTenantCapabilityBinding` | Stateful grant rows; provable revocation; explicit cross-tenant target binding (`D-26`); no stateless JWT |
| UC-6 Escrow recovery and backup key use | `enrollSecondFactor` → `releaseEscrowKey`; backup obtains scoped capability via `issueRepositoryKeyCapability` → `redeemRepositoryKeyCapability` | D-02, D-28; `escrow_factor_required`; server never logs or envelopes raw keys; public handling explicit (`public_managed`) |
| UC-7 No-escrow hazard and lift | Create at `client_no_escrow` with hazard acknowledgement; loss yields `key_unavailable`; `liftWikiEncryption` requires owner + hazard/irreversibility confirmations | `EX-01`, `D-25`; lift converts to `public` irreversibly |
| UC-8 Delete tenant | `requestTenantDeletion` (soft-delete) then `finalizeTenantDeletion` after the 30-day default/configurable window | `D-17`, `D-29`; before window `forbidden` subject `deletion.retention_window`; deletion proof is tenant DB drop after window; publication owns cross-tenant tombstone |
| UC-9 Restore with missing ACL | Operator `authorizeSystemRestore` covers every affected wiki; `resolveAuthority` / `getAclRow` after restore finds no row | `D-08`, `D-27`: system/operator authority, missing ACL reads private, quarantine authority-independent |
| UC-10 Security-configuration surface guard | Every `IdentityPort` / `KeyCustodyPort` operation (mutations and reads/verifications) invoked with `surface: 'mcp'` | `mcp_not_available`; HTTP JSON API canonical, non-security MCP only (`D-24`) |
| UC-11 Lift client encryption | `liftWikiEncryption` with owner authority + confirmations → key/wiki level `public`; subsequent normal public-level rules apply | `D-25`; irreversible; old client-level escrow/capabilities invalidated |

## 3. Provided and consumed surfaces

**Provided ports** (canonical IDs from `contracts.json` `providerPorts`):

- `IdentityPort` — authenticate principals, begin OIDC authorization-start
  state, resolve tenant/wiki authority, authorize actions, manage ACL rows,
  issue/verify/revoke within-wiki capability grants and cross-tenant interlink
  capability bindings, lift client encryption (`D-25`), authorize system
  restore authority (`D-27`), provision/observe/delete tenant wikis, manage
  accounts/devices/second factors/OIDC links, and operate tenant deletion
  lifecycle (`D-17`, `D-29`).
- `KeyCustodyPort` — initialize per-wiki key records, read metadata, release
  escrow-wrapped material through the owner-second-factor boundary, issue/redeem
  scoped repository key-material capabilities for backup (`D-28`) and destroy
  keys under the deletion lifecycle (`D-17`).

**Consumed ports:** none. `identity-tenancy` has no dependency edges and must
not import any sibling component.

## 4. Owned paths and planned modules

Design-phase owned directory: `strata/L2/identity-tenancy/` and its `L3/`.
Planned implementation module layout (design-only; no code is authored here):

```text
identity-tenancy/
  ports/identity-port.ts          public IdentityPort contract
  ports/key-custody-port.ts       public KeyCustodyPort contract
  auth/accounts.ts                local accounts, password verifier, sessions
  auth/device-tokens.ts           per-device enrollment, hashing, revocation
  auth/oidc-relying-party.ts      relying-party authorization start + callback/link, no IdP
  auth/oidc-authorization.ts      single-use expiring state/nonce/browser-binding store
  auth/second-factor.ts           second-factor enrollment/verification
  tenancy/tenant-registry.ts      tenant/wiki records, region, state machine
  tenancy/provisioning.ts         one-DB-per-tenant provisioning + compensation
  tenancy/encryption-lift.ts      liftWikiEncryption irreversible level conversion
  authority/acl.ts                ACL rows, missing-row private rule
  authority/authorizer.ts         role/scope matrix, authority revalidation
  authority/restore-authority.ts  system/operator restore authority covering affected wikis
  capability/grants.ts            stateful within-wiki grant rows, token issue/verify/revoke
  capability/cross-tenant-bindings.ts cross-tenant interlink binding issue/verify/revoke
  keys/key-records.ts             key record lifecycle, key hierarchy metadata
  keys/escrow.ts                  escrow wrap storage and second-factor release
  keys/repository-keys.ts         per-wiki repository key hierarchy + scoped capability
  logging/redacted-events.ts      canonical structured log emission
  storage/control-plane.ts        identity control-plane store adapter
  storage/tenant-db.ts            per-tenant database adapter and router
```

No sibling may read these internal modules; integration crosses only the port
surface below.

## 5. Public types and port operations

All operations return `Outcome<T>` (implemented as resolved promises on the
port surface: `Promise<Outcome<T>>`). A refusal carries exactly one canonical
refusal name from the subset owned by this component; HTTP status mapping is
owned by `strata/canonical/refusals.json` and applied by `service-api`.

```ts
export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly refusal: IdentityRefusalName;
      readonly field?: string;
      readonly subject?: string;
    };

export type IdentityRefusalName =
  | 'validation_error'
  | 'unauthenticated'
  | 'forbidden'
  | 'wiki_not_found'
  | 'encryption_lift_required'
  | 'capability_invalid'
  | 'capability_revoked'
  | 'key_unavailable'
  | 'escrow_factor_required'
  | 'rate_limited'
  | 'payload_too_large'
  | 'mcp_not_available'
  | 'internal_error';

export type Surface = 'http' | 'mcp' | 'internal';

export interface OperationContext {
  readonly requestId: string;    // bounded by correlation_id_bytes_max
  readonly correlationId: string; // bounded by correlation_id_bytes_max
  readonly surface: Surface;     // external adapters derive http/mcp; internal is not caller-supplied
}

export type EncryptionLevel =
  | 'client_no_escrow'
  | 'client_escrow_wrapped'
  | 'public';

export type AccountKind = 'local' | 'operator';
export type Role = 'owner' | 'editor' | 'viewer';
export type AuthMethod = 'device_token' | 'local_password' | 'oidc';
export type CapabilityScope = 'read' | 'write';
export type CapabilityBindingScope = 'interlink.reference' | 'interlink.live_pull';
export type SecondFactorMethod = 'totp' | 'webauthn' | 'recovery_code';
export type RepositoryKeyOperation =
  | 'repository.encrypt'
  | 'repository.decrypt'
  | 'repository.verify';
export type WikiAction =
  | 'wiki.read'
  | 'wiki.write'
  | 'wiki.manage_acl'
  | 'wiki.manage_capabilities'
  | 'wiki.publish'
  | 'wiki.index'
  | 'wiki.reference'
  | 'wiki.cite'
  | 'wiki.vector_egress'
  | 'wiki.lift_encryption'
  | 'wiki.delete'
  | 'key.recover'
  | 'key.repository'
  | 'key.destroy';
```

### 5.1 Identity records

```ts
export interface AccountRecord {
  readonly accountId: string;
  readonly login: string;
  readonly displayName?: string;
  readonly kind: AccountKind; // 'operator' accounts are deployment-seeded internal only
  readonly state: 'active' | 'disabled';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface Principal {
  readonly accountId: string;
  readonly accountKind: AccountKind;
  readonly authMethod: AuthMethod;
  readonly deviceId?: string;
}

export interface AuthenticatedSession {
  readonly sessionRef: string; // opaque server-side session reference; not a JWT
  readonly principal: Principal;
  readonly expiresAt: string;
}

export interface DeviceRecord {
  readonly deviceId: string;
  readonly accountId: string;
  readonly label?: string;
  readonly state: 'active' | 'revoked';
  readonly createdAt: string;
  readonly lastUsedAt?: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
}

export interface DeviceEnrollment {
  readonly device: DeviceRecord;
  readonly deviceToken: string; // returned once; never logged or stored plaintext
}

export interface SecondFactorRecord {
  readonly secondFactorId: string;
  readonly accountId: string;
  readonly method: SecondFactorMethod;
  readonly state: 'active' | 'revoked';
  readonly createdAt: string;
  readonly revokedAt?: string;
}

export interface SecondFactorProof {
  readonly method: SecondFactorMethod;
  readonly proof: string; // never logged
}

export interface OidcLinkRecord {
  readonly providerId: string;
  readonly subject: string; // provider subject; never logged
  readonly accountId: string;
  readonly linkedAt: string;
}

export type OidcAuthorizationPurpose = 'login' | 'link';

export interface OidcCallbackPayload {
  readonly code: string;          // never logged
  readonly state: string;         // single-use; never logged
  readonly browserBinding: string; // opaque per-attempt binding; never logged
}

export interface OidcAuthorizationStart {
  readonly authorizationId: string;
  readonly providerId: string;
  readonly purpose: OidcAuthorizationPurpose;
  readonly state: string; // single-use opaque state; never logged
  readonly nonce: string; // single-use opaque nonce; never logged
  readonly expiresAt: string;
}
```

### 5.2 Tenancy, authority and ACL records

```ts
export interface TenantWikiRecord {
  readonly tenantId: string;
  readonly wikiId: string;
  readonly ownerAccountId: string;
  readonly encryptionLevel: EncryptionLevel;
  readonly region?: string;
  readonly keyId: string;
  readonly state: 'active';
  readonly createdAt: string;
}

export interface TenantRecord {
  readonly tenantId: string;
  readonly wikiId: string;
  readonly region?: string;
  readonly databaseId: string; // opaque locator; never a host path or DSN
  readonly state: 'provisioning' | 'active' | 'deletion_requested' | 'deleted';
  readonly createdAt: string;
  readonly deletionRequestedAt?: string;
  readonly deletedAt?: string;
}

export interface WikiEncryptionLift {
  readonly wikiId: string;
  readonly tenantId: string;
  readonly previousLevel: 'client_no_escrow' | 'client_escrow_wrapped';
  readonly level: 'public';
  readonly keyId: string;
  readonly repositoryKeyId: string;
  readonly liftId: string;
  readonly liftedAt: string;
  readonly irreversible: true;
}

export interface RestoreAuthorization {
  readonly restoreAuthorityId: string;
  readonly restoreId: string;
  readonly affectedWikiIds: readonly string[]; // exact set covered
  readonly authorityKind: 'system_operator';
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly state: 'active';
}

export interface ResolvedAuthority {
  readonly authorityRef: string; // opaque server-side reference; revalidated
  readonly principalId: string;
  readonly tenantId: string;
  readonly wikiId: string;
  readonly role: Role;
  readonly encryptionLevel: EncryptionLevel;
  readonly authMethod: AuthMethod;
  readonly capabilityGrantId?: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface AuthorizationDecision {
  readonly allowed: true;
  readonly action: WikiAction;
  readonly tenantId: string;
  readonly wikiId: string;
}

export interface AclRow {
  readonly wikiId: string;
  readonly accountId: string;
  readonly role: Role;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly grantedBy: string;
}

export interface AclLookup {
  readonly wikiId: string;
  readonly accountId: string;
  readonly row: AclRow | null;
  readonly defaultVisibility: 'private';
}

export interface AclRemoval {
  readonly wikiId: string;
  readonly accountId: string;
  readonly removed: boolean;
}
```

### 5.3 Capability grant records

```ts
export interface CapabilityGrantRecord {
  readonly grantId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly scope: CapabilityScope;
  readonly state: 'active' | 'revoked';
  readonly issuedByAccountId: string;
  readonly issuedAt: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
  readonly revokedByAccountId?: string;
}

export interface CapabilityGrantIssued {
  readonly grant: CapabilityGrantRecord;
  readonly token: string; // opaque, shown once; never logged or stored plaintext
}

export interface CapabilityGrantResolved {
  readonly grantId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly scope: CapabilityScope;
  readonly role: 'viewer' | 'editor';
  readonly authority: ResolvedAuthority;
}

export interface CrossTenantCapabilityBindingRecord {
  readonly bindingId: string;
  readonly sourceTenantId: string;
  readonly sourceWikiId: string;
  readonly targetTenantId: string;
  readonly targetWikiId: string;
  readonly targetReference: string; // exact literal target; never a wildcard
  readonly scope: CapabilityBindingScope;
  readonly state: 'active' | 'revoked';
  readonly issuedByAccountId: string;
  readonly issuedAt: string;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
  readonly revokedByAccountId?: string;
}

export interface CrossTenantCapabilityBindingIssued {
  readonly binding: CrossTenantCapabilityBindingRecord;
  readonly token: string; // opaque, shown once; never logged or stored plaintext
}

export interface CrossTenantCapabilityBindingResolved {
  readonly binding: CrossTenantCapabilityBindingRecord;
  readonly verifiedAt: string;
}
```

### 5.4 Key custody records

```ts
export type RepositoryKeySource = 'client_owned' | 'public_managed';

export interface KeyRecord {
  readonly keyId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly level: EncryptionLevel;
  readonly state: 'active' | 'pending_destroy' | 'destroyed';
  readonly escrowPresent: boolean;
  readonly repositoryKeyId: string;
  readonly repositoryKeySource: RepositoryKeySource;
  readonly repositoryKeyGeneration: number;
  readonly createdAt: string;
  readonly destroyRequestedAt?: string;
  readonly destroyedAt?: string;
}

export interface EscrowRelease {
  readonly keyId: string;
  readonly wikiId: string;
  readonly level: 'client_escrow_wrapped';
  readonly wrappedKey: string; // opaque wrapped material; never logged
  readonly releasedAt: string;
}

export interface ScopedRepositoryKeyCapability {
  readonly capabilityId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly level: EncryptionLevel;
  readonly operation: RepositoryKeyOperation;
  readonly keyId: string;
  readonly repositoryKeyId: string;
  readonly repositoryKeySource: RepositoryKeySource;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface RepositoryKeyMaterial {
  readonly capabilityId: string;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly level: EncryptionLevel;
  readonly operation: RepositoryKeyOperation;
  readonly keyId: string;
  readonly repositoryKeyId: string;
  readonly keyMaterial: string; // in-process only; never logged or placed in API envelopes
}
```

### 5.5 `IdentityPort` operations

```ts
export interface IdentityPort {
  createLocalAccount(input: {
    ctx: OperationContext;
    login: string;
    password: string;
    displayName?: string;
  }): Promise<Outcome<AccountRecord>>; // always kind = 'local'; operator accounts are deployment-seeded only

  authenticateLocalAccount(input: {
    ctx: OperationContext;
    login: string;
    password: string;
  }): Promise<Outcome<AuthenticatedSession>>;

  authenticateDeviceToken(input: {
    ctx: OperationContext;
    token: string;
  }): Promise<Outcome<AuthenticatedSession>>;

  beginOidcAuthorization(input: {
    ctx: OperationContext;
    providerId: string;
    purpose: OidcAuthorizationPurpose;
    browserBinding: string; // opaque per-attempt binding echoed at callback
    sessionRef?: string; // required iff purpose = 'link'
  }): Promise<Outcome<OidcAuthorizationStart>>;

  authenticateOidcCallback(input: {
    ctx: OperationContext;
    providerId: string;
    callback: OidcCallbackPayload;
  }): Promise<Outcome<AuthenticatedSession>>;

  linkOidcSubject(input: {
    ctx: OperationContext;
    sessionRef: string;
    providerId: string;
    callback: OidcCallbackPayload;
  }): Promise<Outcome<OidcLinkRecord>>;

  enrollDevice(input: {
    ctx: OperationContext;
    sessionRef: string;
    label?: string;
  }): Promise<Outcome<DeviceEnrollment>>;

  revokeDevice(input: {
    ctx: OperationContext;
    sessionRef: string;
    deviceId: string;
  }): Promise<Outcome<DeviceRecord>>;

  enrollSecondFactor(input: {
    ctx: OperationContext;
    sessionRef: string;
    method: SecondFactorMethod;
    proof: string;
  }): Promise<Outcome<SecondFactorRecord>>;

  revokeSecondFactor(input: {
    ctx: OperationContext;
    sessionRef: string;
    secondFactorId: string;
  }): Promise<Outcome<SecondFactorRecord>>;

  provisionTenantWiki(input: {
    ctx: OperationContext;
    sessionRef: string;
    wikiName: string;
    encryptionLevel?: EncryptionLevel; // default client_escrow_wrapped
    acknowledgeNoEscrowHazard?: boolean; // must be true for client_no_escrow
    escrowWrappedKey?: string; // required iff resolved level = client_escrow_wrapped
    region?: string; // validated by deployment-licence region-policy seam
  }): Promise<Outcome<TenantWikiRecord>>;

  // Owner-only read: requires owner authority matching tenantId.
  getTenantRecord(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    tenantId: string;
  }): Promise<Outcome<TenantRecord>>;

  resolveAuthority(input: {
    ctx: OperationContext;
    sessionRef: string;
    wikiId: string;
  }): Promise<Outcome<ResolvedAuthority>>;

  authorizeAction(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    action: WikiAction;
    resource?: string;
  }): Promise<Outcome<AuthorizationDecision>>; // client-encrypted wiki: public/index/reference/cite/vector actions -> encryption_lift_required

  // Owner-only, irreversible conversion of a client-encrypted wiki to public (D-25).
  liftWikiEncryption(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    wikiId: string;
    confirmIrreversibleLift: boolean; // must be true
    acknowledgeLiftHazard: boolean; // must be true
  }): Promise<Outcome<WikiEncryptionLift>>;

  // System/operator restore authority covering every affected wiki (D-27).
  // Local-owner, uncovered, expired or non-operator restore requests refuse
  // forbidden with subject 'restore.authority'; malformed input validation_error.
  authorizeSystemRestore(input: {
    ctx: OperationContext;
    sessionRef: string; // operator-kind account session (deployment-seeded)
    restoreId: string;
    affectedWikiIds: string[]; // non-empty unique exact set covering every affected wiki
  }): Promise<Outcome<RestoreAuthorization>>;

  setWikiAclRow(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    wikiId: string;
    accountId: string;
    role: Role;
  }): Promise<Outcome<AclRow>>;

  revokeWikiAclRow(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    wikiId: string;
    accountId: string;
  }): Promise<Outcome<AclRemoval>>;

  // Owner-only read: requires owner authority (`wiki.manage_acl`).
  getAclRow(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    wikiId: string;
    accountId: string;
  }): Promise<Outcome<AclLookup>>;

  issueCapabilityGrant(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    wikiId: string;
    scope: CapabilityScope;
    expiresAt?: string;
  }): Promise<Outcome<CapabilityGrantIssued>>;

  verifyCapabilityGrant(input: {
    ctx: OperationContext;
    wikiId: string;
    token: string;
  }): Promise<Outcome<CapabilityGrantResolved>>;

  revokeCapabilityGrant(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    wikiId: string;
    grantId: string;
  }): Promise<Outcome<CapabilityGrantRecord>>;

  // Post-freeze additive: verify exact cross-tenant binding token and return
  // purpose-bound read-only viewer ResolvedAuthority for target wiki (never
  // issuer impersonation; authoritative encryption level).
  resolveCrossTenantTargetAuthority(input: {
    ctx: OperationContext;
    token: string;
    targetTenantId: string;
    targetWikiId: string;
    targetReference: string;
    scope: CapabilityBindingScope;
  }): Promise<Outcome<ResolvedAuthority>>;

  // Cross-tenant interlink capability binding rows (D-26). Source must be an
  // owner-authorized public-level published wiki; target is exact tenant/wiki/
  // reference; publication gate remains owned by publication.
  issueCrossTenantCapabilityBinding(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    sourceWikiId: string;
    targetTenantId: string;
    targetWikiId: string;
    targetReference: string; // exact literal target; no wildcard
    scope: CapabilityBindingScope;
    expiresAt?: string;
  }): Promise<Outcome<CrossTenantCapabilityBindingIssued>>;

  verifyCrossTenantCapabilityBinding(input: {
    ctx: OperationContext;
    token: string; // opaque; stateful grant-row lookup; never stateless JWT
    targetTenantId: string;
    targetWikiId: string;
    targetReference: string;
    scope: CapabilityBindingScope;
  }): Promise<Outcome<CrossTenantCapabilityBindingResolved>>;

  revokeCrossTenantCapabilityBinding(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    sourceWikiId: string;
    bindingId: string;
  }): Promise<Outcome<CrossTenantCapabilityBindingRecord>>;

  requestTenantDeletion(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    tenantId: string;
  }): Promise<Outcome<TenantRecord>>; // local soft-delete state only; publication owns cross-tenant tombstone (D-29)

  // Before retention_window_days (default 30) elapsed: forbidden with subject
  // 'deletion.retention_window' and no mutation; after window drops tenant DB/key.
  finalizeTenantDeletion(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    tenantId: string;
  }): Promise<Outcome<TenantRecord>>;
}
```

### 5.6 `KeyCustodyPort` operations

```ts
export interface KeyCustodyPort {
  initializeWikiKey(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority; // owner/provisioning authority bound to tenantId/wikiId
    tenantId: string;
    wikiId: string;
    encryptionLevel: EncryptionLevel;
    acknowledgeNoEscrowHazard?: boolean; // must be true for client_no_escrow
    escrowWrappedKey?: string; // required iff level = client_escrow_wrapped
  }): Promise<Outcome<KeyRecord>>;

  // Metadata read only; permitted for any visible wiki role.
  getKeyRecord(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
  }): Promise<Outcome<KeyRecord>>;

  releaseEscrowKey(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    secondFactor?: SecondFactorProof;
  }): Promise<Outcome<EscrowRelease>>;

  // Per-wiki repository key hierarchy scoped capability for backup (D-28).
  // Client-owned levels stay client-owned; client_escrow_wrapped requires the
  // owner's second factor; public uses explicit public_managed handling.
  issueRepositoryKeyCapability(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority; // owner (key.repository)
    operation: RepositoryKeyOperation;
    expiresAt?: string;
    secondFactor?: SecondFactorProof; // required for client_escrow_wrapped
  }): Promise<Outcome<ScopedRepositoryKeyCapability>>;

  // In-process backup-only redemption; never exposed over HTTP/MCP and never
  // logged. Exact wiki/operation must match the scoped capability.
  redeemRepositoryKeyCapability(input: {
    ctx: OperationContext; // surface must be 'internal'
    capabilityId: string;
    wikiId: string;
    operation: RepositoryKeyOperation;
  }): Promise<Outcome<RepositoryKeyMaterial>>;

  destroyWikiKey(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    wikiId: string;
  }): Promise<Outcome<KeyRecord>>; // pre-window deletion state -> forbidden subject 'deletion.retention_window'
}
```

## 6. Invariants

1. **Wiki = tenancy, one DB per tenant.** Every active `Tenant` has exactly one
   `Wiki` and one tenant database on the shared cluster (`D-12`). The database
   locator is derived from the resolved `tenantId`, never from a caller-supplied
   locator. Under accepted `D-21`, one database per tenant is the P1 shape;
   per-tenant instances are not provisioned unless the revisit trigger (own
   region and own blast radius) fires. `region` validation comes from the
   `deployment-licence`-owned validated deployment profile; this interface stores
   and echoes the selected value only.
2. **Per-wiki data keys and repository key hierarchy.** Each wiki has exactly
   one active key record for its encryption level; `client_escrow_wrapped` is
   the default and is backup-only until lifted. The server never holds a
   plaintext per-wiki data key for `client_no_escrow` or `client_escrow_wrapped`;
   `public` is unencrypted and has no escrow. `client_escrow_wrapped` requires
   client-supplied `escrowWrappedKey` at provisioning and at `initializeWikiKey`;
   `escrowPresent: true` with no stored blob is impossible. Under `D-28`, each
   key record has a per-wiki repository key hierarchy (`repositoryKeyId`,
   `repositoryKeySource`: `client_owned` for client levels or `public_managed`
   for public), and `KeyCustodyPort` issues scoped repository capabilities for
   backup without logging or API-enveloping raw keys.
3. **No-escrow hazard is explicit.** `client_no_escrow` requires
   `acknowledgeNoEscrowHazard === true` at `provisionTenantWiki` and at
   `initializeWikiKey`; otherwise it is refused with no mutation. Loss of the
   passphrase yields `key_unavailable` (`EX-01`).
4. **Escrow requires the owner's second factor.** `releaseEscrowKey` succeeds
   only for `client_escrow_wrapped`, an active key, the `owner` role and a valid
   active second factor; missing/invalid factor is `escrow_factor_required`.
   `issueRepositoryKeyCapability` for `client_escrow_wrapped` also requires the
   active owner second factor; `client_owned` key material remains client-owned.
   `public` repository key handling is explicit as `public_managed`.
5. **Capability links are stateful, including cross-tenant bindings.** A
   capability token is opaque, bounded by `capability_token_bytes_max`, stored
   only as a hash, and valid only while a non-revoked, unexpired server-side
   grant row exists. Revocation is a row state change visible on the next
   verification; no stateless JWT is accepted. Under `D-26`, cross-tenant
   interlink bindings bind exact source/target tenant, wiki and literal
   `targetReference` (no wildcard), are issued only by owner authority on a
   public-level source wiki for published-wiki interlink, and are verified by
   opaque token plus exact target/scope; the publication gate remains owned by
   `publication`.
6. **Missing ACL row reads private.** No ACL row for `(wikiId, accountId)` means
   no authority: `resolveAuthority`/`authorizeAction` return `wiki_not_found`
   and `getAclRow` returns `row: null, defaultVisibility: 'private'` (`D-08`).
   There is no implicit public ACL. Under `D-27`, `authorizeSystemRestore`
   requires an operator principal and returns an authorization covering every
   affected wiki so backup/catalog/publication/service-api close public gates
   and quarantine all affected wikis before visibility; quarantine is
   authority-independent until reconciliation, cross-tenant DB transaction
   atomicity is not claimed, and missing ACL still reads private. Local-owner,
   uncovered (not covered by valid restore authority/unknown affected wiki),
   expired (expired restore authority for the same `restoreId`) or non-operator
   restore requests refuse `forbidden` with `subject: 'restore.authority'`.
7. **At least one owner.** The last `owner` ACL row of an active wiki cannot be
   removed or demoted.
8. **Per-device tokens are opaque and revocable.** A device token is shown once,
   bounded by `device_token_bytes_max`, stored only as a hash, and revocation
   takes effect on the next authentication.
9. **Relying party only, with persisted authorization-start state.** No OIDC
   authorization/token issuance endpoint is provided by Zodiac; only configured
   provider callbacks and subject links. `beginOidcAuthorization` persists a
   single-use expiring `state`/`nonce` record bound to the originating
   `browserBinding` and, for `link`, to the account/session. A used, expired,
   replayed or cross-session/mismatched callback is refused with no session or
   link mutation.
10. **Owner-only reads are explicit.** `getTenantRecord` and `getAclRow` require
    matching `owner` authority (and `getAclRow` requires `wiki.manage_acl`);
    `getKeyRecord` is a metadata-only read allowed to any visible wiki role.
11. **Deletion retention and tombstone boundary.** Under `D-17`,
    `retention_window_days = 30` default configurable; `requestTenantDeletion`
    records a truthful local soft-delete (`deletion_requested`, key
    `pending_destroy`). `finalizeTenantDeletion` and `destroyWikiKey` before the
    window refuse `forbidden` with `subject: 'deletion.retention_window'` and no
    mutation; after the window they hard-delete/key-destroy. Under `D-29`,
    publication owns the durable cross-tenant deletion tombstone and
    revalidation/propagation state; identity never claims tombstone propagation
    or global sweep completion.
12. **Client-encrypted wikis are backup-only until lifted.** `client_no_escrow`
    and `client_escrow_wrapped` are backup/restore-only; Zodiac does not index,
    publish, reference, cite, discover or vector-egress them (client owns vector
    indexing). `authorizeAction` for `wiki.publish`, `wiki.index`,
    `wiki.reference`, `wiki.cite`, `wiki.vector_egress` and other consumer public
    operations on client-encrypted wikis returns `encryption_lift_required`.
    `liftWikiEncryption` is owner-only, requires both confirmations, converts
    wiki/key level to `public` (`public_managed`), invalidates old escrow and
    client-level capabilities, and is irreversible; afterward normal public
    rules apply.
13. **Security configuration has no MCP form.** Under `D-24`, HTTP JSON API is
    the canonical backend surface and MCP exposes non-security P1 operations
    only. Every `IdentityPort` and `KeyCustodyPort` operation — including reads
    and verifications such as `getTenantRecord`, `getAclRow`, `getKeyRecord`,
    `resolveAuthority`, `authorizeAction`, `verifyCapabilityGrant`,
    `verifyCrossTenantCapabilityBinding`, `issueRepositoryKeyCapability`,
    `redeemRepositoryKeyCapability` and authentication operations — invoked with
    `surface: 'mcp'` returns `mcp_not_available` without lookup or mutation.
    External adapters derive `http`/`mcp` surface and reject caller-supplied
    `internal`.
14. **Rate limiting covers every operation.** Every operation applies the
    configured limiter (baseline `rate_limit_requests_per_minute`) before
    lookup/mutation and returns `rate_limited` with no state mutation when
    exceeded; no operation or route may disable bounding.
15. **Refusal is inert.** Every refusal leaves state unchanged, emits exactly
    one structured redacted refusal log, maps to a canonical refusal name, and
    never throws or leaks a stack trace to a client. Request bodies over
    `json_request_body_bytes_max` return `payload_too_large`; context ids are
    bounded by `correlation_id_bytes_max`; serialized redacted log `detail` is
    bounded by `log_detail_bytes_max`; request deadlines use
    `request_timeout_seconds`.
16. **No secret in logs or storage in plaintext.** Passwords, device tokens,
    capability tokens, OIDC codes/assertions/state/nonce/browser bindings,
    second-factor proofs, escrow wrapped blobs, repository key material/raw keys,
    raw DB locators/host paths and request bodies are never logged or placed in
    API envelopes, and are never stored in plaintext where a hash or wrapped form
    is required.

## 7. Integration rules

- Sibling components integrate only through `IdentityPort` and
  `KeyCustodyPort`; importing or reading `identity-tenancy` internals is a defect.
- `service-api` authenticates requests and obtains `ResolvedAuthority` from
  `IdentityPort`; sibling components receive resolved authority, never raw
  session refs, device tokens, capability tokens or request bodies.
- Every wiki-scoped operation derives `tenantId` and `wikiId` from
  `ResolvedAuthority` or `verifyCapabilityGrant`, and refuses a mismatched or
  invisible wiki with `wiki_not_found` (no cross-tenant existence oracle).
  `authorizeSystemRestore` is the explicit system/operator exception: it covers
  every affected wiki via operator-kind authority and never grants local owner
  authority over another tenant.
- Sibling components needing server-side authorization call `authorizeAction`
  with the resolved authority; they do not re-implement roles or ACL defaults.
  `authorizeAction` also compares `authority.encryptionLevel` against the
  authoritative key/wiki record and refuses a forged/mismatched level with
  `forbidden` and no mutation. `authorizeAction` revalidates `authorityRef` so ACL revocation, grant
  revocation and device revocation take effect immediately.
- `service-api` must forward the client-supplied `escrowWrappedKey` input
  directly to `IdentityPort.provisionTenantWiki` for `client_escrow_wrapped`
  (including the default when `encryptionLevel` is omitted); it must never
  default to an active escrowed key without that material. `service-api` never
  calls `initializeWikiKey`. Forwarding the field to `initializeWikiKey` with
  provisioning-bound owner authority for `tenantId`/`wikiId` is identity-internal
  during `provisionTenantWiki`.
- OIDC consumers must call `beginOidcAuthorization` before redirecting to the
  provider and echo the persisted single-use `state` and `browserBinding` in
  the callback; `link` flows must also hold the originating `sessionRef`.
- `publication` owns the publication flag and transitions; `identity-tenancy`
  exposes wiki ACL authority and encryption level. Missing ACL or no authority
  never implies public visibility. Under `D-25`, consumers (`publication`,
  `catalog`, `interlink`, `service-api`) refuse client-encrypted wikis for
  publication/indexing/reference/citation/discovery/vector egress with canonical
  `encryption_lift_required` until `liftWikiEncryption` converts the wiki to
  `public`; after lifting, normal public-level rules apply.
- Under `D-27`, backup/catalog/publication/service-api call
  `authorizeSystemRestore` with an operator principal session to obtain a
  scoped authorization covering every affected wiki, then close public gates
  and persist/apply the durable quarantine directive before restored data is
  visible; missing ACL always reads private and quarantine stays
  authority-independent until reconciliation. Downstream callers treat
  `forbidden` with `subject: 'restore.authority'` as the exact restore-authority
  refusal for local-owner, uncovered, expired or non-operator requests.
- `backup` and `catalog` consume `KeyCustodyPort` metadata, the escrow release
  boundary and the `D-28` scoped repository key-material capability; backup
  redeems repository capabilities only in-process (`surface: 'internal'`), never
  logs or envelopes raw keys, never treats `public` as requiring client escrow,
  and receives explicit `public_managed` handling for public-level backups.
  Backup/service-api callers that write, verify or prune a repository must
  carry owner `key.repository` `ResolvedAuthority` and forward the
  `secondFactor` field for `client_escrow_wrapped` (never bypass the owner/
  second-factor gate).
- `publication` drives deletion sweep and calls `requestTenantDeletion` /
  `finalizeTenantDeletion`; `identity-tenancy` owns the tenant database drop and
  key destruction boundary. Under `D-17`, the soft-delete window defaults to 30
  days (`retention_window_days`, configurable), after which hard-delete and key/
  repository rotation proceed; before the window finalization refuses
  `forbidden` with `subject: 'deletion.retention_window'`. Under `D-29`,
  publication owns the durable cross-tenant tombstone and sweep-completion
  reporting; identity records local deletion state only.
- `deployment-licence` owns the validated deployment profile/region policy
  source consumed by provisioning; `identity-tenancy` stores and echoes the
  selected optional `region` and does not duplicate region configuration. Under
  accepted `D-21`, one database per tenant on the shared cluster is the P1
  posture.
- Under `D-24`, `service-api` exposes the canonical HTTP JSON API plus ruled
  non-security MCP tools; every `IdentityPort` / `KeyCustodyPort` operation
  (mutations and security-configuration reads/verifications) invoked on MCP
  returns `mcp_not_available` fail-closed, and external adapters reject
  caller-supplied `internal` surface.
- Under `D-26`, `interlink`/`service-api` use
  `issueCrossTenantCapabilityBinding`, `verifyCrossTenantCapabilityBinding` and
  `revokeCrossTenantCapabilityBinding` for published-wiki interlink; bindings
  use exact target tenant/wiki/reference/scope and never replace the
  authority-free publication gate. Source wikis must be public-level (client-
  encrypted sources refuse `encryption_lift_required`).

## 8. Canonical refusal, limit, fault and vector references

- **Refusal names:** only the names in `IdentityRefusalName` above, which are a
  subset of `strata/canonical/refusals.json` owned by `identity-tenancy`. No
  other refusal name is emitted. HTTP status mapping lives in canonical
  `refusals.json`. `encryption_lift_required` is emitted for client-encrypted
  wiki public/index/reference/cite/vector actions and client-encrypted
  cross-tenant binding issuance. Other new refusals (`snapshot_not_found`,
  `snapshot_integrity_failed`, `snapshot_conflict`, `licence_boundary_violation`,
  `route_not_found`, `method_not_allowed`) are owned by other components and
  are not emitted here.
- **Limits used:** `device_token_bytes_max` (per-device token bound),
  `capability_token_bytes_max` (capability token bound),
  `json_request_body_bytes_max` (request/escrow body bound → `payload_too_large`),
  `correlation_id_bytes_max` (context id bound),
  `log_detail_bytes_max` (redacted log detail bound),
  `request_timeout_seconds` (request deadline),
  `rate_limit_requests_per_minute` (deployment-configurable baseline; every
  operation bounded), and `retention_window_days = 30` (configurable soft-delete
  default per `D-17`). Limits owned by other components (`gnosis_*`,
  `settings_*`, `publication_*`, `interlink_delivery_retry_max`) are not
  consumed here; under `D-23` private wikis are excluded externally and no
  count floor applies, and under `D-25` client-encrypted wikis are backup-only.
- **Fault points:** `fault.identity.token_verify` (device-token verification),
  `fault.identity.grant_lookup` (capability/cross-tenant binding lookup) and
  `fault.identity.key_unwrap` (escrow release and repository key material
  redemption/unwrap boundary). Failure modes are defined in `detailed-plan.md`.
- **Vectors owned or co-owned:** `AV-01`, `AV-02`, `AV-05`, `AV-07`, `AV-10`,
  `AV-12`, `AV-16`, `AV-17` per `strata/canonical/registry.json`.

## 9. Dependencies, consumers and rulings applied

- **Dependencies:** none (wave 0).
- **Consumers:** `gnosis-sync` (`IdentityPort`); `backup` (`IdentityPort`,
  `KeyCustodyPort`); `catalog` (`IdentityPort`, `KeyCustodyPort`);
  `deployment-licence` (`IdentityPort`, `KeyCustodyPort`); `publication`
  (`IdentityPort`, `KeyCustodyPort`); `interlink` (`IdentityPort`);
  `service-api` (`IdentityPort`, `KeyCustodyPort`).
- **Accepted decisions applied:** `D-17` (30-day default retention, soft-delete
  then hard-delete/key destruction), `D-21` (one DB per tenant accepted; revisit
  trigger only), `D-24` (HTTP JSON canonical, non-security MCP; identity fail-
  closed `mcp_not_available`; reject caller-supplied `internal`), `D-25` (client-
  encrypted wikis backup-only; `liftWikiEncryption`; `encryption_lift_required`),
  `D-26` (cross-tenant capability binding issue/verify/revoke), `D-27` (system/
  operator restore authority covering every affected wiki; fail-closed quarantine),
  `D-28` (per-wiki repository key hierarchy and scoped capability; explicit
  public handling), `D-29` (publication-owned cross-tenant tombstone; identity
  local deletion state only), plus `D-02`, `D-08`, `D-11`, `D-12`.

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
