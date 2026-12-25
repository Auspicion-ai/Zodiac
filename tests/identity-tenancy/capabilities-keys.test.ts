import assert from 'node:assert/strict';
import test from 'node:test';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import { REPOSITORY_CAPABILITY_TTL_MS } from '../../src/identity-tenancy/constants.ts';
import type { ResolvedAuthority } from '../../src/identity-tenancy/ports/identity-port.ts';
import {
  assertNoCanaries,
  createHarness,
  createLocalSession,
  ctx,
  ESCROW_CANARY,
  expectRefusal,
  expectSuccess,
  loginSession,
  provisionWiki,
  resolveOwner,
  seedWikiWithoutKey,
  type Harness,
} from './helpers.ts';

async function reauthResolve(
  h: Harness,
  login: string,
  password: string,
  wikiId: string,
): Promise<ResolvedAuthority> {
  const session = await loginSession(h, login, password);
  return resolveOwner(h, session.sessionRef, wikiId);
}

test('IDT-UT-56..63/AV-05: within-wiki capability grants issue, verify, expire, revoke and fault', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Capability Wiki',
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
  const bobAuth = await resolveOwner(h, bob.session.sessionRef, wiki.wikiId);

  const readGrant = await expectSuccess(() =>
    h.identityPort.issueCapabilityGrant({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      scope: 'read',
    }),
  );
  assert.equal(readGrant.grant.state, 'active');
  assert.equal(readGrant.grant.scope, 'read');
  assert.equal(readGrant.grant.issuedByAccountId, alice.account.accountId);
  assert.ok(
    Buffer.byteLength(readGrant.token, 'utf8') <=
      getLimitNumber('capability_token_bytes_max'),
  );
  assert.equal(JSON.stringify(h.snapshot()).includes(readGrant.token), false);
  assertNoCanaries(h.logs.entries, [readGrant.token]);

  const writeGrant = await expectSuccess(() =>
    h.identityPort.issueCapabilityGrant({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      scope: 'write',
      expiresAt: '2026-12-23T00:00:00.000Z',
    }),
  );

  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCapabilityGrant({
        ctx: ctx(),
        authority: owner,
        wikiId: wiki.wikiId,
        scope: 'admin' as never,
      }),
    { operation: 'issueCapabilityGrant', refusal: 'validation_error', field: 'scope' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCapabilityGrant({
        ctx: ctx(),
        authority: owner,
        wikiId: wiki.wikiId,
        scope: 'read',
        expiresAt: '2026-12-21T00:00:00.000Z',
      }),
    { operation: 'issueCapabilityGrant', refusal: 'validation_error', field: 'expiresAt' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCapabilityGrant({
        ctx: ctx(),
        authority: owner,
        wikiId: wiki.wikiId,
        scope: 'read',
        expiresAt: 'not-a-date',
      }),
    { operation: 'issueCapabilityGrant', refusal: 'validation_error', field: 'expiresAt' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCapabilityGrant({
        ctx: ctx(),
        authority: bobAuth,
        wikiId: wiki.wikiId,
        scope: 'read',
      }),
    { operation: 'issueCapabilityGrant', refusal: 'forbidden', subject: wiki.wikiId },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCapabilityGrant({
        ctx: ctx(),
        authority: owner,
        wikiId: 'wiki-other',
        scope: 'read',
      }),
    { operation: 'issueCapabilityGrant', refusal: 'wiki_not_found', subject: 'wiki-other' },
  );

  const readResolved = await expectSuccess(() =>
    h.identityPort.verifyCapabilityGrant({
      ctx: ctx(),
      wikiId: wiki.wikiId,
      token: readGrant.token,
    }),
  );
  assert.equal(readResolved.grantId, readGrant.grant.grantId);
  assert.equal(readResolved.role, 'viewer');
  assert.equal(readResolved.authority.capabilityGrantId, readGrant.grant.grantId);
  assert.equal(readResolved.authority.role, 'viewer');
  assert.equal(readResolved.authority.principalId, `capability:${readGrant.grant.grantId}`);
  assert.notEqual(readResolved.authority.principalId, alice.account.accountId);
  const verifyAudit = h.logs.entries.find(
    (e) => e.operation === 'verifyCapabilityGrant' && e.level === 'info',
  );
  assert.equal(verifyAudit?.detail['grantId'], readGrant.grant.grantId);
  assert.equal(verifyAudit?.detail['principalId'], `capability:${readGrant.grant.grantId}`);
  assertNoCanaries(h.logs.entries, [readGrant.token, writeGrant.token]);

  const writeResolved = await expectSuccess(() =>
    h.identityPort.verifyCapabilityGrant({
      ctx: ctx(),
      wikiId: wiki.wikiId,
      token: writeGrant.token,
    }),
  );
  assert.equal(writeResolved.role, 'editor');
  assert.equal(writeResolved.authority.role, 'editor');

  // Capability authority maps to viewer/editor and never owner-only actions.
  await expectSuccess(() =>
    h.identityPort.authorizeAction({
      ctx: ctx(),
      authority: readResolved.authority,
      action: 'wiki.read',
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: readResolved.authority,
        action: 'wiki.write',
      }),
    { operation: 'authorizeAction', refusal: 'forbidden', subject: wiki.wikiId },
  );
  await expectSuccess(() =>
    h.identityPort.authorizeAction({
      ctx: ctx(),
      authority: writeResolved.authority,
      action: 'wiki.write',
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: writeResolved.authority,
        action: 'wiki.publish',
      }),
    { operation: 'authorizeAction', refusal: 'forbidden', subject: wiki.wikiId },
  );

  // Malformed/oversized/unknown/wrong-wiki tokens.
  const badTokens: unknown[] = [
    undefined,
    123,
    '',
    't'.repeat(getLimitNumber('capability_token_bytes_max') + 1),
    'unknown-token-canary',
  ];
  for (const token of badTokens) {
    await expectRefusal(
      h,
      () =>
        h.identityPort.verifyCapabilityGrant({
          ctx: ctx(),
          wikiId: wiki.wikiId,
          ...(token !== undefined ? { token } : {}),
        } as never),
      {
        operation: 'verifyCapabilityGrant',
        refusal: 'capability_invalid',
        field: 'token',
      },
    );
  }
  await expectRefusal(
    h,
    () =>
      h.identityPort.verifyCapabilityGrant({
        ctx: ctx(),
        wikiId: 'wiki-other',
        token: readGrant.token,
      }),
    { operation: 'verifyCapabilityGrant', refusal: 'capability_invalid', subject: 'wiki-other' },
  );

  // Grant lookup fault fails closed and recovers.
  h.faults.enable('fault.identity.grant_lookup');
  await expectRefusal(
    h,
    () =>
      h.identityPort.verifyCapabilityGrant({
        ctx: ctx(),
        wikiId: wiki.wikiId,
        token: readGrant.token,
      }),
    {
      operation: 'verifyCapabilityGrant',
      refusal: 'internal_error',
      canaries: [readGrant.token],
    },
  );
  h.faults.disable('fault.identity.grant_lookup');

  // Non-owner revoke refused, owner revoke retains provable state.
  await expectRefusal(
    h,
    () =>
      h.identityPort.revokeCapabilityGrant({
        ctx: ctx(),
        authority: bobAuth,
        wikiId: wiki.wikiId,
        grantId: readGrant.grant.grantId,
      }),
    { operation: 'revokeCapabilityGrant', refusal: 'forbidden', subject: wiki.wikiId },
  );
  const revoked = await expectSuccess(() =>
    h.identityPort.revokeCapabilityGrant({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      grantId: readGrant.grant.grantId,
    }),
  );
  assert.equal(revoked.state, 'revoked');
  assert.ok(revoked.revokedAt);
  assert.equal(revoked.revokedByAccountId, alice.account.accountId);
  const revokedAgain = await expectSuccess(() =>
    h.identityPort.revokeCapabilityGrant({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      grantId: readGrant.grant.grantId,
    }),
  );
  assert.equal(revokedAgain.revokedAt, revoked.revokedAt);
  await expectRefusal(
    h,
    () =>
      h.identityPort.verifyCapabilityGrant({
        ctx: ctx(),
        wikiId: wiki.wikiId,
        token: readGrant.token,
      }),
    { operation: 'verifyCapabilityGrant', refusal: 'capability_revoked' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: readResolved.authority,
        action: 'wiki.read',
      }),
    { operation: 'authorizeAction', refusal: 'capability_revoked' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.revokeCapabilityGrant({
        ctx: ctx(),
        authority: owner,
        wikiId: wiki.wikiId,
        grantId: 'grant-unknown',
      }),
    { operation: 'revokeCapabilityGrant', refusal: 'validation_error', field: 'grantId' },
  );

  // Expiry is evaluated at verification without mutating the row.
  const expiring = await expectSuccess(() =>
    h.identityPort.issueCapabilityGrant({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      scope: 'read',
      expiresAt: '2026-12-22T01:00:00.000Z',
    }),
  );
  h.clock.advanceMs(2 * 60 * 60 * 1000);
  await expectRefusal(
    h,
    () =>
      h.identityPort.verifyCapabilityGrant({
        ctx: ctx(),
        wikiId: wiki.wikiId,
        token: expiring.token,
      }),
    { operation: 'verifyCapabilityGrant', refusal: 'capability_revoked' },
  );
});

test('IDT-UT-64/65/66/AV-05/AV-02: cross-tenant capability bindings exact target and revocation', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const w1 = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Source Public',
    encryptionLevel: 'public',
  });
  const w2 = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Target Public',
    encryptionLevel: 'public',
  });
  const owner1 = await resolveOwner(h, alice.session.sessionRef, w1.wikiId);

  const target = {
    targetTenantId: w2.tenantId,
    targetWikiId: w2.wikiId,
    targetReference: 'page:exact-1',
    scope: 'interlink.reference' as const,
  };
  const issued = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: owner1,
      sourceWikiId: w1.wikiId,
      ...target,
    }),
  );
  assert.equal(issued.binding.state, 'active');
  assert.equal(issued.binding.sourceTenantId, w1.tenantId);
  assert.equal(issued.binding.sourceWikiId, w1.wikiId);
  assert.equal(issued.binding.targetTenantId, w2.tenantId);
  assert.equal(issued.binding.targetWikiId, w2.wikiId);
  assert.equal(issued.binding.targetReference, 'page:exact-1');
  assert.equal(issued.binding.scope, 'interlink.reference');
  assert.ok(
    Buffer.byteLength(issued.token, 'utf8') <= getLimitNumber('capability_token_bytes_max'),
  );
  assert.equal(JSON.stringify(h.snapshot()).includes(issued.token), false);
  assertNoCanaries(h.logs.entries, [issued.token]);

  const verified = await expectSuccess(() =>
    h.identityPort.verifyCrossTenantCapabilityBinding({
      ctx: ctx(),
      token: issued.token,
      ...target,
    }),
  );
  assert.equal(verified.binding.bindingId, issued.binding.bindingId);
  assert.ok(verified.verifiedAt);

  for (const mismatch of [
    { ...target, targetTenantId: 'ten-other' },
    { ...target, targetWikiId: 'wiki-other' },
    { ...target, targetReference: 'page:exact-2' },
    { ...target, scope: 'interlink.live_pull' as const },
  ]) {
    await expectRefusal(
      h,
      () =>
        h.identityPort.verifyCrossTenantCapabilityBinding({
          ctx: ctx(),
          token: issued.token,
          ...mismatch,
        }),
      { operation: 'verifyCrossTenantCapabilityBinding', refusal: 'capability_invalid' },
    );
  }

  const badTokens: unknown[] = [
    undefined,
    123,
    '',
    't'.repeat(getLimitNumber('capability_token_bytes_max') + 1),
    'unknown-binding-token',
  ];
  for (const token of badTokens) {
    await expectRefusal(
      h,
      () =>
        h.identityPort.verifyCrossTenantCapabilityBinding({
          ctx: ctx(),
          ...(token !== undefined ? { token } : {}),
          ...target,
        } as never),
      {
        operation: 'verifyCrossTenantCapabilityBinding',
        refusal: 'capability_invalid',
        field: 'token',
      },
    );
  }

  h.faults.enable('fault.identity.grant_lookup');
  await expectRefusal(
    h,
    () =>
      h.identityPort.verifyCrossTenantCapabilityBinding({
        ctx: ctx(),
        token: issued.token,
        ...target,
      }),
    { operation: 'verifyCrossTenantCapabilityBinding', refusal: 'internal_error' },
  );
  h.faults.disable('fault.identity.grant_lookup');

  // Shape negatives.
  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCrossTenantCapabilityBinding({
        ctx: ctx(),
        authority: owner1,
        sourceWikiId: w1.wikiId,
        ...target,
        targetReference: 'page:*',
      }),
    {
      operation: 'issueCrossTenantCapabilityBinding',
      refusal: 'validation_error',
      field: 'targetReference',
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCrossTenantCapabilityBinding({
        ctx: ctx(),
        authority: owner1,
        sourceWikiId: w1.wikiId,
        ...target,
        targetReference: '',
      }),
    {
      operation: 'issueCrossTenantCapabilityBinding',
      refusal: 'validation_error',
      field: 'targetReference',
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCrossTenantCapabilityBinding({
        ctx: ctx(),
        authority: owner1,
        sourceWikiId: w1.wikiId,
        ...target,
        scope: 'interlink.unknown' as never,
      }),
    { operation: 'issueCrossTenantCapabilityBinding', refusal: 'validation_error', field: 'scope' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCrossTenantCapabilityBinding({
        ctx: ctx(),
        authority: owner1,
        sourceWikiId: w1.wikiId,
        ...target,
        expiresAt: '2026-12-21T00:00:00.000Z',
      }),
    {
      operation: 'issueCrossTenantCapabilityBinding',
      refusal: 'validation_error',
      field: 'expiresAt',
    },
  );

  // Non-owner and client-encrypted source refusals.
  await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner1,
      wikiId: w1.wikiId,
      accountId: bob.account.accountId,
      role: 'editor',
    }),
  );
  const editorBob = await resolveOwner(h, bob.session.sessionRef, w1.wikiId);
  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCrossTenantCapabilityBinding({
        ctx: ctx(),
        authority: editorBob,
        sourceWikiId: w1.wikiId,
        ...target,
      }),
    {
      operation: 'issueCrossTenantCapabilityBinding',
      refusal: 'forbidden',
      subject: w1.wikiId,
    },
  );
  const encrypted = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Encrypted Source',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const encryptedOwner = await resolveOwner(h, alice.session.sessionRef, encrypted.wikiId);
  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCrossTenantCapabilityBinding({
        ctx: ctx(),
        authority: encryptedOwner,
        sourceWikiId: encrypted.wikiId,
        ...target,
      }),
    {
      operation: 'issueCrossTenantCapabilityBinding',
      refusal: 'encryption_lift_required',
      subject: encrypted.wikiId,
    },
  );

  // Expiry and revocation.
  const expiring = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: owner1,
      sourceWikiId: w1.wikiId,
      ...target,
      expiresAt: '2026-12-22T01:00:00.000Z',
    }),
  );
  const revoked = await expectSuccess(() =>
    h.identityPort.revokeCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: owner1,
      sourceWikiId: w1.wikiId,
      bindingId: issued.binding.bindingId,
    }),
  );
  assert.equal(revoked.state, 'revoked');
  assert.ok(revoked.revokedAt);
  assert.equal(revoked.revokedByAccountId, alice.account.accountId);
  const revokedAgain = await expectSuccess(() =>
    h.identityPort.revokeCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: owner1,
      sourceWikiId: w1.wikiId,
      bindingId: issued.binding.bindingId,
    }),
  );
  assert.equal(revokedAgain.revokedAt, revoked.revokedAt);
  await expectRefusal(
    h,
    () =>
      h.identityPort.verifyCrossTenantCapabilityBinding({
        ctx: ctx(),
        token: issued.token,
        ...target,
      }),
    { operation: 'verifyCrossTenantCapabilityBinding', refusal: 'capability_revoked' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.revokeCrossTenantCapabilityBinding({
        ctx: ctx(),
        authority: owner1,
        sourceWikiId: w1.wikiId,
        bindingId: 'binding-unknown',
      }),
    {
      operation: 'revokeCrossTenantCapabilityBinding',
      refusal: 'validation_error',
      field: 'bindingId',
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.revokeCrossTenantCapabilityBinding({
        ctx: ctx(),
        authority: owner1,
        sourceWikiId: w2.wikiId,
        bindingId: expiring.binding.bindingId,
      }),
    { operation: 'revokeCrossTenantCapabilityBinding', refusal: 'wiki_not_found', subject: w2.wikiId },
  );
  h.clock.advanceMs(2 * 60 * 60 * 1000);
  await expectRefusal(
    h,
    () =>
      h.identityPort.verifyCrossTenantCapabilityBinding({
        ctx: ctx(),
        token: expiring.token,
        ...target,
      }),
    { operation: 'verifyCrossTenantCapabilityBinding', refusal: 'capability_revoked' },
  );
});

