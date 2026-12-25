import { isPlainObject } from '../../shared/validation.ts';
import type {
  AuthContext,
  ExternalOperationContext,
  Outcome,
  ServiceRefusalName,
  SessionAuthContext,
} from '../ports/service-surface-port.ts';
import type { WikiAction, ResolvedAuthority } from '../../identity-tenancy/ports/identity-port.ts';
import type { ValidatedDeploymentProfile } from '../../deployment-licence/interface.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import {
  enrichRefusal,
  normalizeOutcome,
  refuseValue,
  sanitizeLogicalName,
} from '../errors/refusal-mapping.ts';

export function ok<T>(value: T): Outcome<T> {
  return { ok: true, value };
}

export function refuse<T = never>(
  refusal: ServiceRefusalName,
  details: { readonly field?: string; readonly subject?: string } = {},
): Outcome<T> {
  return refuseValue<T>(refusal, details);
}

export function safeRecord(input: unknown): Outcome<Record<string, unknown>> {
  if (!isPlainObject(input)) return refuse('validation_error', { field: 'body' });
  const out: Record<string, unknown> = {};
  try {
    for (const key of Object.keys(input)) {
      out[key] = (input as Record<string, unknown>)[key];
    }
  } catch {
    return refuse('validation_error', { field: 'body' });
  }
  return ok(out);
}

export function checkAllowedKeys(
  record: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
): Outcome<true> {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) return refuse('validation_error', { field: key });
  }
  return ok(true);
}

export function validateContext(ctx: unknown): Outcome<ExternalOperationContext> {
  if (!isPlainObject(ctx)) return refuse('validation_error', { field: 'ctx' });
  const c = ctx as Record<string, unknown>;
  if (c.surface !== undefined && c.surface !== 'http' && c.surface !== 'mcp') {
    if (c.surface === 'internal') {
      return refuse('validation_error', { field: 'surface' });
    }
  }
  if (
    typeof c.requestId !== 'string' ||
    c.requestId.length === 0 ||
    typeof c.correlationId !== 'string' ||
    c.correlationId.length === 0 ||
    (c.surface !== 'http' && c.surface !== 'mcp')
  ) {
    return refuse('validation_error', { field: 'ctx' });
  }
  return ok(ctx as unknown as ExternalOperationContext);
}

export function validateAuthContext(auth: unknown): Outcome<AuthContext> {
  if (!isPlainObject(auth)) return refuse('validation_error', { field: 'auth' });
  const a = auth as Record<string, unknown>;
  const authority = a.authority;
  const principal = a.principal;
  if (!isPlainObject(authority) || !isPlainObject(principal)) {
    return refuse('validation_error', { field: 'auth' });
  }
  const au = authority as Record<string, unknown>;
  if (
    typeof au.authorityRef !== 'string' ||
    typeof au.principalId !== 'string' ||
    typeof au.tenantId !== 'string' ||
    typeof au.wikiId !== 'string' ||
    typeof au.role !== 'string' ||
    typeof au.encryptionLevel !== 'string'
  ) {
    return refuse('validation_error', { field: 'auth' });
  }
  if (typeof a.authMethod !== 'string') return refuse('validation_error', { field: 'auth' });
  return ok(auth as unknown as AuthContext);
}

export function validateSessionAuth(sessionAuth: unknown): Outcome<SessionAuthContext> {
  if (!isPlainObject(sessionAuth)) {
    return refuse('unauthenticated', { field: 'sessionAuth' });
  }
  const s = sessionAuth as Record<string, unknown>;
  if (
    typeof s.sessionRef !== 'string' ||
    s.sessionRef.length === 0 ||
    typeof s.authMethod !== 'string' ||
    !isPlainObject(s.principal) ||
    !isPlainObject(s.ctx)
  ) {
    return refuse('unauthenticated', { field: 'sessionAuth' });
  }
  return ok(sessionAuth as unknown as SessionAuthContext);
}

export function requiredString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): Outcome<string> {
  if (!Object.hasOwn(record, key) || record[key] === undefined) {
    return refuse('validation_error', { field: key });
  }
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    return refuse('validation_error', { field: key });
  }
  return ok(value);
}

export function optionalString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): Outcome<string | undefined> {
  if (!Object.hasOwn(record, key) || record[key] === undefined) return ok(undefined);
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    return refuse('validation_error', { field: key });
  }
  return ok(value);
}

