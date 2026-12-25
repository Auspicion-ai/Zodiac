import { isPlainObject } from '../../shared/validation.ts';
import type {
  IdentityPort,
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
  WikiEncryptionLift,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingResolved,
  CrossTenantCapabilityBindingRecord,
} from '../../identity-tenancy/ports/identity-port.ts';
import type {
  KeyCustodyPort,
  EscrowRelease as KeyEscrowRelease,
  EscrowRelease,
  KeyRecord,
  ScopedRepositoryKeyCapability,
} from '../../identity-tenancy/ports/key-custody-port.ts';
import type { DeploymentLicenceSurface, ValidatedDeploymentProfile } from '../../deployment-licence/interface.ts';
import type {
  ComposeIssueRepositoryKeyCapabilityInput,
  ComposeIssueCrossTenantCapabilityBindingInput,
  ComposeLiftWikiEncryptionInput,
  ComposeProvisionTenantWikiInput,
  ComposeRecoverEscrowKeyInput,
  ComposeRevokeCrossTenantCapabilityBindingInput,
  ComposeVerifyCrossTenantCapabilityBindingInput,
  AuthorityCommand,
  PreAuthCommand,
  SessionCommand,
} from '../ports/composition-operations.ts';
import type { Outcome } from '../ports/service-surface-port.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import {
  authorizeBoundWiki,
  checkAllowedKeys,
  normalizePort,
  ok,
  optionalBoolean,
  optionalString,
  refuse,
  requiredBoolean,
  requiredString,
  safeRecord,
  validateAuthContext,
  validateContext,
  validateIsoDateString,
  validateOptionalSecondFactor,
  validateSessionAuth,
  validateTenantPlacement,
  validateValidatedProfileShape,
} from './shared.ts';
import { deadlineExpired, withDeadlineSignal } from './deadline.ts';
import {
  issueCrossTenantBinding,
  revokeCrossTenantBinding,
  verifyCrossTenantBinding,
} from './cross-tenant-bindings.ts';

const ENCRYPTION_LEVELS = ['client_no_escrow', 'client_escrow_wrapped', 'public'];
const REPO_KEY_OPS = ['repository.encrypt', 'repository.decrypt', 'repository.verify'];
const ROLES = ['owner', 'editor', 'viewer'];
const SCOPE_VALUES = ['read', 'write'];
const SECOND_FACTOR_METHODS = ['totp', 'webauthn', 'recovery_code'];

function validateOidcCallback(value: unknown): Outcome<true> {
  if (!isPlainObject(value)) return refuse('validation_error', { field: 'callback' });
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) {
    if (!['code', 'state', 'browserBinding'].includes(key)) {
      return refuse('validation_error', { field: 'callback' });
    }
  }
  if (
    typeof v.code !== 'string' ||
    v.code.length === 0 ||
    typeof v.state !== 'string' ||
    v.state.length === 0 ||
    typeof v.browserBinding !== 'string' ||
    v.browserBinding.length === 0
  ) {
    return refuse('validation_error', { field: 'callback' });
  }
  return ok(true);
}

interface CommandWrapperInput {
  readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
  readonly auth?: import('../ports/service-surface-port.ts').AuthContext;
  readonly sessionAuth?: import('../ports/service-surface-port.ts').SessionAuthContext;
  readonly command: Record<string, unknown>;
}

