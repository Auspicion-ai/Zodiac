import assert from 'node:assert/strict';
import test from 'node:test';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import { OIDC_AUTH_TTL_MS } from '../../src/identity-tenancy/constants.ts';
import type { SecondFactorRecord } from '../../src/identity-tenancy/ports/identity-port.ts';
import {
  assertNoCanaries,
  createHarness,
  createLocalSession,
  ctx,
  expectRefusal,
  expectSuccess,
} from './helpers.ts';

test('IDT-UT-11..14: local account lifecycle, duplicate, disabled and credential failures', async () => {
  const h = await createHarness();
  const password = 'alice-password-canary';
  const account = await expectSuccess(() =>
    h.identityPort.createLocalAccount({
      ctx: ctx(),
      login: 'Alice',
      password,
      displayName: 'Alice',
    }),
  );
  assert.equal(account.kind, 'local');
  assert.equal(account.state, 'active');
  assert.equal(account.login, 'alice');
  const snapshotText = JSON.stringify(h.snapshot());
  assert.equal(snapshotText.includes(password), false);
  assert.equal(JSON.stringify(h.logs.entries).includes(password), false);
  const createLogs = h.logs.entries.filter((e) => e.operation === 'createLocalAccount');
  assert.equal(createLogs.some((e) => e.level === 'info'), true);

  await expectRefusal(
    h,
    () =>
      h.identityPort.createLocalAccount({
        ctx: ctx(),
        login: ' ALICE ',
        password: 'other-password-canary',
      }),
    { operation: 'createLocalAccount', refusal: 'validation_error', field: 'login' },
  );

  const wrongPassword = 'wrong-password-canary';
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateLocalAccount({
        ctx: ctx(),
        login: 'alice',
        password: wrongPassword,
      }),
    {
      operation: 'authenticateLocalAccount',
      refusal: 'unauthenticated',
      field: 'password',
      canaries: [wrongPassword],
    },
  );

  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateLocalAccount({
        ctx: ctx(),
        login: 'alice',
        password: '   ',
      }),
    { operation: 'authenticateLocalAccount', refusal: 'unauthenticated', field: 'password' },
  );

  const session = await expectSuccess(() =>
    h.identityPort.authenticateLocalAccount({
      ctx: ctx(),
      login: 'alice',
      password,
    }),
  );
  assert.equal(session.principal.accountId, account.accountId);
  assert.equal(session.principal.accountKind, 'local');
  assert.equal(session.principal.authMethod, 'local_password');
  assert.equal(session.sessionRef.split('.').length, 1);
  assert.equal(JSON.stringify(h.logs.entries).includes(session.sessionRef), false);

  const stored = h.controlPlane.getAccountById(account.accountId);
  assert.ok(stored);
  h.controlPlane.putAccount({ ...stored, state: 'disabled' });
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateLocalAccount({
        ctx: ctx(),
        login: 'alice',
        password,
      }),
    {
      operation: 'authenticateLocalAccount',
      refusal: 'unauthenticated',
      field: 'login',
      canaries: [password],
    },
  );

  const operatorLogin = await expectSuccess(() =>
    h.identityPort.authenticateLocalAccount({
      ctx: ctx(),
      login: 'operator',
      password: 'operator-password-canary',
    }),
  );
  assert.equal(operatorLogin.principal.accountKind, 'operator');
  await expectRefusal(
    h,
    () =>
      h.identityPort.createLocalAccount({
        ctx: ctx(),
        login: 'operator',
        password: 'operator-password-canary',
      }),
    { operation: 'createLocalAccount', refusal: 'validation_error', field: 'login' },
  );
});