export function requiredBoolean(
  record: Readonly<Record<string, unknown>>,
  key: string,
): Outcome<boolean> {
  if (!Object.hasOwn(record, key) || record[key] === undefined) {
    return refuse('validation_error', { field: key });
  }
  const value = record[key];
  if (typeof value !== 'boolean') return refuse('validation_error', { field: key });
  return ok(value);
}

export function optionalBoolean(
  record: Readonly<Record<string, unknown>>,
  key: string,
): Outcome<boolean | undefined> {
  if (!Object.hasOwn(record, key) || record[key] === undefined) return ok(undefined);
  const value = record[key];
  if (typeof value !== 'boolean') return refuse('validation_error', { field: key });
  return ok(value);
}

export function validatePageLimit(
  limits: LimitsAdapter,
  limit: unknown,
): Outcome<number | undefined> {
  if (limit === undefined) return ok(undefined);
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > limits.pageSizeMax()
  ) {
    return refuse('validation_error', { field: 'limit' });
  }
  return ok(limit);
}

export function resolvedPageLimit(limits: LimitsAdapter, limit: number | undefined): number {
  return limit ?? limits.pageSizeDefault();
}

export function validateSecondFactorProof(value: unknown): Outcome<boolean> {
  if (!isPlainObject(value)) return refuse('validation_error', { field: 'secondFactor' });
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) {
    if (key !== 'method' && key !== 'proof') {
      return refuse('validation_error', { field: 'secondFactor' });
    }
  }
  if (
    (v.method !== 'totp' && v.method !== 'webauthn' && v.method !== 'recovery_code') ||
    typeof v.proof !== 'string' ||
    v.proof.trim().length === 0
  ) {
    return refuse('validation_error', { field: 'secondFactor' });
  }
  return ok(true);
}

export function validateOptionalSecondFactor(
  record: Readonly<Record<string, unknown>>,
  key = 'secondFactor',
): Outcome<unknown> {
  if (!Object.hasOwn(record, key) || record[key] === undefined) return ok(undefined);
  const check = validateSecondFactorProof(record[key]);
  if (!check.ok) return refuse('validation_error', { field: key });
  return ok(record[key]);
}

export function validateIsoDateString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

export async function authorizeBoundWiki(input: {
  readonly authz: AuthorizationGate;
  readonly ctx: ExternalOperationContext;
  readonly auth: AuthContext;
  readonly wikiId: string;
  readonly action: WikiAction;
  readonly ownerRequired?: boolean;
  readonly ownerOnlyRead?: boolean;
  readonly targetIsRemote?: boolean;
}): Promise<Outcome<true>> {
  if (!input.targetIsRemote) {
    const bound = input.authz.bindWiki(input.auth, input.wikiId);
    if (!bound.ok) return bound;
  }
  if (input.ownerRequired && input.auth.authority.role !== 'owner') {
    return refuse('forbidden', { subject: 'wikiId' });
  }
  if (input.ownerOnlyRead) {
    const res = await input.authz.requireOwnerRead({
      ctx: input.ctx,
      auth: input.auth,
      action: 'wiki.manage_acl',
      resource: input.wikiId,
    });
    if (!res.ok) return res;
    return ok(true);
  }
  const res = await input.authz.authorize({
    ctx: input.ctx,
    auth: input.auth,
    action: input.action,
    resource: input.wikiId,
  });
  if (!res.ok) return res;
  return ok(true);
}

export function normalizePort<T>(
  outcome: unknown,
  defaults: {
    readonly refusal?: ServiceRefusalName;
    readonly field?: string;
    readonly subject?: string;
  } = {},
): Outcome<T> {
  const normalized = normalizeOutcome<T>(outcome);
  return enrichRefusal(normalized, defaults);
}

export function normalizeCursorOutcome<T>(outcome: unknown): Outcome<T> {
  const normalized = normalizeOutcome<T>(outcome);
  if (normalized.ok) return normalized;
  if (
    (normalized.refusal === 'cursor_invalid' || normalized.refusal === 'resync_required') &&
    normalized.subject === undefined
  ) {
    return { ok: false, refusal: normalized.refusal, ...(normalized.field ? { field: normalized.field } : {}), subject: 'cursor' };
  }
  return normalized;
}

export function enrichPublicOutcome<T>(outcome: Outcome<T>): Outcome<T> {
  if (outcome.ok) return outcome;
  if (outcome.refusal === 'not_published' && outcome.subject === undefined && outcome.field === undefined) {
    return enrichRefusal(outcome, { refusal: 'not_published', subject: 'wikiId' });
  }
  if (
    outcome.refusal === 'encryption_lift_required' &&
    outcome.subject === undefined &&
    outcome.field === undefined
  ) {
    return enrichRefusal(outcome, { refusal: 'encryption_lift_required', field: 'encryptionLevel' });
  }
  return outcome;
}

