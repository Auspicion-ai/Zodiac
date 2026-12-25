import assert from 'node:assert/strict';
import type {
  AuthorizationDecision,
  DeploymentLicenceDeps,
  DeploymentProfileInput,
  DiscoveryGatingPosture,
  IdentityPort,
  KeyCustodyPort,
  KeyRecord,
  LicenceEvidenceSource,
  OperationContext,
  Outcome,
  ParityManifestEntry,
  PublicationDeletionGate,
  PublicationDeletionGateVerifier,
  ResolvedAuthority,
  SecondFactorProof,
  StructuredLogRecord,
  TenantRecord,
  ValidatedDeploymentProfile,
} from '../../src/deployment-licence/index.ts';
import {
  DeploymentLicenceSurfaceImpl,
  FixtureLicenceEvidenceSource,
  isDeploymentLogEvent,
  isDeploymentOperation,
  isDeploymentRefusalName,
  isSafeContextId,
  isSafeField,
  isSafeLogicalId,
  validateAllowlistedDetail,
} from '../../src/deployment-licence/index.ts';
import {
  derivePublicationDeletionGate,
  verifyPublicationDeletionGate,
} from '../../src/publication/ports/publication-port.ts';
import { LOG_DETAIL_BYTES_MAX } from '../../src/deployment-licence/bounds/limits.ts';

export const FIXED_CTX_TIME = '2026-12-23T00:00:00.000Z';

export function makeCtx(
  id: string,
  surface: OperationContext['surface'] = 'internal',
): OperationContext {
  return {
    requestId: `req-dep-ut-${id}`,
    correlationId: `corr-dep-ut-${id}`,
    surface,
  };
}

export function parityEntries(): ParityManifestEntry[] {
  return [
    { feature: 'backup', managed: 'available', selfInstantiated: 'available' },
    { feature: 'remote_search', managed: 'available', selfInstantiated: 'available' },
    {
      feature: 'cross_wiki_interlinking',
      managed: 'available',
      selfInstantiated: 'available',
    },
    { feature: 'publication', managed: 'available', selfInstantiated: 'available' },
    { feature: 'discovery', managed: 'available', selfInstantiated: 'available' },
  ];
}

export const VALID_RESTORE_POSTURE = {
  scope: 'whole_store_only' as const,
  quarantineOnRestore: true as const,
  missingAclReads: 'private' as const,
};

export const VALID_DISCOVERY_POSTURE: DiscoveryGatingPosture = {
  consultPublicationFlag: true,
  withdrawOnDeletion: true,
  localOptOutSupported: true,
};

export function profileInput(
  overrides: Record<string, unknown> = {},
): DeploymentProfileInput {
  const base: Record<string, unknown> = {
    profileId: 'prof-self-1',
    mode: 'self_instantiated',
    licence: 'AGPL-3.0-only',
    noticeRef: 'notice-self-1',
    sourceOfferRef: 'offer-self-1',
    gnosisProcess: { posture: 'separate_unmodified_process', wireContractOnly: true },
    backupBackend: 'garage',
    regionPolicy: { defaultRegion: 'eu-west-1', allowedRegions: ['eu-west-1'] },
    restorePosture: { ...VALID_RESTORE_POSTURE },
    discoveryPosture: { ...VALID_DISCOVERY_POSTURE },
    parity: parityEntries(),
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete base[key];
    } else {
      base[key] = value;
    }
  }
  return base as unknown as DeploymentProfileInput;
}

export function managedProfileInput(
  overrides: Record<string, unknown> = {},
): DeploymentProfileInput {
  return profileInput({
    profileId: 'prof-managed-1',
    mode: 'managed',
    backupBackend: 'managed_s3',
    regionPolicy: {
      defaultRegion: 'eu-west-1',
      allowedRegions: ['eu-west-1', 'us-east-1'],
    },
    sourceOfferRef: 'offer-managed-1',
    ...overrides,
  });
}

