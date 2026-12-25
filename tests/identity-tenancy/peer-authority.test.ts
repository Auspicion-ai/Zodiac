import assert from 'node:assert/strict';
import test from 'node:test';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import {
  assertNoCanaries,
  createHarness,
  createLocalSession,
  ctx,
  expectRefusal,
  expectSuccess,
  provisionWiki,
  resolveOwner,
} from './helpers.ts';
import type { CapabilityBindingScope } from '../../src/identity-tenancy/ports/identity-port.ts';

function targetArgs(input: {
  tenantId: string;
  wikiId: string;
  reference: string;
  scope?: CapabilityBindingScope;
}) {
  return {
    targetTenantId: input.tenantId,
    targetWikiId: input.wikiId,
    targetReference: input.reference,
    scope: input.scope ?? ('interlink.reference' as const),
  };
}

test('resolveCrossTenantTargetAuthority: exact binding yields viewer authority without issuer impersonation', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const source = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Peer Source Public',
    encryptionLevel: 'public',
  });
  const target = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Peer Target Public',
    encryptionLevel: 'public',
  });
  const sourceOwner = await resolveOwner(h, alice.session.sessionRef, source.wikiId);
  const args = targetArgs({
    tenantId: target.tenantId,
    wikiId: target.wikiId,
    reference: 'page:peer-authority-1',
  });
  const issued = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: sourceOwner,
      sourceWikiId: source.wikiId,
      ...args,
    }),
  );

  const resolved = await expectSuccess(() =>
    h.identityPort.resolveCrossTenantTargetAuthority({
      ctx: ctx(),
      token: issued.token,
      ...args,
    }),
  );

  assert.equal(resolved.principalId, `cross-tenant:${issued.binding.bindingId}`);
  assert.notEqual(resolved.principalId, alice.account.accountId);
  assert.notEqual(resolved.principalId, bob.account.accountId);
  assert.notEqual(resolved.principalId, sourceOwner.principalId);
  assert.equal(resolved.authorityRef, `cross-tenant-binding:${issued.binding.bindingId}`);
  assert.notEqual(resolved.authorityRef, alice.session.sessionRef);
  assert.equal(resolved.capabilityGrantId, issued.binding.bindingId);
  assert.equal(resolved.tenantId, target.tenantId);
  assert.equal(resolved.wikiId, target.wikiId);
  assert.equal(resolved.role, 'viewer');
  assert.equal(resolved.encryptionLevel, 'public');
  assert.equal(resolved.authMethod, sourceOwner.authMethod);

  const issuedMs = Date.parse(resolved.issuedAt);
  const expiresMs = Date.parse(resolved.expiresAt);
  assert.ok(Number.isFinite(issuedMs));
  assert.ok(Number.isFinite(expiresMs));
  assert.ok(issuedMs <= h.clock.now().getTime());
  assert.ok(expiresMs > issuedMs);
  assert.ok(expiresMs - issuedMs <= 31 * 24 * 60 * 60 * 1000);

  // Raw binding token never appears in storage or logs.
  assertNoCanaries(h.logs.entries, [issued.token]);
  assert.equal(JSON.stringify(h.snapshot()).includes(issued.token), false);
  assert.equal(JSON.stringify(h.logs.entries).includes(issued.token), false);

  // Target wiki read is allowed; every write/edit/owner action is refused.
  const allowed = await expectSuccess(() =>
    h.identityPort.authorizeAction({
      ctx: ctx(),
      authority: resolved,
      action: 'wiki.read',
      resource: args.targetReference,
    }),
  );
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.tenantId, target.tenantId);
  assert.equal(allowed.wikiId, target.wikiId);
  for (const action of [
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
    await expectRefusal(
      h,
      () =>
        h.identityPort.authorizeAction({
          ctx: ctx(),
          authority: resolved,
          action,
        }),
      { operation: 'authorizeAction', refusal: 'forbidden', subject: target.wikiId },
    );
  }

  // Forged fields on the returned authority never escalate.
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: { ...resolved, role: 'owner' },
        action: 'wiki.write',
      }),
    { operation: 'authorizeAction', refusal: 'unauthenticated', subject: 'authority' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: { ...resolved, principalId: alice.account.accountId },
        action: 'wiki.read',
      }),
    { operation: 'authorizeAction', refusal: 'unauthenticated', subject: 'authority' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: { ...resolved, principalId: sourceOwner.principalId, role: 'owner' },
        action: 'wiki.read',
      }),
    { operation: 'authorizeAction', refusal: 'unauthenticated', subject: 'authority' },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: { ...resolved, encryptionLevel: 'client_no_escrow' },
        action: 'wiki.read',
      }),
    { operation: 'authorizeAction', refusal: 'forbidden', subject: target.wikiId },
  );

  // Cross-tenant authority does not satisfy owner-only reads on the target tenant.
  await expectRefusal(
    h,
    () =>
      h.identityPort.getTenantRecord({
        ctx: ctx(),
        authority: resolved,
        tenantId: target.tenantId,
      }),
    { operation: 'getTenantRecord', refusal: 'forbidden', subject: target.tenantId },
  );

  // Revocation invalidates both resolution and already-issued authority.
  await expectSuccess(() =>
    h.identityPort.revokeCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: sourceOwner,
      sourceWikiId: source.wikiId,
      bindingId: issued.binding.bindingId,
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveCrossTenantTargetAuthority({
        ctx: ctx(),
        token: issued.token,
        ...args,
      }),
    {
      operation: 'resolveCrossTenantTargetAuthority',
      refusal: 'capability_revoked',
      subject: issued.binding.bindingId,
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: resolved,
        action: 'wiki.read',
      }),
    {
      operation: 'authorizeAction',
      refusal: 'capability_revoked',
      subject: issued.binding.bindingId,
    },
  );
});

