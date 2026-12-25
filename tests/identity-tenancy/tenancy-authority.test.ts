import assert from 'node:assert/strict';
import test from 'node:test';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import { RESTORE_AUTHORITY_TTL_MS } from '../../src/identity-tenancy/constants.ts';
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
  provisionDefault,
  provisionWiki,
  resolveOwner,
  type Harness,
} from './helpers.ts';

test('IDT-UT-35/36/37/38/43/44: provisioning levels, escrow material, no-escrow hazard and metadata', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');

  const defaultRecord = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Default Wiki',
  });
  assert.equal(defaultRecord.encryptionLevel, 'client_escrow_wrapped');
  assert.equal(defaultRecord.ownerAccountId, alice.account.accountId);
  assert.equal(defaultRecord.state, 'active');
  assert.equal(defaultRecord.region, undefined);
  const authority = await resolveOwner(h, alice.session.sessionRef, defaultRecord.wikiId);
  const tenant = await expectSuccess(() =>
    h.identityPort.getTenantRecord({
      ctx: ctx(),
      authority,
      tenantId: defaultRecord.tenantId,
    }),
  );
  assert.equal(tenant.state, 'active');
  assert.ok(tenant.databaseId);
  assert.match(tenant.databaseId, /^db-[0-9a-f]{16}$/);
  assert.equal(/[\/\\]|:\/\//.test(tenant.databaseId), false);
  const keyRecord = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority }),
  );
  assert.equal(keyRecord.level, 'client_escrow_wrapped');
  assert.equal(keyRecord.escrowPresent, true);
  assert.equal(keyRecord.repositoryKeySource, 'client_owned');
  assert.equal(keyRecord.repositoryKeyGeneration, 1);
  assert.equal(h.controlPlane.getEscrowBlob(keyRecord.keyId), ESCROW_CANARY);
  const operations = h.logs.entries.map((e) => e.operation);
  assert.ok(operations.includes('provisionTenantWiki'));
  assert.ok(operations.includes('initializeWikiKey'));
  assertNoCanaries(h.logs.entries, [ESCROW_CANARY, alice.password]);

  const before = JSON.stringify(h.snapshot());
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'Missing Blob',
        escrowWrappedKey: undefined as never,
      }),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'escrowWrappedKey' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'Missing Default Blob',
      }),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'escrowWrappedKey' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'Bad Ack',
        encryptionLevel: 'client_no_escrow',
      }),
    {
      operation: 'provisionTenantWiki',
      refusal: 'validation_error',
      field: 'acknowledgeNoEscrowHazard',
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'False Ack',
        encryptionLevel: 'client_no_escrow',
        acknowledgeNoEscrowHazard: false,
      }),
    {
      operation: 'provisionTenantWiki',
      refusal: 'validation_error',
      field: 'acknowledgeNoEscrowHazard',
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'Escrow For Public',
        encryptionLevel: 'public',
        escrowWrappedKey: ESCROW_CANARY,
      }),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'escrowWrappedKey' },
  );
  assert.equal(JSON.stringify(h.snapshot()), before);

  const noEscrow = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'No Escrow Wiki',
    encryptionLevel: 'client_no_escrow',
    acknowledgeNoEscrowHazard: true,
  });
  assert.equal(noEscrow.encryptionLevel, 'client_no_escrow');
  const noEscrowAuth = await resolveOwner(h, alice.session.sessionRef, noEscrow.wikiId);
  const noEscrowKey = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: noEscrowAuth }),
  );
  assert.equal(noEscrowKey.escrowPresent, false);
  assert.equal(noEscrowKey.repositoryKeySource, 'client_owned');
  assert.equal(h.controlPlane.getEscrowBlob(noEscrowKey.keyId), undefined);
  assert.equal(
    JSON.stringify(h.controlPlane.snapshot()).includes('"noEscrowHazardAcknowledged":true'),
    true,
  );

  const publicWiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Public Wiki',
    encryptionLevel: 'public',
  });
  assert.equal(publicWiki.encryptionLevel, 'public');
  const publicAuth = await resolveOwner(h, alice.session.sessionRef, publicWiki.wikiId);
  const publicKey = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: publicAuth }),
  );
  assert.equal(publicKey.escrowPresent, false);
  assert.equal(publicKey.repositoryKeySource, 'public_managed');
  await expectRefusal(
    h,
    () => h.keyCustodyPort.releaseEscrowKey({ ctx: ctx(), authority: publicAuth }),
    { operation: 'releaseEscrowKey', refusal: 'key_unavailable' },
  );

  // Malformed provisioning input.
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
      } as never),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'wikiName' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'Extra',
        encryptionLevel: 'public',
        extraKey: 'no',
      } as never),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'extraKey' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'Wrong Type',
        encryptionLevel: 3 as never,
      }),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'encryptionLevel' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'Unknown Level',
        encryptionLevel: 'military' as never,
      }),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'encryptionLevel' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'w'.repeat(257),
        encryptionLevel: 'public',
      }),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'wikiName' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: 'sess-unknown',
        wikiName: 'Bad Session',
        encryptionLevel: 'public',
      }),
    { operation: 'provisionTenantWiki', refusal: 'unauthenticated', subject: 'session' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'Huge Body',
        escrowWrappedKey: 'x'.repeat(getLimitNumber('json_request_body_bytes_max') + 100),
      }),
    {
      operation: 'provisionTenantWiki',
      refusal: 'payload_too_large',
      field: 'body',
      subject: 'request_body',
    },
  );
});