export function makeAuthority(
  role: ResolvedAuthority['role'] = 'owner',
  overrides: Partial<ResolvedAuthority> = {},
): ResolvedAuthority {
  return {
    authorityRef: 'auth-1',
    principalId: 'acct-1',
    tenantId: 't-1',
    wikiId: 'w-1',
    role,
    encryptionLevel: 'client_escrow_wrapped',
    authMethod: 'local_password',
    issuedAt: FIXED_CTX_TIME,
    expiresAt: '2027-12-23T00:00:00.000Z',
    ...overrides,
  };
}

export function makeTenantRecord(overrides: Partial<TenantRecord> = {}): TenantRecord {
  return {
    tenantId: 't-1',
    wikiId: 'w-1',
    region: 'eu-west-1',
    databaseId: 'opaque-db-1',
    state: 'active',
    createdAt: FIXED_CTX_TIME,
    ...overrides,
  };
}

export function makeKeyRecord(overrides: Partial<KeyRecord> = {}): KeyRecord {
  return {
    keyId: 'k-1',
    wikiId: 'w-1',
    tenantId: 't-1',
    level: 'client_escrow_wrapped',
    state: 'active',
    escrowPresent: true,
    repositoryKeyId: 'rk-1',
    repositoryKeySource: 'client_owned',
    repositoryKeyGeneration: 1,
    createdAt: FIXED_CTX_TIME,
    ...overrides,
  };
}

export function escrowRelease(keyId = 'k-1', wikiId = 'w-1') {
  return {
    keyId,
    wikiId,
    level: 'client_escrow_wrapped' as const,
    wrappedKey: 'synthetic-wrapped-key-01',
    releasedAt: FIXED_CTX_TIME,
  };
}

export function sweepStatus(overrides: Record<string, unknown> = {}) {
  return {
    sweepId: 'sweep-1',
    wikiId: 'w-1',
    tenantId: 't-1',
    state: 'requested',
    requestedAt: FIXED_CTX_TIME,
    retentionWindowDays: 30,
    earliestFinalizeAt: '2027-01-22T00:00:00.000Z',
    gateClosed: true,
    sweepInitialized: true,
    steps: [{ step: 'discovery_withdrawal', status: 'pending', attempts: 0 }],
    catalogPublicRowsWithdrawn: false,
    privateRowsPurged: false,
    discoveryWithdrawn: false,
    tombstonePropagation: 'pending',
    completionBlockedBy: ['step_pending'],
    ...overrides,
  };
}

export function validGate(overrides: Record<string, unknown> = {}): PublicationDeletionGate {
  return derivePublicationDeletionGate(
    sweepStatus(overrides) as unknown as Parameters<typeof derivePublicationDeletionGate>[0],
  );
}

export const testVerifyPublicationDeletionGate: PublicationDeletionGateVerifier = (
  gate: PublicationDeletionGate,
): boolean => {
  try {
    return verifyPublicationDeletionGate(gate);
  } catch {
    return false;
  }
};

export function forgeGate(overrides: Record<string, unknown> = {}): PublicationDeletionGate {
  return {
    __brand: 'PublicationDeletionGate',
    wikiId: 'w-1',
    tenantId: 't-1',
    publicationState: 'deletion_pending',
    gateClosed: true,
    sweepInitialized: true,
    sweepId: 'sweep-1',
    source: 'publication_deletion_sweep',
    ...overrides,
  } as unknown as PublicationDeletionGate;
}

