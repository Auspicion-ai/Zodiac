import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createIdSource, DeterministicClock } from '../../src/shared/clock.ts';
import { InMemoryLogger } from '../../src/shared/logging.ts';
import * as compositionModule from '../../src/identity-tenancy/composition.ts';
import { createIdentityTenancy, validateIdentityTenancyConfig } from '../../src/identity-tenancy/composition.ts';
import { createIdentityTenancyTesting } from './testing.ts';
import type { ProvisioningAdapter } from '../../src/identity-tenancy/storage/tenant-db.ts';
import {
  SECOND_FACTOR_PROOF_CACHE_MAX_PER_ACCOUNT,
  SECOND_FACTOR_PROOF_CACHE_TTL_MS,
} from '../../src/identity-tenancy/constants.ts';
import {
  createOperationScope,
  deactivateOperationScope,
  OperationCancelledError,
  runWithOperationScope,
} from '../../src/identity-tenancy/operation-scope.ts';
import type { ResolvedAuthority } from '../../src/identity-tenancy/ports/identity-port.ts';
import {
  BASE_TIME,
  ESCROW_CANARY,
  REPO_MASTER_CANARY,
  assertNoCanaries,
  createHarness,
  createLocalSession,
  createSequentialTokenSource,
  createTestOidcProviderVerifier,
  createTestOidcVerifier,
  createTestRegionPolicy,
  createTestSecondFactorVerifier,
  ctx,
  expectRefusal,
  expectSuccess,
  provisionWiki,
  resolveOwner,
  seedWikiWithoutKey,
  type Harness,
} from './helpers.ts';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('REV-10: production factory exposes only the two ports; operator seeding is startup-only', async () => {
  const ports = await createIdentityTenancy({
    clock: new DeterministicClock(BASE_TIME),
    idSource: createIdSource(),
    tokenSource: createSequentialTokenSource(),
    loggerSink: new InMemoryLogger(),
    repositoryMasterKey: REPO_MASTER_CANARY,
    regionPolicy: createTestRegionPolicy(),
    secondFactorVerifier: createTestSecondFactorVerifier(),
    configuredOidcProviders: [],
    operatorAccounts: [
      { login: 'operator', password: 'operator-boundary-password', displayName: 'Operator' },
    ],
  });
  assert.deepEqual(Object.keys(ports).sort(), ['identityPort', 'keyCustodyPort']);
  assert.equal('controlPlane' in ports, false);
  assert.equal('tenantDb' in ports, false);
  assert.equal('logger' in ports, false);
  assert.equal('authorizer' in ports, false);
  assert.equal('accounts' in ports, false);
  const operatorSession = await expectSuccess(() =>
    ports.identityPort.authenticateLocalAccount({
      ctx: ctx(),
      login: 'operator',
      password: 'operator-boundary-password',
    }),
  );
  assert.equal(operatorSession.principal.accountKind, 'operator');
});

test('REV-08: repository master key is required and produces stable material when shared', async () => {
  await assert.rejects(
    () => createIdentityTenancy({ configuredOidcProviders: [] }),
    /repositoryMasterKey/,
  );
  await assert.rejects(
    () => createIdentityTenancyTesting({ configuredOidcProviders: [] }),
    /repositoryMasterKey/,
  );
  await assert.rejects(
    () => createIdentityTenancy({ repositoryMasterKey: '   ', configuredOidcProviders: [] }),
    /repositoryMasterKey/,
  );

  const mats: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const h = await createHarness({ seedOperator: false });
    const alice = await createLocalSession(h, 'alice');
    const wiki = await provisionWiki(h, alice.session.sessionRef, {
      wikiName: 'Stable Repo',
      encryptionLevel: 'public',
    });
    const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
    const cap = await expectSuccess(() =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: owner,
        operation: 'repository.verify',
      }),
    );
    const material = await expectSuccess(() =>
      h.keyCustodyPort.redeemRepositoryKeyCapability({
        ctx: ctx('internal'),
        capabilityId: cap.capabilityId,
        wikiId: wiki.wikiId,
        operation: 'repository.verify',
      }),
    );
    mats.push(material.keyMaterial);
  }
  assert.equal(mats[0], mats[1]);
});

test('REV-15: provisioning fails closed without an injected region policy', async () => {
  const h = await createHarness({ seedOperator: false, regionPolicy: undefined });
  const alice = await createLocalSession(h, 'alice');
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'No Policy Default Region',
        encryptionLevel: 'public',
      }),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'region' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'No Policy Explicit Region',
        encryptionLevel: 'public',
        region: 'us-east',
      }),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'region' },
  );
  const snapshot = JSON.parse(JSON.stringify(h.snapshot())) as {
    controlPlane: { tenants: unknown[]; wikis: unknown[] };
    tenantDb: { databases: unknown[] };
  };
  assert.equal(snapshot.controlPlane.tenants.length, 0);
  assert.equal(snapshot.controlPlane.wikis.length, 0);
  assert.equal(snapshot.tenantDb.databases.length, 0);
});

test('REV-01: OIDC requires injected per-provider verifiers and fails closed by default', async () => {
  await assert.rejects(
    () =>
      createIdentityTenancyTesting({
        repositoryMasterKey: REPO_MASTER_CANARY,
        regionPolicy: createTestRegionPolicy(),
        configuredOidcProviders: ['oidc-main'],
      }),
    /oidc verifier is required/,
  );

  const unconfigured = await createHarness({ configuredOidcProviders: [] });
  await expectRefusal(
    unconfigured,
    () =>
      unconfigured.identityPort.beginOidcAuthorization({
        ctx: ctx(),
        providerId: 'oidc-main',
        purpose: 'login',
        browserBinding: 'binding',
      }),
    { operation: 'beginOidcAuthorization', refusal: 'validation_error', field: 'providerId' },
  );
  await expectRefusal(
    unconfigured,
    () =>
      unconfigured.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: { code: 'x', state: 's', browserBinding: 'binding' },
      }),
    { operation: 'authenticateOidcCallback', refusal: 'unauthenticated', field: 'providerId' },
  );

  const h = await createHarness({ configuredOidcProviders: ['oidc-main'] });
  await expectRefusal(
    h,
    () =>
      h.identityPort.beginOidcAuthorization({
        ctx: ctx(),
        providerId: 'rogue-provider',
        purpose: 'login',
        browserBinding: 'binding',
      }),
    { operation: 'beginOidcAuthorization', refusal: 'validation_error', field: 'providerId' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'rogue-provider',
        callback: { code: 'x', state: 's', browserBinding: 'binding' },
      }),
    { operation: 'authenticateOidcCallback', refusal: 'unauthenticated', field: 'providerId' },
  );
});

test('REV-01/REV-12: injected OIDC verifier rejects forged signature, wrong issuer/audience, expired assertion, missing nonce/state', async () => {
  const strictVerifier = createTestOidcProviderVerifier(async ({ providerId, callback }) => {
    const parts = callback.code.split('|');
    if (parts.length !== 6) return { ok: false };
    const [sig, subject, nonce, issuer, audience, expiry] = parts;
    if (sig !== 'signed') return { ok: false };
    if (subject !== 'provider-subject-strict') return { ok: false };
    if (nonce === undefined || nonce.length === 0) return { ok: false };
    if (issuer !== 'https://issuer.example') return { ok: false };
    if (audience !== 'zodiac') return { ok: false };
    if (expiry !== 'valid-until-2099') return { ok: false };
    return { ok: true, value: { providerId, subject, nonce } };
  });
  const h = await createHarness({
    configuredOidcProviders: ['oidc-main'],
    oidcVerifier: strictVerifier,
  });
  const alice = await createLocalSession(h, 'alice');
  const linkStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'link',
      browserBinding: 'strict-bind',
      sessionRef: alice.session.sessionRef,
    }),
  );
  const validCode = (nonce: string) =>
    `signed|provider-subject-strict|${nonce}|https://issuer.example|zodiac|valid-until-2099`;
  await expectSuccess(() =>
    h.identityPort.linkOidcSubject({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      providerId: 'oidc-main',
      callback: {
        code: validCode(linkStart.nonce),
        state: linkStart.state,
        browserBinding: 'strict-bind',
      },
    }),
  );

  const loginStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'login',
      browserBinding: 'strict-login-bind',
    }),
  );
  const validLoginCode = validCode(loginStart.nonce);
  const negativeCodes = [
    `forged|provider-subject-strict|${loginStart.nonce}|https://issuer.example|zodiac|valid-until-2099`,
    `signed|provider-subject-strict|${loginStart.nonce}|https://evil.example|zodiac|valid-until-2099`,
    `signed|provider-subject-strict|${loginStart.nonce}|https://issuer.example|wrong-audience|valid-until-2099`,
    `signed|provider-subject-strict|${loginStart.nonce}|https://issuer.example|zodiac|expired-2020`,
  ];
  for (const code of negativeCodes) {
    await expectRefusal(
      h,
      () =>
        h.identityPort.authenticateOidcCallback({
          ctx: ctx(),
          providerId: 'oidc-main',
          callback: {
            code,
            state: loginStart.state,
            browserBinding: 'strict-login-bind',
          },
        }),
      {
        operation: 'authenticateOidcCallback',
        refusal: 'unauthenticated',
        canaries: [code, loginStart.state, loginStart.nonce, 'strict-login-bind'],
      },
    );
  }
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: validLoginCode,
          state: '',
          browserBinding: 'strict-login-bind',
        },
      }),
    {
      operation: 'authenticateOidcCallback',
      refusal: 'unauthenticated',
      field: 'callback.state',
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: validLoginCode,
          browserBinding: 'strict-login-bind',
        } as never,
      }),
    { operation: 'authenticateOidcCallback', refusal: 'unauthenticated', field: 'callback.state' },
  );

  // Missing nonce claim from an otherwise valid verifier refuses without consuming state.
  const missingNonceHarness = await createHarness({
    configuredOidcProviders: ['oidc-main'],
    oidcVerifier: createTestOidcProviderVerifier(async ({ providerId }) => ({
      ok: true,
      value: { providerId, subject: 'subject-no-nonce', nonce: '' },
    })),
  });
  const missingNonceStart = await expectSuccess(() =>
    missingNonceHarness.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'login',
      browserBinding: 'bind-no-nonce',
    }),
  );
  await expectRefusal(
    missingNonceHarness,
    () =>
      missingNonceHarness.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: 'any-code',
          state: missingNonceStart.state,
          browserBinding: 'bind-no-nonce',
        },
      }),
    {
      operation: 'authenticateOidcCallback',
      refusal: 'unauthenticated',
      field: 'callback',
    },
  );

  const session = await expectSuccess(() =>
    h.identityPort.authenticateOidcCallback({
      ctx: ctx(),
      providerId: 'oidc-main',
      callback: {
        code: validLoginCode,
        state: loginStart.state,
        browserBinding: 'strict-login-bind',
      },
    }),
  );
  assert.equal(session.principal.accountId, alice.account.accountId);
  assert.equal(session.principal.authMethod, 'oidc');
});