test('resolveCrossTenantTargetAuthority: authMethod follows binding issuance authority and level is authoritative', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const source = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Peer Device Source',
    encryptionLevel: 'public',
  });
  const publicTarget = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Peer Public Target',
    encryptionLevel: 'public',
  });
  const encryptedTarget = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Peer Client Target',
    encryptionLevel: 'client_escrow_wrapped',
  });
  const device = await expectSuccess(() =>
    h.identityPort.enrollDevice({
      ctx: ctx(),
      sessionRef: alice.session.sessionRef,
      label: 'peer-device',
    }),
  );
  const deviceSession = await expectSuccess(() =>
    h.identityPort.authenticateDeviceToken({
      ctx: ctx(),
      token: device.deviceToken,
    }),
  );
  const deviceOwner = await resolveOwner(h, deviceSession.sessionRef, source.wikiId);
  assert.equal(deviceOwner.authMethod, 'device_token');

  const publicArgs = targetArgs({
    tenantId: publicTarget.tenantId,
    wikiId: publicTarget.wikiId,
    reference: 'page:device-issued',
  });
  const publicBinding = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: deviceOwner,
      sourceWikiId: source.wikiId,
      ...publicArgs,
    }),
  );
  const publicAuthority = await expectSuccess(() =>
    h.identityPort.resolveCrossTenantTargetAuthority({
      ctx: ctx(),
      token: publicBinding.token,
      ...publicArgs,
    }),
  );
  assert.equal(publicAuthority.authMethod, 'device_token');
  assert.equal(publicAuthority.encryptionLevel, 'public');

  const encryptedArgs = targetArgs({
    tenantId: encryptedTarget.tenantId,
    wikiId: encryptedTarget.wikiId,
    reference: 'page:encrypted-target',
  });
  const encryptedBinding = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: deviceOwner,
      sourceWikiId: source.wikiId,
      ...encryptedArgs,
    }),
  );
  const encryptedAuthority = await expectSuccess(() =>
    h.identityPort.resolveCrossTenantTargetAuthority({
      ctx: ctx(),
      token: encryptedBinding.token,
      ...encryptedArgs,
    }),
  );
  assert.equal(encryptedAuthority.encryptionLevel, 'client_escrow_wrapped');
  assert.equal(encryptedAuthority.role, 'viewer');
  assert.equal(encryptedAuthority.wikiId, encryptedTarget.wikiId);
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: encryptedAuthority,
        action: 'wiki.reference',
      }),
    { operation: 'authorizeAction', refusal: 'forbidden', subject: encryptedTarget.wikiId },
  );
});