export class FakeIdentityPort {
  readonly tenants = new Map<string, TenantRecord>();
  readonly calls = {
    authorizeAction: [] as unknown[],
    getTenantRecord: [] as unknown[],
    requestTenantDeletion: [] as unknown[],
    finalizeTenantDeletion: [] as unknown[],
  };
  authorizeHandler:
    | ((input: {
        ctx: OperationContext;
        authority: ResolvedAuthority;
        action: string;
      }) => Outcome<AuthorizationDecision> | Promise<Outcome<AuthorizationDecision>>)
    | undefined;
  getTenantHandler:
    | ((input: {
        ctx: OperationContext;
        authority: ResolvedAuthority;
        tenantId: string;
      }) => Outcome<TenantRecord> | Promise<Outcome<TenantRecord>>)
    | undefined;
  requestTenantDeletionHandler:
    | ((input: {
        ctx: OperationContext;
        authority: ResolvedAuthority;
        tenantId: string;
      }) => Outcome<TenantRecord> | Promise<Outcome<TenantRecord>>)
    | undefined;

  constructor(tenants: readonly TenantRecord[] = [makeTenantRecord()]) {
    for (const tenant of tenants) this.tenants.set(tenant.tenantId, tenant);
  }

  async authorizeAction(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    action: string;
  }): Promise<Outcome<AuthorizationDecision>> {
    this.calls.authorizeAction.push(input);
    if (this.authorizeHandler !== undefined) return this.authorizeHandler(input);
    return {
      ok: true,
      value: {
        allowed: true,
        action: input.action as AuthorizationDecision['action'],
        tenantId: input.authority.tenantId,
        wikiId: input.authority.wikiId,
      },
    };
  }

  async getTenantRecord(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    tenantId: string;
  }): Promise<Outcome<TenantRecord>> {
    this.calls.getTenantRecord.push(input);
    if (this.getTenantHandler !== undefined) return this.getTenantHandler(input);
    if (input.tenantId !== input.authority.tenantId) {
      return {
        ok: false,
        refusal: 'wiki_not_found',
        subject: input.tenantId,
      };
    }
    const tenant = this.tenants.get(input.tenantId);
    if (tenant === undefined) {
      return { ok: false, refusal: 'wiki_not_found', subject: input.tenantId };
    }
    return { ok: true, value: tenant };
  }

  async requestTenantDeletion(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    tenantId: string;
  }): Promise<Outcome<TenantRecord>> {
    this.calls.requestTenantDeletion.push(input);
    if (this.requestTenantDeletionHandler !== undefined) {
      return this.requestTenantDeletionHandler(input);
    }
    const tenant = this.tenants.get(input.tenantId);
    if (tenant === undefined) {
      return { ok: false, refusal: 'wiki_not_found', subject: input.tenantId };
    }
    const updated: TenantRecord = {
      ...tenant,
      state: 'deletion_requested',
      deletionRequestedAt: FIXED_CTX_TIME,
    };
    this.tenants.set(input.tenantId, updated);
    return { ok: true, value: updated };
  }

  async finalizeTenantDeletion(): Promise<Outcome<TenantRecord>> {
    this.calls.finalizeTenantDeletion.push(true);
    return { ok: false, refusal: 'forbidden' };
  }
}

export class FakeKeyCustodyPort {
  keyRecord: KeyRecord | undefined;
  readonly calls = {
    getKeyRecord: [] as unknown[],
    releaseEscrowKey: [] as unknown[],
    destroyWikiKey: [] as unknown[],
  };
  keyHandler:
    | ((input: { ctx: OperationContext; authority: ResolvedAuthority }) => Outcome<KeyRecord>)
    | undefined;
  releaseHandler:
    | ((input: {
        ctx: OperationContext;
        authority: ResolvedAuthority;
        secondFactor?: SecondFactorProof;
      }) => Outcome<ReturnType<typeof escrowRelease>>)
    | undefined;
  unwrapFault = false;

  constructor(keyRecord: KeyRecord | undefined = makeKeyRecord()) {
    this.keyRecord = keyRecord;
  }