test('REV-02: timeout is inert for slow hasher, slow verifier and slow provisioning adapter', async () => {
  // Slow password hasher: scrypt exceeds the 1ms deadline.
  const hashHarness = await createHarness({ seedOperator: false, requestTimeoutMs: 1 });
  const hashBefore = JSON.stringify(hashHarness.snapshot());
  const hashLogsBefore = hashHarness.logs.entries.length;
  const hashOutcome = await hashHarness.identityPort.createLocalAccount({
    ctx: ctx(),
    login: 'slow-hash-user',
    password: 'slow-hash-password',
  });
  assert.equal(hashOutcome.ok, false);
  if (!hashOutcome.ok) assert.equal(hashOutcome.refusal, 'internal_error');
  await delay(120);
  assert.equal(JSON.stringify(hashHarness.snapshot()), hashBefore);
  const hashLogs = hashHarness.logs.entries.slice(hashLogsBefore);
  assert.equal(hashLogs.length, 1);
  assert.equal(hashLogs[0]?.refusal, 'internal_error');
  assert.equal(hashLogs[0]?.level, 'error');

  // Slow OIDC verifier: verifier resolves successfully after the deadline, but nothing commits.
  let verifyDelay = 0;
  const slowVerifier = createTestOidcProviderVerifier(async ({ providerId, callback }) => {
    if (verifyDelay > 0) await delay(verifyDelay);
    const parts = callback.code.split('|');
    return {
      ok: true,
      value: { providerId, subject: parts[1] ?? '', nonce: parts[2] ?? '' },
    };
  });
  const verifierHarness = await createHarness({
    configuredOidcProviders: ['oidc-main'],
    oidcVerifier: slowVerifier,
    requestTimeoutMs: 800,
  });
  const alice = await createLocalSession(verifierHarness, 'alice');
  const linkStart = await expectSuccess(() =>
    verifierHarness.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'link',
      browserBinding: 'slow-bind',
      sessionRef: alice.session.sessionRef,
    }),
  );
  await expectSuccess(() =>
    verifierHarness.identityPort.linkOidcSubject({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      providerId: 'oidc-main',
      callback: {
        code: `valid|slow-subject|${linkStart.nonce}`,
        state: linkStart.state,
        browserBinding: 'slow-bind',
      },
    }),
  );
  const loginStart = await expectSuccess(() =>
    verifierHarness.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'login',
      browserBinding: 'slow-login-bind',
    }),
  );
  verifyDelay = 1200;
  const beforeVerify = JSON.stringify(verifierHarness.snapshot());
  const logsBeforeVerify = verifierHarness.logs.entries.length;
  const verifyOutcome = await verifierHarness.identityPort.authenticateOidcCallback({
    ctx: ctx(),
    providerId: 'oidc-main',
    callback: {
      code: `valid|slow-subject|${loginStart.nonce}`,
      state: loginStart.state,
      browserBinding: 'slow-login-bind',
    },
  });
  assert.equal(verifyOutcome.ok, false);
  if (!verifyOutcome.ok) assert.equal(verifyOutcome.refusal, 'internal_error');
  await delay(700);
  assert.equal(JSON.stringify(verifierHarness.snapshot()), beforeVerify);
  const verifyLogs = verifierHarness.logs.entries.slice(logsBeforeVerify);
  assert.equal(verifyLogs.length, 1);
  assert.equal(verifyLogs[0]?.refusal, 'internal_error');
  assert.equal(verifyLogs[0]?.level, 'error');

  // Slow provisioning adapter: a database created after the deadline is always
  // compensated in an active compensation scope (no orphan external DB).
  const slowCreated: string[] = [];
  const slowDropped: string[] = [];
  let adapterCompleted = 0;
  const slowAdapter: ProvisioningAdapter = {
    async createTenantDatabase() {
      const databaseId = 'slow-created-db-1';
      slowCreated.push(databaseId);
      await delay(1200);
      adapterCompleted += 1;
      return { databaseId };
    },
    async dropTenantDatabase(databaseId) {
      slowDropped.push(databaseId);
    },
  };
  const slowProvisionHarness = await createHarness({
    seedOperator: false,
    requestTimeoutMs: 800,
    provisioningAdapter: slowAdapter,
  });
  const slowAlice = await createLocalSession(slowProvisionHarness, 'alice');
  const beforeSlowProvision = JSON.stringify(slowProvisionHarness.snapshot());
  const logsBeforeSlowProvision = slowProvisionHarness.logs.entries.length;
  const slowProvisionOutcome = await slowProvisionHarness.identityPort.provisionTenantWiki({
    ctx: ctx(),
    sessionRef: slowAlice.session.sessionRef,
    wikiName: 'Slow Adapter Wiki',
    encryptionLevel: 'public',
  });
  assert.equal(slowProvisionOutcome.ok, false);
  if (!slowProvisionOutcome.ok) assert.equal(slowProvisionOutcome.refusal, 'internal_error');
  await delay(700);
  assert.equal(adapterCompleted, 1);
  assert.deepEqual(slowCreated, ['slow-created-db-1']);
  assert.deepEqual(slowDropped, ['slow-created-db-1']);
  assert.equal(JSON.stringify(slowProvisionHarness.snapshot()), beforeSlowProvision);
  const slowProvisionLogs = slowProvisionHarness.logs.entries.slice(logsBeforeSlowProvision);
  assert.equal(slowProvisionLogs.length, 1);
  assert.equal(slowProvisionLogs[0]?.refusal, 'internal_error');
  assert.equal(slowProvisionLogs[0]?.operation, 'provisionTenantWiki');
});

test('REV-02/REV-12: delayed representative mutating operations time out without mutation or post-timeout audit', async () => {
  let delayedOperation: string | undefined;
  const h = await createHarness({
    seedOperator: false,
    requestTimeoutMs: 600,
    operationDelayMs: (operation) => (operation === delayedOperation ? 800 : 0),
  });
  const alice = await createLocalSession(h, 'alice');
  const publicWiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Delay Public',
    encryptionLevel: 'public',
  });
  const publicOwner = await resolveOwner(h, alice.session.sessionRef, publicWiki.wikiId);
  const encryptedWiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Delay Escrow',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const encryptedOwner = await resolveOwner(h, alice.session.sessionRef, encryptedWiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'delay-factor-proof',
    }),
  );
  const repoCap = await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: publicOwner,
      operation: 'repository.verify',
    }),
  );
  const seeded = await seedWikiWithoutKey(h, alice.account.accountId, alice.session.sessionRef, {
    level: 'public',
  });

  async function expectDelayedTimeoutInert(
    operation: string,
    invoke: () => Promise<{ ok: true; value: unknown } | { ok: false; refusal: string }>,
  ): Promise<void> {
    delayedOperation = operation;
    const before = JSON.stringify(h.snapshot());
    const logsBefore = h.logs.entries.length;
    let outcome;
    try {
      outcome = await invoke();
    } catch (error) {
      assert.fail(`delayed operation threw: ${String(error)}`);
    }
    assert.equal(outcome.ok, false, `expected timeout refusal for ${operation}`);
    if (!outcome.ok) assert.equal(outcome.refusal, 'internal_error');
    await delay(900);
    assert.equal(JSON.stringify(h.snapshot()), before, `${operation} mutated after timeout`);
    const newLogs = h.logs.entries.slice(logsBefore);
    assert.equal(newLogs.length, 1, `${operation} emitted extra logs: ${JSON.stringify(newLogs)}`);
    assert.equal(newLogs[0]?.refusal, 'internal_error');
    assert.equal(newLogs[0]?.level, 'error');
    assert.equal(newLogs[0]?.operation, operation);
    delayedOperation = undefined;
  }

  await expectDelayedTimeoutInert('createLocalAccount', () =>
    h.identityPort.createLocalAccount({
      ctx: ctx(),
      login: 'delayed-account',
      password: 'delayed-password',
    }),
  );
  await expectDelayedTimeoutInert('provisionTenantWiki', () =>
    h.identityPort.provisionTenantWiki({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      wikiName: 'Delayed Provision',
      escrowWrappedKey: ESCROW_CANARY,
    }),
  );
  await expectDelayedTimeoutInert('liftWikiEncryption', () =>
    h.identityPort.liftWikiEncryption({
      ctx: ctx(),
      authority: encryptedOwner,
      wikiId: encryptedWiki.wikiId,
      confirmIrreversibleLift: true,
      acknowledgeLiftHazard: true,
    }),
  );
  await expectDelayedTimeoutInert('initializeWikiKey', () =>
    h.keyCustodyPort.initializeWikiKey({
      ctx: ctx(),
      authority: seeded.authority,
      tenantId: seeded.tenantId,
      wikiId: seeded.wikiId,
      encryptionLevel: 'public',
    }),
  );
  await expectDelayedTimeoutInert('issueRepositoryKeyCapability', () =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: publicOwner,
      operation: 'repository.verify',
    }),
  );
  await expectDelayedTimeoutInert('redeemRepositoryKeyCapability', () =>
    h.keyCustodyPort.redeemRepositoryKeyCapability({
      ctx: ctx('internal'),
      capabilityId: repoCap.capabilityId,
      wikiId: publicWiki.wikiId,
      operation: 'repository.verify',
    }),
  );

  const deleteWiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Delayed Finalize',
    encryptionLevel: 'public',
  });
  const deleteOwner = await resolveOwner(h, alice.session.sessionRef, deleteWiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: deleteOwner,
      tenantId: deleteWiki.tenantId,
    }),
  );
  h.clock.advanceDays(30);
  await expectDelayedTimeoutInert('finalizeTenantDeletion', () =>
    h.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: deleteOwner,
      tenantId: deleteWiki.tenantId,
    }),
  );
  await expectDelayedTimeoutInert('destroyWikiKey', () =>
    h.keyCustodyPort.destroyWikiKey({
      ctx: ctx(),
      authority: deleteOwner,
      wikiId: deleteWiki.wikiId,
    }),
  );
});

test('REV-02: store mutators and audit logging are fenced by an inactive operation scope', async () => {
  const h = await createHarness({ seedOperator: false });
  const scope = createOperationScope('fenced');
  const before = JSON.stringify(h.snapshot());
  const logsBefore = h.logs.entries.length;
  runWithOperationScope(scope, () => {
    deactivateOperationScope(scope);
    assert.throws(
      () =>
        h.controlPlane.putAccount({
          accountId: 'acct-fenced',
          login: 'fenced',
          kind: 'local',
          state: 'active',
          createdAt: BASE_TIME,
          updatedAt: BASE_TIME,
          passwordHash: 'scrypt$fenced',
        }),
      OperationCancelledError,
    );
    assert.throws(
      () =>
        h.controlPlane.putTenant({
          tenantId: 'ten-fenced',
          wikiId: 'wiki-fenced',
          databaseId: 'db-fenced',
          state: 'active',
          createdAt: BASE_TIME,
        }),
      OperationCancelledError,
    );
    h.tenancy.logger.audit({
      operation: 'createLocalAccount',
      ids: { requestId: 'r', correlationId: 'c' },
      subject: 'acct-fenced',
      detail: { note: 'must be suppressed' },
    });
  });
  assert.equal(JSON.stringify(h.snapshot()), before);
  assert.equal(h.logs.entries.length, logsBefore);
});

