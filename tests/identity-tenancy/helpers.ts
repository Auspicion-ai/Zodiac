import assert from 'node:assert/strict';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import { DeterministicClock, createIdSource, type TokenSource } from '../../src/shared/clock.ts';
import { InMemoryLogger, type StructuredLogEntry } from '../../src/shared/logging.ts';
import {
  createIdentityTenancyTesting,
  type IdentityTenancyInternal,
  type IdentityTenancyOptions,
} from './testing.ts';
import type { IdentityTenancyTestOptions } from '../../src/identity-tenancy/wiring.ts';
import type { OidcCallbackVerifier, OidcVerifierResult } from '../../src/identity-tenancy/auth/oidc-relying-party.ts';
import type { SecondFactorVerifier } from '../../src/identity-tenancy/auth/second-factor.ts';
import { sha256Hex } from '../../src/identity-tenancy/crypto.ts';
import type { FaultInjector } from '../../src/identity-tenancy/guards.ts';
import type {
  AccountRecord,
  AuthenticatedSession,
  OperationContext,
  Outcome,
  ResolvedAuthority,
  TenantWikiRecord,
} from '../../src/identity-tenancy/ports/identity-port.ts';

export const BASE_TIME = '2026-12-22T00:00:00.000Z';
export const ESCROW_CANARY = 'escrow-wrapped-canary-material';
export const REPO_MASTER_CANARY = 'repository-master-key-canary-material';

export class ToggleFaultInjector implements FaultInjector {
  readonly enabled = new Set<string>();

  enable(faultPoint: string): void {
    this.enabled.add(faultPoint);
  }

  disable(faultPoint: string): void {
    this.enabled.delete(faultPoint);
  }

  shouldFail(faultPoint: string): boolean {
    return this.enabled.has(faultPoint);
  }
}

export function createSequentialTokenSource(seed = 'test-token-seed'): TokenSource {
  let counter = 0;
  return {
    randomOpaqueToken(bytes: number): string {
      counter += 1;
      const hex = sha256Hex(`${seed}:${counter}`);
      return hex.slice(0, Math.max(2, Math.min(64, bytes * 2)));
    },
  };
}

let ctxCounter = 0;

export function ctx(
  surface: 'http' | 'mcp' | 'internal' = 'http',
  overrides: Partial<OperationContext> = {},
): OperationContext {
  ctxCounter += 1;
  return {
    requestId: `req-${ctxCounter}`,
    correlationId: `corr-${ctxCounter}`,
    surface,
    ...overrides,
  };
}

export interface Harness {
  readonly tenancy: IdentityTenancyInternal;
  readonly identityPort: IdentityTenancyInternal['identityPort'];
  readonly keyCustodyPort: IdentityTenancyInternal['keyCustodyPort'];
  readonly controlPlane: IdentityTenancyInternal['controlPlane'];
  readonly tenantDb: IdentityTenancyInternal['tenantDb'];
  readonly logs: InMemoryLogger;
  readonly clock: DeterministicClock;
  readonly faults: ToggleFaultInjector;
  snapshot(): unknown;
}

export function createTestOidcVerifier(): OidcCallbackVerifier {
  return {
    async verify(input): Promise<OidcVerifierResult> {
      const parts = input.callback.code.split('|');
      if (parts.length !== 3 || parts[0] !== 'valid') return { ok: false };
      const subject = parts[1] ?? '';
      const nonce = parts[2] ?? '';
      if (subject.trim().length === 0 || nonce.trim().length === 0) return { ok: false };
      return {
        ok: true,
        value: { providerId: input.providerId, subject, nonce },
      };
    },
  };
}

export function createTestOidcProviderVerifier(
  verify: OidcCallbackVerifier['verify'],
): OidcCallbackVerifier {
  return { verify };
}

export function createTestSecondFactorVerifier(): SecondFactorVerifier {
  const looksRejected = (proof: string): boolean => {
    if (proof.trim().length === 0) return true;
    if (
      proof.includes('invalid') ||
      proof.includes('forged') ||
      proof.includes('wrong') ||
      proof.includes('replayed') ||
      proof.startsWith('bad')
    ) {
      return true;
    }
    return false;
  };
  return {
    verifyEnrollment(input) {
      if (looksRejected(input.proof)) return { ok: false };
      return {
        ok: true,
        verifierMaterial:
          input.method === 'recovery_code'
            ? ''
            : `test-material:${input.method}:${input.secondFactorId}`,
      };
    },
    verifyProof(input): boolean {
      return !looksRejected(input.proof);
    },
  };
}