test('IDT-UT-73..78/AV-01: initializeWikiKey, levels, escrow material and idempotency', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const seeded = await seedWikiWithoutKey(h, alice.account.accountId, alice.session.sessionRef);

  const key = await expectSuccess(() =>
    h.keyCustodyPort.initializeWikiKey({
      ctx: ctx(),
      authority: seeded.authority,
      tenantId: seeded.tenantId,
      wikiId: seeded.wikiId,
      encryptionLevel: 'client_escrow_wrapped',
      escrowWrappedKey: ESCROW_CANARY,
    }),
  );
  assert.equal(key.level, 'client_escrow_wrapped');
  assert.equal(key.state, 'active');
  assert.equal(key.escrowPresent, true);
  assert.equal(key.repositoryKeySource, 'client_owned');
  assert.equal(key.repositoryKeyGeneration, 1);
  assert.ok(key.repositoryKeyId);
  assert.equal(h.controlPlane.getEscrowBlob(key.keyId), ESCROW_CANARY);
  assertNoCanaries(h.logs.entries, [ESCROW_CANARY, alice.password]);
  const metadata = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: seeded.authority }),
  );
  assert.equal('escrowBlob' in metadata, false);

  // Same-level repeat is idempotent; different level refused.
  const repeat = await expectSuccess(() =>
    h.keyCustodyPort.initializeWikiKey({
      ctx: ctx(),
      authority: seeded.authority,
      tenantId: seeded.tenantId,
      wikiId: seeded.wikiId,
      encryptionLevel: 'client_escrow_wrapped',
      escrowWrappedKey: ESCROW_CANARY,
    }),
  );
  assert.equal(repeat.keyId, key.keyId);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: seeded.authority,
        tenantId: seeded.tenantId,
        wikiId: seeded.wikiId,
        encryptionLevel: 'public',
      }),
    { operation: 'initializeWikiKey', refusal: 'validation_error', field: 'encryptionLevel' },
  );

  // Other levels on seeded wikis without keys.
  const noEscrowSeed = await seedWikiWithoutKey(h, alice.account.accountId, alice.session.sessionRef);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: noEscrowSeed.authority,
        tenantId: noEscrowSeed.tenantId,
        wikiId: noEscrowSeed.wikiId,
        encryptionLevel: 'client_no_escrow',
      }),
    {
      operation: 'initializeWikiKey',
      refusal: 'validation_error',
      field: 'acknowledgeNoEscrowHazard',
    },
  );
  const noEscrowKey = await expectSuccess(() =>
    h.keyCustodyPort.initializeWikiKey({
      ctx: ctx(),
      authority: noEscrowSeed.authority,
      tenantId: noEscrowSeed.tenantId,
      wikiId: noEscrowSeed.wikiId,
      encryptionLevel: 'client_no_escrow',
      acknowledgeNoEscrowHazard: true,
    }),
  );
  assert.equal(noEscrowKey.escrowPresent, false);
  assert.equal(noEscrowKey.repositoryKeySource, 'client_owned');
  assert.equal(h.controlPlane.getEscrowBlob(noEscrowKey.keyId), undefined);

  const publicSeed = await seedWikiWithoutKey(h, alice.account.accountId, alice.session.sessionRef);
  const publicKey = await expectSuccess(() =>
    h.keyCustodyPort.initializeWikiKey({
      ctx: ctx(),
      authority: publicSeed.authority,
      tenantId: publicSeed.tenantId,
      wikiId: publicSeed.wikiId,
      encryptionLevel: 'public',
    }),
  );
  assert.equal(publicKey.escrowPresent, false);
  assert.equal(publicKey.repositoryKeySource, 'public_managed');

  // Escrow material rules and bound checks.
  const missingBlobSeed = await seedWikiWithoutKey(h, alice.account.accountId, alice.session.sessionRef);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: missingBlobSeed.authority,
        tenantId: missingBlobSeed.tenantId,
        wikiId: missingBlobSeed.wikiId,
        encryptionLevel: 'client_escrow_wrapped',
      }),
    { operation: 'initializeWikiKey', refusal: 'validation_error', field: 'escrowWrappedKey' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: missingBlobSeed.authority,
        tenantId: missingBlobSeed.tenantId,
        wikiId: missingBlobSeed.wikiId,
        encryptionLevel: 'client_escrow_wrapped',
        escrowWrappedKey: '',
      }),
    { operation: 'initializeWikiKey', refusal: 'validation_error', field: 'escrowWrappedKey' },
  );
  const otherBlobSeed = await seedWikiWithoutKey(h, alice.account.accountId, alice.session.sessionRef);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: otherBlobSeed.authority,
        tenantId: otherBlobSeed.tenantId,
        wikiId: otherBlobSeed.wikiId,
        encryptionLevel: 'client_no_escrow',
        acknowledgeNoEscrowHazard: true,
        escrowWrappedKey: ESCROW_CANARY,
      }),
    { operation: 'initializeWikiKey', refusal: 'validation_error', field: 'escrowWrappedKey' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: otherBlobSeed.authority,
        tenantId: otherBlobSeed.tenantId,
        wikiId: otherBlobSeed.wikiId,
        encryptionLevel: 'public',
        escrowWrappedKey: ESCROW_CANARY,
      }),
    { operation: 'initializeWikiKey', refusal: 'validation_error', field: 'escrowWrappedKey' },
  );

  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: otherBlobSeed.authority,
        tenantId: otherBlobSeed.tenantId,
        wikiId: otherBlobSeed.wikiId,
        encryptionLevel: 'military' as never,
      }),
    { operation: 'initializeWikiKey', refusal: 'validation_error', field: 'encryptionLevel' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: otherBlobSeed.authority,
        tenantId: otherBlobSeed.tenantId,
        wikiId: otherBlobSeed.wikiId,
        encryptionLevel: 'public',
        extraKey: 'x',
      } as never),
    { operation: 'initializeWikiKey', refusal: 'validation_error', field: 'extraKey' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: otherBlobSeed.authority,
        tenantId: otherBlobSeed.tenantId,
        wikiId: otherBlobSeed.wikiId,
        encryptionLevel: 'client_escrow_wrapped',
        escrowWrappedKey: 'x'.repeat(getLimitNumber('json_request_body_bytes_max') + 100),
      }),
    {
      operation: 'initializeWikiKey',
      refusal: 'payload_too_large',
      field: 'body',
      subject: 'request_body',
    },
  );

  // Authority/authorization negatives.
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        tenantId: otherBlobSeed.tenantId,
        wikiId: otherBlobSeed.wikiId,
        encryptionLevel: 'public',
      } as never),
    { operation: 'initializeWikiKey', refusal: 'validation_error', field: 'authority' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: { ...otherBlobSeed.authority, authorityRef: 'auth-unknown' },
        tenantId: otherBlobSeed.tenantId,
        wikiId: otherBlobSeed.wikiId,
        encryptionLevel: 'public',
      }),
    { operation: 'initializeWikiKey', refusal: 'unauthenticated', subject: 'authority' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: otherBlobSeed.authority,
        tenantId: seeded.tenantId,
        wikiId: seeded.wikiId,
        encryptionLevel: 'public',
      }),
    { operation: 'initializeWikiKey', refusal: 'wiki_not_found', subject: seeded.wikiId },
  );

  // Viewer/editor and expired authority refused.
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Key Authority Wiki',
    encryptionLevel: 'public',
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
      role: 'editor',
    }),
  );
  const editorBob = await resolveOwner(h, bob.session.sessionRef, wiki.wikiId);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: editorBob,
        tenantId: wiki.tenantId,
        wikiId: wiki.wikiId,
        encryptionLevel: 'public',
      }),
    { operation: 'initializeWikiKey', refusal: 'forbidden', subject: wiki.wikiId },
  );
  h.clock.advanceDays(32);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.initializeWikiKey({
        ctx: ctx(),
        authority: owner,
        tenantId: wiki.tenantId,
        wikiId: wiki.wikiId,
        encryptionLevel: 'public',
      }),
    { operation: 'initializeWikiKey', refusal: 'unauthenticated', subject: 'authority' },
  );
});