test('REV-03: port and store records are cloned/frozen and mutation cannot bypass invariants', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');

  const snapshotText = () => JSON.stringify(h.snapshot());
  const expectFrozenMutationThrows = (mutate: () => void, label: string) => {
    assert.throws(mutate, TypeError, `${label} should be frozen`);
  };

  const aliceAccountBefore = snapshotText();
  expectFrozenMutationThrows(
    () => {
      (alice.account as unknown as { state: string }).state = 'disabled';
    },
    'account record',
  );
  expectFrozenMutationThrows(
    () => {
      (alice.session.principal as unknown as { accountId: string }).accountId = 'acct-tampered';
    },
    'session principal',
  );
  assert.equal(snapshotText(), aliceAccountBefore);

  const device = await expectSuccess(() =>
    h.identityPort.enrollDevice({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      label: 'isolation-laptop',
    }),
  );
  const beforeDeviceMutation = snapshotText();
  expectFrozenMutationThrows(
    () => {
      (device.device as unknown as { state: string }).state = 'revoked';
    },
    'device record',
  );
  assert.equal(snapshotText(), beforeDeviceMutation);
  const deviceSession = await expectSuccess(() =>
    h.identityPort.authenticateDeviceToken({ ctx: ctx(), token: device.deviceToken }),
  );
  assert.equal(deviceSession.principal.deviceId, device.device.deviceId);

  const factor = await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'isolation-factor-proof',
    }),
  );
  const beforeFactorMutation = snapshotText();
  expectFrozenMutationThrows(
    () => {
      (factor as unknown as { state: string }).state = 'revoked';
    },
    'second factor record',
  );
  assert.equal(snapshotText(), beforeFactorMutation);
  const storedFactor = h.controlPlane.getSecondFactor(factor.secondFactorId);
  assert.ok(storedFactor);
  assert.equal(storedFactor.verifier, `test-material:totp:${factor.secondFactorId}`);
  assert.equal(JSON.stringify(h.snapshot()).includes('isolation-factor-proof'), false);

  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Isolation Wiki',
    encryptionLevel: 'public',
  });
  const beforeWikiMutation = snapshotText();
  expectFrozenMutationThrows(
    () => {
      (wiki as unknown as { encryptionLevel: string }).encryptionLevel = 'public-tampered';
    },
    'provisioned wiki record',
  );
  expectFrozenMutationThrows(
    () => {
      (wiki as unknown as { state: string }).state = 'deleted';
    },
    'provisioned wiki state',
  );
  assert.equal(snapshotText(), beforeWikiMutation);

  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  const ownerRow = await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
      role: 'editor',
    }),
  );
  const beforeAclMutation = snapshotText();
  expectFrozenMutationThrows(
    () => {
      (ownerRow as unknown as { role: string }).role = 'viewer';
    },
    'ACL row',
  );
  assert.equal(snapshotText(), beforeAclMutation);
  const aclLookup = await expectSuccess(() =>
    h.identityPort.getAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
    }),
  );
  assert.equal(aclLookup.row?.role, 'editor');
  expectFrozenMutationThrows(
    () => {
      (aclLookup.row as unknown as { role: string }).role = 'viewer';
    },
    'ACL lookup row',
  );
  // Mutating a returned owner row cannot bypass the last-owner invariant.
  const ownerLookup = await expectSuccess(() =>
    h.identityPort.getAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: alice.account.accountId,
    }),
  );
  expectFrozenMutationThrows(
    () => {
      (ownerLookup.row as unknown as { role: string }).role = 'viewer';
    },
    'owner ACL row',
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.revokeWikiAclRow({
        ctx: ctx(),
        authority: owner,
        wikiId: wiki.wikiId,
        accountId: alice.account.accountId,
      }),
    { operation: 'revokeWikiAclRow', refusal: 'forbidden', subject: wiki.wikiId },
  );

  const tenantRecord = await expectSuccess(() =>
    h.identityPort.getTenantRecord({ ctx: ctx(), authority: owner, tenantId: wiki.tenantId }),
  );
  expectFrozenMutationThrows(
    () => {
      (tenantRecord as unknown as { state: string }).state = 'deleted';
    },
    'tenant record',
  );
  const keyRecord = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: owner }),
  );
  const beforeKeyMutation = snapshotText();
  expectFrozenMutationThrows(
    () => {
      (keyRecord as unknown as { state: string }).state = 'destroyed';
    },
    'key record',
  );
  assert.equal(snapshotText(), beforeKeyMutation);

  const grant = await expectSuccess(() =>
    h.identityPort.issueCapabilityGrant({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      scope: 'read',
    }),
  );
  const beforeGrantMutation = snapshotText();
  expectFrozenMutationThrows(
    () => {
      (grant.grant as unknown as { state: string }).state = 'revoked';
    },
    'capability grant record',
  );
  assert.equal(snapshotText(), beforeGrantMutation);
  const resolved = await expectSuccess(() =>
    h.identityPort.verifyCapabilityGrant({
      ctx: ctx(),
      wikiId: wiki.wikiId,
      token: grant.token,
    }),
  );
  expectFrozenMutationThrows(
    () => {
      (resolved.authority as unknown as { role: string }).role = 'owner';
    },
    'resolved authority',
  );
  await expectSuccess(() =>
    h.identityPort.authorizeAction({
      ctx: ctx(),
      authority: resolved.authority,
      action: 'wiki.read',
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: { ...resolved.authority, role: 'owner' },
        action: 'wiki.write',
      }),
    { operation: 'authorizeAction', refusal: 'unauthenticated', subject: 'authority' },
  );

  const publicWiki2 = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Isolation Target',
    encryptionLevel: 'public',
  });
  const binding = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: owner,
      sourceWikiId: wiki.wikiId,
      targetTenantId: publicWiki2.tenantId,
      targetWikiId: publicWiki2.wikiId,
      targetReference: 'page:isolation',
      scope: 'interlink.reference',
    }),
  );
  const beforeBindingMutation = snapshotText();
  expectFrozenMutationThrows(
    () => {
      (binding.binding as unknown as { targetReference: string }).targetReference = 'page:*';
    },
    'cross-tenant binding record',
  );
  assert.equal(snapshotText(), beforeBindingMutation);
  await expectSuccess(() =>
    h.identityPort.verifyCrossTenantCapabilityBinding({
      ctx: ctx(),
      token: binding.token,
      targetTenantId: publicWiki2.tenantId,
      targetWikiId: publicWiki2.wikiId,
      targetReference: 'page:isolation',
      scope: 'interlink.reference',
    }),
  );

  const operatorSession = await expectSuccess(() =>
    h.identityPort.authenticateLocalAccount({
      ctx: ctx(),
      login: 'operator',
      password: 'operator-password-canary',
    }),
  );
  const restore = await expectSuccess(() =>
    h.identityPort.authorizeSystemRestore({
      ctx: ctx(),
      sessionRef: operatorSession.sessionRef,
      restoreId: 'restore-isolation',
      affectedWikiIds: [wiki.wikiId, publicWiki2.wikiId],
    }),
  );
  expectFrozenMutationThrows(
    () => {
      (restore.affectedWikiIds as unknown as string[]).push('wiki-extra');
    },
    'restore affectedWikiIds',
  );
  const repeatRestore = await expectSuccess(() =>
    h.identityPort.authorizeSystemRestore({
      ctx: ctx(),
      sessionRef: operatorSession.sessionRef,
      restoreId: 'restore-isolation',
      affectedWikiIds: [wiki.wikiId, publicWiki2.wikiId],
    }),
  );
  assert.equal(repeatRestore.restoreAuthorityId, restore.restoreAuthorityId);
  assert.deepEqual(repeatRestore.affectedWikiIds, [wiki.wikiId, publicWiki2.wikiId]);

  // OIDC link isolation.
  const linkStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'link',
      browserBinding: 'isolation-bind',
      sessionRef: alice.session.sessionRef,
    }),
  );
  const link = await expectSuccess(() =>
    h.identityPort.linkOidcSubject({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      providerId: 'oidc-main',
      callback: {
        code: `valid|isolation-subject|${linkStart.nonce}`,
        state: linkStart.state,
        browserBinding: 'isolation-bind',
      },
    }),
  );
  const beforeLinkMutation = snapshotText();
  expectFrozenMutationThrows(
    () => {
      (link as unknown as { accountId: string }).accountId = bob.account.accountId;
    },
    'OIDC link record',
  );
  assert.equal(snapshotText(), beforeLinkMutation);
  const loginStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'login',
      browserBinding: 'isolation-login-bind',
    }),
  );
  const loginSession = await expectSuccess(() =>
    h.identityPort.authenticateOidcCallback({
      ctx: ctx(),
      providerId: 'oidc-main',
      callback: {
        code: `valid|isolation-subject|${loginStart.nonce}`,
        state: loginStart.state,
        browserBinding: 'isolation-login-bind',
      },
    }),
  );
  assert.equal(loginSession.principal.accountId, alice.account.accountId);

  // Direct store boundary cloning/freezing.
  const storedAccount = h.controlPlane.getAccountById(alice.account.accountId);
  assert.ok(storedAccount);
  expectFrozenMutationThrows(
    () => {
      (storedAccount as unknown as { state: string }).state = 'disabled';
    },
    'store account clone',
  );
  const mutableRow = {
    wikiId: wiki.wikiId,
    accountId: bob.account.accountId,
    role: 'editor' as const,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    grantedBy: alice.account.accountId,
  };
  const db = h.tenantDb.getTenantDb(wiki.tenantId);
  assert.ok(db);
  db.putAcl(mutableRow);
  (mutableRow as { role: string }).role = 'owner';
  assert.equal(db.getAcl(wiki.wikiId, bob.account.accountId)?.role, 'editor');
});