export { enrichRefusal };

export function refusalFromOutcome<T>(outcome: Outcome<unknown>): Outcome<T> {
  if (outcome.ok) return refuse<T>('internal_error');
  return refuse<T>(outcome.refusal, {
    ...(outcome.field !== undefined ? { field: outcome.field } : {}),
    ...(outcome.subject !== undefined ? { subject: outcome.subject } : {}),
  });
}

export function safeSubject(value: string | undefined): string | undefined {
  return sanitizeLogicalName(value);
}

export function isNonEmptyStringValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

const AUTHORITY_KEYS = [
  'authorityRef',
  'principalId',
  'tenantId',
  'wikiId',
  'role',
  'encryptionLevel',
  'authMethod',
  'capabilityGrantId',
  'issuedAt',
  'expiresAt',
] as const;

export function validateResolvedAuthorityShape(
  value: unknown,
  options: {
    readonly field: string;
    readonly expectedWikiId?: string;
    readonly expectedTenantId?: string;
    readonly requireOwner?: boolean;
  },
): Outcome<ResolvedAuthority> {
  if (!isPlainObject(value)) return refuse('validation_error', { field: options.field });
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!(AUTHORITY_KEYS as readonly string[]).includes(key)) {
      return refuse('validation_error', { field: options.field });
    }
  }
  for (const key of AUTHORITY_KEYS) {
    if (key === 'capabilityGrantId') continue;
    if (typeof rec[key] !== 'string' || (rec[key] as string).length === 0) {
      return refuse('validation_error', { field: options.field });
    }
  }
  if (
    rec.role !== 'owner' &&
    rec.role !== 'editor' &&
    rec.role !== 'viewer'
  ) {
    return refuse('validation_error', { field: options.field });
  }
  if (options.requireOwner && rec.role !== 'owner') {
    return refuse('validation_error', { field: options.field });
  }
  if (
    rec.encryptionLevel !== 'client_no_escrow' &&
    rec.encryptionLevel !== 'client_escrow_wrapped' &&
    rec.encryptionLevel !== 'public'
  ) {
    return refuse('validation_error', { field: options.field });
  }
  if (rec.authMethod !== 'device_token' && rec.authMethod !== 'local_password' && rec.authMethod !== 'oidc') {
    return refuse('validation_error', { field: options.field });
  }
  if (rec.capabilityGrantId !== undefined && typeof rec.capabilityGrantId !== 'string') {
    return refuse('validation_error', { field: options.field });
  }
  if (!validateIsoDateString(rec.issuedAt) || !validateIsoDateString(rec.expiresAt)) {
    return refuse('validation_error', { field: options.field });
  }
  if (options.expectedWikiId !== undefined && rec.wikiId !== options.expectedWikiId) {
    return refuse('validation_error', { field: options.field });
  }
  if (options.expectedTenantId !== undefined && rec.tenantId !== options.expectedTenantId) {
    return refuse('validation_error', { field: options.field });
  }
  return ok(value as unknown as ResolvedAuthority);
}

function isSafeLogicalToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 256 &&
    !/[\\/]|\.\.|\0|\r|\n/.test(value) &&
    /^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/.test(value)
  );
}

export function validateInstanceRevisitPolicy(value: unknown): Outcome<true> {
  if (!isPlainObject(value)) return refuse('validation_error', { field: 'profile' });
  const p = value as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (
      !['currentShape', 'revisitTrigger', 'revisitOwner', 'instanceProvisionedInP1'].includes(key)
    ) {
      return refuse('validation_error', { field: 'profile' });
    }
  }
  if (
    p.currentShape !== 'one_database_per_tenant_shared_cluster' ||
    p.revisitTrigger !== 'tenant_requires_own_region_and_own_blast_radius' ||
    p.revisitOwner !== 'deployment-licence' ||
    p.instanceProvisionedInP1 !== false
  ) {
    return refuse('validation_error', { field: 'profile' });
  }
  return ok(true);
}