test('IDT-UT-39/40: region policy seam, default region and one DB per tenant', async () => {
  const allowed = new Set(['eu-west', 'us-east']);
  const h = await createHarness({
    seedOperator: false,
    regionPolicy: {
      defaultRegion: 'eu-west',
      isAllowed: (region) => allowed.has(region),
    },
  });
  const alice = await createLocalSession(h, 'alice');
  const t1 = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Region Default',
    encryptionLevel: 'public',
  });
  const t2 = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Region Explicit',
    encryptionLevel: 'public',
    region: 'us-east',
  });
  assert.equal(t1.region, 'eu-west');
  assert.equal(t2.region, 'us-east');

  const a1 = await resolveOwner(h, alice.session.sessionRef, t1.wikiId);
  const a2 = await resolveOwner(h, alice.session.sessionRef, t2.wikiId);
  const r1 = await expectSuccess(() =>
    h.identityPort.getTenantRecord({ ctx: ctx(), authority: a1, tenantId: t1.tenantId }),
  );
  const r2 = await expectSuccess(() =>
    h.identityPort.getTenantRecord({ ctx: ctx(), authority: a2, tenantId: t2.tenantId }),
  );
  assert.equal(r1.region, 'eu-west');
  assert.equal(r2.region, 'us-east');
  assert.ok(r1.databaseId);
  assert.ok(r2.databaseId);
  assert.notEqual(r1.databaseId, r2.databaseId);
  const routerSnapshot = JSON.parse(JSON.stringify(h.tenantDb.snapshot())) as {
    databases: unknown[];
  };
  assert.equal(routerSnapshot.databases.length, 2);
  assert.equal(JSON.stringify(h.logs.entries).includes(r1.databaseId), false);

  await expectRefusal(
    h,
    () =>
      h.identityPort.provisionTenantWiki({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        wikiName: 'Region Rejected',
        encryptionLevel: 'public',
        region: 'ap-south',
      }),
    { operation: 'provisionTenantWiki', refusal: 'validation_error', field: 'region' },
  );
});

test('IDT-UT-42/AV-02: provisioning compensation leaves no orphan tenant boundary', async () => {
  let failStep: string | undefined;
  const h = await createHarness({
    seedOperator: false,
    provisioningFault: (step) => step === failStep,
  });
  const alice = await createLocalSession(h, 'alice');

  for (const step of ['database', 'wiki_acl', 'key_init', 'commit']) {
    failStep = step;
    const { log } = await expectRefusal(
      h,
      () =>
        h.identityPort.provisionTenantWiki({
          ctx: ctx(),
          sessionRef: alice.session.sessionRef,
          wikiName: `Fault ${step}`,
          escrowWrappedKey: ESCROW_CANARY,
        }),
      {
        operation: 'provisionTenantWiki',
        refusal: 'internal_error',
        canaries: [ESCROW_CANARY, alice.password],
      },
    );
    assert.equal(log.level, 'error');
  }
  const emptyBoundary = JSON.parse(JSON.stringify(h.snapshot())) as {
    controlPlane: { tenants: unknown[]; wikis: unknown[]; keyRecords: unknown[]; escrowBlobs: unknown[] };
    tenantDb: { databases: unknown[] };
  };
  assert.equal(emptyBoundary.controlPlane.tenants.length, 0);
  assert.equal(emptyBoundary.controlPlane.wikis.length, 0);
  assert.equal(emptyBoundary.controlPlane.keyRecords.length, 0);
  assert.equal(emptyBoundary.controlPlane.escrowBlobs.length, 0);
  assert.equal(emptyBoundary.tenantDb.databases.length, 0);

  failStep = undefined;
  const ok = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'After Faults',
  });
  assert.equal(ok.state, 'active');
  const after = JSON.parse(JSON.stringify(h.snapshot())) as {
    controlPlane: { tenants: unknown[]; wikis: unknown[]; keyRecords: unknown[] };
    tenantDb: { databases: unknown[] };
  };
  assert.equal(after.controlPlane.tenants.length, 1);
  assert.equal(after.controlPlane.wikis.length, 1);
  assert.equal(after.controlPlane.keyRecords.length, 1);
  assert.equal(after.tenantDb.databases.length, 1);
});