test('REV-04/REV-12: cross-tenant bindings are revoked on source/target deletion and key destruction', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const source = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Source Public',
    encryptionLevel: 'public',
  });
  const target = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Target Public',
    encryptionLevel: 'public',
  });
  const ownerSource = await resolveOwner(h, alice.session.sessionRef, source.wikiId);
  const ownerTarget = await resolveOwner(h, bob.session.sessionRef, target.wikiId);
  const targetArgs = {
    targetTenantId: target.tenantId,
    targetWikiId: target.wikiId,
    targetReference: 'page:link',
    scope: 'interlink.reference' as const,
  };
  const binding = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: ownerSource,
      sourceWikiId: source.wikiId,
      ...targetArgs,
    }),
  );
  await expectSuccess(() =>
    h.identityPort.verifyCrossTenantCapabilityBinding({
      ctx: ctx(),
      token: binding.token,
      ...targetArgs,
    }),
  );

  // Source deletion request invalidates the binding.
  await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: ownerSource,
      tenantId: source.tenantId,
    }),
  );
  const beforeVerify = h.snapshot();
  await expectRefusal(
    h,
    () =>
      h.identityPort.verifyCrossTenantCapabilityBinding({
        ctx: ctx(),
        token: binding.token,
        ...targetArgs,
      }),
    { operation: 'verifyCrossTenantCapabilityBinding', refusal: 'capability_revoked' },
  );
  assert.deepEqual(h.snapshot(), beforeVerify);

  // Target deletion request invalidates a separate binding.
  const source2 = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Source Public 2',
    encryptionLevel: 'public',
  });
  const ownerSource2 = await resolveOwner(h, alice.session.sessionRef, source2.wikiId);
  const binding2 = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: ownerSource2,
      sourceWikiId: source2.wikiId,
      ...targetArgs,
    }),
  );
  await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: ownerTarget,
      tenantId: target.tenantId,
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.verifyCrossTenantCapabilityBinding({
        ctx: ctx(),
        token: binding2.token,
        ...targetArgs,
      }),
    { operation: 'verifyCrossTenantCapabilityBinding', refusal: 'capability_revoked' },
  );

  // Key destruction/finalization after the window keeps the binding revoked.
  h.clock.advanceDays(30);
  const source3 = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Source Public 3',
    encryptionLevel: 'public',
  });
  // The original source authority may be near expiry after the clock advance; resolve fresh.
  const freshAlice = await expectSuccess(() =>
    h.identityPort.authenticateLocalAccount({
      ctx: ctx(),
      login: 'alice',
      password: 'alice-password-canary',
    }),
  );
  const ownerSource3 = await resolveOwner(h, freshAlice.sessionRef, source3.wikiId);
  const target3 = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Target Public 3',
    encryptionLevel: 'public',
  });
  void ownerSource;
  void ownerTarget;
  void target;
  // bob's session is still within its 31-day TTL at the 30-day boundary.
  const binding3 = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: ownerSource3,
      sourceWikiId: source3.wikiId,
      targetTenantId: target3.tenantId,
      targetWikiId: target3.wikiId,
      targetReference: 'page:link3',
      scope: 'interlink.reference',
    }),
  );
  await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: ownerSource3,
      tenantId: source3.tenantId,
    }),
  );
  h.clock.advanceDays(30);
  const finalizeSource = await expectSuccess(() =>
    h.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: ownerSource3,
      tenantId: source3.tenantId,
    }),
  );
  assert.equal(finalizeSource.state, 'deleted');
  await expectRefusal(
    h,
    () =>
      h.identityPort.verifyCrossTenantCapabilityBinding({
        ctx: ctx(),
        token: binding3.token,
        targetTenantId: target3.tenantId,
        targetWikiId: target3.wikiId,
        targetReference: 'page:link3',
        scope: 'interlink.reference',
      }),
    { operation: 'verifyCrossTenantCapabilityBinding', refusal: 'capability_revoked' },
  );
});

test('REV-05/REV-12: authorizeSystemRestore refuses unknown affected wikis on first call', async () => {
  const h = await createHarness();
  const operator = await expectSuccess(() =>
    h.identityPort.authenticateLocalAccount({
      ctx: ctx(),
      login: 'operator',
      password: 'operator-password-canary',
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeSystemRestore({
        ctx: ctx(),
        sessionRef: operator.sessionRef,
        restoreId: 'restore-unknown-first',
        affectedWikiIds: ['wiki-unknown-1'],
      }),
    { operation: 'authorizeSystemRestore', refusal: 'forbidden', subject: 'restore.authority' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeSystemRestore({
        ctx: ctx(),
        sessionRef: operator.sessionRef,
        restoreId: 'restore-unknown-mixed',
        affectedWikiIds: ['wiki-unknown-1', 'wiki-unknown-2'],
      }),
    { operation: 'authorizeSystemRestore', refusal: 'forbidden', subject: 'restore.authority' },
  );
  const snapshot = JSON.parse(JSON.stringify(h.controlPlane.snapshot())) as {
    restoreAuthorities: unknown[];
  };
  assert.equal(snapshot.restoreAuthorities.length, 0);
});

test('REV-06/REV-12: exact 30-day boundary, terminal idempotency and finalization fault recovery', async () => {
  // Exact boundary (not one millisecond past): finalization succeeds.
  const boundaryHarness = await createHarness();
  const alice = await createLocalSession(boundaryHarness, 'alice');
  const wiki = await provisionWiki(boundaryHarness, alice.session.sessionRef, {
    wikiName: 'Exact Boundary',
    encryptionLevel: 'public',
  });
  const owner = await resolveOwner(boundaryHarness, alice.session.sessionRef, wiki.wikiId);
  await expectSuccess(() =>
    boundaryHarness.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  boundaryHarness.clock.advanceDays(30);
  const finalized = await expectSuccess(() =>
    boundaryHarness.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(finalized.state, 'deleted');
  const afterDeleteSnapshot = JSON.stringify(boundaryHarness.snapshot());
  const repeatFinalize = await expectSuccess(() =>
    boundaryHarness.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(repeatFinalize.state, 'deleted');
  assert.equal(repeatFinalize.deletedAt, finalized.deletedAt);
  const repeatRequest = await expectSuccess(() =>
    boundaryHarness.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(repeatRequest.state, 'deleted');
  assert.equal(JSON.stringify(boundaryHarness.snapshot()), afterDeleteSnapshot);

  // Fault before/after database drop or after key destruction: retry resumes and clears the fence.
  for (const faultStep of ['before_db_drop', 'after_db_drop', 'after_key_destroy'] as const) {
    let activeFault: string | undefined = faultStep;
    const h = await createHarness({
      seedOperator: false,
      finalizationFault: (step) => step === activeFault,
    });
    const user = await createLocalSession(h, 'alice');
    const target = await provisionWiki(h, user.session.sessionRef, {
      wikiName: `Fault ${faultStep}`,
      escrowWrappedKey: ESCROW_CANARY,
    });
    const targetOwner = await resolveOwner(h, user.session.sessionRef, target.wikiId);
    const targetTenant = h.controlPlane.getTenant(target.tenantId);
    assert.ok(targetTenant);
    const targetDatabaseId = targetTenant.databaseId;
    await expectSuccess(() =>
      h.identityPort.requestTenantDeletion({
        ctx: ctx(),
        authority: targetOwner,
        tenantId: target.tenantId,
      }),
    );
    h.clock.advanceDays(30);
    const logsBefore = h.logs.entries.length;
    const failed = await h.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: targetOwner,
      tenantId: target.tenantId,
    });
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.equal(failed.refusal, 'internal_error');
    const failureLogs = h.logs.entries.slice(logsBefore);
    assert.equal(failureLogs.length, 1);
    assert.equal(failureLogs[0]?.refusal, 'internal_error');
    assert.equal(failureLogs[0]?.level, 'error');
    assert.equal(
      h.tenantDb.hasDatabase(targetDatabaseId),
      faultStep === 'before_db_drop',
    );
    assert.equal(h.controlPlane.getTenant(target.tenantId)?.state, 'deletion_requested');
    assert.ok(h.controlPlane.getTenantFinalizing(target.tenantId));
    const failedKey = h.controlPlane.getKeyRecord(target.wikiId);
    assert.equal(
      failedKey?.state,
      faultStep === 'after_key_destroy' ? 'destroyed' : 'pending_destroy',
    );

    activeFault = undefined;
    const retried = await expectSuccess(() =>
      h.identityPort.finalizeTenantDeletion({
        ctx: ctx(),
        authority: targetOwner,
        tenantId: target.tenantId,
      }),
    );
    assert.equal(retried.state, 'deleted');
    assert.equal(h.tenantDb.hasDatabase(targetDatabaseId), false);
    assert.equal(h.controlPlane.getTenantFinalizing(target.tenantId), undefined);
    const keySnapshot = JSON.parse(JSON.stringify(h.controlPlane.snapshot())) as {
      keyRecords: [string, { state: string }][];
      finalizationFences: unknown[];
    };
    assert.equal(
      keySnapshot.keyRecords.find(([wikiId]) => wikiId === target.wikiId)?.[1].state,
      'destroyed',
    );
    assert.equal(keySnapshot.finalizationFences.length, 0);
    const terminal = await expectSuccess(() =>
      h.identityPort.requestTenantDeletion({
        ctx: ctx(),
        authority: targetOwner,
        tenantId: target.tenantId,
      }),
    );
    assert.equal(terminal.state, 'deleted');
  }
});

test('REV-07: custom ProvisioningAdapter is attached to the router and participates in compensation', async () => {
  let nextId = 0;
  const created: string[] = [];
  const dropped: string[] = [];
  const adapter: ProvisioningAdapter = {
    async createTenantDatabase(_tenantId, _region) {
      nextId += 1;
      const databaseId = `custom-db-${nextId}`;
      created.push(databaseId);
      return { databaseId };
    },
    async dropTenantDatabase(databaseId) {
      dropped.push(databaseId);
    },
  };
  let faultStep: string | undefined;
  const h = await createHarness({
    seedOperator: false,
    provisioningAdapter: adapter,
    provisioningFault: (step) => step === faultStep,
  });
  const alice = await createLocalSession(h, 'alice');

  for (const step of ['wiki_acl', 'key_init', 'commit']) {
    faultStep = step;
    await expectRefusal(
      h,
      () =>
        h.identityPort.provisionTenantWiki({
          ctx: ctx(),
          sessionRef: alice.session.sessionRef,
          wikiName: `Custom fault ${step}`,
          escrowWrappedKey: ESCROW_CANARY,
        }),
      { operation: 'provisionTenantWiki', refusal: 'internal_error' },
    );
    assert.equal(JSON.parse(JSON.stringify(h.snapshot())).controlPlane.tenants.length, 0);
    assert.equal(JSON.parse(JSON.stringify(h.snapshot())).tenantDb.databases.length, 0);
  }
  assert.equal(dropped.length, 3);
  assert.deepEqual(created, dropped);

  faultStep = undefined;
  const record = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Custom Adapter Success',
    encryptionLevel: 'public',
  });
  assert.equal(record.tenantId.length > 0, true);
  const owner = await resolveOwner(h, alice.session.sessionRef, record.wikiId);
  const tenant = await expectSuccess(() =>
    h.identityPort.getTenantRecord({
      ctx: ctx(),
      authority: owner,
      tenantId: record.tenantId,
    }),
  );
  assert.ok(tenant.databaseId);
  assert.match(tenant.databaseId, /^custom-db-\d+$/);
  assert.equal(h.tenantDb.getDatabaseId(record.tenantId), tenant.databaseId);
  const key = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: owner }),
  );
  assert.equal(key.level, 'public');
  await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: record.tenantId,
    }),
  );
  h.clock.advanceDays(30);
  const finalized = await expectSuccess(() =>
    h.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: record.tenantId,
    }),
  );
  assert.equal(finalized.state, 'deleted');
  assert.equal(dropped.includes(tenant.databaseId), true);
  assert.equal(h.tenantDb.hasDatabase(tenant.databaseId), false);
});