export function createTestRegionPolicy(): {
  readonly defaultRegion?: string;
  isAllowed(region: string): boolean;
} {
  return {
    isAllowed(region: string): boolean {
      return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(region);
    },
  };
}

export async function createHarness(
  overrides: IdentityTenancyOptions &
    IdentityTenancyTestOptions & {
      faults?: ToggleFaultInjector;
      seedOperator?: boolean;
    } = {},
): Promise<Harness> {
  const clock = new DeterministicClock(BASE_TIME);
  const logs = new InMemoryLogger();
  const faults = overrides.faults ?? new ToggleFaultInjector();
  const { faults: _faults, seedOperator = true, ...rest } = overrides;
  void _faults;
  const base: Record<string, unknown> = {
    clock,
    idSource: createIdSource(),
    tokenSource: createSequentialTokenSource(),
    loggerSink: logs,
    faultInjector: faults,
    repositoryMasterKey: REPO_MASTER_CANARY,
    regionPolicy: 'regionPolicy' in rest ? rest.regionPolicy : createTestRegionPolicy(),
    secondFactorVerifier:
      'secondFactorVerifier' in rest ? rest.secondFactorVerifier : createTestSecondFactorVerifier(),
    ...(seedOperator
      ? {
          operatorAccounts: [
            { login: 'operator', password: 'operator-password-canary', displayName: 'Operator' },
          ],
        }
      : {}),
    ...rest,
  };
  if (!('oidcProviders' in rest)) {
    if (!('configuredOidcProviders' in rest)) base['configuredOidcProviders'] = ['oidc-main'];
    const configured = base['configuredOidcProviders'];
    const hasConfigured =
      Array.isArray(configured) && configured.length > 0;
    if (!('oidcVerifier' in rest) && hasConfigured) {
      base['oidcVerifier'] = createTestOidcVerifier();
    } else if (!('oidcVerifier' in rest) && !('configuredOidcProviders' in rest)) {
      base['oidcVerifier'] = createTestOidcVerifier();
    }
  }
  const tenancy = await createIdentityTenancyTesting(
    base as unknown as IdentityTenancyOptions & IdentityTenancyTestOptions,
  );
  return {
    tenancy,
    identityPort: tenancy.identityPort,
    keyCustodyPort: tenancy.keyCustodyPort,
    controlPlane: tenancy.controlPlane,
    tenantDb: tenancy.tenantDb,
    logs,
    clock,
    faults,
    snapshot() {
      return {
        controlPlane: tenancy.controlPlane.snapshot(),
        tenantDb: tenancy.tenantDb.snapshot(),
      };
    },
  };
}

export async function expectSuccess<T>(
  fn: () => Promise<Outcome<T>>,
): Promise<T> {
  let outcome: Outcome<T>;
  try {
    outcome = await fn();
  } catch (error) {
    assert.fail(`operation threw unexpectedly: ${String(error)}`);
  }
  assert.equal(outcome.ok, true, `expected success but got ${JSON.stringify(outcome)}`);
  if (!outcome.ok) throw new Error('unreachable');
  return outcome.value;
}

export interface ExpectedRefusal {
  readonly operation: string;
  readonly refusal: string;
  readonly field?: string;
  readonly subject?: string;
  readonly canaries?: readonly string[];
  readonly skipStoreSnapshot?: boolean;
  readonly skipIdAssertion?: boolean;
}

export async function expectRefusal<T>(
  h: Harness,
  fn: () => Promise<Outcome<T>>,
  expected: ExpectedRefusal,
): Promise<{ outcome: Extract<Outcome<T>, { ok: false }>; log: StructuredLogEntry }> {
  const before = JSON.stringify(h.snapshot());
  const beforeLogs = h.logs.entries.length;
  let outcome: Outcome<T>;
  try {
    outcome = await fn();
  } catch (error) {
    assert.fail(`operation threw unexpectedly: ${String(error)}`);
  }
  assert.equal(outcome.ok, false, `expected refusal ${expected.refusal} but succeeded`);
  if (outcome.ok) throw new Error('unreachable');
  assert.equal(outcome.refusal, expected.refusal);
  if (expected.field !== undefined) assert.equal(outcome.field, expected.field);
  if (expected.subject !== undefined) assert.equal(outcome.subject, expected.subject);
  if (!expected.skipStoreSnapshot) {
    assert.equal(JSON.stringify(h.snapshot()), before, 'refusal mutated state');
  }
  const newLogs = h.logs.entries.slice(beforeLogs);
  assert.equal(newLogs.length, 1, `expected exactly one log, got ${JSON.stringify(newLogs)}`);
  const log = newLogs[0] as StructuredLogEntry;
  assert.equal(log.subsystem, 'identity-tenancy');
  assert.equal(log.operation, expected.operation);
  assert.equal(log.refusal, expected.refusal);
  assert.equal(log.level, expected.refusal === 'internal_error' ? 'error' : 'warn');
  assert.ok(typeof log.event === 'string' && log.event.length > 0);
  assert.ok(typeof log.requestId === 'string' && log.requestId.length > 0);
  assert.ok(typeof log.correlationId === 'string' && log.correlationId.length > 0);
  assert.ok(log.detail !== undefined);
  const detailBytes = Buffer.byteLength(JSON.stringify(log.detail), 'utf8');
  assert.ok(detailBytes <= getLimitNumber('log_detail_bytes_max'));
  if (expected.canaries) {
    const serialized = JSON.stringify({ log, outcome });
    for (const canary of expected.canaries) {
      assert.equal(serialized.includes(canary), false, `canary leaked: ${canary}`);
    }
  }
  return { outcome, log };
}