export function validateValidatedProfileShape(value: unknown): Outcome<ValidatedDeploymentProfile> {
  if (!isPlainObject(value)) return refuse('validation_error', { field: 'profile' });
  const p = value as Record<string, unknown>;
  if (p.__brand !== 'ValidatedDeploymentProfile') {
    return refuse('validation_error', { field: 'profile' });
  }
  if (!isSafeLogicalToken(p.profileId)) return refuse('validation_error', { field: 'profile' });
  if (p.mode !== 'managed' && p.mode !== 'self_instantiated') {
    return refuse('validation_error', { field: 'profile' });
  }
  if (p.licence !== 'AGPL-3.0-only') return refuse('validation_error', { field: 'profile' });
  if (
    p.backupBackend !== 'garage' &&
    p.backupBackend !== 'seaweedfs' &&
    p.backupBackend !== 'managed_s3'
  ) {
    return refuse('validation_error', { field: 'profile' });
  }
  if (!isPlainObject(p.regionPolicy)) return refuse('validation_error', { field: 'profile' });
  const rp = p.regionPolicy as Record<string, unknown>;
  for (const key of Object.keys(rp)) {
    if (key !== 'defaultRegion' && key !== 'allowedRegions' && key !== 'policyDigest') {
      return refuse('validation_error', { field: 'profile' });
    }
  }
  if (
    !Array.isArray(rp.allowedRegions) ||
    rp.allowedRegions.length === 0 ||
    !rp.allowedRegions.every((r) => isSafeLogicalToken(r)) ||
    typeof rp.policyDigest !== 'string' ||
    rp.policyDigest.length === 0 ||
    (rp.defaultRegion !== undefined && !isSafeLogicalToken(rp.defaultRegion)) ||
    (rp.defaultRegion !== undefined &&
      !(rp.allowedRegions as string[]).includes(rp.defaultRegion as string))
  ) {
    return refuse('validation_error', { field: 'profile' });
  }
  if (!Array.isArray(p.parityManifest) || p.parityManifest.length === 0) {
    return refuse('validation_error', { field: 'profile' });
  }
  const validFeatures = new Set([
    'backup',
    'remote_search',
    'cross_wiki_interlinking',
    'publication',
    'discovery',
  ]);
  for (const entry of p.parityManifest) {
    if (
      !isPlainObject(entry) ||
      typeof (entry as Record<string, unknown>).feature !== 'string' ||
      !validFeatures.has((entry as Record<string, unknown>).feature as string) ||
      (entry as Record<string, unknown>).managed !== 'available' ||
      (entry as Record<string, unknown>).selfInstantiated !== 'available'
    ) {
      return refuse('validation_error', { field: 'profile' });
    }
  }
  const restore = p.restorePosture;
  if (
    !isPlainObject(restore) ||
    restore.scope !== 'whole_store_only' ||
    restore.quarantineOnRestore !== true ||
    restore.missingAclReads !== 'private'
  ) {
    return refuse('validation_error', { field: 'profile' });
  }
  const discovery = p.discoveryPosture;
  if (
    !isPlainObject(discovery) ||
    discovery.consultPublicationFlag !== true ||
    discovery.withdrawOnDeletion !== true ||
    discovery.localOptOutSupported !== true
  ) {
    return refuse('validation_error', { field: 'profile' });
  }
  const revisit = validateInstanceRevisitPolicy(p.instanceRevisitPolicy);
  if (!revisit.ok) return revisit;
  const encryption = p.encryptionCapability;
  if (!isPlainObject(encryption)) return refuse('validation_error', { field: 'profile' });
  for (const level of ['client_no_escrow', 'client_escrow_wrapped', 'public']) {
    const posture = (encryption as Record<string, unknown>)[level];
    if (!isPlainObject(posture)) return refuse('validation_error', { field: 'profile' });
    const levelPosture = posture as Record<string, unknown>;
    const expectedBooleans = [
      'backupRestore',
      'clientOwnsVectorIndexing',
      'privateIndexing',
      'externalIndexing',
      'publicationAllowed',
      'referencesAllowed',
      'citationAllowed',
      'discoveryAllowed',
      'vectorEgressAllowed',
      'requiresEncryptionLiftForPublication',
    ];
    for (const key of expectedBooleans) {
      if (typeof levelPosture[key] !== 'boolean') {
        return refuse('validation_error', { field: 'profile' });
      }
    }
  }
  const hierarchy = p.repositoryKeyHierarchy;
  if (
    !isPlainObject(hierarchy) ||
    hierarchy.hierarchy !== 'per_wiki_repository_key_hierarchy' ||
    hierarchy.masterKey !== 'deployment_repository_master' ||
    hierarchy.perWikiDataKey !== 'per_wiki_data_key' ||
    hierarchy.clientLevels !== 'client_owned' ||
    hierarchy.escrowWrappedRelease !== 'owner_second_factor' ||
    hierarchy.publicLevel !== 'public_managed_explicit' ||
    hierarchy.backupMaterialAccess !== 'scoped_key_custody_capability' ||
    hierarchy.rawKeysNeverLogged !== true
  ) {
    return refuse('validation_error', { field: 'profile' });
  }
  if (
    !isPlainObject(p.notice) ||
    p.notice.present !== true ||
    typeof p.notice.evidenceDigest !== 'string' ||
    p.notice.evidenceDigest.length === 0
  ) {
    return refuse('validation_error', { field: 'profile' });
  }
  if (
    !isPlainObject(p.sourceOffer) ||
    p.sourceOffer.present !== true ||
    typeof p.sourceOffer.evidenceDigest !== 'string' ||
    p.sourceOffer.evidenceDigest.length === 0
  ) {
    return refuse('validation_error', { field: 'profile' });
  }
  const gnosis = p.gnosisProcess;
  if (
    !isPlainObject(gnosis) ||
    gnosis.posture !== 'separate_unmodified_process' ||
    gnosis.linkedImport !== false ||
    gnosis.wireContractOnly !== true ||
    typeof gnosis.moduleGraphDigest !== 'string' ||
    gnosis.moduleGraphDigest.length === 0 ||
    typeof gnosis.processLaunchDigest !== 'string' ||
    gnosis.processLaunchDigest.length === 0
  ) {
    return refuse('validation_error', { field: 'profile' });
  }
  if (typeof p.evidenceDigest !== 'string' || p.evidenceDigest.length === 0) {
    return refuse('validation_error', { field: 'profile' });
  }
  return ok(value as unknown as ValidatedDeploymentProfile);
}