async function parseWrapper(
  input: unknown,
  topAllowed: readonly string[],
  commandAllowed: readonly string[],
  commandRequired: readonly string[],
  requiresAuth: boolean,
  requiresSession: boolean,
  authz?: AuthorizationGate,
): Promise<Outcome<CommandWrapperInput>> {
  const rec = safeRecord(input);
  if (!rec.ok) return rec;
  const r = rec.value;
  const allowed = checkAllowedKeys(r, topAllowed);
  if (!allowed.ok) return allowed;
  const ctx = validateContext(r.ctx);
  if (!ctx.ok) return ctx;
  let auth: import('../ports/service-surface-port.ts').AuthContext | undefined;
  if (requiresAuth) {
    const a = validateAuthContext(r.auth);
    if (!a.ok) return a;
    auth = a.value;
  }
  let sessionAuth: import('../ports/service-surface-port.ts').SessionAuthContext | undefined;
  if (requiresSession) {
    const s = validateSessionAuth(r.sessionAuth);
    if (!s.ok) return refuse('unauthenticated', { field: 'sessionAuth' });
    sessionAuth = s.value;
  }
  if (!isPlainObject(r.command)) return refuse('validation_error', { field: 'command' });
  const command: Record<string, unknown> = {};
  try {
    for (const key of Object.keys(r.command)) {
      command[key] = (r.command as Record<string, unknown>)[key];
    }
  } catch {
    return refuse('validation_error', { field: 'command' });
  }
  const cmdAllowed = checkAllowedKeys(command, commandAllowed);
  if (!cmdAllowed.ok) return cmdAllowed;
  for (const key of commandRequired) {
    if (!Object.hasOwn(command, key) || command[key] === undefined) {
      return refuse('validation_error', { field: key });
    }
    if (typeof command[key] !== 'string' || (command[key] as string).trim().length === 0) {
      return refuse('validation_error', { field: key });
    }
  }
  void authz;
  return ok({
    ctx: ctx.value,
    ...(auth !== undefined ? { auth } : {}),
    ...(sessionAuth !== undefined ? { sessionAuth } : {}),
    command,
  });
}

function sanitizeScopedCapability(value: unknown): Outcome<ScopedRepositoryKeyCapability> {
  if (!isPlainObject(value)) return refuse('internal_error');
  const v = value as Record<string, unknown>;
  const fields = [
    'capabilityId',
    'wikiId',
    'tenantId',
    'level',
    'operation',
    'keyId',
    'repositoryKeyId',
    'repositoryKeySource',
    'issuedAt',
    'expiresAt',
  ] as const;
  for (const field of fields) {
    if (typeof v[field] !== 'string') return refuse('internal_error');
  }
  const out: Record<string, unknown> = {};
  for (const field of fields) out[field] = v[field];
  return ok(out as unknown as ScopedRepositoryKeyCapability);
}

export class IdentityOrchestrator {
  readonly identity: IdentityPort;
  readonly keyCustody: KeyCustodyPort;
  readonly deployment: DeploymentLicenceSurface;
  readonly authz: AuthorizationGate;
  readonly log: RedactedLogEmitter;
  readonly limits: LimitsAdapter;

  constructor(
    identity: IdentityPort,
    keyCustody: KeyCustodyPort,
    deployment: DeploymentLicenceSurface,
    authz: AuthorizationGate,
    log: RedactedLogEmitter,
    limits: LimitsAdapter = new LimitsAdapter(),
  ) {
    this.identity = identity;
    this.keyCustody = keyCustody;
    this.deployment = deployment;
    this.authz = authz;
    this.log = log;
    this.limits = limits;
  }