export async function createLocalSession(
  h: Harness,
  login = 'alice',
  password = 'alice-password-canary',
): Promise<{ account: AccountRecord; session: AuthenticatedSession; password: string }> {
  const account = await expectSuccess(() =>
    h.identityPort.createLocalAccount({ ctx: ctx(), login, password, displayName: login }),
  );
  const session = await expectSuccess(() =>
    h.identityPort.authenticateLocalAccount({ ctx: ctx(), login, password }),
  );
  return { account, session, password };
}

export async function loginSession(
  h: Harness,
  login: string,
  password: string,
): Promise<AuthenticatedSession> {
  return expectSuccess(() =>
    h.identityPort.authenticateLocalAccount({ ctx: ctx(), login, password }),
  );
}

export async function resolveOwner(
  h: Harness,
  sessionRef: string,
  wikiId: string,
): Promise<ResolvedAuthority> {
  return expectSuccess(() =>
    h.identityPort.resolveAuthority({ ctx: ctx(), sessionRef, wikiId }),
  );
}

export async function provisionWiki(
  h: Harness,
  sessionRef: string,
  overrides: {
    wikiName?: string;
    encryptionLevel?: 'client_no_escrow' | 'client_escrow_wrapped' | 'public';
    acknowledgeNoEscrowHazard?: boolean;
    escrowWrappedKey?: string | null;
    region?: string;
  } = {},
): Promise<TenantWikiRecord> {
  const input: Record<string, unknown> = {
    ctx: ctx(),
    sessionRef,
    wikiName: overrides.wikiName ?? 'Test Wiki',
  };
  if (overrides.encryptionLevel !== undefined) input['encryptionLevel'] = overrides.encryptionLevel;
  if (overrides.acknowledgeNoEscrowHazard !== undefined) {
    input['acknowledgeNoEscrowHazard'] = overrides.acknowledgeNoEscrowHazard;
  }
  if (overrides.escrowWrappedKey === null) {
    // omit escrow
  } else if (overrides.escrowWrappedKey !== undefined) {
    input['escrowWrappedKey'] = overrides.escrowWrappedKey;
  } else if (overrides.encryptionLevel === undefined || overrides.encryptionLevel === 'client_escrow_wrapped') {
    input['escrowWrappedKey'] = ESCROW_CANARY;
  }
  if (overrides.region !== undefined) input['region'] = overrides.region;
  return expectSuccess(() =>
    h.identityPort.provisionTenantWiki(
      input as unknown as Parameters<IdentityTenancyInternal['identityPort']['provisionTenantWiki']>[0],
    ),
  );
}

export async function provisionDefault(
  h: Harness,
  sessionRef: string,
): Promise<{ record: TenantWikiRecord; authority: ResolvedAuthority }> {
  const record = await provisionWiki(h, sessionRef);
  const authority = await resolveOwner(h, sessionRef, record.wikiId);
  return { record, authority };
}

let seedCounter = 0;