test('IDT-UT-15/16/27/28/29/30: device enrollment, auth, revocation, malformed tokens and ownership', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');

  const enrollment = await expectSuccess(() =>
    h.identityPort.enrollDevice({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      label: 'laptop',
    }),
  );
  assert.equal(enrollment.device.state, 'active');
  assert.equal(enrollment.device.accountId, alice.account.accountId);
  assert.ok(
    Buffer.byteLength(enrollment.deviceToken, 'utf8') <=
      getLimitNumber('device_token_bytes_max'),
  );
  assert.equal(JSON.stringify(h.snapshot()).includes(enrollment.deviceToken), false);
  assert.equal(JSON.stringify(h.logs.entries).includes(enrollment.deviceToken), false);

  const deviceSession = await expectSuccess(() =>
    h.identityPort.authenticateDeviceToken({
      ctx: ctx(),
      token: enrollment.deviceToken,
    }),
  );
  assert.equal(deviceSession.principal.authMethod, 'device_token');
  assert.equal(deviceSession.principal.deviceId, enrollment.device.deviceId);
  const storedDevice = h.controlPlane.getDeviceById(enrollment.device.deviceId);
  assert.ok(storedDevice?.lastUsedAt);

  const revokeCtx = ctx();
  const revoked = await expectSuccess(() =>
    h.identityPort.revokeDevice({
      ctx: revokeCtx,
      sessionRef: alice.session.sessionRef,
      deviceId: enrollment.device.deviceId,
    }),
  );
  assert.equal(revoked.state, 'revoked');
  assert.ok(revoked.revokedAt);
  const again = await expectSuccess(() =>
    h.identityPort.revokeDevice({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      deviceId: enrollment.device.deviceId,
    }),
  );
  assert.equal(again.revokedAt, revoked.revokedAt);
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateDeviceToken({
        ctx: ctx(),
        token: enrollment.deviceToken,
      }),
    {
      operation: 'authenticateDeviceToken',
      refusal: 'unauthenticated',
      field: 'token',
      canaries: [enrollment.deviceToken],
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.revokeDevice({
        ctx: ctx(),
        sessionRef: bob.session.sessionRef,
        deviceId: enrollment.device.deviceId,
      }),
    { operation: 'revokeDevice', refusal: 'forbidden', subject: enrollment.device.deviceId },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.revokeDevice({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        deviceId: 'dev-unknown-1',
      }),
    { operation: 'revokeDevice', refusal: 'validation_error', field: 'deviceId' },
  );

  const malformedTokens: unknown[] = [
    undefined,
    123,
    '',
    't'.repeat(getLimitNumber('device_token_bytes_max') + 1),
    'random-unknown-token',
  ];
  for (const token of malformedTokens) {
    await expectRefusal(
      h,
      () =>
        h.identityPort.authenticateDeviceToken({
          ctx: ctx(),
          ...(token !== undefined ? { token } : {}),
        } as never),
      {
        operation: 'authenticateDeviceToken',
        refusal: 'unauthenticated',
        field: 'token',
        canaries: typeof token === 'string' && token.length > 3 && token.length <= 512 ? [token] : [],
      },
    );
  }

  await expectRefusal(
    h,
    () =>
      h.identityPort.enrollDevice({
        ctx: ctx(),
        sessionRef: 'sess-unknown',
      }),
    { operation: 'enrollDevice', refusal: 'unauthenticated', subject: 'session' },
  );
});

test('IDT-UT-16/17: expired device token and token_verify fault fail closed', async () => {
  const h = await createHarness({ deviceTtlMs: 1000, seedOperator: false });
  const alice = await createLocalSession(h, 'alice');
  const enrollment = await expectSuccess(() =>
    h.identityPort.enrollDevice({ ctx: ctx(), sessionRef: alice.session.sessionRef }),
  );
  h.clock.advanceMs(2000);
  await expectRefusal(
    h,
    () => h.identityPort.authenticateDeviceToken({ ctx: ctx(), token: enrollment.deviceToken }),
    { operation: 'authenticateDeviceToken', refusal: 'unauthenticated', field: 'token' },
  );

  const h2 = await createHarness({ seedOperator: false });
  const bob = await createLocalSession(h2, 'bob');
  const enrolled = await expectSuccess(() =>
    h2.identityPort.enrollDevice({ ctx: ctx(), sessionRef: bob.session.sessionRef }),
  );
  h2.faults.enable('fault.identity.token_verify');
  await expectRefusal(
    h2,
    () => h2.identityPort.authenticateDeviceToken({ ctx: ctx(), token: enrolled.deviceToken }),
    {
      operation: 'authenticateDeviceToken',
      refusal: 'internal_error',
      canaries: [enrolled.deviceToken],
    },
  );
  h2.faults.disable('fault.identity.token_verify');
  const ok = await expectSuccess(() =>
    h2.identityPort.authenticateDeviceToken({ ctx: ctx(), token: enrolled.deviceToken }),
  );
  assert.equal(ok.principal.accountId, bob.account.accountId);
});