test('REV-09: second-factor enrollment verifies proof via injectable verifier and stores salted verifier only for non-replayable secret material', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  await expectRefusal(
    h,
    () =>
      h.identityPort.enrollSecondFactor({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        method: 'totp',
        proof: 'forged-proof-value',
      }),
    {
      operation: 'enrollSecondFactor',
      refusal: 'validation_error',
      field: 'proof',
      canaries: ['forged-proof-value'],
    },
  );
  const storedAfterRefusal = JSON.parse(JSON.stringify(h.snapshot())) as {
    controlPlane: { secondFactors: unknown[] };
  };
  assert.equal(storedAfterRefusal.controlPlane.secondFactors.length, 0);

  const methodVerifierHarness = await createHarness({
    seedOperator: false,
    secondFactorVerifier: {
      verifyEnrollment({ method, proof, secondFactorId }) {
        if (
          proof !== 'method-specific-valid-proof' ||
          (method !== 'totp' && method !== 'recovery_code')
        ) {
          return { ok: false };
        }
        return { ok: true, verifierMaterial: `material:${method}:${secondFactorId}` };
      },
      verifyProof({ proof }) {
        return proof.startsWith('use-code-');
      },
    },
  });
  const bob = await createLocalSession(methodVerifierHarness, 'bob');
  const rotatingFactor = await expectSuccess(() =>
    methodVerifierHarness.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: bob.session.sessionRef,
      method: 'totp',
      proof: 'method-specific-valid-proof',
    }),
  );
  const storedRotating = methodVerifierHarness.controlPlane.getSecondFactor(
    rotatingFactor.secondFactorId,
  );
  assert.ok(storedRotating);
  // Rotating proof enrollment returns verifier material (not a replayable proof hash).
  assert.equal(storedRotating.verifier, `material:totp:${rotatingFactor.secondFactorId}`);
  assert.equal(storedRotating.verifier.includes('method-specific-valid-proof'), false);
  await expectRefusal(
    methodVerifierHarness,
    () =>
      methodVerifierHarness.identityPort.enrollSecondFactor({
        ctx: ctx(),
        sessionRef: bob.session.sessionRef,
        method: 'webauthn',
        proof: 'method-specific-valid-proof',
      }),
    {
      operation: 'enrollSecondFactor',
      refusal: 'validation_error',
      field: 'proof',
    },
  );

  const recoveryFactor = await expectSuccess(() =>
    methodVerifierHarness.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: bob.session.sessionRef,
      method: 'recovery_code',
      proof: 'method-specific-valid-proof',
    }),
  );
  const storedRecovery = methodVerifierHarness.controlPlane.getSecondFactor(
    recoveryFactor.secondFactorId,
  );
  assert.ok(storedRecovery);
  assert.ok(storedRecovery.verifier.startsWith('scrypt$'));
  const recoveryFactor2 = await expectSuccess(() =>
    methodVerifierHarness.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: bob.session.sessionRef,
      method: 'recovery_code',
      proof: 'method-specific-valid-proof',
    }),
  );
  const storedRecovery2 = methodVerifierHarness.controlPlane.getSecondFactor(
    recoveryFactor2.secondFactorId,
  );
  assert.ok(storedRecovery2);
  assert.ok(storedRecovery2.verifier.startsWith('scrypt$'));
  assert.notEqual(storedRecovery.verifier, storedRecovery2.verifier);
  assert.equal(
    JSON.stringify(methodVerifierHarness.snapshot()).includes('method-specific-valid-proof'),
    false,
  );
  assertNoCanaries(methodVerifierHarness.logs.entries, ['method-specific-valid-proof']);
});

test('REV2-03: second-factor use-time verifier supports rotating proofs and rejects replay', async () => {
  const h = await createHarness({
    seedOperator: false,
    secondFactorVerifier: {
      verifyEnrollment({ method, proof, secondFactorId }) {
        if (proof !== 'enroll-proof-canary') return { ok: false };
        return { ok: true, verifierMaterial: `material:${method}:${secondFactorId}` };
      },
      verifyProof({ proof }) {
        return /^valid-code-\d+$/.test(proof);
      },
    },
  });
  const alice = await createLocalSession(h, 'alice');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Use-Time Factor Wiki',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'enroll-proof-canary',
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'totp', proof: 'invalid-use-proof' },
      }),
    { operation: 'releaseEscrowKey', refusal: 'escrow_factor_required' },
  );
  const firstRelease = await expectSuccess(() =>
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'totp', proof: 'valid-code-1' },
    }),
  );
  assert.equal(firstRelease.wrappedKey, ESCROW_CANARY);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'totp', proof: 'valid-code-1' },
      }),
    { operation: 'releaseEscrowKey', refusal: 'escrow_factor_required' },
  );
  const secondRelease = await expectSuccess(() =>
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'totp', proof: 'valid-code-2' },
    }),
  );
  assert.equal(secondRelease.wrappedKey, ESCROW_CANARY);

  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: owner,
        operation: 'repository.verify',
        secondFactor: { method: 'totp', proof: 'invalid-use-proof' },
      }),
    { operation: 'issueRepositoryKeyCapability', refusal: 'escrow_factor_required' },
  );
  const repoCap = await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.verify',
      secondFactor: { method: 'totp', proof: 'valid-code-3' },
    }),
  );
  assert.equal(repoCap.repositoryKeySource, 'client_owned');
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: owner,
        operation: 'repository.verify',
        secondFactor: { method: 'totp', proof: 'valid-code-3' },
      }),
    { operation: 'issueRepositoryKeyCapability', refusal: 'escrow_factor_required' },
  );
  await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.verify',
      secondFactor: { method: 'totp', proof: 'valid-code-4' },
    }),
  );
});

test('REV-13: idempotent revoke paths emit success audit logs', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Audit Wiki',
    encryptionLevel: 'public',
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
      role: 'viewer',
    }),
  );
  await expectSuccess(() =>
    h.identityPort.revokeWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
    }),
  );
  await expectSuccess(() =>
    h.identityPort.revokeWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
    }),
  );
  assert.equal(
    h.logs.entries.some(
      (e) =>
        e.operation === 'revokeWikiAclRow' &&
        e.level === 'info' &&
        e.detail['removed'] === false &&
        e.detail['idempotent'] === true,
    ),
    true,
  );

  const device = await expectSuccess(() =>
    h.identityPort.enrollDevice({ ctx: ctx(), sessionRef: alice.session.sessionRef }),
  );
  await expectSuccess(() =>
    h.identityPort.revokeDevice({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      deviceId: device.device.deviceId,
    }),
  );
  await expectSuccess(() =>
    h.identityPort.revokeDevice({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      deviceId: device.device.deviceId,
    }),
  );
  assert.equal(
    h.logs.entries.some(
      (e) => e.operation === 'revokeDevice' && e.detail['idempotent'] === true && e.level === 'info',
    ),
    true,
  );

  const factor = await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'audit-factor-proof',
    }),
  );
  await expectSuccess(() =>
    h.identityPort.revokeSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      secondFactorId: factor.secondFactorId,
    }),
  );
  await expectSuccess(() =>
    h.identityPort.revokeSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      secondFactorId: factor.secondFactorId,
    }),
  );
  assert.equal(
    h.logs.entries.some(
      (e) => e.operation === 'revokeSecondFactor' && e.detail['idempotent'] === true,
    ),
    true,
  );

  const grant = await expectSuccess(() =>
    h.identityPort.issueCapabilityGrant({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      scope: 'read',
    }),
  );
  await expectSuccess(() =>
    h.identityPort.revokeCapabilityGrant({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      grantId: grant.grant.grantId,
    }),
  );
  await expectSuccess(() =>
    h.identityPort.revokeCapabilityGrant({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      grantId: grant.grant.grantId,
    }),
  );
  assert.equal(
    h.logs.entries.some(
      (e) => e.operation === 'revokeCapabilityGrant' && e.detail['idempotent'] === true,
    ),
    true,
  );
});