export async function seedWikiWithoutKey(
  h: Harness,
  ownerAccountId: string,
  sessionRef: string,
  options: { level?: 'client_no_escrow' | 'client_escrow_wrapped' | 'public' } = {},
): Promise<{ tenantId: string; wikiId: string; databaseId: string; authority: ResolvedAuthority }> {
  seedCounter += 1;
  const tenantId = `ten-seed-${seedCounter}`;
  const wikiId = `wiki-seed-${seedCounter}`;
  const created = await h.tenantDb.createDatabase(tenantId);
  const now = h.clock.now().toISOString();
  h.controlPlane.putTenant({
    tenantId,
    wikiId,
    databaseId: created.databaseId,
    state: 'active',
    createdAt: now,
  });
  h.controlPlane.putWiki({
    wikiId,
    tenantId,
    name: `Seeded ${wikiId}`,
    ownerAccountId,
    encryptionLevel: options.level ?? 'client_escrow_wrapped',
    keyId: '',
    state: 'active',
    createdAt: now,
  });
  const db = h.tenantDb.getTenantDb(tenantId);
  if (!db) throw new Error('seed tenant db missing');
  db.putAcl({
    wikiId,
    accountId: ownerAccountId,
    role: 'owner',
    createdAt: now,
    updatedAt: now,
    grantedBy: ownerAccountId,
  });
  const authority = await resolveOwner(h, sessionRef, wikiId);
  return { tenantId, wikiId, databaseId: created.databaseId, authority };
}

export const IDENTITY_OPERATIONS = [
  'createLocalAccount',
  'authenticateLocalAccount',
  'authenticateDeviceToken',
  'beginOidcAuthorization',
  'authenticateOidcCallback',
  'linkOidcSubject',
  'enrollDevice',
  'revokeDevice',
  'enrollSecondFactor',
  'revokeSecondFactor',
  'provisionTenantWiki',
  'getTenantRecord',
  'resolveAuthority',
  'authorizeAction',
  'liftWikiEncryption',
  'authorizeSystemRestore',
  'setWikiAclRow',
  'revokeWikiAclRow',
  'getAclRow',
  'issueCapabilityGrant',
  'verifyCapabilityGrant',
  'revokeCapabilityGrant',
  'issueCrossTenantCapabilityBinding',
  'verifyCrossTenantCapabilityBinding',
  'resolveCrossTenantTargetAuthority',
  'revokeCrossTenantCapabilityBinding',
  'requestTenantDeletion',
  'finalizeTenantDeletion',
] as const;

export const KEY_OPERATIONS = [
  'initializeWikiKey',
  'getKeyRecord',
  'releaseEscrowKey',
  'issueRepositoryKeyCapability',
  'redeemRepositoryKeyCapability',
  'destroyWikiKey',
] as const;

export const ALL_OPERATIONS = [...IDENTITY_OPERATIONS, ...KEY_OPERATIONS] as const;

export interface OperationCall {
  readonly operation: string;
  readonly input: Record<string, unknown>;
  invoke(): Promise<Outcome<unknown>>;
}

function fakeAuthority(): ResolvedAuthority {
  return {
    authorityRef: 'auth-000001',
    principalId: 'acct-000001',
    tenantId: 'ten-000001',
    wikiId: 'wiki-000001',
    role: 'owner',
    encryptionLevel: 'client_escrow_wrapped',
    authMethod: 'local_password',
    issuedAt: '2026-12-22T00:00:00.000Z',
    expiresAt: '2026-12-22T01:00:00.000Z',
  };
}

export function invokeOperation(
  h: Harness,
  operation: string,
  input: Record<string, unknown>,
): Promise<Outcome<unknown>> {
  const isIdentity = (IDENTITY_OPERATIONS as readonly string[]).includes(operation);
  const port = isIdentity
    ? (h.identityPort as unknown as Record<string, (arg: unknown) => Promise<Outcome<unknown>>>)
    : (h.keyCustodyPort as unknown as Record<string, (arg: unknown) => Promise<Outcome<unknown>>>);
  const method = port[operation];
  if (!method) throw new Error(`unknown operation ${operation}`);
  return method.call(port, input);
}