test('IDT-UT-18/20/21/22/23/24/25/26: OIDC relying-party authorization start, link, callback and replay', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const binding = 'browser-binding-canary-1';

  const linkStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'link',
      browserBinding: binding,
      sessionRef: alice.session.sessionRef,
    }),
  );
  assert.equal(linkStart.purpose, 'link');
  assert.ok(linkStart.state);
  assert.ok(linkStart.nonce);
  const afterBeginSnapshot = JSON.stringify(h.snapshot());
  assert.equal(afterBeginSnapshot.includes(linkStart.state), false);
  assert.equal(afterBeginSnapshot.includes(linkStart.nonce), false);
  assert.equal(afterBeginSnapshot.includes(binding), false);
  assertNoCanaries(h.logs.entries, [linkStart.state, linkStart.nonce, binding]);

  const subject = 'provider-subject-canary-alice';
  const linkCallback = {
    code: `valid|${subject}|${linkStart.nonce}`,
    state: linkStart.state,
    browserBinding: binding,
  };
  const link = await expectSuccess(() =>
    h.identityPort.linkOidcSubject({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      providerId: 'oidc-main',
      callback: linkCallback,
    }),
  );
  assert.equal(link.providerId, 'oidc-main');
  assert.equal(link.subject, subject);
  assert.equal(link.accountId, alice.account.accountId);
  const linkLogs = h.logs.entries.filter((e) => e.operation === 'linkOidcSubject');
  assertNoCanaries(linkLogs, [linkStart.state, linkStart.nonce, binding, subject, linkCallback.code]);

  // Link start is single-use: replaying it refuses without mutation.
  await expectRefusal(
    h,
    () =>
      h.identityPort.linkOidcSubject({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        providerId: 'oidc-main',
        callback: linkCallback,
      }),
    {
      operation: 'linkOidcSubject',
      refusal: 'unauthenticated',
      canaries: [linkStart.state, linkStart.nonce, binding, subject],
    },
  );

  // Login through linked provider subject.
  const loginStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'login',
      browserBinding: 'browser-binding-login',
    }),
  );
  const loginCallback = {
    code: `valid|${subject}|${loginStart.nonce}`,
    state: loginStart.state,
    browserBinding: 'browser-binding-login',
  };
  const oidcSession = await expectSuccess(() =>
    h.identityPort.authenticateOidcCallback({
      ctx: ctx(),
      providerId: 'oidc-main',
      callback: loginCallback,
    }),
  );
  assert.equal(oidcSession.principal.accountId, alice.account.accountId);
  assert.equal(oidcSession.principal.authMethod, 'oidc');

  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: loginCallback,
      }),
    {
      operation: 'authenticateOidcCallback',
      refusal: 'unauthenticated',
      canaries: [loginStart.state, loginStart.nonce, subject, loginCallback.code],
    },
  );

  // Wrong browser binding, unknown/malformed state, bad assertion and wrong nonce.
  const bindingStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'login',
      browserBinding: 'browser-binding-good',
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: `valid|${subject}|${bindingStart.nonce}`,
          state: bindingStart.state,
          browserBinding: 'browser-binding-wrong',
        },
      }),
    {
      operation: 'authenticateOidcCallback',
      refusal: 'unauthenticated',
      canaries: [bindingStart.state, 'browser-binding-wrong'],
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: 'malformed-code',
          state: bindingStart.state,
          browserBinding: 'browser-binding-good',
        },
      }),
    {
      operation: 'authenticateOidcCallback',
      refusal: 'unauthenticated',
      canaries: [bindingStart.state, 'malformed-code'],
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: `valid|${subject}|wrong-nonce`,
          state: bindingStart.state,
          browserBinding: 'browser-binding-good',
        },
      }),
    { operation: 'authenticateOidcCallback', refusal: 'unauthenticated' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: 'anything',
          state: 'unknown-state-canary',
          browserBinding: 'browser-binding-good',
        },
      }),
    {
      operation: 'authenticateOidcCallback',
      refusal: 'unauthenticated',
      canaries: ['unknown-state-canary'],
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: 'anything',
          state: bindingStart.state,
          browserBinding: 'browser-binding-good',
        },
      } as never),
    { operation: 'authenticateOidcCallback', refusal: 'unauthenticated' },
  );

  // Unlinked subject.
  const unlinkedStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'login',
      browserBinding: 'browser-binding-unlinked',
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: `valid|unlinked-subject|${unlinkedStart.nonce}`,
          state: unlinkedStart.state,
          browserBinding: 'browser-binding-unlinked',
        },
      }),
    {
      operation: 'authenticateOidcCallback',
      refusal: 'unauthenticated',
      canaries: [unlinkedStart.state, unlinkedStart.nonce],
    },
  );

  // Expired authorization start.
  const expiredStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'login',
      browserBinding: 'browser-binding-expired',
    }),
  );
  h.clock.advanceMs(OIDC_AUTH_TTL_MS + 1000);
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: `valid|${subject}|${expiredStart.nonce}`,
          state: expiredStart.state,
          browserBinding: 'browser-binding-expired',
        },
      }),
    { operation: 'authenticateOidcCallback', refusal: 'unauthenticated' },
  );

  // Link collision (subject already linked to Alice) refuses forbidden and does not consume.
  const collisionStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'link',
      browserBinding: 'browser-binding-collision',
      sessionRef: bob.session.sessionRef,
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.linkOidcSubject({
        ctx: ctx(),
        sessionRef: bob.session.sessionRef,
        providerId: 'oidc-main',
        callback: {
          code: `valid|${subject}|${collisionStart.nonce}`,
          state: collisionStart.state,
          browserBinding: 'browser-binding-collision',
        },
      }),
    { operation: 'linkOidcSubject', refusal: 'forbidden', subject: 'oidc.subject' },
  );

  // Link start bound to originating session/account.
  const sessionBoundStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'link',
      browserBinding: 'browser-binding-session',
      sessionRef: alice.session.sessionRef,
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.linkOidcSubject({
        ctx: ctx(),
        sessionRef: bob.session.sessionRef,
        providerId: 'oidc-main',
        callback: {
          code: `valid|${subject}|${sessionBoundStart.nonce}`,
          state: sessionBoundStart.state,
          browserBinding: 'browser-binding-session',
        },
      }),
    { operation: 'linkOidcSubject', refusal: 'unauthenticated' },
  );

  // Same-account relink is idempotent after a fresh start.
  const relinkStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'link',
      browserBinding: 'browser-binding-relink',
      sessionRef: alice.session.sessionRef,
    }),
  );
  const relink = await expectSuccess(() =>
    h.identityPort.linkOidcSubject({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      providerId: 'oidc-main',
      callback: {
        code: `valid|${subject}|${relinkStart.nonce}`,
        state: relinkStart.state,
        browserBinding: 'browser-binding-relink',
      },
    }),
  );
  assert.equal(relink.linkedAt, link.linkedAt);

  // Link start validation and callback shape errors.
  await expectRefusal(
    h,
    () =>
      h.identityPort.linkOidcSubject({
        ctx: ctx(),
        sessionRef: 'sess-unknown',
        providerId: 'oidc-main',
        callback: {
          code: 'valid|x|y',
          state: 's',
          browserBinding: 'b',
        },
      }),
    { operation: 'linkOidcSubject', refusal: 'unauthenticated', subject: 'session' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.beginOidcAuthorization({
        ctx: ctx(),
        providerId: 'oidc-main',
        purpose: 'login',
      } as never),
    { operation: 'beginOidcAuthorization', refusal: 'validation_error', field: 'browserBinding' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.beginOidcAuthorization({
        ctx: ctx(),
        providerId: 'oidc-main',
        purpose: 'link',
        browserBinding: 'browser-binding-nosession',
      }),
    { operation: 'beginOidcAuthorization', refusal: 'validation_error', field: 'sessionRef' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.beginOidcAuthorization({
        ctx: ctx(),
        providerId: 'oidc-main',
        purpose: 'login',
        browserBinding: 'browser-binding-extra',
        sessionRef: alice.session.sessionRef,
      }),
    { operation: 'beginOidcAuthorization', refusal: 'validation_error', field: 'sessionRef' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.beginOidcAuthorization({
        ctx: ctx(),
        providerId: 'oidc-main',
        purpose: 'link',
        browserBinding: 'browser-binding-badsession',
        sessionRef: 'sess-unknown',
      }),
    { operation: 'beginOidcAuthorization', refusal: 'unauthenticated', subject: 'session' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: 'valid|x|y',
          state: 's',
        } as never,
      }),
    {
      operation: 'authenticateOidcCallback',
      refusal: 'unauthenticated',
      field: 'callback.browserBinding',
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
      } as never),
    { operation: 'authenticateOidcCallback', refusal: 'validation_error', field: 'callback' },
  );

  // Concurrent duplicate callbacks: exactly one session and one refusal.
  const concurrentStart = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'login',
      browserBinding: 'browser-binding-concurrent',
    }),
  );
  const concurrentCallback = {
    code: `valid|${subject}|${concurrentStart.nonce}`,
    state: concurrentStart.state,
    browserBinding: 'browser-binding-concurrent',
  };
  const logsBefore = h.logs.entries.length;
  const [first, second] = await Promise.all([
    h.identityPort.authenticateOidcCallback({
      ctx: ctx(),
      providerId: 'oidc-main',
      callback: concurrentCallback,
    }),
    h.identityPort.authenticateOidcCallback({
      ctx: ctx(),
      providerId: 'oidc-main',
      callback: concurrentCallback,
    }),
  ]);
  const successes = [first, second].filter((o) => o.ok);
  const refusals = [first, second].filter((o) => !o.ok);
  assert.equal(successes.length, 1);
  assert.equal(refusals.length, 1);
  if (!refusals[0]?.ok) assert.equal(refusals[0]?.refusal, 'unauthenticated');
  const newLogs = h.logs.entries.slice(logsBefore);
  assert.equal(newLogs.filter((e) => e.refusal === 'unauthenticated').length, 1);
  assert.equal(newLogs.filter((e) => e.level === 'info').length, 1);
});