test('REV3-02: slow drop times out with one internal_error, leaves recoverable fence, retry succeeds', async () => {
  const created: string[] = [];
  const dropped: string[] = [];
  let dropCalls = 0;
  const adapter: ProvisioningAdapter = {
    async createTenantDatabase() {
      const databaseId = `slow-drop-db-${created.length + 1}`;
      created.push(databaseId);
      return { databaseId };
    },
    async dropTenantDatabase(databaseId) {
      dropCalls += 1;
      dropped.push(databaseId);
      if (dropCalls === 1) await delay(1400);
    },
  };
  const h = await createHarness({
    seedOperator: false,
    requestTimeoutMs: 1000,
    provisioningAdapter: adapter,
  });
  const alice = await createLocalSession(h, 'alice');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Slow Drop Wiki',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  const tenant = h.controlPlane.getTenant(wiki.tenantId);
  assert.ok(tenant);
  await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  h.clock.advanceDays(30);
  const logsBefore = h.logs.entries.length;
  const started = Date.now();
  const first = await h.identityPort.finalizeTenantDeletion({
    ctx: ctx(),
    authority: owner,
    tenantId: wiki.tenantId,
  });
  const elapsed = Date.now() - started;
  assert.equal(elapsed >= 800 && elapsed < 10_000, true);
  assert.equal(first.ok, false);
  if (!first.ok) assert.equal(first.refusal, 'internal_error');
  await delay(650);
  // Late drop resolution must not detach router, destroy key, or finalize state.
  assert.ok(h.controlPlane.getTenantFinalizing(wiki.tenantId));
  assert.equal(h.controlPlane.getTenant(wiki.tenantId)?.state, 'deletion_requested');
  assert.equal(h.tenantDb.hasDatabase(tenant.databaseId), true);
  assert.equal(h.controlPlane.getKeyRecord(wiki.wikiId)?.state, 'pending_destroy');
  const firstLogs = h.logs.entries.slice(logsBefore);
  assert.equal(firstLogs.length, 1);
  assert.equal(firstLogs[0]?.refusal, 'internal_error');
  assert.equal(firstLogs[0]?.level, 'error');
  assert.equal(
    firstLogs.some((e) => e.operation === 'finalizeTenantDeletion' && e.level === 'info'),
    false,
  );

  const retried = await expectSuccess(() =>
    h.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(retried.state, 'deleted');
  assert.equal(h.controlPlane.getTenantFinalizing(wiki.tenantId), undefined);
  assert.equal(h.tenantDb.hasDatabase(tenant.databaseId), false);
  assert.deepEqual(created, [tenant.databaseId]);
  assert.deepEqual(dropped, [tenant.databaseId, tenant.databaseId]);
  const allLogs = h.logs.entries.slice(logsBefore);
  assert.equal(
    allLogs.filter((e) => e.operation === 'finalizeTenantDeletion' && e.level === 'info').length,
    1,
  );
  const snapshot = JSON.parse(JSON.stringify(h.controlPlane.snapshot())) as {
    keyRecords: [string, { state: string }][];
    finalizationFences: unknown[];
  };
  assert.equal(
    snapshot.keyRecords.find(([wikiId]) => wikiId === wiki.wikiId)?.[1].state,
    'destroyed',
  );
  assert.equal(snapshot.finalizationFences.length, 0);
});

test('REV3-02: rejected and hung drops settle with internal_error and recover on retry', async () => {
  for (const mode of ['reject', 'late_reject', 'hang'] as const) {
    const created: string[] = [];
    const dropped: string[] = [];
    let dropCalls = 0;
    const adapter: ProvisioningAdapter = {
      async createTenantDatabase() {
        const databaseId = `${mode}-drop-db-${created.length + 1}`;
        created.push(databaseId);
        return { databaseId };
      },
      dropTenantDatabase(databaseId) {
        dropCalls += 1;
        dropped.push(databaseId);
        if (dropCalls === 1) {
          if (mode === 'reject') return Promise.reject(new Error('adapter drop failed'));
          if (mode === 'late_reject') {
            return new Promise<void>((_, reject) => {
              setTimeout(() => reject(new Error('late adapter drop failure')), 1400);
            });
          }
          return new Promise<void>(() => {});
        }
        return Promise.resolve();
      },
    };
    const h = await createHarness({
      seedOperator: false,
      requestTimeoutMs: 1000,
      provisioningAdapter: adapter,
    });
    const alice = await createLocalSession(h, 'alice');
    const wiki = await provisionWiki(h, alice.session.sessionRef, {
      wikiName: `Drop ${mode}`,
      escrowWrappedKey: ESCROW_CANARY,
    });
    const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
    const tenant = h.controlPlane.getTenant(wiki.tenantId);
    assert.ok(tenant);
    await expectSuccess(() =>
      h.identityPort.requestTenantDeletion({
        ctx: ctx(),
        authority: owner,
        tenantId: wiki.tenantId,
      }),
    );
    h.clock.advanceDays(30);
    const logsBefore = h.logs.entries.length;
    const failed = await h.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    });
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.equal(failed.refusal, 'internal_error');
    await delay(20);
    const failLogs = h.logs.entries.slice(logsBefore);
    assert.equal(failLogs.length, 1);
    assert.equal(failLogs[0]?.refusal, 'internal_error');
    assert.equal(failLogs[0]?.level, 'error');
    assert.ok(h.controlPlane.getTenantFinalizing(wiki.tenantId));
    assert.equal(h.controlPlane.getTenant(wiki.tenantId)?.state, 'deletion_requested');
    assert.equal(h.tenantDb.hasDatabase(tenant.databaseId), true);
    assert.equal(h.controlPlane.getKeyRecord(wiki.wikiId)?.state, 'pending_destroy');

    const retried = await expectSuccess(() =>
      h.identityPort.finalizeTenantDeletion({
        ctx: ctx(),
        authority: owner,
        tenantId: wiki.tenantId,
      }),
    );
    assert.equal(retried.state, 'deleted');
    assert.equal(h.controlPlane.getTenantFinalizing(wiki.tenantId), undefined);
    assert.equal(h.tenantDb.hasDatabase(tenant.databaseId), false);
    assert.deepEqual(dropped, [tenant.databaseId, tenant.databaseId]);
    if (mode === 'late_reject') await delay(1450);
  }
});

test('REV2-02: missing-DB deletion recovery is bound to the persisted finalizer actor', async () => {
  let activeFault: string | undefined = 'after_db_drop';
  const h = await createHarness({
    seedOperator: false,
    finalizationFault: (step) => step === activeFault,
  });
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Actor Bound Wiki',
    encryptionLevel: 'public',
  });
  const aliceOwner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: aliceOwner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
      role: 'owner',
    }),
  );
  const bobOldOwner = await resolveOwner(h, bob.session.sessionRef, wiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.revokeWikiAclRow({
      ctx: ctx(),
      authority: aliceOwner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
    }),
  );
  await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: aliceOwner,
      tenantId: wiki.tenantId,
    }),
  );
  h.clock.advanceDays(30);
  const failed = await h.identityPort.finalizeTenantDeletion({
    ctx: ctx(),
    authority: aliceOwner,
    tenantId: wiki.tenantId,
  });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.refusal, 'internal_error');
  const fence = h.controlPlane.getTenantFinalizing(wiki.tenantId);
  assert.ok(fence);
  assert.equal(fence.authorizedAccountId, alice.account.accountId);

  // A removed former owner with a valid old owner authority must not recover the deletion.
  await expectRefusal(
    h,
    () =>
      h.identityPort.finalizeTenantDeletion({
        ctx: ctx(),
        authority: bobOldOwner,
        tenantId: wiki.tenantId,
      }),
    { operation: 'finalizeTenantDeletion', refusal: 'forbidden', subject: wiki.wikiId },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.destroyWikiKey({
        ctx: ctx(),
        authority: bobOldOwner,
        wikiId: wiki.wikiId,
      }),
    { operation: 'destroyWikiKey', refusal: 'forbidden', subject: wiki.wikiId },
  );

  // The legitimate owner resumes successfully.
  activeFault = undefined;
  const finalized = await expectSuccess(() =>
    h.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: aliceOwner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(finalized.state, 'deleted');
  assert.equal(h.controlPlane.getTenantFinalizing(wiki.tenantId), undefined);

  // Terminal idempotency is also bound to the persisted terminal actor.
  await expectRefusal(
    h,
    () =>
      h.identityPort.finalizeTenantDeletion({
        ctx: ctx(),
        authority: bobOldOwner,
        tenantId: wiki.tenantId,
      }),
    { operation: 'finalizeTenantDeletion', refusal: 'forbidden', subject: wiki.wikiId },
  );
  const repeat = await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: aliceOwner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(repeat.state, 'deleted');
});

test('REV2-04: cross-tenant binding idempotent revoke emits success audit output', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const source = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Audit Binding Source',
    encryptionLevel: 'public',
  });
  const target = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Audit Binding Target',
    encryptionLevel: 'public',
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, source.wikiId);
  const binding = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: owner,
      sourceWikiId: source.wikiId,
      targetTenantId: target.tenantId,
      targetWikiId: target.wikiId,
      targetReference: 'page:audit',
      scope: 'interlink.reference',
    }),
  );
  await expectSuccess(() =>
    h.identityPort.revokeCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: owner,
      sourceWikiId: source.wikiId,
      bindingId: binding.binding.bindingId,
    }),
  );
  await expectSuccess(() =>
    h.identityPort.revokeCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: owner,
      sourceWikiId: source.wikiId,
      bindingId: binding.binding.bindingId,
    }),
  );
  const audit = h.logs.entries.find(
    (e) =>
      e.operation === 'revokeCrossTenantCapabilityBinding' &&
      e.level === 'info' &&
      e.detail['idempotent'] === true,
  );
  assert.ok(audit);
  assert.equal(audit.subject, binding.binding.bindingId);
  assert.equal(audit.detail['state'], 'revoked');
});

test('REV2-05: production configuration diagnostics validate required deployment wiring', async () => {
  const empty = validateIdentityTenancyConfig({});
  assert.equal(empty.ok, false);
  assert.equal(empty.errors.some((e) => e.includes('repositoryMasterKey')), true);
  assert.equal(empty.errors.some((e) => e.includes('regionPolicy')), true);
  assert.equal(empty.errors.some((e) => e.includes('secondFactorVerifier')), true);
  assert.equal(empty.warnings.some((w) => w.includes('oidcProviders')), true);

  const missingProviderVerifier = validateIdentityTenancyConfig({
    repositoryMasterKey: REPO_MASTER_CANARY,
    regionPolicy: createTestRegionPolicy(),
    secondFactorVerifier: createTestSecondFactorVerifier(),
    configuredOidcProviders: ['oidc-main'],
  });
  assert.equal(missingProviderVerifier.ok, false);
  assert.equal(
    missingProviderVerifier.errors.some((e) => e.includes('oidc-main')),
    true,
  );

  const valid = validateIdentityTenancyConfig({
    repositoryMasterKey: REPO_MASTER_CANARY,
    regionPolicy: createTestRegionPolicy(),
    secondFactorVerifier: createTestSecondFactorVerifier(),
    configuredOidcProviders: ['oidc-main'],
    oidcVerifier: createTestOidcVerifier(),
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.errors, []);
  assert.deepEqual(valid.warnings, []);

  await assert.rejects(
    () =>
      createIdentityTenancy({
        repositoryMasterKey: REPO_MASTER_CANARY,
        secondFactorVerifier: createTestSecondFactorVerifier(),
        configuredOidcProviders: [],
      }),
    /regionPolicy/,
  );
  await assert.rejects(
    () =>
      createIdentityTenancy({
        repositoryMasterKey: REPO_MASTER_CANARY,
        regionPolicy: createTestRegionPolicy(),
        configuredOidcProviders: [],
      }),
    /secondFactorVerifier/,
  );
  await assert.rejects(
    () =>
      createIdentityTenancy({
        repositoryMasterKey: REPO_MASTER_CANARY,
        regionPolicy: createTestRegionPolicy(),
        secondFactorVerifier: createTestSecondFactorVerifier(),
        configuredOidcProviders: ['oidc-main'],
      }),
    /oidc-main/,
  );

  const ports = await createIdentityTenancy({
    clock: new DeterministicClock(BASE_TIME),
    idSource: createIdSource(),
    tokenSource: createSequentialTokenSource(),
    loggerSink: new InMemoryLogger(),
    repositoryMasterKey: REPO_MASTER_CANARY,
    regionPolicy: createTestRegionPolicy(),
    secondFactorVerifier: createTestSecondFactorVerifier(),
    configuredOidcProviders: ['oidc-main'],
    oidcVerifier: createTestOidcVerifier(),
    operatorAccounts: [{ login: 'operator', password: 'operator-config-password' }],
  });
  assert.deepEqual(Object.keys(ports).sort(), ['identityPort', 'keyCustodyPort']);
  const account = await expectSuccess(() =>
    ports.identityPort.createLocalAccount({
      ctx: ctx(),
      login: 'config-user',
      password: 'config-password',
    }),
  );
  assert.equal(account.kind, 'local');
  const session = await expectSuccess(() =>
    ports.identityPort.authenticateLocalAccount({
      ctx: ctx(),
      login: 'config-user',
      password: 'config-password',
    }),
  );
  const wiki = await expectSuccess(() =>
    ports.identityPort.provisionTenantWiki({
      ctx: ctx(),
      sessionRef: session.sessionRef,
      wikiName: 'Configured Production Wiki',
      encryptionLevel: 'public',
    }),
  );
  assert.equal(wiki.state, 'active');
  const factor = await expectSuccess(() =>
    ports.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: session.sessionRef,
      method: 'totp',
      proof: 'configured-factor-proof',
    }),
  );
  assert.equal(factor.state, 'active');
});