export function buildOperationCalls(h: Harness, context: OperationContext): OperationCall[] {
  const authority = fakeAuthority();
  const base: Record<string, Record<string, unknown>> = {
    createLocalAccount: {
      ctx: context,
      login: 'allops-user',
      password: 'allops-password-canary',
    },
    authenticateLocalAccount: {
      ctx: context,
      login: 'allops-user',
      password: 'allops-password-canary',
    },
    authenticateDeviceToken: { ctx: context, token: 'device-token-shaped-123' },
    beginOidcAuthorization: {
      ctx: context,
      providerId: 'oidc-main',
      purpose: 'login',
      browserBinding: 'browser-binding-123',
    },
    authenticateOidcCallback: {
      ctx: context,
      providerId: 'oidc-main',
      callback: { code: 'code-1', state: 'state-1', browserBinding: 'browser-binding-123' },
    },
    linkOidcSubject: {
      ctx: context,
      sessionRef: 'sess-000001',
      providerId: 'oidc-main',
      callback: { code: 'code-1', state: 'state-1', browserBinding: 'browser-binding-123' },
    },
    enrollDevice: { ctx: context, sessionRef: 'sess-000001', label: 'laptop' },
    revokeDevice: { ctx: context, sessionRef: 'sess-000001', deviceId: 'dev-000001' },
    enrollSecondFactor: {
      ctx: context,
      sessionRef: 'sess-000001',
      method: 'totp',
      proof: 'proof-123',
    },
    revokeSecondFactor: {
      ctx: context,
      sessionRef: 'sess-000001',
      secondFactorId: 'factor-000001',
    },
    provisionTenantWiki: {
      ctx: context,
      sessionRef: 'sess-000001',
      wikiName: 'All Ops Wiki',
      encryptionLevel: 'public',
    },
    getTenantRecord: { ctx: context, authority, tenantId: authority.tenantId },
    resolveAuthority: { ctx: context, sessionRef: 'sess-000001', wikiId: authority.wikiId },
    authorizeAction: { ctx: context, authority, action: 'wiki.read', resource: 'doc-1' },
    liftWikiEncryption: {
      ctx: context,
      authority,
      wikiId: authority.wikiId,
      confirmIrreversibleLift: true,
      acknowledgeLiftHazard: true,
    },
    authorizeSystemRestore: {
      ctx: context,
      sessionRef: 'sess-000001',
      restoreId: 'restore-1',
      affectedWikiIds: [authority.wikiId],
    },
    setWikiAclRow: {
      ctx: context,
      authority,
      wikiId: authority.wikiId,
      accountId: 'acct-000002',
      role: 'editor',
    },
    revokeWikiAclRow: {
      ctx: context,
      authority,
      wikiId: authority.wikiId,
      accountId: 'acct-000002',
    },
    getAclRow: {
      ctx: context,
      authority,
      wikiId: authority.wikiId,
      accountId: 'acct-000002',
    },
    issueCapabilityGrant: {
      ctx: context,
      authority,
      wikiId: authority.wikiId,
      scope: 'read',
    },
    verifyCapabilityGrant: {
      ctx: context,
      wikiId: authority.wikiId,
      token: 'cap-token-shaped-123',
    },
    revokeCapabilityGrant: {
      ctx: context,
      authority,
      wikiId: authority.wikiId,
      grantId: 'grant-000001',
    },
    issueCrossTenantCapabilityBinding: {
      ctx: context,
      authority,
      sourceWikiId: authority.wikiId,
      targetTenantId: 'ten-000002',
      targetWikiId: 'wiki-000002',
      targetReference: 'page-1',
      scope: 'interlink.reference',
    },
    verifyCrossTenantCapabilityBinding: {
      ctx: context,
      token: 'binding-token-shaped-123',
      targetTenantId: 'ten-000002',
      targetWikiId: 'wiki-000002',
      targetReference: 'page-1',
      scope: 'interlink.reference',
    },
    resolveCrossTenantTargetAuthority: {
      ctx: context,
      token: 'binding-token-shaped-123',
      targetTenantId: 'ten-000002',
      targetWikiId: 'wiki-000002',
      targetReference: 'page-1',
      scope: 'interlink.reference',
    },
    revokeCrossTenantCapabilityBinding: {
      ctx: context,
      authority,
      sourceWikiId: authority.wikiId,
      bindingId: 'binding-000001',
    },
    requestTenantDeletion: { ctx: context, authority, tenantId: authority.tenantId },
    finalizeTenantDeletion: { ctx: context, authority, tenantId: authority.tenantId },
    initializeWikiKey: {
      ctx: context,
      authority,
      tenantId: authority.tenantId,
      wikiId: authority.wikiId,
      encryptionLevel: 'public',
    },
    getKeyRecord: { ctx: context, authority },
    releaseEscrowKey: {
      ctx: context,
      authority,
      secondFactor: { method: 'totp', proof: 'proof-123' },
    },
    issueRepositoryKeyCapability: {
      ctx: context,
      authority,
      operation: 'repository.verify',
    },
    redeemRepositoryKeyCapability: {
      ctx: context,
      capabilityId: 'cap-000001',
      wikiId: authority.wikiId,
      operation: 'repository.verify',
    },
    destroyWikiKey: { ctx: context, authority, wikiId: authority.wikiId },
  };
  return ALL_OPERATIONS.map((operation) => {
    const input = base[operation] ?? {};
    return {
      operation,
      input,
      invoke(): Promise<Outcome<unknown>> {
        return invokeOperation(h, operation, input);
      },
    };
  });
}

export function assertNoCanaries(value: unknown, canaries: readonly string[]): void {
  const text = JSON.stringify(value);
  for (const canary of canaries) {
    assert.equal(text.includes(canary), false, `canary leaked: ${canary}`);
  }
}