test('IDT-UT-79/80/81/AV-01: escrow release second factor, no-escrow/public, and key_unwrap fault', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Escrow Wiki',
    escrowWrappedKey: ESCROW_CANARY,
  });
  let owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  const factor = await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'totp-proof-canary',
    }),
  );

  await expectRefusal(
    h,
    () => h.keyCustodyPort.releaseEscrowKey({ ctx: ctx(), authority: owner }),
    { operation: 'releaseEscrowKey', refusal: 'escrow_factor_required', field: 'secondFactor' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'totp', proof: 'wrong-proof-canary' },
      }),
    { operation: 'releaseEscrowKey', refusal: 'escrow_factor_required' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'webauthn', proof: 'totp-proof-canary' },
      }),
    { operation: 'releaseEscrowKey', refusal: 'escrow_factor_required' },
  );

  const beforeRelease = JSON.parse(JSON.stringify(h.snapshot())) as {
    controlPlane: { keyRecords: unknown; escrowBlobs: unknown };
  };
  const release = await expectSuccess(() =>
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'totp', proof: 'totp-proof-canary' },
    }),
  );
  assert.equal(release.wrappedKey, ESCROW_CANARY);
  assert.equal(release.level, 'client_escrow_wrapped');
  assert.equal(release.wikiId, wiki.wikiId);
  const afterRelease = JSON.parse(JSON.stringify(h.snapshot())) as {
    controlPlane: { keyRecords: unknown; escrowBlobs: unknown };
  };
  assert.deepEqual(afterRelease.controlPlane.keyRecords, beforeRelease.controlPlane.keyRecords);
  assert.deepEqual(afterRelease.controlPlane.escrowBlobs, beforeRelease.controlPlane.escrowBlobs);
  assertNoCanaries(h.logs.entries, [ESCROW_CANARY, 'totp-proof-canary', alice.password]);

  // Non-owner with a valid factor refuses forbidden.
  await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
      role: 'editor',
    }),
  );
  const bobAuth = await resolveOwner(h, bob.session.sessionRef, wiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: bob.session.sessionRef,
      method: 'totp',
      proof: 'bob-proof-canary',
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: bobAuth,
        secondFactor: { method: 'totp', proof: 'bob-proof-canary' },
      }),
    { operation: 'releaseEscrowKey', refusal: 'forbidden', subject: wiki.wikiId },
  );

  // Revoked factor no longer satisfies the gate.
  await expectSuccess(() =>
    h.identityPort.revokeSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      secondFactorId: factor.secondFactorId,
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'totp', proof: 'totp-proof-canary' },
      }),
    { operation: 'releaseEscrowKey', refusal: 'escrow_factor_required' },
  );
  const factor2 = await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'recovery_code',
      proof: 'recovery-proof-canary',
    }),
  );
  assert.equal(factor2.state, 'active');

  // key_unwrap fault fails closed.
  h.faults.enable('fault.identity.key_unwrap');
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'recovery_code', proof: 'recovery-proof-canary' },
      }),
    {
      operation: 'releaseEscrowKey',
      refusal: 'key_unavailable',
      canaries: [ESCROW_CANARY, 'recovery-proof-canary'],
    },
  );
  h.faults.disable('fault.identity.key_unwrap');
  const afterFault = await expectSuccess(() =>
    h.keyCustodyPort.releaseEscrowKey({
      ctx: ctx(),
      authority: owner,
      secondFactor: { method: 'recovery_code', proof: 'recovery-proof-canary' },
    }),
  );
  assert.equal(afterFault.wrappedKey, ESCROW_CANARY);

  // No-escrow and public refuse with key_unavailable (EX-01 for no-escrow).
  const noEscrow = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'No Escrow Key',
    encryptionLevel: 'client_no_escrow',
    acknowledgeNoEscrowHazard: true,
  });
  const noEscrowOwner = await resolveOwner(h, alice.session.sessionRef, noEscrow.wikiId);
  await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'noescrow-factor-proof',
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: noEscrowOwner,
        secondFactor: { method: 'totp', proof: 'noescrow-factor-proof' },
      }),
    { operation: 'releaseEscrowKey', refusal: 'key_unavailable' },
  );
  const publicWiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Public Key',
    encryptionLevel: 'public',
  });
  owner = await resolveOwner(h, alice.session.sessionRef, publicWiki.wikiId);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.releaseEscrowKey({
        ctx: ctx(),
        authority: owner,
        secondFactor: { method: 'totp', proof: 'noescrow-factor-proof' },
      }),
    { operation: 'releaseEscrowKey', refusal: 'key_unavailable' },
  );
  void wiki;
});