test('IDT-UT-04/05/45..55: authority resolution, role matrix, owner-only reads, ACL and missing=private', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const carol = await createLocalSession(h, 'carol');
  const dave = await createLocalSession(h, 'dave');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Role Wiki',
    encryptionLevel: 'public',
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);

  const bobRow = await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
      role: 'viewer',
    }),
  );
  assert.equal(bobRow.role, 'viewer');
  assert.equal(bobRow.grantedBy, alice.account.accountId);
  await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: carol.account.accountId,
      role: 'editor',
    }),
  );
  const bobAuth = await resolveOwner(h, bob.session.sessionRef, wiki.wikiId);
  const carolAuth = await resolveOwner(h, carol.session.sessionRef, wiki.wikiId);
  assert.equal(bobAuth.role, 'viewer');
  assert.equal(carolAuth.role, 'editor');
  assert.equal(bobAuth.encryptionLevel, 'public');
  assert.equal(bobAuth.authMethod, 'local_password');

  const allowed = async (authority: ResolvedAuthority, action: Parameters<typeof h.identityPort.authorizeAction>[0]['action']) => {
    const decision = await expectSuccess(() =>
      h.identityPort.authorizeAction({ ctx: ctx(), authority, action }),
    );
    assert.equal(decision.allowed, true);
    assert.equal(decision.action, action);
  };
  const forbidden = async (
    authority: ResolvedAuthority,
    action: Parameters<typeof h.identityPort.authorizeAction>[0]['action'],
  ) => {
    await expectRefusal(
      h,
      () => h.identityPort.authorizeAction({ ctx: ctx(), authority, action }),
      { operation: 'authorizeAction', refusal: 'forbidden', subject: wiki.wikiId },
    );
  };

  await allowed(bobAuth, 'wiki.read');
  await forbidden(bobAuth, 'wiki.write');
  await forbidden(bobAuth, 'wiki.publish');
  await forbidden(bobAuth, 'wiki.manage_acl');
  await allowed(carolAuth, 'wiki.read');
  await allowed(carolAuth, 'wiki.write');
  await forbidden(carolAuth, 'wiki.publish');
  await forbidden(carolAuth, 'wiki.manage_acl');
  await forbidden(carolAuth, 'wiki.manage_capabilities');
  await forbidden(carolAuth, 'key.repository');
  for (const action of [
    'wiki.read',
    'wiki.write',
    'wiki.manage_acl',
    'wiki.manage_capabilities',
    'wiki.publish',
    'wiki.index',
    'wiki.reference',
    'wiki.cite',
    'wiki.vector_egress',
    'wiki.lift_encryption',
    'wiki.delete',
    'key.recover',
    'key.repository',
    'key.destroy',
  ] as const) {
    await allowed(owner, action);
  }

  // getKeyRecord is metadata-only for any visible role.
  const metadata = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: bobAuth }),
  );
  assert.equal(metadata.wikiId, wiki.wikiId);
  assert.equal('escrowBlob' in metadata, false);

  // Owner-only reads.
  const ownTenant = await expectSuccess(() =>
    h.identityPort.getTenantRecord({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(ownTenant.tenantId, wiki.tenantId);
  assert.ok(ownTenant.databaseId);
  assert.match(ownTenant.databaseId, /^db-/);
  await expectRefusal(
    h,
    () => h.identityPort.getTenantRecord({ ctx: ctx(), authority: bobAuth, tenantId: wiki.tenantId }),
    { operation: 'getTenantRecord', refusal: 'forbidden', subject: wiki.tenantId },
  );
  await expectRefusal(
    h,
    () => h.identityPort.getAclRow({ ctx: ctx(), authority: bobAuth, wikiId: wiki.wikiId, accountId: bob.account.accountId }),
    { operation: 'getAclRow', refusal: 'forbidden', subject: wiki.wikiId },
  );
  const aclLookup = await expectSuccess(() =>
    h.identityPort.getAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
    }),
  );
  assert.equal(aclLookup.defaultVisibility, 'private');
  assert.equal(aclLookup.row?.role, 'viewer');
  const missingLookup = await expectSuccess(() =>
    h.identityPort.getAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: dave.account.accountId,
    }),
  );
  assert.equal(missingLookup.row, null);
  assert.equal(missingLookup.defaultVisibility, 'private');

  // Missing ACL row reads private.
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveAuthority({
        ctx: ctx(),
        sessionRef: dave.session.sessionRef,
        wikiId: wiki.wikiId,
      }),
    { operation: 'resolveAuthority', refusal: 'wiki_not_found', subject: wiki.wikiId },
  );

  // ACL removal takes effect immediately on the next authorization.
  await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: dave.account.accountId,
      role: 'viewer',
    }),
  );
  const daveAuth = await resolveOwner(h, dave.session.sessionRef, wiki.wikiId);
  const daveRemoved = await expectSuccess(() =>
    h.identityPort.revokeWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: dave.account.accountId,
    }),
  );
  assert.equal(daveRemoved.removed, true);
  await expectRefusal(
    h,
    () => h.identityPort.authorizeAction({ ctx: ctx(), authority: daveAuth, action: 'wiki.read' }),
    { operation: 'authorizeAction', refusal: 'wiki_not_found', subject: wiki.wikiId },
  );
  await expectRefusal(
    h,
    () => h.identityPort.resolveAuthority({ ctx: ctx(), sessionRef: dave.session.sessionRef, wikiId: wiki.wikiId }),
    { operation: 'resolveAuthority', refusal: 'wiki_not_found', subject: wiki.wikiId },
  );
  const absent = await expectSuccess(() =>
    h.identityPort.revokeWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: dave.account.accountId,
    }),
  );
  assert.equal(absent.removed, false);

  await expectRefusal(
    h,
    () =>
      h.identityPort.setWikiAclRow({
        ctx: ctx(),
        authority: owner,
        wikiId: wiki.wikiId,
        accountId: 'acct-unknown',
        role: 'viewer',
      }),
    { operation: 'setWikiAclRow', refusal: 'validation_error', field: 'accountId' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.setWikiAclRow({
        ctx: ctx(),
        authority: owner,
        wikiId: wiki.wikiId,
        accountId: carol.account.accountId,
        role: 'superuser' as never,
      }),
    { operation: 'setWikiAclRow', refusal: 'validation_error', field: 'role' },
  );

  // Last-owner invariant.
  await expectRefusal(
    h,
    () =>
      h.identityPort.setWikiAclRow({
        ctx: ctx(),
        authority: owner,
        wikiId: wiki.wikiId,
        accountId: alice.account.accountId,
        role: 'editor',
      }),
    { operation: 'setWikiAclRow', refusal: 'forbidden', subject: wiki.wikiId },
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
  await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: bob.account.accountId,
      role: 'owner',
    }),
  );
  const removedAlice = await expectSuccess(() =>
    h.identityPort.revokeWikiAclRow({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      accountId: alice.account.accountId,
    }),
  );
  assert.equal(removedAlice.removed, true);
  const bobOwner = await resolveOwner(h, bob.session.sessionRef, wiki.wikiId);
  assert.equal(bobOwner.role, 'owner');

  // Cross-tenant and tampered authority refusals (no existence oracle).
  const bobWiki = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Bob Wiki',
    encryptionLevel: 'public',
  });
  await expectRefusal(
    h,
    () => h.identityPort.resolveAuthority({ ctx: ctx(), sessionRef: alice.session.sessionRef, wikiId: bobWiki.wikiId }),
    { operation: 'resolveAuthority', refusal: 'wiki_not_found', subject: bobWiki.wikiId },
  );
  const tampered: ResolvedAuthority = { ...bobOwner, wikiId: bobWiki.wikiId };
  await expectRefusal(
    h,
    () => h.identityPort.authorizeAction({ ctx: ctx(), authority: tampered, action: 'wiki.read' }),
    { operation: 'authorizeAction', refusal: 'wiki_not_found', subject: bobWiki.wikiId },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.setWikiAclRow({
        ctx: ctx(),
        authority: bobOwner,
        wikiId: bobWiki.wikiId,
        accountId: alice.account.accountId,
        role: 'owner',
      }),
    { operation: 'setWikiAclRow', refusal: 'wiki_not_found', subject: bobWiki.wikiId },
  );
  await expectRefusal(
    h,
    () => h.identityPort.getAclRow({ ctx: ctx(), authority: bobOwner, wikiId: bobWiki.wikiId, accountId: bob.account.accountId }),
    { operation: 'getAclRow', refusal: 'wiki_not_found', subject: bobWiki.wikiId },
  );
  await expectRefusal(
    h,
    () => h.identityPort.getTenantRecord({ ctx: ctx(), authority: bobOwner, tenantId: bobWiki.tenantId }),
    { operation: 'getTenantRecord', refusal: 'wiki_not_found', subject: bobWiki.tenantId },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.issueCapabilityGrant({
        ctx: ctx(),
        authority: bobOwner,
        wikiId: bobWiki.wikiId,
        scope: 'read',
      }),
    { operation: 'issueCapabilityGrant', refusal: 'wiki_not_found', subject: bobWiki.wikiId },
  );
  await expectRefusal(
    h,
    () => h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: tampered }),
    { operation: 'getKeyRecord', refusal: 'wiki_not_found', subject: bobWiki.wikiId },
  );

  // Invalid and expired authorities.
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: { ...bobOwner, authorityRef: 'auth-unknown' },
        action: 'wiki.read',
      }),
    { operation: 'authorizeAction', refusal: 'unauthenticated', subject: 'authority' },
  );
  h.clock.advanceDays(32);
  await expectRefusal(
    h,
    () => h.identityPort.authorizeAction({ ctx: ctx(), authority: bobOwner, action: 'wiki.read' }),
    { operation: 'authorizeAction', refusal: 'unauthenticated', subject: 'authority' },
  );
});

