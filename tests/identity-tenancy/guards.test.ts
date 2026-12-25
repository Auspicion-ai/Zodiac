import assert from 'node:assert/strict';
import test from 'node:test';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import { InMemoryLogger } from '../../src/shared/logging.ts';
import { ComponentLogger } from '../../src/identity-tenancy/logging/redacted-events.ts';
import { deriveExternalContext } from '../../src/identity-tenancy/guards.ts';
import {
  ALL_OPERATIONS,
  buildOperationCalls,
  createHarness,
  ctx,
  expectRefusal,
  invokeOperation,
  type Harness,
} from './helpers.ts';

test('IDT-UT-01: every port operation refuses mcp_not_available before lookup or mutation', async () => {
  const h = await createHarness({ seedOperator: false });
  const initial = JSON.stringify(h.snapshot());
  const calls = buildOperationCalls(h, ctx('mcp'));
  assert.equal(calls.length, 34);
  assert.equal(new Set(calls.map((c) => c.operation)).size, 34);
  for (const call of calls) {
    const { log } = await expectRefusal(h, call.invoke, {
      operation: call.operation,
      refusal: 'mcp_not_available',
      field: 'surface',
    });
    assert.equal(log.level, 'warn');
  }
  assert.equal(JSON.stringify(h.snapshot()), initial);
});

test('IDT-UT-01/AV-17: external adapter derives http/mcp and rejects caller-supplied internal', () => {
  const rejected = deriveExternalContext({
    requestId: 'req-1',
    correlationId: 'corr-1',
    derivedSurface: 'http',
    callerSurface: 'internal',
  });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.refusal, 'validation_error');
    assert.equal(rejected.field, 'surface');
  }
  const derived = deriveExternalContext({
    requestId: 'req-1',
    correlationId: 'corr-1',
    derivedSurface: 'http',
  });
  assert.equal(derived.ok, true);
  if (derived.ok) assert.equal(derived.value.surface, 'http');
  const mcp = deriveExternalContext({
    requestId: 'req-1',
    correlationId: 'corr-1',
    derivedSurface: 'mcp',
    callerSurface: 'mcp',
  });
  assert.equal(mcp.ok, true);
  if (mcp.ok) assert.equal(mcp.value.surface, 'mcp');
  const oversize = deriveExternalContext({
    requestId: 'r'.repeat(getLimitNumber('correlation_id_bytes_max') + 1),
    correlationId: 'corr-1',
    derivedSurface: 'http',
  });
  assert.equal(oversize.ok, false);
  if (!oversize.ok) assert.equal(oversize.field, 'ctx');
});

test('IDT-UT-10: rate limiter applies to every operation, refuses rate_limited with no mutation', async () => {
  const h = await createHarness({ seedOperator: false, rateLimitPerMinute: 1 });
  const calls = buildOperationCalls(h, ctx('http'));
  for (const call of calls) {
    // First call consumes the per-operation window. It may succeed (e.g. account
    // creation) or refuse on credentials/authorization; either way it is not the
    // rate_limited path under test.
    await call.invoke();
    const before = JSON.stringify(h.snapshot());
    const { outcome } = await expectRefusal(h, () => call.invoke(), {
      operation: call.operation,
      refusal: 'rate_limited',
      subject: 'rate_limit',
    });
    assert.equal(outcome.ok, false);
    assert.equal(JSON.stringify(h.snapshot()), before);
  }
});

test('IDT-UT-02/AV-10: every operation rejects unknown extra keys with validation_error', async () => {
  const h = await createHarness({ seedOperator: false });
  const calls = buildOperationCalls(h, ctx('http'));
  const initial = JSON.stringify(h.snapshot());
  for (const call of calls) {
    const input = { ...call.input, unexpectedExtra: 'x' };
    await expectRefusal(h, () => invokeOperation(h, call.operation, input), {
      operation: call.operation,
      refusal: 'validation_error',
      field: 'unexpectedExtra',
    });
  }
  assert.equal(JSON.stringify(h.snapshot()), initial);
});