  async getKeyRecord(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
  }): Promise<Outcome<KeyRecord>> {
    this.calls.getKeyRecord.push(input);
    if (this.keyHandler !== undefined) return this.keyHandler(input);
    if (this.keyRecord === undefined) {
      return { ok: false, refusal: 'key_unavailable', subject: input.authority.wikiId };
    }
    return { ok: true, value: this.keyRecord };
  }

  async releaseEscrowKey(input: {
    ctx: OperationContext;
    authority: ResolvedAuthority;
    secondFactor?: SecondFactorProof;
  }): Promise<Outcome<ReturnType<typeof escrowRelease>>> {
    this.calls.releaseEscrowKey.push(input);
    if (this.releaseHandler !== undefined) return this.releaseHandler(input);
    const key = this.keyRecord;
    if (this.unwrapFault) {
      return {
        ok: false,
        refusal: 'key_unavailable',
        subject: key?.keyId ?? input.authority.wikiId,
      };
    }
    if (key === undefined) {
      return {
        ok: false,
        refusal: 'key_unavailable',
        subject: input.authority.wikiId,
      };
    }
    if (key.level === 'client_no_escrow' || key.state !== 'active') {
      return { ok: false, refusal: 'key_unavailable', subject: key.keyId };
    }
    if (
      key.level === 'client_escrow_wrapped' &&
      (input.secondFactor === undefined || input.secondFactor.proof === 'wrong-factor-001')
    ) {
      return {
        ok: false,
        refusal: 'escrow_factor_required',
        field: 'secondFactor',
        subject: key.keyId,
      };
    }
    return { ok: true, value: escrowRelease(key.keyId, key.wikiId) };
  }

  async destroyWikiKey(): Promise<Outcome<KeyRecord>> {
    this.calls.destroyWikiKey.push(true);
    return { ok: false, refusal: 'forbidden' };
  }
}

export interface HarnessOptions {
  readonly evidence?: LicenceEvidenceSource;
  readonly identity?: FakeIdentityPort;
  readonly keyCustody?: FakeKeyCustodyPort;
  readonly timeoutMs?: number;
  readonly faults?: DeploymentLicenceDeps['faults'];
  readonly isFaultActive?: DeploymentLicenceDeps['isFaultActive'];
  readonly verifyPublicationDeletionGate?: PublicationDeletionGateVerifier;
}

export interface Harness {
  readonly surface: DeploymentLicenceSurfaceImpl;
  readonly records: StructuredLogRecord[];
  readonly identity: FakeIdentityPort;
  readonly keyCustody: FakeKeyCustodyPort;
  readonly evidence: LicenceEvidenceSource;
  clearLogs(): void;
}

export function makeHarness(options: HarnessOptions = {}): Harness {
  const records: StructuredLogRecord[] = [];
  const identity = options.identity ?? new FakeIdentityPort();
  const keyCustody = options.keyCustody ?? new FakeKeyCustodyPort();
  const evidence = options.evidence ?? new FixtureLicenceEvidenceSource();
  const surface = new DeploymentLicenceSurfaceImpl({
    identity: identity as unknown as IdentityPort,
    keyCustody: keyCustody as unknown as KeyCustodyPort,
    evidence,
    verifyPublicationDeletionGate:
      options.verifyPublicationDeletionGate ?? testVerifyPublicationDeletionGate,
    clock: () => FIXED_CTX_TIME,
    logSink: (record) => records.push(record),
    timeoutMs: options.timeoutMs,
    faults: options.faults,
    isFaultActive: options.isFaultActive,
  });
  return {
    surface,
    records,
    identity,
    keyCustody,
    evidence,
    clearLogs() {
      records.length = 0;
    },
  };
}

export async function validatedProfile(
  surface: DeploymentLicenceSurfaceImpl,
  ctx: OperationContext = makeCtx('profile'),
  input: DeploymentProfileInput = profileInput(),
): Promise<ValidatedDeploymentProfile> {
  const result = await surface.validateDeploymentProfile({ ctx, profile: input });
  assert.equal(result.ok, true, `expected profile validation to pass: ${JSON.stringify(result)}`);
  return (result as { ok: true; value: ValidatedDeploymentProfile }).value;
}