test('IDT-UT-47/48/86/87/AV-03/AV-04/AV-06: D-25 backup-only gating and irreversible encryption lift', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Encrypted Wiki',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.enrollSecondFactor({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      method: 'totp',
      proof: 'totp-proof-canary',
    }),
  );
  const oldKey = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: owner }),
  );

  for (const action of [
    'wiki.read',
    'wiki.write',
    'wiki.manage_acl',
    'wiki.lift_encryption',
  ] as const) {
    await expectSuccess(() =>
      h.identityPort.authorizeAction({ ctx: ctx(), authority: owner, action }),
    );
  }
  for (const action of [
    'wiki.publish',
    'wiki.index',
    'wiki.reference',
    'wiki.cite',
    'wiki.vector_egress',
  ] as const) {
    await expectRefusal(
      h,
      () => h.identityPort.authorizeAction({ ctx: ctx(), authority: owner, action }),
      {
        operation: 'authorizeAction',
        refusal: 'encryption_lift_required',
        subject: wiki.wikiId,
      },
    );
  }

  const grant = await expectSuccess(() =>
    h.identityPort.issueCapabilityGrant({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      scope: 'read',
    }),
  );
  const repoCapability = await expectSuccess(() =>
    h.keyCustodyPort.issueRepositoryKeyCapability({
      ctx: ctx(),
      authority: owner,
      operation: 'repository.encrypt',
      secondFactor: { method: 'totp', proof: 'totp-proof-canary' },
    }),
  );

  // Lift confirmation shape failures.
  for (const [field, patch] of [
    ['confirmIrreversibleLift', { confirmIrreversibleLift: false }],
    ['acknowledgeLiftHazard', { acknowledgeLiftHazard: false }],
  ] as const) {
    await expectRefusal(
      h,
      () =>
        h.identityPort.liftWikiEncryption({
          ctx: ctx(),
          authority: owner,
          wikiId: wiki.wikiId,
          confirmIrreversibleLift: true,
          acknowledgeLiftHazard: true,
          ...patch,
        }),
      { operation: 'liftWikiEncryption', refusal: 'validation_error', field },
    );
  }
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
  await expectRefusal(
    h,
    () =>
      h.identityPort.liftWikiEncryption({
        ctx: ctx(),
        authority: bobAuth,
        wikiId: wiki.wikiId,
        confirmIrreversibleLift: true,
        acknowledgeLiftHazard: true,
      }),
    { operation: 'liftWikiEncryption', refusal: 'forbidden', subject: wiki.wikiId },
  );
  const bobWiki = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Bob Public',
    encryptionLevel: 'public',
  });
  void bobWiki;
  await expectRefusal(
    h,
    () =>
      h.identityPort.liftWikiEncryption({
        ctx: ctx(),
        authority: { ...owner, wikiId: bobWiki.wikiId },
        wikiId: bobWiki.wikiId,
        confirmIrreversibleLift: true,
        acknowledgeLiftHazard: true,
      }),
    { operation: 'liftWikiEncryption', refusal: 'wiki_not_found', subject: bobWiki.wikiId },
  );

  const lift = await expectSuccess(() =>
    h.identityPort.liftWikiEncryption({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
      confirmIrreversibleLift: true,
      acknowledgeLiftHazard: true,
    }),
  );
  assert.equal(lift.previousLevel, 'client_escrow_wrapped');
  assert.equal(lift.level, 'public');
  assert.equal(lift.irreversible, true);
  assert.equal(lift.keyId, oldKey.keyId);
  assert.notEqual(lift.repositoryKeyId, oldKey.repositoryKeyId);
  assert.ok(lift.liftId);
  // Stale pre-lift authority is refused; a fresh authority reflects public level.
  await expectRefusal(
    h,
    () => h.identityPort.authorizeAction({ ctx: ctx(), authority: owner, action: 'wiki.read' }),
    { operation: 'authorizeAction', refusal: 'forbidden', subject: wiki.wikiId },
  );
  const liftedOwner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  assert.equal(liftedOwner.encryptionLevel, 'public');
  const newKey = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: liftedOwner }),
  );
  assert.equal(newKey.level, 'public');
  assert.equal(newKey.escrowPresent, false);
  assert.equal(newKey.repositoryKeySource, 'public_managed');
  assert.equal(newKey.repositoryKeyGeneration, 2);
  assert.equal(h.controlPlane.getEscrowBlob(newKey.keyId), undefined);

  await expectRefusal(
    h,
    () => h.identityPort.verifyCapabilityGrant({ ctx: ctx(), wikiId: wiki.wikiId, token: grant.token }),
    { operation: 'verifyCapabilityGrant', refusal: 'capability_revoked' },
  );
  await expectRefusal(
    h,
    () =>
      h.keyCustodyPort.redeemRepositoryKeyCapability({
        ctx: ctx('internal'),
        capabilityId: repoCapability.capabilityId,
        wikiId: wiki.wikiId,
        operation: 'repository.encrypt',
      }),
    { operation: 'redeemRepositoryKeyCapability', refusal: 'capability_revoked' },
  );
  for (const action of [
    'wiki.publish',
    'wiki.index',
    'wiki.reference',
    'wiki.cite',
    'wiki.vector_egress',
  ] as const) {
    await expectSuccess(() =>
      h.identityPort.authorizeAction({ ctx: ctx(), authority: liftedOwner, action }),
    );
  }
  await expectRefusal(
    h,
    () =>
      h.identityPort.liftWikiEncryption({
        ctx: ctx(),
        authority: liftedOwner,
        wikiId: wiki.wikiId,
        confirmIrreversibleLift: true,
        acknowledgeLiftHazard: true,
      }),
    { operation: 'liftWikiEncryption', refusal: 'validation_error', field: 'encryptionLevel' },
  );
  await expectRefusal(
    h,
    () => h.keyCustodyPort.releaseEscrowKey({ ctx: ctx(), authority: liftedOwner }),
    { operation: 'releaseEscrowKey', refusal: 'key_unavailable' },
  );
  const liftLogs = h.logs.entries.filter(
    (e) => e.operation === 'liftWikiEncryption' && e.level === 'info',
  );
  assert.equal(liftLogs.length, 1);
  assert.equal(liftLogs[0]?.detail['previousLevel'], 'client_escrow_wrapped');
  assert.equal(liftLogs[0]?.detail['level'], 'public');
  assert.equal(liftLogs[0]?.detail['irreversible'], true);
  assertNoCanaries(h.logs.entries, [ESCROW_CANARY, 'totp-proof-canary']);

  // client_no_escrow lift path.
  const noEscrow = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'No Escrow Lift',
    encryptionLevel: 'client_no_escrow',
    acknowledgeNoEscrowHazard: true,
  });
  const noEscrowOwner = await resolveOwner(h, alice.session.sessionRef, noEscrow.wikiId);
  const noEscrowLift = await expectSuccess(() =>
    h.identityPort.liftWikiEncryption({
      ctx: ctx(),
      authority: noEscrowOwner,
      wikiId: noEscrow.wikiId,
      confirmIrreversibleLift: true,
      acknowledgeLiftHazard: true,
    }),
  );
  assert.equal(noEscrowLift.previousLevel, 'client_no_escrow');
  assert.equal(noEscrowLift.level, 'public');
});