export function validateTenantPlacement(
  value: unknown,
  profile?: ValidatedDeploymentProfile,
): Outcome<import('../../deployment-licence/interface.ts').TenantPlacement> {
  if (!isPlainObject(value)) return refuse('validation_error', { field: 'placement' });
  const p = value as Record<string, unknown>;
  const allowed = ['__brand', 'region', 'regionPolicyDigest', 'databaseIsolation', 'instanceRevisitPolicy'];
  for (const key of Object.keys(p)) {
    if (!allowed.includes(key)) return refuse('validation_error', { field: 'placement' });
  }
  if (
    p.__brand !== 'TenantPlacement' ||
    typeof p.regionPolicyDigest !== 'string' ||
    p.regionPolicyDigest.length === 0 ||
    p.databaseIsolation !== 'one_database_per_tenant_shared_cluster'
  ) {
    return refuse('validation_error', { field: 'placement' });
  }
  if (p.region !== undefined && (typeof p.region !== 'string' || p.region.length === 0 || /[\\/]|\.\./.test(p.region))) {
    return refuse('validation_error', { field: 'placement' });
  }
  if (!isPlainObject(p.instanceRevisitPolicy)) {
    return refuse('validation_error', { field: 'placement' });
  }
  const revisit = validateInstanceRevisitPolicy(p.instanceRevisitPolicy);
  if (!revisit.ok) return refuse('validation_error', { field: 'placement' });
  if (profile !== undefined) {
    if (p.regionPolicyDigest !== profile.regionPolicy.policyDigest) {
      return refuse('validation_error', { field: 'placement' });
    }
    if (p.region !== undefined && !profile.regionPolicy.allowedRegions.includes(p.region as never)) {
      return refuse('validation_error', { field: 'placement' });
    }
    const placementRevisit = p.instanceRevisitPolicy as Record<string, unknown>;
    if (
      placementRevisit.currentShape !== profile.instanceRevisitPolicy.currentShape ||
      placementRevisit.revisitTrigger !== profile.instanceRevisitPolicy.revisitTrigger ||
      placementRevisit.revisitOwner !== profile.instanceRevisitPolicy.revisitOwner ||
      placementRevisit.instanceProvisionedInP1 !== profile.instanceRevisitPolicy.instanceProvisionedInP1
    ) {
      return refuse('validation_error', { field: 'placement' });
    }
  }
  return ok(value as unknown as import('../../deployment-licence/interface.ts').TenantPlacement);
}

export function bytesOfJson(value: unknown): number | undefined {
  try {
    const text = JSON.stringify(value);
    if (typeof text !== 'string') return undefined;
    return Buffer.byteLength(text, 'utf8');
  } catch {
    return undefined;
  }
}
