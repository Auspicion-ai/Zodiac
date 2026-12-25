import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import {
  authorityA,
  authorityB,
  makeContext,
  makeEvent,
  makeInterlinkFixture,
  makeItem,
  publishedPair,
  TEST_CURSOR_KEY,
  type InterlinkFixture,
} from './fixtures.ts';
import {
  expectInertRefused,
  expectOk,
} from './helpers.ts';
import { validateCopyItems } from '../../src/interlink/catalog/copy-snapshot.ts';
import type { InterlinkLimitsAdapter } from '../../src/interlink/bounds/limits-adapter.ts';

function scriptCrossBinding(
  fixture: InterlinkFixture,
  overrides: {
    bindingId?: string;
    targetTenantId?: string;
    targetWikiId?: string;
    targetReference?: string;
    scope?: 'interlink.reference' | 'interlink.live_pull';
    state?: 'active' | 'revoked';
    token?: string;
  } = {},
): string {
  const token = overrides.token ?? 'tok-cross-0001';
  fixture.identity.scriptCrossBinding(
    {
      bindingId: overrides.bindingId ?? 'ctb-0001',
      sourceTenantId: 'tenant-A',
      sourceWikiId: 'wiki-A',
      targetTenantId: overrides.targetTenantId ?? 'tenant-B',
      targetWikiId: overrides.targetWikiId ?? 'wiki-B',
      targetReference: overrides.targetReference ?? 'reference-0001',
      scope: overrides.scope ?? 'interlink.reference',
      state: overrides.state ?? 'active',
      issuedByAccountId: 'account-A',
      issuedAt: '2026-12-23T00:00:00.000Z',
    },
    token,
  );
  return token;
}

async function makeRemoteLink(fixture: InterlinkFixture) {
  publishedPair(fixture);
  fixture.transportAdapter.configureWiki('wiki-B', { published: true, tenantId: 'tenant-B' });
  return expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      direction: 'local_to_remote',
    }),
  );
}

test('ILK-R-18/R-22: copy items above 64KiB are accepted within copy total; hostile oversize rejected before clone', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const payloadTitle = 'y'.repeat(getLimitNumber('json_request_body_bytes_max') + 1024);
  fixture.catalog.scriptPage('wiki-B', undefined, {
    ok: true,
    value: {
      wikiId: 'wiki-B',
      tier: 'public',
      items: [makeItem('large-item', { payload: { title: payloadTitle } })],
      total: 1,
    },
  });
  const created = expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  assert.equal(created.copy?.items.length, 1);
  assert.equal((created.copy?.items[0]?.payload.title as string).length, payloadTitle.length);

  // Raw byte bound check happens before structuredClone/sanitize for hostile payloads.
  const fakeLimits = {
    apiPageSizeMax: () => 100,
    copyMaxBytes: () => 1024,
  } as unknown as InterlinkLimitsAdapter;
  const originalClone = globalThis.structuredClone;
  let cloneCalls = 0;
  globalThis.structuredClone = ((...args: Parameters<typeof structuredClone>) => {
    cloneCalls += 1;
    return originalClone(...args);
  }) as typeof structuredClone;
  try {
    const outcome = validateCopyItems(
      [
        {
          kind: 'document',
          itemId: 'huge',
          revision: 'r1',
          watermark: {},
          payload: { blob: 'z'.repeat(5000) },
        },
      ],
      { limit: 10, limits: fakeLimits },
    );
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.equal(outcome.refusal, 'payload_too_large');
      assert.equal(outcome.field, 'items');
    }
    assert.equal(cloneCalls, 0);
  } finally {
    globalThis.structuredClone = originalClone;
  }
});