test('IDT-UT-67/68/AV-12: system/operator restore authority and fail-closed scoping', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const operator = await loginSession(h, 'operator', 'operator-password-canary');
  const w1 = await provisionWiki(h, alice.session.sessionRef, { wikiName: 'Restore W1' });
  const w2 = await provisionWiki(h, bob.session.sessionRef, { wikiName: 'Restore W2' });

  const auth = await expectSuccess(() =>
    h.identityPort.authorizeSystemRestore({
      ctx: ctx(),
      sessionRef: operator.sessionRef,
      restoreId: 'restore-1',
      affectedWikiIds: [w1.wikiId, w2.wikiId],
    }),
  );
  assert.equal(auth.authorityKind, 'system_operator');
  assert.deepEqual(auth.affectedWikiIds, [w1.wikiId, w2.wikiId]);
  assert.equal(auth.state, 'active');
  assert.ok(auth.expiresAt);
  const repeated = await expectSuccess(() =>
    h.identityPort.authorizeSystemRestore({
      ctx: ctx(),
      sessionRef: operator.sessionRef,
      restoreId: 'restore-1',
      affectedWikiIds: [w1.wikiId, w2.wikiId],
    }),
  );
  assert.equal(repeated.restoreAuthorityId, auth.restoreAuthorityId);

  // Local owner/non-operator sessions are refused with exact subject.
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeSystemRestore({
        ctx: ctx(),
        sessionRef: alice.session.sessionRef,
        restoreId: 'restore-local',
        affectedWikiIds: [w1.wikiId],
      }),
    { operation: 'authorizeSystemRestore', refusal: 'forbidden', subject: 'restore.authority' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeSystemRestore({
        ctx: ctx(),
        sessionRef: operator.sessionRef,
        restoreId: 'restore-1',
        affectedWikiIds: [w1.wikiId, w2.wikiId, 'wiki-uncovered'],
      }),
    { operation: 'authorizeSystemRestore', refusal: 'forbidden', subject: 'restore.authority' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeSystemRestore({
        ctx: ctx(),
        sessionRef: 'sess-unknown',
        restoreId: 'restore-invalid-session',
        affectedWikiIds: [w1.wikiId],
      }),
    { operation: 'authorizeSystemRestore', refusal: 'unauthenticated', subject: 'session' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeSystemRestore({
        ctx: ctx(),
        sessionRef: operator.sessionRef,
        restoreId: 'restore-empty',
        affectedWikiIds: [],
      }),
    { operation: 'authorizeSystemRestore', refusal: 'validation_error', field: 'affectedWikiIds' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeSystemRestore({
        ctx: ctx(),
        sessionRef: operator.sessionRef,
        restoreId: 'restore-dup',
        affectedWikiIds: [w1.wikiId, w1.wikiId],
      }),
    { operation: 'authorizeSystemRestore', refusal: 'validation_error', field: 'affectedWikiIds' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeSystemRestore({
        ctx: ctx(),
        sessionRef: operator.sessionRef,
        restoreId: 'restore-malformed',
        affectedWikiIds: [w1.wikiId, 42 as never],
      }),
    { operation: 'authorizeSystemRestore', refusal: 'validation_error', field: 'affectedWikiIds' },
  );

  // Expiry for the same restoreId.
  h.clock.advanceMs(RESTORE_AUTHORITY_TTL_MS + 1000);
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeSystemRestore({
        ctx: ctx(),
        sessionRef: operator.sessionRef,
        restoreId: 'restore-1',
        affectedWikiIds: [w1.wikiId, w2.wikiId],
      }),
    { operation: 'authorizeSystemRestore', refusal: 'forbidden', subject: 'restore.authority' },
  );

  // Missing ACL after restore remains private; no synthetic public row.
  const owner1 = await resolveOwner(h, alice.session.sessionRef, w1.wikiId);
  await expectSuccess(() =>
    h.identityPort.setWikiAclRow({
      ctx: ctx(),
      authority: owner1,
      wikiId: w1.wikiId,
      accountId: bob.account.accountId,
      role: 'viewer',
    }),
  );
  await expectSuccess(() =>
    h.identityPort.revokeWikiAclRow({
      ctx: ctx(),
      authority: owner1,
      wikiId: w1.wikiId,
      accountId: bob.account.accountId,
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveAuthority({
        ctx: ctx(),
        sessionRef: bob.session.sessionRef,
        wikiId: w1.wikiId,
      }),
    { operation: 'resolveAuthority', refusal: 'wiki_not_found', subject: w1.wikiId },
  );
  const lookup = await expectSuccess(() =>
    h.identityPort.getAclRow({
      ctx: ctx(),
      authority: owner1,
      wikiId: w1.wikiId,
      accountId: bob.account.accountId,
    }),
  );
  assert.equal(lookup.row, null);
  assert.equal(lookup.defaultVisibility, 'private');
});

test('IDT-UT-69/70/71/AV-07/AV-02: tenant deletion soft-delete and retention window boundary', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Delete Wiki',
    escrowWrappedKey: ESCROW_CANARY,
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  const tenant = await expectSuccess(() =>
    h.identityPort.getTenantRecord({ ctx: ctx(), authority: owner, tenantId: wiki.tenantId }),
  );
  assert.ok(tenant.databaseId);
  const tenantDatabaseId = tenant.databaseId;
  const keyBefore = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: owner }),
  );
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
  await expectRefusal(
    h,
    () =>
      h.identityPort.requestTenantDeletion({
        ctx: ctx(),
        authority: bobAuth,
        tenantId: wiki.tenantId,
      }),
    { operation: 'requestTenantDeletion', refusal: 'forbidden', subject: wiki.wikiId },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.finalizeTenantDeletion({
        ctx: ctx(),
        authority: bobAuth,
        tenantId: wiki.tenantId,
      }),
    { operation: 'finalizeTenantDeletion', refusal: 'forbidden', subject: wiki.wikiId },
  );

  const requested = await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(requested.state, 'deletion_requested');
  assert.ok(requested.deletionRequestedAt);
  const keyPending = await expectSuccess(() =>
    h.keyCustodyPort.getKeyRecord({ ctx: ctx(), authority: owner }),
  );
  assert.equal(keyPending.state, 'pending_destroy');
  assert.ok(keyPending.destroyRequestedAt);
  assert.equal(h.tenantDb.hasDatabase(tenantDatabaseId), true);
  const requestLog = h.logs.entries.filter(
    (e) => e.operation === 'requestTenantDeletion' && e.level === 'info',
  );
  assert.equal(requestLog.length, 1);
  assert.equal(requestLog[0]?.detail['localOnly'], true);
  assert.equal(JSON.stringify(requestLog[0]).toLowerCase().includes('tombstone'), false);

  const repeated = await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(repeated.deletionRequestedAt, requested.deletionRequestedAt);

  // Before retention window: forbidden with exact subject and no mutation.
  h.clock.advanceDays(29);
  await expectRefusal(
    h,
    () =>
      h.identityPort.finalizeTenantDeletion({
        ctx: ctx(),
        authority: owner,
        tenantId: wiki.tenantId,
      }),
    {
      operation: 'finalizeTenantDeletion',
      refusal: 'forbidden',
      subject: 'deletion.retention_window',
    },
  );
  assert.equal(h.tenantDb.hasDatabase(tenantDatabaseId), true);
  const still = await expectSuccess(() =>
    h.identityPort.getTenantRecord({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(still.state, 'deletion_requested');

  // After the window: hard-delete DB, destroy key, capabilities gone.
  h.clock.advanceDays(1);
  h.clock.advanceMs(1000);
  const finalized = await expectSuccess(() =>
    h.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(finalized.state, 'deleted');
  assert.ok(finalized.deletedAt);
  assert.equal(h.tenantDb.hasDatabase(tenantDatabaseId), false);
  const snapshot = JSON.parse(JSON.stringify(h.controlPlane.snapshot())) as {
    keyRecords: [string, { state: string }][];
    escrowBlobs: [string, string][];
  };
  const keyEntry = snapshot.keyRecords.find(([wikiId]) => wikiId === wiki.wikiId);
  assert.equal(keyEntry?.[1].state, 'destroyed');
  assert.equal(snapshot.escrowBlobs.length, 0);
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
  const destroyedAgain = await expectSuccess(() =>
    h.keyCustodyPort.destroyWikiKey({
      ctx: ctx(),
      authority: owner,
      wikiId: wiki.wikiId,
    }),
  );
  assert.equal(destroyedAgain.state, 'destroyed');
  assert.equal(destroyedAgain.keyId, keyBefore.keyId);

  // No prior deletion request / active tenant finalization refused.
  const freshAlice = await loginSession(h, 'alice', alice.password);
  const activeWiki = await provisionWiki(h, freshAlice.sessionRef, {
    wikiName: 'Active Tenant',
    encryptionLevel: 'public',
  });
  const activeOwner = await resolveOwner(h, freshAlice.sessionRef, activeWiki.wikiId);
  await expectRefusal(
    h,
    () =>
      h.identityPort.finalizeTenantDeletion({
        ctx: ctx(),
        authority: activeOwner,
        tenantId: activeWiki.tenantId,
      }),
    { operation: 'finalizeTenantDeletion', refusal: 'forbidden', subject: activeWiki.tenantId },
  );
});

test('retention_window_days is configurable', async () => {
  const h = await createHarness({ retentionWindowDays: 1 });
  const alice = await createLocalSession(h, 'alice');
  const wiki = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'One Day Window',
    encryptionLevel: 'public',
  });
  const owner = await resolveOwner(h, alice.session.sessionRef, wiki.wikiId);
  await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({ ctx: ctx(), authority: owner, tenantId: wiki.tenantId }),
  );
  h.clock.advanceMs(12 * 60 * 60 * 1000);
  await expectRefusal(
    h,
    () =>
      h.identityPort.finalizeTenantDeletion({
        ctx: ctx(),
        authority: owner,
        tenantId: wiki.tenantId,
      }),
    {
      operation: 'finalizeTenantDeletion',
      refusal: 'forbidden',
      subject: 'deletion.retention_window',
    },
  );
  h.clock.advanceMs(13 * 60 * 60 * 1000);
  const done = await expectSuccess(() =>
    h.identityPort.finalizeTenantDeletion({
      ctx: ctx(),
      authority: owner,
      tenantId: wiki.tenantId,
    }),
  );
  assert.equal(done.state, 'deleted');
});