test('IDT-UT-02/AV-10: every operation rejects its missing required key with its canonical refusal', async () => {
  const h = await createHarness({ seedOperator: false });
  const calls = buildOperationCalls(h, ctx('http'));
  const expectedMissing: Record<
    string,
    { key: string; refusal: string; field?: string }
  > = {
    createLocalAccount: { key: 'login', refusal: 'validation_error', field: 'login' },
    authenticateLocalAccount: { key: 'login', refusal: 'validation_error', field: 'login' },
    authenticateDeviceToken: { key: 'token', refusal: 'unauthenticated', field: 'token' },
    beginOidcAuthorization: { key: 'providerId', refusal: 'validation_error', field: 'providerId' },
    authenticateOidcCallback: { key: 'callback', refusal: 'validation_error', field: 'callback' },
    linkOidcSubject: { key: 'sessionRef', refusal: 'validation_error', field: 'sessionRef' },
    enrollDevice: { key: 'sessionRef', refusal: 'validation_error', field: 'sessionRef' },
    revokeDevice: { key: 'deviceId', refusal: 'validation_error', field: 'deviceId' },
    enrollSecondFactor: { key: 'proof', refusal: 'validation_error', field: 'proof' },
    revokeSecondFactor: {
      key: 'secondFactorId',
      refusal: 'validation_error',
      field: 'secondFactorId',
    },
    provisionTenantWiki: { key: 'wikiName', refusal: 'validation_error', field: 'wikiName' },
    getTenantRecord: { key: 'tenantId', refusal: 'validation_error', field: 'tenantId' },
    resolveAuthority: { key: 'wikiId', refusal: 'validation_error', field: 'wikiId' },
    authorizeAction: { key: 'action', refusal: 'validation_error', field: 'action' },
    liftWikiEncryption: {
      key: 'confirmIrreversibleLift',
      refusal: 'validation_error',
      field: 'confirmIrreversibleLift',
    },
    authorizeSystemRestore: {
      key: 'affectedWikiIds',
      refusal: 'validation_error',
      field: 'affectedWikiIds',
    },
    setWikiAclRow: { key: 'role', refusal: 'validation_error', field: 'role' },
    revokeWikiAclRow: { key: 'accountId', refusal: 'validation_error', field: 'accountId' },
    getAclRow: { key: 'accountId', refusal: 'validation_error', field: 'accountId' },
    issueCapabilityGrant: { key: 'scope', refusal: 'validation_error', field: 'scope' },
    verifyCapabilityGrant: { key: 'token', refusal: 'capability_invalid', field: 'token' },
    revokeCapabilityGrant: { key: 'grantId', refusal: 'validation_error', field: 'grantId' },
    issueCrossTenantCapabilityBinding: {
      key: 'targetReference',
      refusal: 'validation_error',
      field: 'targetReference',
    },
    verifyCrossTenantCapabilityBinding: {
      key: 'token',
      refusal: 'capability_invalid',
      field: 'token',
    },
    resolveCrossTenantTargetAuthority: {
      key: 'token',
      refusal: 'capability_invalid',
      field: 'token',
    },
    revokeCrossTenantCapabilityBinding: {
      key: 'bindingId',
      refusal: 'validation_error',
      field: 'bindingId',
    },
    requestTenantDeletion: { key: 'tenantId', refusal: 'validation_error', field: 'tenantId' },
    finalizeTenantDeletion: { key: 'tenantId', refusal: 'validation_error', field: 'tenantId' },
    initializeWikiKey: {
      key: 'encryptionLevel',
      refusal: 'validation_error',
      field: 'encryptionLevel',
    },
    getKeyRecord: { key: 'authority', refusal: 'validation_error', field: 'authority' },
    releaseEscrowKey: { key: 'authority', refusal: 'validation_error', field: 'authority' },
    issueRepositoryKeyCapability: {
      key: 'operation',
      refusal: 'validation_error',
      field: 'operation',
    },
    redeemRepositoryKeyCapability: {
      key: 'capabilityId',
      refusal: 'validation_error',
      field: 'capabilityId',
    },
    destroyWikiKey: { key: 'wikiId', refusal: 'validation_error', field: 'wikiId' },
  };
  const initial = JSON.stringify(h.snapshot());
  for (const call of calls) {
    const expected = expectedMissing[call.operation];
    assert.ok(expected, `missing expectation for ${call.operation}`);
    const input = { ...call.input };
    delete input[expected.key];
    await expectRefusal(h, () => invokeOperation(h, call.operation, input), {
      operation: call.operation,
      refusal: expected.refusal,
      ...(expected.field !== undefined ? { field: expected.field } : {}),
    });
  }
  assert.equal(JSON.stringify(h.snapshot()), initial);
});