test('resolveCrossTenantTargetAuthority: mismatches, hostile input, MCP, fault and rate limit fail closed', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const source = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Negative Source',
    encryptionLevel: 'public',
  });
  const target = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Negative Target',
    encryptionLevel: 'public',
  });
  const sourceOwner = await resolveOwner(h, alice.session.sessionRef, source.wikiId);
  const args = targetArgs({
    tenantId: target.tenantId,
    wikiId: target.wikiId,
    reference: 'page:negative',
  });
  const issued = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: sourceOwner,
      sourceWikiId: source.wikiId,
      ...args,
    }),
  );

  // Exact target/scope mismatches are capability_invalid, not oracle leaks.
  for (const mismatch of [
    { ...args, targetTenantId: 'ten-other' },
    { ...args, targetWikiId: 'wiki-other' },
    { ...args, targetReference: 'page:other' },
    { ...args, scope: 'interlink.live_pull' as const },
  ]) {
    await expectRefusal(
      h,
      () =>
        h.identityPort.resolveCrossTenantTargetAuthority({
          ctx: ctx(),
          token: issued.token,
          ...mismatch,
        }),
      {
        operation: 'resolveCrossTenantTargetAuthority',
        refusal: 'capability_invalid',
        canaries: [issued.token],
      },
    );
  }

  // Malformed/unknown/oversized token: capability_invalid field token.
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveCrossTenantTargetAuthority({
        ctx: ctx(),
        ...args,
      } as never),
    {
      operation: 'resolveCrossTenantTargetAuthority',
      refusal: 'capability_invalid',
      field: 'token',
    },
  );
  const tokenCanary = 'unknown-resolve-binding-token-canary';
  for (const token of [
    undefined,
    123,
    '',
    '   ',
    tokenCanary,
    't'.repeat(getLimitNumber('capability_token_bytes_max') + 1),
  ]) {
    await expectRefusal(
      h,
      () =>
        h.identityPort.resolveCrossTenantTargetAuthority({
          ctx: ctx(),
          ...(token !== undefined ? { token } : {}),
          ...args,
        } as never),
      {
        operation: 'resolveCrossTenantTargetAuthority',
        refusal: 'capability_invalid',
        field: 'token',
        ...(typeof token === 'string' && token.length > 0
          ? { canaries: [token] }
          : {}),
      },
    );
  }

  // Hostile/malformed input shape.
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveCrossTenantTargetAuthority({
        ctx: ctx(),
        token: issued.token,
        ...args,
        unexpectedExtra: 'x',
      } as never),
    {
      operation: 'resolveCrossTenantTargetAuthority',
      refusal: 'validation_error',
      field: 'unexpectedExtra',
    },
  );
  const missingTenant = { ...args } as Record<string, unknown>;
  delete missingTenant['targetTenantId'];
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveCrossTenantTargetAuthority({
        ctx: ctx(),
        token: issued.token,
        ...missingTenant,
      } as never),
    {
      operation: 'resolveCrossTenantTargetAuthority',
      refusal: 'validation_error',
      field: 'targetTenantId',
    },
  );
  for (const hostile of [
    { ...args, targetWikiId: 123 },
    { ...args, targetWikiId: { nested: true } },
    { ...args, targetTenantId: '../ten' },
    { ...args, targetReference: 'page:*' },
    { ...args, targetReference: 'page:\nnext' },
    { ...args, scope: 'interlink.write' },
  ]) {
    await expectRefusal(
      h,
      () =>
        h.identityPort.resolveCrossTenantTargetAuthority({
          ctx: ctx(),
          token: issued.token,
          ...hostile,
        } as never),
      {
        operation: 'resolveCrossTenantTargetAuthority',
        refusal: 'validation_error',
      },
    );
  }
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveCrossTenantTargetAuthority({
        ctx: ctx('mcp'),
        token: issued.token,
        ...args,
      }),
    {
      operation: 'resolveCrossTenantTargetAuthority',
      refusal: 'mcp_not_available',
      field: 'surface',
    },
  );

  // Fault point fails closed as internal_error without authority issuance.
  h.faults.enable('fault.identity.grant_lookup');
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveCrossTenantTargetAuthority({
        ctx: ctx(),
        token: issued.token,
        ...args,
      }),
    {
      operation: 'resolveCrossTenantTargetAuthority',
      refusal: 'internal_error',
      canaries: [issued.token],
    },
  );
  h.faults.disable('fault.identity.grant_lookup');

  // Rate limiter applies before lookup with no mutation.
  const limited = await createHarness({ rateLimitPerMinute: 2 });
  const limitedAlice = await createLocalSession(limited, 'alice');
  const limitedSource = await provisionWiki(limited, limitedAlice.session.sessionRef, {
    wikiName: 'Rate Source',
    encryptionLevel: 'public',
  });
  const limitedTarget = await provisionWiki(limited, limitedAlice.session.sessionRef, {
    wikiName: 'Rate Target',
    encryptionLevel: 'public',
  });
  const limitedOwner = await resolveOwner(limited, limitedAlice.session.sessionRef, limitedSource.wikiId);
  const limitedArgs = targetArgs({
    tenantId: limitedTarget.tenantId,
    wikiId: limitedTarget.wikiId,
    reference: 'page:rate',
  });
  const limitedBinding = await expectSuccess(() =>
    limited.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: limitedOwner,
      sourceWikiId: limitedSource.wikiId,
      ...limitedArgs,
    }),
  );
  await expectSuccess(() =>
    limited.identityPort.resolveCrossTenantTargetAuthority({
      ctx: ctx(),
      token: limitedBinding.token,
      ...limitedArgs,
    }),
  );
  await expectSuccess(() =>
    limited.identityPort.resolveCrossTenantTargetAuthority({
      ctx: ctx(),
      token: limitedBinding.token,
      ...limitedArgs,
    }),
  );
  await expectRefusal(
    limited,
    () =>
      limited.identityPort.resolveCrossTenantTargetAuthority({
        ctx: ctx(),
        token: limitedBinding.token,
        ...limitedArgs,
      }),
    {
      operation: 'resolveCrossTenantTargetAuthority',
      refusal: 'rate_limited',
      subject: 'rate_limit',
    },
  );
});