export interface ExpectedRefusalLog {
  readonly event: string;
  readonly operation: string;
  readonly refusal: string;
  readonly field?: string;
  readonly subject?: string;
  readonly detail?: Record<string, string | number>;
  readonly requestId?: string;
  readonly correlationId?: string;
}

export function assertLogRecordShape(record: StructuredLogRecord): void {
  assert.equal(record.subsystem, 'deployment-licence');
  assert.equal(isDeploymentLogEvent(record.event), true);
  assert.equal(isDeploymentOperation(record.operation), true);
  assert.equal(isSafeContextId(record.correlationId), true);
  assert.equal(isSafeContextId(record.requestId), true);
  if (record.refusal !== undefined) {
    assert.equal(isDeploymentRefusalName(record.refusal), true);
  }
  if (record.subject !== undefined) {
    assert.equal(isSafeLogicalId(record.subject, 64), true);
  }
  if (record.field !== undefined) {
    assert.equal(isSafeField(record.field), true);
  }
  if (record.detail !== undefined) {
    const serialized = JSON.stringify(record.detail);
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= LOG_DETAIL_BYTES_MAX);
    const detailCheck = validateAllowlistedDetail(record.event, record.detail);
    assert.equal(detailCheck.ok, true, `detail not allowlisted for ${record.event}`);
  }
  assert.equal(JSON.stringify(record).includes('stack'), false);
}

export function assertRefusalLog(records: readonly StructuredLogRecord[], expected: ExpectedRefusalLog): StructuredLogRecord {
  const errors = records.filter((record) => record.level === 'error');
  assert.equal(errors.length, 1, `expected exactly one refusal log, got ${JSON.stringify(records)}`);
  const record = errors[0] as StructuredLogRecord;
  assertLogRecordShape(record);
  assert.equal(record.event, expected.event);
  assert.equal(record.operation, expected.operation);
  assert.equal(record.refusal, expected.refusal);
  if (expected.field === undefined) {
    assert.equal(record.field, undefined);
  } else {
    assert.equal(record.field, expected.field);
  }
  if (expected.subject === undefined) {
    assert.equal(record.subject, undefined);
  } else {
    assert.equal(record.subject, expected.subject);
  }
  if (expected.detail !== undefined) {
    assert.deepEqual(record.detail, expected.detail);
  }
  if (expected.requestId !== undefined) assert.equal(record.requestId, expected.requestId);
  if (expected.correlationId !== undefined) {
    assert.equal(record.correlationId, expected.correlationId);
  }
  return record;
}

export function assertRefusal(
  result: Outcome<unknown>,
  expected: {
    readonly refusal: string;
    readonly field?: string;
    readonly subject?: string;
  },
): void {
  assert.equal(result.ok, false, `expected refusal ${JSON.stringify(expected)}`);
  const failure = result as {
    readonly ok: false;
    readonly refusal: string;
    readonly field?: string;
    readonly subject?: string;
  };
  assert.equal(failure.refusal, expected.refusal);
  if (expected.field === undefined) {
    assert.equal(failure.field, undefined);
  } else {
    assert.equal(failure.field, expected.field);
  }
  if (expected.subject === undefined) {
    assert.equal(failure.subject, undefined);
  } else {
    assert.equal(failure.subject, expected.subject);
  }
}

export function assertNoLeak(value: unknown, canaries: readonly string[]): void {
  const text = JSON.stringify(value);
  for (const canary of canaries) {
    assert.equal(text.includes(canary), false, `sensitive canary leaked: ${canary}`);
  }
}

export function assertNoRefusalLogs(records: readonly StructuredLogRecord[]): void {
  const errors = records.filter((record) => record.level === 'error');
  assert.deepEqual(errors, []);
}