test('IDT-UT-02: missing required key, wrong type, nested object and deep nesting refusals', async () => {

  const h = await createHarness({ seedOperator: false });
  await expectRefusal(
    h,
    () =>
      h.identityPort.createLocalAccount({
        ctx: ctx(),
        login: 'alice',
      } as never),
    { operation: 'createLocalAccount', refusal: 'validation_error', field: 'password' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveAuthority({
        ctx: ctx(),
        sessionRef: 'sess-1',
        wikiId: 123 as never,
      }),
    { operation: 'resolveAuthority', refusal: 'validation_error', field: 'wikiId' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveAuthority({
        ctx: ctx(),
        sessionRef: 'sess-1',
        wikiId: { nested: { deeper: 'value' } } as never,
      }),
    { operation: 'resolveAuthority', refusal: 'validation_error', field: 'wikiId' },
  );
  const deep: Record<string, unknown> = {};
  let cursor = deep;
  for (let i = 0; i < 20; i += 1) {
    const next: Record<string, unknown> = {};
    cursor['next'] = next;
    cursor = next;
  }
  await expectRefusal(
    h,
    () =>
      h.identityPort.createLocalAccount({
        ctx: ctx(),
        login: 'alice',
        password: 'pw',
        displayName: deep as never,
      }),
    { operation: 'createLocalAccount', refusal: 'validation_error', field: 'body' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: {
          authorityRef: 'auth-1',
          principalId: 'acct-1',
          tenantId: 'ten-1',
          wikiId: 'wiki-1',
          role: 'owner',
          encryptionLevel: 'public',
          authMethod: 'local_password',
          issuedAt: '2026-12-22T00:00:00.000Z',
          expiresAt: '2026-12-22T01:00:00.000Z',
          extraField: 'nope',
        } as never,
        action: 'wiki.read',
      }),
    { operation: 'authorizeAction', refusal: 'validation_error', field: 'authority.extraField' },
  );
});

test('IDT-UT-03/AV-10: body bound, field oversize, context id bounds and log detail bound', async () => {
  const h = await createHarness({ seedOperator: false });
  await expectRefusal(
    h,
    () =>
      h.identityPort.createLocalAccount({
        ctx: ctx(),
        login: 'big',
        password: 'x'.repeat(getLimitNumber('json_request_body_bytes_max') + 100),
      }),
    {
      operation: 'createLocalAccount',
      refusal: 'payload_too_large',
      field: 'body',
      subject: 'request_body',
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: 'sess-1',
        wikiName: 'w'.repeat(257),
        encryptionLevel: 'public',
      }),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'wikiName' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.createLocalAccount({
        ctx: ctx('http', {
          requestId: 'r'.repeat(getLimitNumber('correlation_id_bytes_max') + 1),
        }),
        login: 'reqid',
        password: 'pw',
      }),
    { operation: 'createLocalAccount', refusal: 'validation_error', field: 'ctx.requestId' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.createLocalAccount({
        ctx: ctx('http', {
          correlationId: 'c'.repeat(getLimitNumber('correlation_id_bytes_max') + 1),
        }),
        login: 'corrid',
        password: 'pw',
      }),
    { operation: 'createLocalAccount', refusal: 'validation_error', field: 'ctx.correlationId' },
  );

  const sink = new InMemoryLogger();
  const logger = new ComponentLogger(sink);
  const hugeDetail: Record<string, string> = {};
  for (let i = 0; i < 30; i += 1) {
    hugeDetail[`field${i}`] = 'd'.repeat(400);
  }
  logger.refusal({
    operation: 'createLocalAccount',
    ids: { requestId: 'req-log', correlationId: 'corr-log' },
    refusal: 'validation_error',
    detail: hugeDetail,
  });
  logger.audit({
    operation: 'createLocalAccount',
    ids: { requestId: 'req-log', correlationId: 'corr-log' },
    detail: hugeDetail,
  });
  for (const entry of sink.entries) {
    assert.equal(entry.subsystem, 'identity-tenancy');
    assert.ok(
      Buffer.byteLength(JSON.stringify(entry.detail), 'utf8') <=
        getLimitNumber('log_detail_bytes_max'),
    );
  }
  const secretSink = new InMemoryLogger();
  const secretLogger = new ComponentLogger(secretSink);
  secretLogger.refusal({
    operation: 'authenticateLocalAccount',
    ids: { requestId: 'r', correlationId: 'c' },
    refusal: 'unauthenticated',
    detail: {
      password: 'password-canary',
      token: 'token-canary',
      capability: 'cap-canary',
      proof: 'proof-canary',
      escrow: 'escrow-canary',
      safe: 'ok',
    },
  });
  const entry = secretSink.entries[0];
  assert.ok(entry);
  assert.equal(entry.detail['password'], '[redacted]');
  assert.equal(entry.detail['token'], '[redacted]');
  assert.equal(entry.detail['capability'], '[redacted]');
  assert.equal(entry.detail['proof'], '[redacted]');
  assert.equal(entry.detail['escrow'], '[redacted]');
  assert.equal(entry.detail['safe'], 'ok');
  assert.equal(JSON.stringify(entry).includes('canary'), false);
});

test('IDT-UT-07: unexpected/scripted timeout maps to redacted internal_error without throwing', async () => {
  const h = await createHarness({ seedOperator: false });
  // A slow provider verifier exercises the request deadline path.
  const slowHarness = await createHarness({
    seedOperator: false,
    requestTimeoutMs: 500,
    oidcVerifier: {
      async verify() {
        await new Promise((resolve) => setTimeout(resolve, 800));
        return { ok: false };
      },
    },
  });
  const { account, session } = await (async () => {
    const a = await expectSuccessLocal(slowHarness, 'slow-oidc');
    return a;
  })();
  const start = await slowHarness.identityPort.beginOidcAuthorization({
    ctx: ctx(),
    providerId: 'oidc-main',
    purpose: 'login',
    browserBinding: 'binding-slow',
  });
  assert.equal(start.ok, true);
  if (!start.ok) return;
  const before = JSON.stringify(slowHarness.snapshot());
  const beforeLogs = slowHarness.logs.entries.length;
  const callback = await slowHarness.identityPort.authenticateOidcCallback({
    ctx: ctx(),
    providerId: 'oidc-main',
    callback: {
      code: 'code-slow',
      state: start.value.state,
      browserBinding: 'binding-slow',
    },
  });
  assert.equal(callback.ok, false);
  if (!callback.ok) assert.equal(callback.refusal, 'internal_error');
  assert.equal(JSON.stringify(slowHarness.snapshot()), before);
  const logs = slowHarness.logs.entries.slice(beforeLogs);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.level, 'error');
  assert.equal(logs[0]?.refusal, 'internal_error');
  assert.equal(logs[0]?.operation, 'authenticateOidcCallback');
  void h;
  void account;
  void session;
});

async function expectSuccessLocal(h: Harness, login: string) {
  const account = await h.identityPort.createLocalAccount({
    ctx: ctx(),
    login,
    password: 'password-canary',
  });
  assert.equal(account.ok, true);
  if (!account.ok) throw new Error('account failed');
  const session = await h.identityPort.authenticateLocalAccount({
    ctx: ctx(),
    login,
    password: 'password-canary',
  });
  assert.equal(session.ok, true);
  if (!session.ok) throw new Error('session failed');
  return { account: account.value, session: session.value };
}

test('ALL operations list is complete', () => {
  assert.equal(ALL_OPERATIONS.length, 34);
});