test('IDT-UT-31..34: second factor enrollment, verification material and revocation', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const proofs = ['totp-proof-canary', 'webauthn-proof-canary', 'recovery-proof-canary'];
  const methods = ['totp', 'webauthn', 'recovery_code'] as const;
  const factors: SecondFactorRecord[] = [];
  for (let i = 0; i < methods.length; i += 1) {
    const factor = await expectSuccess(() =>
      h.identityPort.enrollSecondFactor({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        method: methods[i] as (typeof methods)[number],
        proof: proofs[i] as string,
      }),
    );
    assert.equal(factor.state, 'active');
    assert.equal(factor.method, methods[i]);
    factors.push(factor);
  }
  const snapshotText = JSON.stringify(h.snapshot());
  for (const proof of proofs) assert.equal(snapshotText.includes(proof), false);
  assertNoCanaries(h.logs.entries, proofs);

  await expectRefusal(
    h,
    () =>
      h.identityPort.enrollSecondFactor({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        method: 'sms' as never,
        proof: 'x',
      }),
    { operation: 'enrollSecondFactor', refusal: 'validation_error', field: 'method' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.enrollSecondFactor({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        method: 'totp',
      } as never),
    { operation: 'enrollSecondFactor', refusal: 'validation_error', field: 'proof' },
  );

  const revoked = await expectSuccess(() =>
    h.identityPort.revokeSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      secondFactorId: factors[0]?.secondFactorId as string,
    }),
  );
  assert.equal(revoked.state, 'revoked');
  assert.ok(revoked.revokedAt);
  const revokedAgain = await expectSuccess(() =>
    h.identityPort.revokeSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      secondFactorId: factors[0]?.secondFactorId as string,
    }),
  );
  assert.equal(revokedAgain.revokedAt, revoked.revokedAt);
  await expectRefusal(
    h,
    () =>
      h.identityPort.revokeSecondFactor({
        ctx: ctx(),
        sessionRef: bob.session.sessionRef,
        secondFactorId: factors[1]?.secondFactorId as string,
      }),
    { operation: 'revokeSecondFactor', refusal: 'forbidden' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.revokeSecondFactor({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        secondFactorId: 'factor-unknown',
      }),
    { operation: 'revokeSecondFactor', refusal: 'validation_error', field: 'secondFactorId' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.enrollSecondFactor({
        ctx: ctx(),
        sessionRef: 'sess-unknown',
        method: 'totp',
        proof: 'x',
      }),
    { operation: 'enrollSecondFactor', refusal: 'unauthenticated', subject: 'session' },
  );
});