test('REV2-06: production composition module exports only safe APIs, no mutable internals', () => {
  assert.deepEqual(Object.keys(compositionModule).sort(), [
    'createIdentityTenancy',
    'validateIdentityTenancyConfig',
  ]);
  assert.equal('createIdentityTenancyTesting' in compositionModule, false);
  assert.equal('InMemoryControlPlaneStore' in compositionModule, false);
  assert.equal('buildIdentityTenancy' in compositionModule, false);
});

test('REV3-01: second-factor replay is keyed by account+method+proof across sibling factors and concurrent attempts', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Replay Wiki',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  // Two active same-method factors for the same account.
  const factor1 = await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'first-enroll-proof',
    }),
  );
  const factor2 = await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'second-enroll-proof',
    }),
  );
  assert.notEqual(factor1.secondFactorId, factor2.secondFactorId);

  const release1 = await expectSuccess(() =>
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'totp', proof: 'rotating-code-1' },
    }),
  );
  assert.equal(release1.wrappedKey, ESCROW_CANARY);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'totp', proof: 'rotating-code-1' },
      }),
    { operation: 'releaseEscrowKey', refusal: 'escrow_factor_required' },
  );
  await expectSuccess(() =>
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'totp', proof: 'rotating-code-2' },
    }),
  );

  const repo1 = await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.encrypt',
      secondFactor: { method: 'totp', proof: 'rotating-code-3' },
    }),
  );
  assert.equal(repo1.repositoryKeySource, 'client_owned');
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: owner,
        operation: 'repository.encrypt',
        secondFactor: { method: 'totp', proof: 'rotating-code-3' },
      }),
    { operation: 'issueRepositoryKeyCapability', refusal: 'escrow_factor_required' },
  );
  await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.encrypt',
      secondFactor: { method: 'totp', proof: 'rotating-code-4' },
    }),
  );

  // Concurrent release attempts with the same proof allow at most one success.
  const concurrentRelease = await Promise.all([
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'totp', proof: 'concurrent-release-code' },
    }),
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'totp', proof: 'concurrent-release-code' },
    }),
  ]);
  assert.equal(concurrentRelease.filter((o) => o.ok).length, 1);
  const releaseRefusal = concurrentRelease.find((o) => !o.ok);
  assert.ok(releaseRefusal && !releaseRefusal.ok);
  if (releaseRefusal && !releaseRefusal.ok) {
    assert.equal(releaseRefusal.refusal, 'escrow_factor_required');
  }

  // Concurrent repository capability issue with the same proof allows at most one success.
  const beforeCaps = JSON.parse(JSON.stringify(h.controlPlane.snapshot())) as {
    repoCapabilities: unknown[];
  };
  const concurrentRepo = await Promise.all([
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.verify',
      secondFactor: { method: 'totp', proof: 'concurrent-repo-code' },
    }),
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.verify',
      secondFactor: { method: 'totp', proof: 'concurrent-repo-code' },
    }),
  ]);
  assert.equal(concurrentRepo.filter((o) => o.ok).length, 1);
  const repoRefusal = concurrentRepo.find((o) => !o.ok);
  assert.ok(repoRefusal && !repoRefusal.ok);
  if (repoRefusal && !repoRefusal.ok) {
    assert.equal(repoRefusal.refusal, 'escrow_factor_required');
  }
  const afterCaps = JSON.parse(JSON.stringify(h.controlPlane.snapshot())) as {
    repoCapabilities: unknown[];
  };
  assert.equal(
    afterCaps.repoCapabilities.length,
    beforeCaps.repoCapabilities.length + 1,
  );

  // Failed operations (key_unwrap fault) must not consume the proof.
  h.faults.enable('fault.identity.key_unwrap');
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'totp', proof: 'fault-held-code' },
      }),
    { operation: 'releaseEscrowKey', refusal: 'key_unavailable' },
  );
  h.faults.disable('fault.identity.key_unwrap');
  const afterFault = await expectSuccess(() =>
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'totp', proof: 'fault-held-code' },
    }),
  );
  assert.equal(afterFault.wrappedKey, ESCROW_CANARY);
});

test('REV3-01: used-proof cache is bounded per account and pruned by TTL', async () => {
  const h = await createHarness({ seedOperator: false });
  const account = 'acct-cache-bound';
  const now = new Date(BASE_TIME);
  for (let i = 0; i < SECOND_FACTOR_PROOF_CACHE_MAX_PER_ACCOUNT + 8; i += 1) {
    assert.equal(
      h.controlPlane.consumeSecondFactorProof(account, 'totp', `digest-${i}`, now),
      true,
    );
  }
  const snapshot = JSON.parse(JSON.stringify(h.controlPlane.snapshot())) as {
    secondFactorUsedProofs: [string, { accountId: string; expiresAt: number }][];
  };
  const entries = snapshot.secondFactorUsedProofs.filter(
    ([, value]) => value.accountId === account,
  );
  assert.ok(entries.length <= SECOND_FACTOR_PROOF_CACHE_MAX_PER_ACCOUNT);
  assert.equal(
    h.controlPlane.isSecondFactorProofUsed(account, 'totp', 'digest-0', now),
    false,
  );
  assert.equal(
    h.controlPlane.consumeSecondFactorProof(account, 'totp', 'ttl-digest', now),
    true,
  );
  const later = new Date(now.getTime() + SECOND_FACTOR_PROOF_CACHE_TTL_MS + 1);
  assert.equal(
    h.controlPlane.isSecondFactorProofUsed(account, 'totp', 'ttl-digest', later),
    false,
  );
});

test('REV3-03: TOTP verifier receives now and rejects expired time-window proofs', async () => {
  const verifier = {
    verifyEnrollment(input: {
      accountId: string;
      secondFactorId: string;
      method: 'totp' | 'webauthn' | 'recovery_code';
      proof: string;
      now: Date;
    }) {
      if (input.method !== 'totp' || input.proof !== 'totp-enroll-proof') {
        return { ok: false as const };
      }
      return {
        ok: true as const,
        verifierMaterial: `enc:totp:${input.secondFactorId}:${input.now.toISOString()}`,
      };
    },
    verifyProof(input: {
      accountId: string;
      secondFactorId: string;
      method: 'totp' | 'webauthn' | 'recovery_code';
      proof: string;
      now: Date;
      verifierMaterial: string;
    }) {
      if (input.method !== 'totp') return false;
      if (!input.verifierMaterial.startsWith('enc:totp:')) return false;
      const window = Math.floor(input.now.getTime() / 60_000);
      return input.proof === `totp-code-${window}`;
    },
  };
  const h = await createHarness({ seedOperator: false, secondFactorVerifier: verifier });
  const alice = await createLocalSession(h, 'alice');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'TOTP Window Wiki',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  const factor = await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'totp-enroll-proof',
    }),
  );
  const stored = h.controlPlane.getSecondFactor(factor.secondFactorId);
  assert.ok(stored);
  assert.equal(
    stored.verifier,
    `enc:totp:${factor.secondFactorId}:${BASE_TIME}`,
  );
  const window0 = Math.floor(Date.parse(BASE_TIME) / 60_000);
  await expectSuccess(() =>
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'totp', proof: `totp-code-${window0}` },
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'totp', proof: `totp-code-${window0}` },
      }),
    { operation: 'releaseEscrowKey', refusal: 'escrow_factor_required' },
  );
  h.clock.advanceMs(2 * 60_000);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'totp', proof: `totp-code-${window0}` },
      }),
    { operation: 'releaseEscrowKey', refusal: 'escrow_factor_required' },
  );
  const window2 = Math.floor(h.clock.now().getTime() / 60_000);
  await expectSuccess(() =>
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'totp', proof: `totp-code-${window2}` },
    }),
  );
});

test('REV3-03: WebAuthn verifier receives factor id/material and binds proofs', async () => {
  const seen: {
    accountId: string;
    secondFactorId: string;
    method: string;
    proof: string;
    now: Date;
    verifierMaterial: string;
  }[] = [];
  const verifier = {
    verifyEnrollment(input: {
      accountId: string;
      secondFactorId: string;
      method: 'totp' | 'webauthn' | 'recovery_code';
      proof: string;
      now: Date;
    }) {
      if (input.method !== 'webauthn' || input.proof !== 'webauthn-enrollment-secret') {
        return { ok: false as const };
      }
      return { ok: true as const, verifierMaterial: `pubkey-ref-${input.secondFactorId}` };
    },
    verifyProof(input: {
      accountId: string;
      secondFactorId: string;
      method: 'totp' | 'webauthn' | 'recovery_code';
      proof: string;
      now: Date;
      verifierMaterial: string;
    }) {
      seen.push(input);
      if (input.method !== 'webauthn') return false;
      if (input.verifierMaterial !== `pubkey-ref-${input.secondFactorId}`) return false;
      return input.proof === `webauthn-sig-${input.secondFactorId}`;
    },
  };
  const h = await createHarness({ seedOperator: false, secondFactorVerifier: verifier });
  const alice = await createLocalSession(h, 'alice');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'WebAuthn Material Wiki',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  const factor = await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'webauthn',
      proof: 'webauthn-enrollment-secret',
    }),
  );
  const stored = h.controlPlane.getSecondFactor(factor.secondFactorId);
  assert.ok(stored);
  assert.equal(stored.verifier, `pubkey-ref-${factor.secondFactorId}`);
  assert.equal(
    JSON.stringify(h.snapshot()).includes('webauthn-enrollment-secret'),
    false,
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'webauthn', proof: 'webauthn-sig-wrong-factor' },
      }),
    { operation: 'releaseEscrowKey', refusal: 'escrow_factor_required' },
  );
  const nowIso = h.clock.now().toISOString();
  await expectSuccess(() =>
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: {
        method: 'webauthn',
        proof: `webauthn-sig-${factor.secondFactorId}`,
      },
    }),
  );
  const last = seen[seen.length - 1];
  assert.ok(last);
  assert.equal(last.secondFactorId, factor.secondFactorId);
  assert.equal(last.verifierMaterial, `pubkey-ref-${factor.secondFactorId}`);
  assert.equal(last.now.toISOString(), nowIso);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: {
          method: 'webauthn',
          proof: `webauthn-sig-${factor.secondFactorId}`,
        },
      }),
    { operation: 'releaseEscrowKey', refusal: 'escrow_factor_required' },
  );
});