  async recoverEscrowKey(input: ComposeRecoverEscrowKeyInput): Promise<Outcome<EscrowRelease>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'secondFactor']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const factor = validateOptionalSecondFactor(r);
    if (!factor.ok) return factor;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: auth.value.authority.wikiId,
      action: 'key.recover',
      ownerRequired: true,
    });
    if (!authz.ok) return authz;
    return normalizePort<KeyEscrowRelease>(
      await this.keyCustody.releaseEscrowKey(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          ...(factor.value !== undefined ? { secondFactor: factor.value as never } : {}),
        }),
      ),
    );
  }

  async provisionTenantWiki(input: ComposeProvisionTenantWikiInput): Promise<Outcome<TenantWikiRecord>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'sessionAuth',
      'profile',
      'wikiName',
      'encryptionLevel',
      'acknowledgeNoEscrowHazard',
      'requestedRegion',
      'escrowWrappedKey',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const sessionAuth = validateSessionAuth(r.sessionAuth);
    if (!sessionAuth.ok) return refuse('unauthenticated', { field: 'sessionAuth' });
    const profileCheck = validateValidatedProfileShape(r.profile);
    if (!profileCheck.ok) return profileCheck;
    const profile = profileCheck.value;
    const regionPolicy = (r.profile as Record<string, unknown>).regionPolicy as Record<string, unknown>;
    const allowedRegions = regionPolicy.allowedRegions as string[];
    const wikiName = requiredString(r, 'wikiName');
    if (!wikiName.ok) return wikiName;
    let encryptionLevel = 'client_escrow_wrapped';
    if (Object.hasOwn(r, 'encryptionLevel') && r.encryptionLevel !== undefined) {
      if (typeof r.encryptionLevel !== 'string' || !ENCRYPTION_LEVELS.includes(r.encryptionLevel)) {
        return refuse('validation_error', { field: 'encryptionLevel' });
      }
      encryptionLevel = r.encryptionLevel;
    }
    const acknowledged = optionalBoolean(r, 'acknowledgeNoEscrowHazard');
    if (!acknowledged.ok) return acknowledged;
    if (encryptionLevel === 'client_no_escrow' && acknowledged.value !== true) {
      return refuse('validation_error', { field: 'acknowledgeNoEscrowHazard' });
    }
    const requestedRegion = optionalString(r, 'requestedRegion');
    if (!requestedRegion.ok) return requestedRegion;
    if (requestedRegion.value !== undefined && !allowedRegions.includes(requestedRegion.value)) {
      return refuse('validation_error', { field: 'requestedRegion' });
    }
    const escrowWrappedKey = optionalString(r, 'escrowWrappedKey');
    if (!escrowWrappedKey.ok) return escrowWrappedKey;
    if (encryptionLevel === 'client_escrow_wrapped') {
      if (escrowWrappedKey.value === undefined) {
        return refuse('validation_error', { field: 'escrowWrappedKey' });
      }
    } else if (escrowWrappedKey.value !== undefined) {
      return refuse('validation_error', { field: 'escrowWrappedKey' });
    }
    if (deadlineExpired()) return refuse('upstream_unavailable');
    const placement = normalizePort<import('../../deployment-licence/interface.ts').TenantPlacement>(
      await this.deployment.resolveTenantPlacement(
        withDeadlineSignal({
          ctx: ctx.value,
          profile,
          ...(requestedRegion.value !== undefined ? { requestedRegion: requestedRegion.value } : {}),
        }),
      ),
    );
    if (!placement.ok) return placement;
    if (deadlineExpired()) return refuse('upstream_unavailable');
    const placementValid = validateTenantPlacement(placement.value, profile);
    if (!placementValid.ok) return placementValid;
    const placementRecord = placement.value as unknown as Record<string, unknown>;
    const region =
      typeof placementRecord.region === 'string'
        ? placementRecord.region
        : requestedRegion.value;
    return normalizePort<TenantWikiRecord>(
      await this.identity.provisionTenantWiki(
        withDeadlineSignal({
          ctx: ctx.value,
          sessionRef: sessionAuth.value.sessionRef,
          wikiName: wikiName.value,
          encryptionLevel: encryptionLevel as never,
          ...(acknowledged.value !== undefined
            ? { acknowledgeNoEscrowHazard: acknowledged.value }
            : {}),
          ...(escrowWrappedKey.value !== undefined ? { escrowWrappedKey: escrowWrappedKey.value } : {}),
          ...(region !== undefined ? { region } : {}),
        }),
      ),
    );
  }

  async liftWikiEncryption(input: ComposeLiftWikiEncryptionInput): Promise<Outcome<WikiEncryptionLift>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'auth',
      'wikiId',
      'confirmIrreversibleLift',
      'acknowledgeLiftHazard',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const confirm = requiredBoolean(r, 'confirmIrreversibleLift');
    if (!confirm.ok) return confirm;
    const acknowledge = requiredBoolean(r, 'acknowledgeLiftHazard');
    if (!acknowledge.ok) return acknowledge;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.lift_encryption',
      ownerRequired: true,
    });
    if (!authz.ok) return authz;
    if (confirm.value !== true) return refuse('validation_error', { field: 'confirmIrreversibleLift' });
    if (acknowledge.value !== true) return refuse('validation_error', { field: 'acknowledgeLiftHazard' });
    if (auth.value.authority.encryptionLevel === 'public') {
      return refuse('validation_error', { field: 'encryptionLevel' });
    }
    return normalizePort<WikiEncryptionLift>(
      await this.identity.liftWikiEncryption(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
          confirmIrreversibleLift: true,
          acknowledgeLiftHazard: true,
        }),
      ),
    );
  }

  async issueRepositoryKeyCapability(
    input: ComposeIssueRepositoryKeyCapabilityInput,
  ): Promise<Outcome<ScopedRepositoryKeyCapability>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'auth',
      'wikiId',
      'operation',
      'expiresAt',
      'secondFactor',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    if (typeof r.operation !== 'string' || !REPO_KEY_OPS.includes(r.operation)) {
      return refuse('validation_error', { field: 'operation' });
    }
    const expiresAt = optionalString(r, 'expiresAt');
    if (!expiresAt.ok) return expiresAt;
    if (expiresAt.value !== undefined && !validateIsoDateString(expiresAt.value)) {
      return refuse('validation_error', { field: 'expiresAt' });
    }
    const factor = validateOptionalSecondFactor(r);
    if (!factor.ok) return factor;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'key.repository',
      ownerRequired: true,
    });
    if (!authz.ok) return authz;
    if (
      auth.value.authority.encryptionLevel === 'client_escrow_wrapped' &&
      factor.value === undefined
    ) {
      return refuse('escrow_factor_required', { field: 'secondFactor' });
    }
    const outcome = normalizePort<ScopedRepositoryKeyCapability>(
      await this.keyCustody.issueRepositoryKeyCapability(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          operation: r.operation as never,
          ...(expiresAt.value !== undefined ? { expiresAt: expiresAt.value } : {}),
          ...(factor.value !== undefined ? { secondFactor: factor.value as never } : {}),
        }),
      ),
    );
    if (!outcome.ok) return outcome;
    return sanitizeScopedCapability(outcome.value);
  }

  async issueCrossTenantCapabilityBinding(
    input: ComposeIssueCrossTenantCapabilityBindingInput,
  ): Promise<Outcome<CrossTenantCapabilityBindingIssued>> {
    return issueCrossTenantBinding(input, this.identity, this.authz, this.limits);
  }

  async verifyCrossTenantCapabilityBinding(
    input: ComposeVerifyCrossTenantCapabilityBindingInput,
  ): Promise<Outcome<CrossTenantCapabilityBindingResolved>> {
    return verifyCrossTenantBinding(input, this.identity, this.limits);
  }

  async revokeCrossTenantCapabilityBinding(
    input: ComposeRevokeCrossTenantCapabilityBindingInput,
  ): Promise<Outcome<CrossTenantCapabilityBindingRecord>> {
    return revokeCrossTenantBinding(input, this.identity, this.authz);
  }

  async createLocalAccount(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly command: PreAuthCommand<IdentityPort['createLocalAccount']>;
  }): Promise<Outcome<AccountRecord>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'command'],
      ['login', 'password', 'displayName'],
      ['login', 'password'],
      false,
      false,
    );
    if (!parsed.ok) return parsed;
    const { ctx, command } = parsed.value;
    if (Object.hasOwn(command, 'displayName') && typeof command.displayName !== 'string') {
      return refuse('validation_error', { field: 'displayName' });
    }
    return normalizePort<AccountRecord>(
      await this.identity.createLocalAccount({
        ctx,
        login: command.login as string,
        password: command.password as string,
        ...(typeof command.displayName === 'string' ? { displayName: command.displayName } : {}),
      }),
    );
  }

  async authenticateLocalAccount(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly command: PreAuthCommand<IdentityPort['authenticateLocalAccount']>;
  }): Promise<Outcome<AuthenticatedSession>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'command'],
      ['login', 'password'],
      ['login', 'password'],
      false,
      false,
    );
    if (!parsed.ok) return parsed;
    const { ctx, command } = parsed.value;
    return normalizePort<AuthenticatedSession>(
      await this.identity.authenticateLocalAccount({
        ctx,
        login: command.login as string,
        password: command.password as string,
      }),
    );
  }

  async authenticateOidcCallback(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly command: PreAuthCommand<IdentityPort['authenticateOidcCallback']>;
  }): Promise<Outcome<AuthenticatedSession>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'command'],
      ['providerId', 'callback'],
      ['providerId'],
      false,
      false,
    );
    if (!parsed.ok) return parsed;
    const { ctx, command } = parsed.value;
    const callback = validateOidcCallback(command.callback);
    if (!callback.ok) return callback;
    return normalizePort<AuthenticatedSession>(
      await this.identity.authenticateOidcCallback({
        ctx,
        providerId: command.providerId as string,
        callback: command.callback as never,
      }),
    );
  }

  async linkOidcSubject(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly sessionAuth: import('../ports/service-surface-port.ts').SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['linkOidcSubject']>;
  }): Promise<Outcome<OidcLinkRecord>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'sessionAuth', 'command'],
      ['providerId', 'callback'],
      ['providerId'],
      false,
      true,
    );
    if (!parsed.ok) return parsed;
    const { ctx, sessionAuth, command } = parsed.value;
    if (!sessionAuth) return refuse('unauthenticated', { field: 'sessionAuth' });
    const callback = validateOidcCallback(command.callback);
    if (!callback.ok) return callback;
    return normalizePort<OidcLinkRecord>(
      await this.identity.linkOidcSubject({
        ctx,
        sessionRef: sessionAuth.sessionRef,
        providerId: command.providerId as string,
        callback: command.callback as never,
      }),
    );
  }

  async enrollDevice(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly sessionAuth: import('../ports/service-surface-port.ts').SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['enrollDevice']>;
  }): Promise<Outcome<DeviceEnrollment>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'sessionAuth', 'command'],
      ['label'],
      [],
      false,
      true,
    );
    if (!parsed.ok) return parsed;
    const { ctx, sessionAuth, command } = parsed.value;
    if (!sessionAuth) return refuse('unauthenticated', { field: 'sessionAuth' });
    if (Object.hasOwn(command, 'label') && typeof command.label !== 'string') {
      return refuse('validation_error', { field: 'label' });
    }
    return normalizePort<DeviceEnrollment>(
      await this.identity.enrollDevice({
        ctx,
        sessionRef: sessionAuth.sessionRef,
        ...(typeof command.label === 'string' ? { label: command.label } : {}),
      }),
    );
  }

  async revokeDevice(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly sessionAuth: import('../ports/service-surface-port.ts').SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['revokeDevice']>;
  }): Promise<Outcome<DeviceRecord>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'sessionAuth', 'command'],
      ['deviceId'],
      ['deviceId'],
      false,
      true,
    );
    if (!parsed.ok) return parsed;
    const { ctx, sessionAuth, command } = parsed.value;
    if (!sessionAuth) return refuse('unauthenticated', { field: 'sessionAuth' });
    return normalizePort<DeviceRecord>(
      await this.identity.revokeDevice({
        ctx,
        sessionRef: sessionAuth.sessionRef,
        deviceId: command.deviceId as string,
      }),
    );
  }

  async enrollSecondFactor(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly sessionAuth: import('../ports/service-surface-port.ts').SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['enrollSecondFactor']>;
  }): Promise<Outcome<SecondFactorRecord>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'sessionAuth', 'command'],
      ['method', 'proof'],
      ['method', 'proof'],
      false,
      true,
    );
    if (!parsed.ok) return parsed;
    const { ctx, sessionAuth, command } = parsed.value;
    if (!sessionAuth) return refuse('unauthenticated', { field: 'sessionAuth' });
    if (typeof command.method !== 'string' || !SECOND_FACTOR_METHODS.includes(command.method)) {
      return refuse('validation_error', { field: 'method' });
    }
    return normalizePort<SecondFactorRecord>(
      await this.identity.enrollSecondFactor({
        ctx,
        sessionRef: sessionAuth.sessionRef,
        method: command.method as never,
        proof: command.proof as string,
      }),
    );
  }

  async revokeSecondFactor(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly sessionAuth: import('../ports/service-surface-port.ts').SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['revokeSecondFactor']>;
  }): Promise<Outcome<SecondFactorRecord>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'sessionAuth', 'command'],
      ['secondFactorId'],
      ['secondFactorId'],
      false,
      true,
    );
    if (!parsed.ok) return parsed;
    const { ctx, sessionAuth, command } = parsed.value;
    if (!sessionAuth) return refuse('unauthenticated', { field: 'sessionAuth' });
    return normalizePort<SecondFactorRecord>(
      await this.identity.revokeSecondFactor({
        ctx,
        sessionRef: sessionAuth.sessionRef,
        secondFactorId: command.secondFactorId as string,
      }),
    );
  }

  async getTenantRecord(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['getTenantRecord']>;
    readonly localWikiId?: string;
  }): Promise<Outcome<TenantRecord>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    if (Object.hasOwn(r, 'localWikiId') && r.localWikiId !== undefined) {
      if (typeof r.localWikiId !== 'string' || r.localWikiId.trim().length === 0) {
        return refuse('validation_error', { field: 'localWikiId' });
      }
    }
    const parsed = await parseWrapper(
      { ...r, localWikiId: undefined },
      ['ctx', 'auth', 'command', 'localWikiId'],
      ['tenantId'],
      ['tenantId'],
      true,
      false,
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth, command } = parsed.value;
    if (!auth) return refuse('unauthenticated', { field: 'credential' });
    if (typeof r.localWikiId === 'string' && r.localWikiId !== auth.authority.wikiId) {
      return refuse('wiki_not_found', { subject: 'wikiId' });
    }
    const owner = await this.authz.requireOwnerRead({
      ctx,
      auth,
      action: 'wiki.manage_acl',
      resource: auth.authority.wikiId,
    });
    if (!owner.ok) return owner;
    return normalizePort<TenantRecord>(
      await this.identity.getTenantRecord({
        ctx,
        authority: auth.authority,
        tenantId: command.tenantId as string,
      }),
    );
  }

  async verifyTenantProvisioning(
    input: import('../ports/composition-operations.ts').ComposeVerifyTenantProvisioningInput,
  ): Promise<Outcome<import('../ports/composition-operations.ts').TenantProvisioningObservation>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'profile', 'placement', 'tenantId']);
    if (!allowed.ok) return allowed;
    if (!isPlainObject(r.ctx)) return refuse('validation_error', { field: 'ctx' });
    const ctxRec = r.ctx as Record<string, unknown>;
    if (
      typeof ctxRec.requestId !== 'string' ||
      ctxRec.requestId.length === 0 ||
      typeof ctxRec.correlationId !== 'string' ||
      ctxRec.correlationId.length === 0
    ) {
      return refuse('validation_error', { field: 'ctx' });
    }
    if (ctxRec.surface !== 'internal') {
      return refuse('validation_error', { field: 'surface' });
    }
    const ctx = r.ctx as unknown as import('../../identity-tenancy/ports/identity-port.ts').OperationContext;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const profile = validateValidatedProfileShape(r.profile);
    if (!profile.ok) return profile;
    const placementCheck = validateTenantPlacement(r.placement, profile.value);
    if (!placementCheck.ok) return placementCheck;
    const tenantId = requiredString(r, 'tenantId');
    if (!tenantId.ok) return tenantId;
    const owner = await this.authz.requireOwnerRead({
      ctx,
      auth: auth.value,
      action: 'wiki.manage_acl',
      resource: auth.value.authority.wikiId,
    });
    if (!owner.ok) return owner;
    const outcome = normalizePort<import('../ports/composition-operations.ts').TenantProvisioningObservation>(
      await this.deployment.verifyTenantProvisioning({
        ctx,
        authority: auth.value.authority,
        profile: profile.value,
        placement: placementCheck.value,
        tenantId: tenantId.value,
      }),
    );
    if (!outcome.ok) return outcome;
    if (isPlainObject(outcome.value)) {
      const copy: Record<string, unknown> = { ...(outcome.value as unknown as Record<string, unknown>) };
      delete copy.databaseId;
      delete copy.databaseLocator;
      return ok(copy as unknown as import('../ports/composition-operations.ts').TenantProvisioningObservation);
    }
    return outcome;
  }

  async setWikiAclRow(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['setWikiAclRow']>;
  }): Promise<Outcome<AclRow>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'auth', 'command'],
      ['wikiId', 'accountId', 'role'],
      ['wikiId', 'accountId', 'role'],
      true,
      false,
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth, command } = parsed.value;
    if (!auth) return refuse('unauthenticated', { field: 'credential' });
    if (typeof command.role !== 'string' || !ROLES.includes(command.role)) {
      return refuse('validation_error', { field: 'role' });
    }
    const authorized = await authorizeBoundWiki({
      authz: this.authz,
      ctx,
      auth,
      wikiId: command.wikiId as string,
      action: 'wiki.manage_acl',
      ownerRequired: true,
    });
    if (!authorized.ok) return authorized;
    return normalizePort<AclRow>(
      await this.identity.setWikiAclRow({
        ctx,
        authority: auth.authority,
        wikiId: command.wikiId as string,
        accountId: command.accountId as string,
        role: command.role as never,
      }),
    );
  }

  async revokeWikiAclRow(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['revokeWikiAclRow']>;
  }): Promise<Outcome<AclRemoval>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'auth', 'command'],
      ['wikiId', 'accountId'],
      ['wikiId', 'accountId'],
      true,
      false,
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth, command } = parsed.value;
    if (!auth) return refuse('unauthenticated', { field: 'credential' });
    const authorized = await authorizeBoundWiki({
      authz: this.authz,
      ctx,
      auth,
      wikiId: command.wikiId as string,
      action: 'wiki.manage_acl',
      ownerRequired: true,
    });
    if (!authorized.ok) return authorized;
    return normalizePort<AclRemoval>(
      await this.identity.revokeWikiAclRow({
        ctx,
        authority: auth.authority,
        wikiId: command.wikiId as string,
        accountId: command.accountId as string,
      }),
    );
  }

  async getAclRow(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['getAclRow']>;
  }): Promise<Outcome<AclLookup>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'auth', 'command'],
      ['wikiId', 'accountId'],
      ['wikiId', 'accountId'],
      true,
      false,
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth, command } = parsed.value;
    if (!auth) return refuse('unauthenticated', { field: 'credential' });
    const authorized = await authorizeBoundWiki({
      authz: this.authz,
      ctx,
      auth,
      wikiId: command.wikiId as string,
      action: 'wiki.manage_acl',
      ownerRequired: true,
      ownerOnlyRead: true,
    });
    if (!authorized.ok) return authorized;
    return normalizePort<AclLookup>(
      await this.identity.getAclRow({
        ctx,
        authority: auth.authority,
        wikiId: command.wikiId as string,
        accountId: command.accountId as string,
      }),
    );
  }

  async issueCapabilityGrant(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['issueCapabilityGrant']>;
  }): Promise<Outcome<CapabilityGrantIssued>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'auth', 'command'],
      ['wikiId', 'scope', 'expiresAt'],
      ['wikiId', 'scope'],
      true,
      false,
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth, command } = parsed.value;
    if (!auth) return refuse('unauthenticated', { field: 'credential' });
    if (typeof command.scope !== 'string' || !SCOPE_VALUES.includes(command.scope)) {
      return refuse('validation_error', { field: 'scope' });
    }
    if (
      Object.hasOwn(command, 'expiresAt') &&
      command.expiresAt !== undefined &&
      !validateIsoDateString(command.expiresAt)
    ) {
      return refuse('validation_error', { field: 'expiresAt' });
    }
    const authorized = await authorizeBoundWiki({
      authz: this.authz,
      ctx,
      auth,
      wikiId: command.wikiId as string,
      action: 'wiki.manage_capabilities',
      ownerRequired: true,
    });
    if (!authorized.ok) return authorized;
    return normalizePort<CapabilityGrantIssued>(
      await this.identity.issueCapabilityGrant({
        ctx,
        authority: auth.authority,
        wikiId: command.wikiId as string,
        scope: command.scope as never,
        ...(typeof command.expiresAt === 'string' ? { expiresAt: command.expiresAt } : {}),
      }),
    );
  }

  async revokeCapabilityGrant(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['revokeCapabilityGrant']>;
  }): Promise<Outcome<CapabilityGrantRecord>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'auth', 'command'],
      ['wikiId', 'grantId'],
      ['wikiId', 'grantId'],
      true,
      false,
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth, command } = parsed.value;
    if (!auth) return refuse('unauthenticated', { field: 'credential' });
    const authorized = await authorizeBoundWiki({
      authz: this.authz,
      ctx,
      auth,
      wikiId: command.wikiId as string,
      action: 'wiki.manage_capabilities',
      ownerRequired: true,
    });
    if (!authorized.ok) return authorized;
    return normalizePort<CapabilityGrantRecord>(
      await this.identity.revokeCapabilityGrant({
        ctx,
        authority: auth.authority,
        wikiId: command.wikiId as string,
        grantId: command.grantId as string,
      }),
    );
  }

  async getKeyRecord(input: {
    readonly ctx: import('../ports/service-surface-port.ts').ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<KeyCustodyPort['getKeyRecord']>;
  }): Promise<Outcome<KeyRecord>> {
    const parsed = await parseWrapper(
      input,
      ['ctx', 'auth', 'command'],
      [],
      [],
      true,
      false,
    );
    if (!parsed.ok) return parsed;
    const { ctx, auth } = parsed.value;
    if (!auth) return refuse('unauthenticated', { field: 'credential' });
    const owner = await this.authz.requireOwnerRead({
      ctx,
      auth,
      action: 'wiki.manage_acl',
      resource: auth.authority.wikiId,
    });
    if (!owner.ok) return owner;
    return normalizePort<KeyRecord>(
      await this.keyCustody.getKeyRecord({
        ctx,
        authority: auth.authority,
      }),
    );
  }
}