test('ILK-R-19: source publication refusals propagate unchanged on list/revoke/grant paths', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const link = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'r0', correlationId: 'c0' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const issued = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'r1', correlationId: 'c1' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link.referenceId,
    }),
  );
  if (issued.ownership !== 'source_owned') assert.fail('expected source-owned');
  fixture.publication.setAuthorityGateOutcome('wiki-A', 'reference', {
    ok: false,
    refusal: 'upstream_unavailable',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listReferences({
        ctx: makeContext({ requestId: 'r2', correlationId: 'c2' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
      }),
    { operation: 'listReferences', refusal: 'upstream_unavailable', subject: 'wikiId' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listCapabilityLinkGrants({
        ctx: makeContext({ requestId: 'r3', correlationId: 'c3' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
      }),
    {
      operation: 'listCapabilityLinkGrants',
      refusal: 'upstream_unavailable',
      subject: 'wikiId',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.revokeCapabilityLinkGrant({
        ctx: makeContext({ requestId: 'r4', correlationId: 'c4' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        bindingId: issued.binding.bindingId,
      }),
    {
      operation: 'revokeCapabilityLinkGrant',
      refusal: 'upstream_unavailable',
      subject: 'wikiId',
    },
  );
  assert.equal(fixture.identity.revokeGrantCalls.length, 0);
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'r5', correlationId: 'c5' }),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    { operation: 'resolveReference', refusal: 'upstream_unavailable', subject: 'referenceId' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.issueCapabilityLinkGrant({
        ctx: makeContext({ requestId: 'r6', correlationId: 'c6' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        referenceId: link.referenceId,
      }),
    { operation: 'issueCapabilityLinkGrant', refusal: 'upstream_unavailable', subject: 'wikiId' },
  );
  fixture.publication.setAuthorityGateOutcome('wiki-A', 'reference', {
    ok: true,
    value: {
      allowed: true,
      wikiId: 'wiki-A',
      path: 'reference',
      publicationRevision: 1,
    },
  });
  assert.equal(fixture.identity.issueGrantCalls.length, 1);
});

test('ILK-R-20: listCapabilityLinkGrants orders/filters/limits before bounded reference validation', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.publication.publishPublicWiki('wiki-C');
  const link1 = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'a0', correlationId: 'ac0' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const link2 = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'a1', correlationId: 'ac1' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-C',
      direction: 'local_to_remote',
    }),
  );
  const bindingIds: string[] = [];
  for (const n of [1, 2, 3]) {
    const issued = expectOk(
      await fixture.interlink.issueCapabilityLinkGrant({
        ctx: makeContext({ requestId: `i${n}`, correlationId: `ic${n}` }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        referenceId: link1.referenceId,
      }),
    );
    if (issued.ownership !== 'source_owned') assert.fail('expected source-owned');
    bindingIds.push(issued.binding.bindingId);
  }
  const tailIssued = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'i4', correlationId: 'ic4' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link2.referenceId,
    }),
  );
  if (tailIssued.ownership !== 'source_owned') assert.fail('expected source-owned');
  bindingIds.push(tailIssued.binding.bindingId);

  // Target of link2 is now failing; bounded pages for link1 must not touch it.
  fixture.publication.setPublicGateOutcome('wiki-C', 'reference', {
    ok: false,
    refusal: 'upstream_unavailable',
    subject: 'wiki-C',
  });
  const wikiCCallsBefore = fixture.publication.publicGateCalls.filter(
    (call) => call.wikiId === 'wiki-C',
  ).length;
  let cursor: string | undefined;
  const pageIds: string[] = [];
  for (let page = 0; page < 3; page += 1) {
    const result = expectOk(
      await fixture.interlink.listCapabilityLinkGrants({
        ctx: makeContext({ requestId: `l${page}`, correlationId: `lc${page}` }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        limit: 1,
        ...(cursor !== undefined ? { cursor: cursor as never } : {}),
      }),
    );
    assert.equal(result.items.length, 1);
    pageIds.push(result.items[0]!.bindingId);
    assert.ok(result.nextCursor);
    cursor = result.nextCursor;
  }
  assert.deepEqual(pageIds, bindingIds.slice(0, 3));
  assert.equal(
    fixture.publication.publicGateCalls.filter((call) => call.wikiId === 'wiki-C').length,
    wikiCCallsBefore,
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listCapabilityLinkGrants({
        ctx: makeContext({ requestId: 'l4', correlationId: 'lc4' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        limit: 1,
        cursor: cursor as never,
      }),
    { operation: 'listCapabilityLinkGrants', refusal: 'upstream_unavailable', subject: 'wikiId' },
  );
});

test('ILK-R-21: transport core shares one operation-wide deadline across sequential steps', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', {
    published: true,
    tenantId: 'tenant-B',
  });
  fixture.transportAdapter.setAuthority('wiki-B', authorityB());
  const token = scriptCrossBinding(fixture, {
    targetTenantId: 'tenant-B',
    targetWikiId: 'wiki-B',
    targetReference: 'reference-0001',
    token: 'tok-cross-0001',
  });
  const adapter = fixture.transportAdapter as unknown as {
    getRemoteAvailability: (input: unknown) => Promise<unknown>;
    checkPublicGate: (input: unknown) => Promise<unknown>;
  };
  const originalAvailability = fixture.transportAdapter.getRemoteAvailability.bind(
    fixture.transportAdapter,
  );
  const originalGate = fixture.transportAdapter.checkPublicGate.bind(
    fixture.transportAdapter,
  );
  adapter.getRemoteAvailability = async (input) => {
    const outcome = await originalAvailability(input as never);
    fixture.clock.advanceSeconds(20);
    return outcome;
  };
  adapter.checkPublicGate = async (input) => {
    const outcome = await originalGate(input as never);
    fixture.clock.advanceSeconds(15);
    return outcome;
  };
  const before = fixture.transportAdapter.calls.length;
  const outcome = await fixture.transport.fetchTargetAuthority({
    ctx: makeContext(),
    targetWikiId: 'wiki-B',
    targetTenantId: 'tenant-B',
    targetReference: 'reference-0001',
    capabilityToken: token,
    bindingScope: 'interlink.reference',
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.refusal, 'upstream_unavailable');
    assert.equal(outcome.subject, 'wiki-B');
  }
  const ops = fixture.transportAdapter.calls.slice(before).map((call) => call.operation);
  assert.deepEqual(ops, ['getRemoteAvailability', 'checkPublicGate']);
  assert.equal(fixture.identity.verifyCrossCalls.length, 0);
});

test('ILK-R-23: direct fetchPublishedChanges capability mode verifies exact binding and adapter honors scope/tenant', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', {
    published: true,
    tenantId: 'tenant-B',
  });
  const token = scriptCrossBinding(fixture, {
    targetTenantId: 'tenant-B',
    targetWikiId: 'wiki-B',
    targetReference: 'reference-0001',
    scope: 'interlink.reference',
    token: 'tok-cross-0001',
  });
  fixture.transportAdapter.scriptChangeBatch('wiki-B', undefined, {
    events: [makeEvent('wiki-B', 1)],
    nextCursor: 'cur-1' as never,
    hasMore: false,
  });
  const base = {
    ctx: makeContext(),
    targetWikiId: 'wiki-B',
    limit: 10,
    targetAccess: { mode: 'capability' as const, capabilityToken: token },
    targetTenantId: 'tenant-B',
    targetReference: 'reference-0001',
    bindingScope: 'interlink.reference' as const,
  };
  const okPage = expectOk(await fixture.transport.fetchPublishedChanges(base));
  assert.equal(okPage.events.length, 1);
  const verifyCall = fixture.identity.verifyCrossCalls.at(-1) as Record<string, unknown>;
  assert.equal(verifyCall.targetTenantId, 'tenant-B');
  assert.equal(verifyCall.targetWikiId, 'wiki-B');
  assert.equal(verifyCall.targetReference, 'reference-0001');
  assert.equal(verifyCall.scope, 'interlink.reference');

  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedChanges({
        ...base,
        ctx: makeContext({ requestId: 'r1', correlationId: 'c1' }),
        targetReference: undefined,
      } as never),
    { operation: 'fetchPublishedChanges', refusal: 'validation_error', field: 'targetReference' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedChanges({
        ...base,
        ctx: makeContext({ requestId: 'r2', correlationId: 'c2' }),
        targetTenantId: undefined,
      } as never),
    { operation: 'fetchPublishedChanges', refusal: 'validation_error', field: 'targetTenantId' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedChanges({
        ...base,
        ctx: makeContext({ requestId: 'r3', correlationId: 'c3' }),
        bindingScope: undefined,
      } as never),
    { operation: 'fetchPublishedChanges', refusal: 'validation_error', field: 'bindingScope' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedChanges({
        ...base,
        ctx: makeContext({ requestId: 'r4', correlationId: 'c4' }),
        targetAccess: { mode: 'capability', capabilityToken: 'tok-unissued-0001' },
      }),
    {
      operation: 'fetchPublishedChanges',
      refusal: 'capability_invalid',
      field: 'capabilityToken',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedChanges({
        ...base,
        ctx: makeContext({ requestId: 'r5', correlationId: 'c5' }),
        bindingScope: 'interlink.live_pull',
      }),
    { operation: 'fetchPublishedChanges', refusal: 'forbidden', subject: 'wiki-B' },
  );
  // Adapter honors targetTenantId against configured remote wiki tenant.
  fixture.transportAdapter.configureWiki('wiki-B', {
    published: true,
    tenantId: 'tenant-C',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedChanges({
        ...base,
        ctx: makeContext({ requestId: 'r6', correlationId: 'c6' }),
      }),
    { operation: 'fetchPublishedChanges', refusal: 'forbidden', subject: 'wiki-B' },
  );
  // Authority-mode target access also validated by transport core.
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedChanges({
        ...base,
        ctx: makeContext({ requestId: 'r7', correlationId: 'c7' }),
        targetAccess: { mode: 'authority', authority: authorityB({ wikiId: 'wiki-C' }) },
      }),
    { operation: 'fetchPublishedChanges', refusal: 'forbidden', subject: 'wiki-B' },
  );
});

test('ILK-R-24: remote availability passes targetTenantId and validates response tenant/wiki', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', {
    published: true,
    tenantId: 'tenant-B',
  });
  const healthy = expectOk(
    await fixture.transport.getRemoteAvailability({
      ctx: makeContext(),
      targetTenantId: 'tenant-B',
      targetWikiId: 'wiki-B',
    }),
  );
  assert.equal(healthy.targetTenantId, 'tenant-B');
  assert.equal(healthy.targetWikiId, 'wiki-B');
  assert.equal(healthy.publiclyAvailable, true);
  assert.equal(healthy.tombstoned, false);

  fixture.transportAdapter.setAvailabilityOutcome('wiki-B', {
    ok: true,
    value: {
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-C',
      publiclyAvailable: true,
      tombstoned: false,
      publicationRevision: 1,
    },
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.getRemoteAvailability({
        ctx: makeContext({ requestId: 'r1', correlationId: 'c1' }),
        targetTenantId: 'tenant-B',
        targetWikiId: 'wiki-B',
      }),
    { operation: 'getRemoteAvailability', refusal: 'forbidden', subject: 'wiki-B' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.getRemoteAvailability({
        ctx: makeContext({ requestId: 'r2', correlationId: 'c2' }),
        targetTenantId: 'tenant-B',
        targetWikiId: 'wiki-B',
        extra: true,
      } as never),
    { operation: 'getRemoteAvailability', refusal: 'validation_error', field: 'extra' },
  );

  // Remote reference availability check propagates known targetTenantId and rejects wrong tenant.
  const remote = makeInterlinkFixture();
  const link = await makeRemoteLink(remote);
  remote.transportAdapter.setAvailabilityOutcome('wiki-B', {
    ok: true,
    value: {
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-C',
      publiclyAvailable: true,
      tombstoned: false,
      publicationRevision: 1,
    },
  });
  await expectInertRefused(
    remote,
    () =>
      remote.interlink.resolveReference({
        ctx: makeContext({ requestId: 'r3', correlationId: 'c3' }),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    { operation: 'resolveReference', refusal: 'forbidden', subject: 'referenceId' },
  );
  assert.equal(remote.store.getReference('tenant-A', link.referenceId)?.state, 'active');
});

test('ILK-R-25: legacy offset-only signed cursors are rejected as cursor_invalid', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  for (const n of [1, 2]) {
    expectOk(
      await fixture.interlink.createLiveLink({
        ctx: makeContext({ requestId: `r${n}`, correlationId: `c${n}` }),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
      }),
    );
  }
  const payload = {
    v: 1,
    op: 'listReferences',
    tenantId: 'tenant-A',
    wikiId: 'wiki-A',
    filter: JSON.stringify([null, null]),
    offset: 1,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', Buffer.from(TEST_CURSOR_KEY, 'utf8'))
    .update(encoded)
    .digest('base64url');
  const legacyCursor = `${encoded}.${signature}`;
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listReferences({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
        limit: 1,
        cursor: legacyCursor as never,
      }),
    { operation: 'listReferences', refusal: 'cursor_invalid', field: 'cursor' },
  );
});

test('ILK-R-26: resolveReference/continueCopy authorize authority-mode targetAccess', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.transportAdapter.configureWiki('wiki-B', {
    published: true,
    tenantId: 'tenant-B',
  });
  const link = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'r0', correlationId: 'c0' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      direction: 'local_to_remote',
    }),
  );
  fixture.transportAdapter.scriptCatalogPage('wiki-B', undefined, {
    items: [makeItem('item-1')],
    nextCursor: 'cat-cur-2' as never,
    hasMore: true,
  });
  const copy = expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext({ requestId: 'r1', correlationId: 'c1' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  fixture.identity.denyAction('wiki-B', 'wiki.read');
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'r2', correlationId: 'c2' }),
        authority: authorityA(),
        referenceId: link.referenceId,
        targetAccess: { mode: 'authority', authority: authorityB() },
      }),
    { operation: 'resolveReference', refusal: 'forbidden', subject: 'targetWikiId' },
  );
  const callsBefore = fixture.transportAdapter.calls.length;
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.continueCopy({
        ctx: makeContext({ requestId: 'r3', correlationId: 'c3' }),
        authority: authorityA(),
        referenceId: copy.referenceId,
        targetAccess: { mode: 'authority', authority: authorityB() },
      }),
    { operation: 'continueCopy', refusal: 'forbidden', subject: 'targetWikiId' },
  );
  assert.equal(fixture.transportAdapter.calls.length, callsBefore);
  assert.equal(
    fixture.store.getReference('tenant-A', copy.referenceId)?.copy?.items.length,
    1,
  );
});

test('ILK-R-27: direct local binding expiresAt expiry refuses capability_revoked', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const link = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const issued = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'r1', correlationId: 'c1' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link.referenceId,
      expiresAt: '2027-01-01T00:00:00.000Z',
    }),
  );
  if (issued.ownership !== 'source_owned') assert.fail('expected source-owned');
  const stored = fixture.store.getBinding('tenant-A', issued.binding.bindingId)!;
  fixture.store.saveBinding('tenant-A', {
    sourceWikiId: stored.sourceWikiId,
    binding: {
      ...stored.binding,
      expiresAt: '2026-12-22T00:00:00.000Z',
    } as typeof stored.binding,
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx: makeContext({ requestId: 'r2', correlationId: 'c2' }),
        sharedWikiId: 'wiki-A',
        referenceId: link.referenceId,
        capabilityToken: issued.token,
      }),
    { operation: 'resolveCapabilityLink', refusal: 'capability_revoked', subject: 'referenceId' },
  );
});
