import assert from 'node:assert/strict';
import test from 'node:test';
import { getLimitNumber, getRefusal } from '../../src/shared/canonical.ts';
import {
  assertNoCanaries,
  createHarness,
  createLocalSession,
  ctx,
  ESCROW_CANARY,
  expectRefusal,
  expectSuccess,
  provisionWiki,
  resolveOwner,
} from './helpers.ts';

test('IDT-UT-08/09/IDT-IT-34: secret canary sweep across success and refusal paths', async () => {
  const h = await createHarness();
  const passwordCanary = 'password-canary-9f3a';
  const alice = await createLocalSession(h, 'alice', passwordCanary);
  const device = await expectSuccess(() =>
    h.identityPort.enrollDevice({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      label: 'canary-laptop',
    }),
  );
  const deviceTokenCanary = device.deviceToken;

  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Canary Wiki',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  const publicWiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Canary Public Wiki',
    encryptionLevel: 'public',
  });
  const publicOwner = await resolveOwner(h, alice.session.sessionRef, publicWiki.wikiId);
  const tenant = await expectSuccess(() =>
    h.identityPort.getTenantRecord({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'totp-proof-canary-8b21',
    }),
  );
  const grant = await expectSuccess(() =>
    h.identityPort.issueCapabilityGrant({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      scope: 'read',
    }),
  );
  const binding = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: publicOwner,
      sourceWikiId: publicWiki.wikiId,
      targetTenantId: 'ten-target-canary',
      targetWikiId: 'wiki-target-canary',
      targetReference: 'page:canary',
      scope: 'interlink.reference',
    }),
  );
  const repoCap = await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.encrypt',
      secondFactor: { method: 'totp', proof: 'totp-proof-canary-8b21' },
    }),
  );
  const material = await expectSuccess(() =>
    h.keyCustodyPort.redeemRepositoryKeyCapability({
      ctx: ctx('internal'),
      capabilityId: repoCap.capabilityId,
      wikiId: wiki.wikiId,
      operation: 'repository.encrypt',
    }),
  );
  const rawKeyCanary = material.keyMaterial;
  const escrowRelease = await expectSuccess(() =>
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'totp', proof: 'totp-proof-canary-release-9c4d' },
    }),
  );
  assert.equal(escrowRelease.wrappedKey, ESCROW_CANARY);

  const oidcBindingCanary = 'browser-binding-canary-7712';
  const start = await expectSuccess(() =>
    h.identityPort.beginOidcAuthorization({
      ctx: ctx(),
      providerId: 'oidc-main',
      purpose: 'login',
      browserBinding: oidcBindingCanary,
    }),
  );
  const stateCanary = start.state;
  const nonceCanary = start.nonce;
  const codeCanary = `provider-code-canary-${stateCanary.slice(0, 8)}`;

  // Refusals using canary values.
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateLocalAccount({
        ctx: ctx(),
        login: 'alice',
        password: 'wrong-password-canary-xyz',
      }),
    {
      operation: 'authenticateLocalAccount',
      refusal: 'unauthenticated',
      canaries: ['wrong-password-canary-xyz'],
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateDeviceToken({
        ctx: ctx(),
        token: 'unknown-device-token-canary',
      }),
    {
      operation: 'authenticateDeviceToken',
      refusal: 'unauthenticated',
      canaries: ['unknown-device-token-canary'],
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.verifyCapabilityGrant({
        ctx: ctx(),
        wikiId: wiki.wikiId,
        token: 'unknown-capability-token-canary',
      }),
    {
      operation: 'verifyCapabilityGrant',
      refusal: 'capability_invalid',
      canaries: ['unknown-capability-token-canary'],
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authenticateOidcCallback({
        ctx: ctx(),
        providerId: 'oidc-main',
        callback: {
          code: codeCanary,
          state: 'unknown-oidc-state-canary',
          browserBinding: oidcBindingCanary,
        },
      }),
    {
      operation: 'authenticateOidcCallback',
      refusal: 'unauthenticated',
      canaries: [codeCanary, 'unknown-oidc-state-canary', oidcBindingCanary],
    },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'totp', proof: 'wrong-factor-proof-canary' },
      }),
    {
      operation: 'releaseEscrowKey',
      refusal: 'escrow_factor_required',
      canaries: ['wrong-factor-proof-canary'],
    },
  );

  assert.ok(tenant.databaseId);
  const canaries = [
    passwordCanary,
    deviceTokenCanary,
    ESCROW_CANARY,
    grant.token,
    binding.token,
    rawKeyCanary,
    'totp-proof-canary-8b21',
    'totp-proof-canary-release-9c4d',
    oidcBindingCanary,
    stateCanary,
    nonceCanary,
    codeCanary,
    tenant.databaseId,
  ];
  assertNoCanaries(h.logs.entries, canaries);

  const snapshotText = JSON.stringify(h.snapshot());
  assert.equal(snapshotText.includes(passwordCanary), false);
  assert.equal(snapshotText.includes(deviceTokenCanary), false);
  assert.equal(snapshotText.includes(grant.token), false);
  assert.equal(snapshotText.includes(binding.token), false);
  assert.equal(snapshotText.includes(rawKeyCanary), false);
  assert.equal(snapshotText.includes('totp-proof-canary-8b21'), false);
  assert.equal(snapshotText.includes('totp-proof-canary-release-9c4d'), false);
  assert.equal(snapshotText.includes(oidcBindingCanary), false);
  assert.equal(snapshotText.includes(stateCanary), false);
  assert.equal(snapshotText.includes(nonceCanary), false);
  assert.equal(snapshotText.includes(codeCanary), false);
  // The wrapped escrow blob is allowed to be stored (opaque wrapped material).
  assert.equal(snapshotText.includes(ESCROW_CANARY), true);

  // Every structured log entry carries required fields and canonical refusals.
  for (const entry of h.logs.entries) {
    assert.equal(entry.subsystem, 'identity-tenancy');
    assert.ok(entry.event && entry.operation);
    assert.ok(entry.requestId && entry.correlationId);
    assert.ok(entry.detail !== undefined);
    assert.ok(
      Buffer.byteLength(JSON.stringify(entry.detail), 'utf8') <=
        getLimitNumber('log_detail_bytes_max'),
    );
    if (entry.refusal !== undefined) {
      assert.ok(getRefusal(entry.refusal), `unknown refusal ${entry.refusal}`);
      assert.equal(entry.level, entry.refusal === 'internal_error' ? 'error' : 'warn');
      assert.ok(entry.subject !== undefined || entry.field !== undefined);
    } else {
      assert.equal(entry.level, 'info');
    }
  }
});