test('resolveCrossTenantTargetAuthority: expiry and unknown/deleted target wikis fail closed', async () => {
  const h = await createHarness();
  const alice = await createLocalSession(h, 'alice');
  const bob = await createLocalSession(h, 'bob');
  const source = await provisionWiki(h, alice.session.sessionRef, {
    wikiName: 'Expiry Source',
    encryptionLevel: 'public',
  });
  const target = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Expiry Target',
    encryptionLevel: 'public',
  });
  const sourceOwner = await resolveOwner(h, alice.session.sessionRef, source.wikiId);
  const args = targetArgs({
    tenantId: target.tenantId,
    wikiId: target.wikiId,
    reference: 'page:expiry',
  });
  const expiring = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: sourceOwner,
      sourceWikiId: source.wikiId,
      ...args,
      expiresAt: '2026-12-22T01:00:00.000Z',
    }),
  );
  const bounded = await expectSuccess(() =>
    h.identityPort.resolveCrossTenantTargetAuthority({
      ctx: ctx(),
      token: expiring.token,
      ...args,
    }),
  );
  assert.equal(bounded.expiresAt, '2026-12-22T01:00:00.000Z');

  // Binding to a nonexistent target refuses wiki_not_found (no oracle).
  const unknownArgs = {
    targetTenantId: 'ten-unknown-peer',
    targetWikiId: 'wiki-unknown-peer',
    targetReference: 'page:unknown',
    scope: 'interlink.reference' as const,
  };
  const unknownBinding = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: sourceOwner,
      sourceWikiId: source.wikiId,
      ...unknownArgs,
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveCrossTenantTargetAuthority({
        ctx: ctx(),
        token: unknownBinding.token,
        ...unknownArgs,
      }),
    {
      operation: 'resolveCrossTenantTargetAuthority',
      refusal: 'wiki_not_found',
      subject: 'wiki-unknown-peer',
    },
  );

  // Missing target wiki record also refuses wiki_not_found.
  const target2 = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Missing Target',
    encryptionLevel: 'public',
  });
  const args2 = targetArgs({
    tenantId: target2.tenantId,
    wikiId: target2.wikiId,
    reference: 'page:missing-wiki',
  });
  const binding2 = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: sourceOwner,
      sourceWikiId: source.wikiId,
      ...args2,
    }),
  );
  h.controlPlane.deleteWiki(target2.wikiId);
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveCrossTenantTargetAuthority({
        ctx: ctx(),
        token: binding2.token,
        ...args2,
      }),
    {
      operation: 'resolveCrossTenantTargetAuthority',
      refusal: 'wiki_not_found',
      subject: target2.wikiId,
    },
  );

  // Target deletion request revokes the binding; resolution and revalidation refuse.
  const target3 = await provisionWiki(h, bob.session.sessionRef, {
    wikiName: 'Deleting Target',
    encryptionLevel: 'public',
  });
  const target3Owner = await resolveOwner(h, bob.session.sessionRef, target3.wikiId);
  const args3 = targetArgs({
    tenantId: target3.tenantId,
    wikiId: target3.wikiId,
    reference: 'page:deleting',
  });
  const binding3 = await expectSuccess(() =>
    h.identityPort.issueCrossTenantCapabilityBinding({
      ctx: ctx(),
      authority: sourceOwner,
      sourceWikiId: source.wikiId,
      ...args3,
    }),
  );
  const authority3 = await expectSuccess(() =>
    h.identityPort.resolveCrossTenantTargetAuthority({
      ctx: ctx(),
      token: binding3.token,
      ...args3,
    }),
  );
  await expectSuccess(() =>
    h.identityPort.requestTenantDeletion({
      ctx: ctx(),
      authority: target3Owner,
      tenantId: target3.tenantId,
    }),
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveCrossTenantTargetAuthority({
        ctx: ctx(),
        token: binding3.token,
        ...args3,
      }),
    {
      operation: 'resolveCrossTenantTargetAuthority',
      refusal: 'capability_revoked',
      subject: binding3.binding.bindingId,
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: authority3,
        action: 'wiki.read',
      }),
    { operation: 'authorizeAction', refusal: 'capability_revoked' },
  );

  // Expired binding refuses capability_revoked and prior authority revalidation fails.
  h.clock.advanceMs(2 * 60 * 60 * 1000);
  await expectRefusal(
    h,
    () =>
      h.identityPort.resolveCrossTenantTargetAuthority({
        ctx: ctx(),
        token: expiring.token,
        ...args,
      }),
    {
      operation: 'resolveCrossTenantTargetAuthority',
      refusal: 'capability_revoked',
      subject: expiring.binding.bindingId,
    },
  );
  await expectRefusal(
    h,
    () =>
      h.identityPort.authorizeAction({
        ctx: ctx(),
        authority: bounded,
        action: 'wiki.read',
      }),
    {
      operation: 'authorizeAction',
      refusal: 'capability_revoked',
      subject: expiring.binding.bindingId,
    },
  );
});