test('REV3-06: sibling components cannot import internal identity-tenancy modules', () => {
  const srcRoot = fileURLToPath(new URL('../../src', import.meta.url));
  const violations: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'identity-tenancy' || entry.name === 'shared') continue;
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      const content = readFileSync(full, 'utf8');
      const importPattern = /(?:^|\n)\s*(import|export)[^\n]*?from\s+['"]([^'"]+)['"]/g;
      let match: RegExpExecArray | null;
      while ((match = importPattern.exec(content)) !== null) {
        const statement = match[0].trim();
        const specifier = match[2] ?? '';
        if (!specifier.includes('identity-tenancy/')) continue;
        const allowedPublic =
          /(?:^|\/)identity-tenancy\/composition\.ts$/.test(specifier) ||
          /(?:^|\/)identity-tenancy\/ports\/[A-Za-z0-9-]+\.ts$/.test(specifier);
        if (!allowedPublic) {
          violations.push(`${full}: ${statement}`);
          continue;
        }
        if (
          /identity-tenancy\/ports\//.test(specifier) &&
          !/^(import|export)\s+type\b/.test(statement)
        ) {
          violations.push(`${full}: ports must be type-only import: ${statement}`);
        }
      }
    }
  };
  walk(srcRoot);
  assert.deepEqual(violations, []);

  const portsDir = join(srcRoot, 'identity-tenancy', 'ports');
  for (const entry of readdirSync(portsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    const content = readFileSync(join(portsDir, entry.name), 'utf8');
    const importPattern = /from\s+['"]([^'"]+)['"]/g;
    let match: RegExpExecArray | null;
    while ((match = importPattern.exec(content)) !== null) {
      const specifier = match[1] ?? '';
      assert.equal(
        specifier.startsWith('../../shared/') ||
          specifier === './identity-port.ts' ||
          specifier === './key-custody-port.ts',
        true,
        `unexpected port import in ${entry.name}: ${specifier}`,
      );
    }
  }
});

test('ILK-R-12: forged or stale authority.encryptionLevel is refused for read/write/manage_capabilities/actions', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const escrow = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Forged Level Escrow',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, escrow.wikiId);
  assert.equal(owner.encryptionLevel, 'client_escrow_wrapped');
  const forgedPublic = { ...owner, encryptionLevel: 'public' as const };
  for (const action of [
    'wiki.read',
    'wiki.write',
    'wiki.manage_capabilities',
    'wiki.publish',
    'wiki.index',
    'wiki.reference',
    'wiki.cite',
    'wiki.vector_egress',
  ] as const) {
    const { log } = await expectRefusal(
      h,
      () => h.identityPort.authorizeAction({ ctx: ctx(), authority: forgedPublic, action }),
      { operation: 'authorizeAction', refusal: 'forbidden', subject: escrow.wikiId },
    );
    assert.equal(log.level, 'warn');
    assert.equal(log.detail['reason'], 'authority_encryption_level_mismatch');
    assert.equal(log.detail['authoritativeLevel'], 'client_escrow_wrapped');
    assert.equal(log.detail['presentedLevel'], 'public');
  }
  await expectRefusal(
    h,
    () => h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: forgedPublic }),
    { operation: 'getKeyRecord', refusal: 'forbidden', subject: escrow.wikiId },
  );
  await expectRefusal(
    h,
    () => h.keyCustodyPort.releaseEscrowKey({ ctx: ctx(), authority: forgedPublic }),
    { operation: 'releaseEscrowKey', refusal: 'forbidden', subject: escrow.wikiId },
  );

  // Legitimate client-level authority still reaches the normal D-25 gate.
  for (const action of ['wiki.read', 'wiki.write', 'wiki.manage_capabilities'] as const) {
    await expectSuccess(() =>
      h.identityPort.authorizeAction({ ctx: ctx(), authority: owner, action }),
    );
  }
  await expectRefusal(
    h,
    () => h.identityPort.authorizeAction({ ctx: ctx(), authority: owner, action: 'wiki.publish' }),
    { operation: 'authorizeAction', refusal: 'encryption_lift_required', subject: escrow.wikiId },
  );

  // Public wiki forged to a client-encrypted level is refused.
  const publicWiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Forged Level Public',
    encryptionLevel: 'public',
  });
  const publicOwner = await resolveOwner(h, alice.session.sessionRef, publicWiki.wikiId);
  assert.equal(publicOwner.encryptionLevel, 'public');
  const forgedClient = { ...publicOwner, encryptionLevel: 'client_no_escrow' as const };
  for (const action of ['wiki.read', 'wiki.write', 'wiki.publish'] as const) {
    const { log } = await expectRefusal(
      h,
      () => h.identityPort.authorizeAction({ ctx: ctx(), authority: forgedClient, action }),
      { operation: 'authorizeAction', refusal: 'forbidden', subject: publicWiki.wikiId },
    );
    assert.equal(log.detail['reason'], 'authority_encryption_level_mismatch');
  }

  // Capability-scoped authority also carries and revalidates authoritative level.
  const grant = await expectSuccess(() =>
    h.identityPort.issueCapabilityGrant({
      ctx: ctx(),
      authority: publicOwner,
      wikiId: publicWiki.wikiId,
      scope: 'write',
    }),
  );
  const resolved = await expectSuccess(() =>
    h.identityPort.verifyCapabilityGrant({
      ctx: ctx(),
      wikiId: publicWiki.wikiId,
      token: grant.token,
    }),
  );
  assert.equal(resolved.authority.encryptionLevel, 'public');
  const forgedCapability = {
    ...resolved.authority,
    encryptionLevel: 'client_no_escrow' as const,
  };
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: forgedCapability,
        action: 'wiki.read',
      }),
    { operation: 'authorizeAction', refusal: 'forbidden', subject: publicWiki.wikiId },
  );
  await expectSuccess(() =>
    h.identityPort.authorizeAction({
      ctx: ctx(),
      authority: resolved.authority,
      action: 'wiki.write',
    }),
  );
  await expectSuccess(() =>
    h.identityPort.authorizeAction({
      ctx: ctx(),
      authority: publicOwner,
      action: 'wiki.publish',
    }),
  );

  // Legit lift: old authority becomes stale and is refused; a fresh authority
  // reflects the authoritative public level and public actions succeed.
  const lift = await expectSuccess(() =>
    h.identityPort.liftWikiEncryption({
      ctx: ctx(),
      authority: owner,
      wikiId: escrow.wikiId,
      confirmIrreversibleLift: true,
      acknowledgeLiftHazard: true,
    }),
  );
  assert.equal(lift.level, 'public');
  await expectRefusal(
    h,
    () => h.identityPort.authorizeAction({ ctx: ctx(), authority: owner, action: 'wiki.read' }),
    { operation: 'authorizeAction', refusal: 'forbidden', subject: escrow.wikiId },
  );
  const liftedOwner = await resolveOwner(h, alice.session.sessionRef, escrow.wikiId);
  assert.equal(liftedOwner.encryptionLevel, 'public');
  for (const action of ['wiki.read', 'wiki.write', 'wiki.publish', 'wiki.vector_egress'] as const) {
    await expectSuccess(() =>
      h.identityPort.authorizeAction({ ctx: ctx(), authority: liftedOwner, action }),
    );
  }
  const liftedKey = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: liftedOwner }),
  );
  assert.equal(liftedKey.level, 'public');
  assert.equal(liftedKey.repositoryKeySource, 'public_managed');
});

test('SVC-DELTA: TenantRecord.databaseId is disclosed once by durable tenant registry state', async () => {
  const h1 = await createHarness({ seedOperator: false });
  const alice = await createLocalSession(h1, 'alice');
  const bob = await createLocalSession(h1, 'bob');
  const wiki = await provisionWiki(h1, alice.session.sessionRef, {
    wikiName: 'One-Time DB Wiki',
    encryptionLevel: 'public',
  });
  assert.equal('databaseId' in wiki, false);
  const owner = await resolveOwner(h1, alice.session.sessionRef, wiki.wikiId);

  const disclosed = (h: Harness, tenantId: string): boolean => {
    const snapshot = JSON.parse(JSON.stringify(h.controlPlane.snapshot())) as {
      databaseIdDisclosed: string[];
    };
    return snapshot.databaseIdDisclosed.includes(tenantId);
  };
  assert.equal(disclosed(h1, wiki.tenantId), false);

  // Non-owner refusal does not disclose or mark the durable flag.
  await expectSuccess(() =>
    h1.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
      role: 'viewer',
    }),
  );
  const bobViewer = await resolveOwner(h1, bob.session.sessionRef, wiki.wikiId);
  await expectRefusal(
    h1,
    () =>
      h1.identityPort.getTenantRecord({
        ctx: ctx(),
        authority: bobViewer,
        tenantId: wiki.tenantId,
      }),
    { operation: 'getTenantRecord', refusal: 'forbidden', subject: wiki.tenantId },
  );
  assert.equal(disclosed(h1, wiki.tenantId), false);

  // Cross-tenant attempt neither discloses nor marks the other tenant's flag.
  const bobWiki = await provisionWiki(h1, bob.session.sessionRef, {
    wikiName: 'Bob One-Time DB Wiki',
    encryptionLevel: 'public',
  });
  await expectRefusal(
    h1,
    () =>
      h1.identityPort.getTenantRecord({
        ctx: ctx(),
        authority: owner,
        tenantId: bobWiki.tenantId,
      }),
    { operation: 'getTenantRecord', refusal: 'wiki_not_found', subject: bobWiki.tenantId },
  );
  assert.equal(disclosed(h1, bobWiki.tenantId), false);

  // First authorized owner read discloses databaseId once and marks durable state.
  const first = await expectSuccess(() =>
    h1.identityPort.getTenantRecord({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.ok(first.databaseId);
  assert.match(first.databaseId, /^db-[0-9a-f]{16}$/);
  const databaseId = first.databaseId;
  assert.equal(disclosed(h1, wiki.tenantId), true);
  assert.equal(JSON.stringify(h1.logs.entries).includes(databaseId), false);

  const second = await expectSuccess(() =>
    h1.identityPort.getTenantRecord({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(second.state, 'active');
  assert.equal('databaseId' in second, false);

  // A second API instance sharing the same durable control-plane store / tenant
  // DB router observes the persisted disclosure flag (no process-local ledger).
  const h2 = await createHarness({
    seedOperator: false,
    controlPlaneStore: h1.controlPlane,
    tenantDbRouter: h1.tenantDb,
  });
  assert.equal(disclosed(h2, wiki.tenantId), true);
  const fromSecondInstance = await expectSuccess(() =>
    h2.identityPort.getTenantRecord({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal('databaseId' in fromSecondInstance, false);

  // Disclosure is per tenant: bob's own wiki is still undisclosed until his first read.
  const bobOwner = await resolveOwner(h1, bob.session.sessionRef, bobWiki.wikiId);
  const bobFirst = await expectSuccess(() =>
    h2.identityPort.getTenantRecord({
      ctx: ctx(),
      authority: bobOwner,
      tenantId: bobWiki.tenantId,
    }),
  );
  assert.ok(bobFirst.databaseId);
  assert.equal(disclosed(h1, bobWiki.tenantId), true);
  const bobSecond = await expectSuccess(() =>
    h1.identityPort.getTenantRecord({
      ctx: ctx(),
      authority: bobOwner,
      tenantId: bobWiki.tenantId,
    }),
  );
  assert.equal('databaseId' in bobSecond, false);

  // Deletion lifecycle responses do not re-disclose the database locator.
  const deletionRequest = await expectSuccess(() =>
    h1.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal('databaseId' in deletionRequest, false);
  h1.clock.advanceDays(30);
  const finalized = await expectSuccess(() =>
    h1.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal('databaseId' in finalized, false);
  assert.equal(disclosed(h1, wiki.tenantId), true);
});