test('IDT-UT-82/83/84/85/AV-01/AV-02: repository key capabilities, secondFactor gate, internal redeem and no raw key logging', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const escrowWiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Repo Escrow',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, escrowWiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'repo-factor-proof-canary',
    }),
  );
  const keyRecord = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: owner }),
  );

  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: owner,
        operation: 'repository.encrypt',
      }),
    { operation: 'issueRepositoryKeyCapability', refusal: 'escrow_factor_required' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: owner,
        operation: 'repository.encrypt',
        secondFactor: { method: 'totp', proof: 'wrong-proof' },
      }),
    { operation: 'issueRepositoryKeyCapability', refusal: 'escrow_factor_required' },
  );
  const issued = await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.encrypt',
      secondFactor: { method: 'totp', proof: 'repo-factor-proof-canary' },
    }),
  );
  assert.equal(issued.level, 'client_escrow_wrapped');
  assert.equal(issued.repositoryKeySource, 'client_owned');
  assert.equal(issued.keyId, keyRecord.keyId);
  assert.equal(issued.repositoryKeyId, keyRecord.repositoryKeyId);
  assert.ok(Date.parse(issued.expiresAt) > h.clock.now().getTime());
  assert.equal(JSON.stringify(issued).includes('keyMaterial'), false);
  assertNoCanaries(h.logs.entries, ['repo-factor-proof-canary', ESCROW_CANARY]);

  // Shape and authority negatives.
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: owner,
        operation: 'repository.format' as never,
      }),
    { operation: 'issueRepositoryKeyCapability', refusal: 'validation_error', field: 'operation' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: owner,
        operation: 'repository.encrypt',
        expiresAt: '2026-12-21T00:00:00.000Z',
        secondFactor: { method: 'totp', proof: 'repo-factor-proof-canary' },
      }),
    { operation: 'issueRepositoryKeyCapability', refusal: 'validation_error', field: 'expiresAt' },
  );
  await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: escrowWiki.wikiId,
      accountId: bob.account.accountId,
      role: 'editor',
    }),
  );
  const bobAuth = await resolveOwner(h, bob.session.sessionRef, escrowWiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: bob.session.sessionRef,
      method: 'totp',
      proof: 'bob-repo-factor',
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: bobAuth,
        operation: 'repository.encrypt',
        secondFactor: { method: 'totp', proof: 'bob-repo-factor' },
      }),
    { operation: 'issueRepositoryKeyCapability', refusal: 'forbidden', subject: escrowWiki.wikiId },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: { ...owner, wikiId: 'wiki-other' as string },
        operation: 'repository.encrypt',
        secondFactor: { method: 'totp', proof: 'repo-factor-proof-canary' },
      }),
    { operation: 'issueRepositoryKeyCapability', refusal: 'wiki_not_found', subject: 'wiki-other' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: owner,
        operation: 'repository.encrypt',
        secondFactor: { method: 'totp', proof: 'repo-factor-proof-canary' },
        extraKey: 'x',
      } as never),
    { operation: 'issueRepositoryKeyCapability', refusal: 'validation_error', field: 'extraKey' },
  );

  // client_no_escrow and public sources are explicit.
  const noEscrow = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Repo No Escrow',
    encryptionLevel: 'client_no_escrow',
    acknowledgeNoEscrowHazard: true,
  });
  const noEscrowOwner = await resolveOwner(h, alice.session.sessionRef, noEscrow.wikiId);
  const noEscrowCap = await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: noEscrowOwner,
      operation: 'repository.verify',
    }),
  );
  assert.equal(noEscrowCap.repositoryKeySource, 'client_owned');
  const publicWiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Repo Public',
    encryptionLevel: 'public',
  });
  const publicOwner = await resolveOwner(h, alice.session.sessionRef, publicWiki.wikiId);
  const publicCap = await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: publicOwner,
      operation: 'repository.verify',
    }),
  );
  assert.equal(publicCap.repositoryKeySource, 'public_managed');

  // Redeem is internal-only, exact wiki/operation, and returns no logged material.
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.redeemRepositoryKeyCapability({
        ctx: ctx('http'),
        capabilityId: issued.capabilityId,
        wikiId: escrowWiki.wikiId,
        operation: 'repository.encrypt',
      }),
    { operation: 'redeemRepositoryKeyCapability', refusal: 'forbidden', subject: 'surface' },
  );
  const material = await expectSuccess(() =>
    h.keyCustodyPort.redeemRepositoryKeyCapability({
      ctx: ctx('internal'),
      capabilityId: issued.capabilityId,
      wikiId: escrowWiki.wikiId,
      operation: 'repository.encrypt',
    }),
  );
  assert.ok(material.keyMaterial.length > 0);
  assert.equal(material.wikiId, escrowWiki.wikiId);
  assert.equal(material.keyId, keyRecord.keyId);
  assert.equal(material.repositoryKeyId, keyRecord.repositoryKeyId);
  assert.equal(material.operation, 'repository.encrypt');
  assert.equal(JSON.stringify(h.snapshot()).includes(material.keyMaterial), false);
  assertNoCanaries(h.logs.entries, [material.keyMaterial, 'repo-factor-proof-canary']);
  const capState = h.controlPlane.getRepoCapability(issued.capabilityId);
  assert.ok(capState?.redeemedAt);
  const materialAgain = await expectSuccess(() =>
    h.keyCustodyPort.redeemRepositoryKeyCapability({
      ctx: ctx('internal'),
      capabilityId: issued.capabilityId,
      wikiId: escrowWiki.wikiId,
      operation: 'repository.encrypt',
    }),
  );
  assert.equal(materialAgain.keyMaterial, material.keyMaterial);
  assert.equal(h.controlPlane.getRepoCapability(issued.capabilityId)?.redeemedAt, capState.redeemedAt);

  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.redeemRepositoryKeyCapability({
        ctx: ctx('internal'),
        capabilityId: 'cap-unknown',
        wikiId: escrowWiki.wikiId,
        operation: 'repository.encrypt',
      }),
    { operation: 'redeemRepositoryKeyCapability', refusal: 'capability_invalid', field: 'capabilityId' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.redeemRepositoryKeyCapability({
        ctx: ctx('internal'),
        capabilityId: issued.capabilityId,
        wikiId: 'wiki-other',
        operation: 'repository.encrypt',
      }),
    { operation: 'redeemRepositoryKeyCapability', refusal: 'capability_invalid' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.redeemRepositoryKeyCapability({
        ctx: ctx('internal'),
        capabilityId: issued.capabilityId,
        wikiId: escrowWiki.wikiId,
        operation: 'repository.decrypt',
      }),
    { operation: 'redeemRepositoryKeyCapability', refusal: 'capability_invalid' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.redeemRepositoryKeyCapability({
        ctx: ctx('internal'),
        capabilityId: issued.capabilityId,
        wikiId: escrowWiki.wikiId,
        operation: 'repository.format' as never,
      }),
    { operation: 'redeemRepositoryKeyCapability', refusal: 'validation_error', field: 'operation' },
  );

  // key_unwrap fault fails closed with no redemption marker.
  const faultCap = await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.verify',
      secondFactor: { method: 'totp', proof: 'repo-factor-proof-canary-2' },
    }),
  );
  h.faults.enable('fault.identity.key_unwrap');
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.redeemRepositoryKeyCapability({
        ctx: ctx('internal'),
        capabilityId: faultCap.capabilityId,
        wikiId: escrowWiki.wikiId,
        operation: 'repository.verify',
      }),
    { operation: 'redeemRepositoryKeyCapability', refusal: 'key_unavailable' },
  );
  assert.equal(h.controlPlane.getRepoCapability(faultCap.capabilityId)?.redeemedAt, undefined);
  h.faults.disable('fault.identity.key_unwrap');

  // Expiry is enforced at redeem without mutation.
  const expiringCap = await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.verify',
      expiresAt: '2026-12-22T01:00:00.000Z',
      secondFactor: { method: 'totp', proof: 'repo-factor-proof-canary-3' },
    }),
  );
  assert.ok(REPOSITORY_CAPABILITY_TTL_MS > 0);
  h.clock.advanceMs(2 * 60 * 60 * 1000);
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.redeemRepositoryKeyCapability({
        ctx: ctx('internal'),
        capabilityId: expiringCap.capabilityId,
        wikiId: escrowWiki.wikiId,
        operation: 'repository.verify',
      }),
    { operation: 'redeemRepositoryKeyCapability', refusal: 'capability_revoked' },
  );
});

test('IDT-UT-72/AV-07: destroyWikiKey lifecycle, retention window, invalidation and idempotency', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Destroy Key Wiki',
    escrowWrappedKey: ESCROW_CANARY,
  });
  let owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'destroy-factor-proof',
    }),
  );
  const repoCap = await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.verify',
      secondFactor: { method: 'totp', proof: 'destroy-factor-proof' },
    }),
  );
  const keyBefore = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: owner }),
  );

  await expectRefusal(
    h,
    () => h.keyCustodyPort.destroyWikiKey({ ctx: ctx(), authority: owner, wikiId: wiki.wikiId }),
    { operation: 'destroyWikiKey', refusal: 'forbidden', subject: wiki.wikiId },
  );
  await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  h.clock.advanceDays(1);
  owner = await reauthResolve(h, 'alice', alice.password, wiki.wikiId);
  await expectRefusal(
    h,
    () => h.keyCustodyPort.destroyWikiKey({ ctx: ctx(), authority: owner, wikiId: wiki.wikiId }),
    {
      operation: 'destroyWikiKey',
      refusal: 'forbidden',
      subject: 'deletion.retention_window',
    },
  );
  const pending = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: owner }),
  );
  assert.equal(pending.state, 'pending_destroy');
  assert.equal(h.controlPlane.getEscrowBlob(keyBefore.keyId), ESCROW_CANARY);

  h.clock.advanceDays(29);
  h.clock.advanceMs(1000);
  owner = await reauthResolve(h, 'alice', alice.password, wiki.wikiId);
  const destroyed = await expectSuccess(() =>
    h.keyCustodyPort.destroyWikiKey({ ctx: ctx(), authority: owner, wikiId: wiki.wikiId }),
  );
  assert.equal(destroyed.state, 'destroyed');
  assert.ok(destroyed.destroyedAt);
  assert.equal(destroyed.destroyRequestedAt, pending.destroyRequestedAt);
  assert.equal(destroyed.escrowPresent, false);
  assert.equal(h.controlPlane.getEscrowBlob(keyBefore.keyId), undefined);
  await expectRefusal(
    h,
    () => h.keyCustodyPort.releaseEscrowKey({ ctx: ctx(), authority: owner }),
    { operation: 'releaseEscrowKey', refusal: 'key_unavailable' },
  );
  await expectRefusal(
    h,
    () => h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: owner }),
    { operation: 'getKeyRecord', refusal: 'key_unavailable' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.redeemRepositoryKeyCapability({
        ctx: ctx('internal'),
        capabilityId: repoCap.capabilityId,
        wikiId: wiki.wikiId,
        operation: 'repository.verify',
      }),
    { operation: 'redeemRepositoryKeyCapability', refusal: 'capability_revoked' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.issueRepositoryKeyCapability({
        ctx: ctx(),
        authority: owner,
        operation: 'repository.verify',
        secondFactor: { method: 'totp', proof: 'destroy-factor-proof' },
      }),
    { operation: 'issueRepositoryKeyCapability', refusal: 'key_unavailable' },
  );
  const again = await expectSuccess(() =>
    h.keyCustodyPort.destroyWikiKey({ ctx: ctx(), authority: owner, wikiId: wiki.wikiId }),
  );
  assert.equal(again.destroyedAt, destroyed.destroyedAt);
  assertNoCanaries(h.logs.entries, [ESCROW_CANARY, 'destroy-factor-proof']);
});
