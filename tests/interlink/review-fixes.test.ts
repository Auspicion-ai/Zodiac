import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import {
  authorityA,
  authorityB,
  batchOf,
  makeContext,
  makeEvent,
  makeInterlinkFixture,
  makeItem,
  publishedPair,
  type InterlinkFixture,
} from './fixtures.ts';
import {
  expectInertRefused,
  expectOk,
  expectRefused,
} from './helpers.ts';
import {
  validatePublishedChangeEvents,
  mapEventValidationFailure,
} from '../../src/interlink/links/event-log-bounds.ts';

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
    expiresAt?: string;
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
      ...(overrides.expiresAt !== undefined ? { expiresAt: overrides.expiresAt } : {}),
    },
    token,
  );
  return token;
}

async function makeLink(
  fixture: InterlinkFixture,
  input: {
    readonly targetWikiId?: string;
    readonly targetTenantId?: string;
    readonly targetAccess?: import('../../src/interlink/ports/interlink-port.ts').TargetEndAccess;
  } = {},
) {
  publishedPair(fixture);
  return expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: input.targetWikiId ?? 'wiki-B',
      direction: 'local_to_remote',
      ...(input.targetTenantId !== undefined ? { targetTenantId: input.targetTenantId } : {}),
      ...(input.targetAccess !== undefined ? { targetAccess: input.targetAccess } : {}),
    }),
  );
}

test('ILK-R-01: create-time capability targetAccess forbidden; target authority tenant/encryption verified; resolve verifies capability targetAccess', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const token = scriptCrossBinding(fixture, { targetReference: 'wiki-B' });
  // Explicit exact assertions (no dependency calls for either create-time capability refusal).
  const beforeCalls = JSON.stringify({
    auth: fixture.identity.authorizeCalls.length,
    catalog: fixture.catalog.calls.length,
    transport: fixture.transportAdapter.calls.length,
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createLiveLink({
        ctx: makeContext({ requestId: 'req-1', correlationId: 'corr-1' }),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
        targetAccess: { mode: 'capability', capabilityToken: token },
      }),
    {
      operation: 'createLiveLink',
      refusal: 'validation_error',
      field: 'targetAccess',
      expectNoDependencyCalls: true,
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
        query: { text: 'note' },
        targetAccess: { mode: 'capability', capabilityToken: token },
      }),
    {
      operation: 'createCopy',
      refusal: 'validation_error',
      field: 'targetAccess',
      expectNoDependencyCalls: true,
    },
  );
  assert.equal(
    JSON.stringify({
      auth: fixture.identity.authorizeCalls.length,
      catalog: fixture.catalog.calls.length,
      transport: fixture.transportAdapter.calls.length,
    }),
    beforeCalls,
  );

  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createLiveLink({
        ctx: makeContext({ requestId: 'req-3', correlationId: 'corr-3' }),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        direction: 'local_to_remote',
        targetAccess: {
          mode: 'authority',
          authority: authorityB({ wikiId: 'wiki-B', tenantId: 'tenant-C' }),
        },
      }),
    {
      operation: 'createLiveLink',
      refusal: 'wiki_not_found',
      subject: 'targetWikiId',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createLiveLink({
        ctx: makeContext({ requestId: 'req-4', correlationId: 'corr-4' }),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        direction: 'local_to_remote',
        targetAccess: {
          mode: 'authority',
          authority: authorityB({
            wikiId: 'wiki-B',
            tenantId: 'tenant-B',
            encryptionLevel: 'client_no_escrow',
          }),
        },
      }),
    {
      operation: 'createLiveLink',
      refusal: 'encryption_lift_required',
      subject: 'targetWikiId',
    },
  );

  // Create remote link, issue exact cross-tenant capability, resolve with capability targetAccess.
  const remoteFixture = makeInterlinkFixture();
  publishedPair(remoteFixture);
  remoteFixture.publication.publishPublicWiki('wiki-B');
  remoteFixture.transportAdapter.configureWiki('wiki-B', { published: true });
  const link = expectOk(
    await remoteFixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'r1', correlationId: 'c1' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      direction: 'local_to_remote',
    }),
  );
  const issued = expectOk(
    await remoteFixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'r2', correlationId: 'c2' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link.referenceId,
      targetTenantId: 'tenant-B',
      targetWikiId: 'wiki-B',
      targetReference: link.referenceId,
      bindingScope: 'interlink.reference',
    }),
  );
  if (issued.ownership !== 'cross_tenant') assert.fail('expected cross-tenant');
  const resolved = expectOk(
    await remoteFixture.interlink.resolveReference({
      ctx: makeContext({ requestId: 'r3', correlationId: 'c3' }),
      authority: authorityA(),
      referenceId: link.referenceId,
      targetAccess: { mode: 'capability', capabilityToken: issued.token },
    }),
  );
  assert.equal(resolved.referenceId, link.referenceId);
  const verifyCalls = remoteFixture.identity.verifyCrossCalls as Record<string, unknown>[];
  const lastVerify = verifyCalls.at(-1)!;
  assert.equal(lastVerify.targetTenantId, 'tenant-B');
  assert.equal(lastVerify.targetWikiId, 'wiki-B');
  assert.equal(lastVerify.targetReference, link.referenceId);
  assert.equal(lastVerify.scope, 'interlink.reference');

  remoteFixture.identity.setOverride('verifyCrossTenantCapabilityBinding', {
    ok: false,
    refusal: 'forbidden',
  });
  await expectInertRefused(
    remoteFixture,
    () =>
      remoteFixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'r4', correlationId: 'c4' }),
        authority: authorityA(),
        referenceId: link.referenceId,
        targetAccess: { mode: 'capability', capabilityToken: issued.token },
      }),
    { operation: 'resolveReference', refusal: 'forbidden', subject: 'referenceId' },
  );
  remoteFixture.identity.clearOverrides();
  await remoteFixture.identity.revokeCrossTenantCapabilityBinding({
    ctx: makeContext(),
    authority: authorityA(),
    sourceWikiId: 'wiki-A',
    bindingId: issued.binding.bindingId,
  });
  await expectInertRefused(
    remoteFixture,
    () =>
      remoteFixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'r5', correlationId: 'c5' }),
        authority: authorityA(),
        referenceId: link.referenceId,
        targetAccess: { mode: 'capability', capabilityToken: issued.token },
      }),
    { operation: 'resolveReference', refusal: 'capability_revoked', subject: 'referenceId' },
  );
});

test('ILK-R-02: fetchTargetAuthority is published-only and verifies exact capability binding', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  fixture.transportAdapter.setAuthority('wiki-B', authorityB());
  const token = scriptCrossBinding(fixture, { targetReference: 'reference-0001' });
  const base = {
    ctx: makeContext(),
    targetWikiId: 'wiki-B',
    targetTenantId: 'tenant-B',
    targetReference: 'reference-0001',
    capabilityToken: token,
    bindingScope: 'interlink.reference' as const,
  };

  fixture.transportAdapter.configureWiki('wiki-B', { published: false });
  const beforeUnpublished = fixture.transportAdapter.calls.length;
  await expectInertRefused(
    fixture,
    () => fixture.transport.fetchTargetAuthority(base),
    {
      operation: 'fetchTargetAuthority',
      refusal: 'not_published',
      subject: 'wiki-B',
    },
  );
  const unpublishedOps = fixture.transportAdapter.calls.slice(beforeUnpublished).map((c) => c.operation);
  assert.equal(unpublishedOps.includes('fetchTargetAuthority'), false);
  assert.equal(unpublishedOps.includes('getRemoteAvailability'), true);

  fixture.transportAdapter.configureWiki('wiki-B', {
    published: true,
    encryptionLevel: 'client_no_escrow',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchTargetAuthority({
        ...base,
        ctx: makeContext({ requestId: 'req-enc', correlationId: 'corr-enc' }),
      }),
    {
      operation: 'fetchTargetAuthority',
      refusal: 'encryption_lift_required',
      subject: 'wiki-B',
    },
  );
  fixture.transportAdapter.configureWiki('wiki-B', {
    published: true,
    encryptionLevel: 'public',
  });

  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchTargetAuthority({
        ...base,
        ctx: makeContext({ requestId: 'req-tenant', correlationId: 'corr-tenant' }),
        targetTenantId: 'tenant-other',
      }),
    {
      operation: 'fetchTargetAuthority',
      refusal: 'forbidden',
      subject: 'wiki-B',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchTargetAuthority({
        ...base,
        ctx: makeContext({ requestId: 'req-scope', correlationId: 'corr-scope' }),
        bindingScope: 'interlink.live_pull',
      }),
    {
      operation: 'fetchTargetAuthority',
      refusal: 'forbidden',
      subject: 'wiki-B',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchTargetAuthority({
        ...base,
        ctx: makeContext({ requestId: 'req-unissued', correlationId: 'corr-unissued' }),
        capabilityToken: 'tok-unissued-0001',
      }),
    {
      operation: 'fetchTargetAuthority',
      refusal: 'capability_invalid',
      field: 'capabilityToken',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchTargetAuthority({
        ...base,
        ctx: makeContext({ requestId: 'req-missing', correlationId: 'corr-missing' }),
        targetReference: undefined,
      } as never),
    {
      operation: 'fetchTargetAuthority',
      refusal: 'validation_error',
      field: 'targetReference',
    },
  );

  fixture.transportAdapter.setAuthority('wiki-B', authorityB({ wikiId: 'wiki-C' }));
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchTargetAuthority({
        ...base,
        ctx: makeContext({ requestId: 'req-wrong-wiki', correlationId: 'corr-wrong-wiki' }),
      }),
    {
      operation: 'fetchTargetAuthority',
      refusal: 'forbidden',
      subject: 'wiki-B',
    },
  );
  fixture.transportAdapter.setAuthority('wiki-B', authorityB());

  const callStart = fixture.transportAdapter.calls.length;
  const authority = expectOk(
    await fixture.transport.fetchTargetAuthority({
      ...base,
      ctx: makeContext({ requestId: 'req-ok', correlationId: 'corr-ok' }),
    }),
  );
  assert.equal(authority.wikiId, 'wiki-B');
  const ops = fixture.transportAdapter.calls.slice(callStart).map((c) => c.operation);
  assert.deepEqual(ops, ['getRemoteAvailability', 'checkPublicGate', 'fetchTargetAuthority']);
  const verifyCall = fixture.identity.verifyCrossCalls.at(-1) as Record<string, unknown>;
  assert.equal(verifyCall.targetTenantId, 'tenant-B');
  assert.equal(verifyCall.targetWikiId, 'wiki-B');
  assert.equal(verifyCall.targetReference, 'reference-0001');
  assert.equal(verifyCall.scope, 'interlink.reference');
});

test('ILK-R-03: change events are sanitized to exact shape and fail closed without cursor mutation', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  const base = {
    ctx: makeContext(),
    targetWikiId: 'wiki-B',
    limit: 10,
  };
  const good = { ...makeEvent('wiki-B', 1), extra: true } as never;
  const foreign = makeEvent('wiki-A', 1);
  const missingCursor = { ...makeEvent('wiki-B', 1), cursor: '' };
  const outOfOrder = [makeEvent('wiki-B', 2), makeEvent('wiki-B', 1)];
  for (const [index, events] of [foreign, missingCursor, outOfOrder].entries()) {
    fixture.transportAdapter.scriptChangeBatch('wiki-B', undefined, {
      events: (Array.isArray(events) ? events : [events]) as never,
      nextCursor: 'cur-9' as never,
      hasMore: false,
    });
    await expectInertRefused(
      fixture,
      () =>
        fixture.transport.fetchPublishedChanges({
          ...base,
          ctx: makeContext({ requestId: `req-${index}`, correlationId: `corr-${index}` }),
        }),
      {
        operation: 'fetchPublishedChanges',
        refusal: 'internal_error',
        field: 'events',
        subject: 'wiki-B',
      },
    );
  }
  fixture.transportAdapter.scriptChangeBatch('wiki-B', undefined, {
    events: [good],
    nextCursor: 'cur-1' as never,
    hasMore: false,
  });
  await expectInertRefused(
    fixture,
    () => fixture.transport.fetchPublishedChanges(base),
    {
      operation: 'fetchPublishedChanges',
      refusal: 'internal_error',
      field: 'events',
      subject: 'wiki-B',
    },
  );

  // Local publication malformed event fails closed and does not advance the cursor.
  const serviceFixture = makeInterlinkFixture();
  publishedPair(serviceFixture);
  const link = expectOk(
    await serviceFixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  serviceFixture.publication.scriptChanges('wiki-A', undefined, {
    ok: true,
    value: batchOf('wiki-A', [makeEvent('wiki-X', 1)], 'cur-1' as never),
  });
  await expectInertRefused(
    serviceFixture,
    () =>
      serviceFixture.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
        end: 'source',
      }),
    {
      operation: 'pullLiveUpdate',
      refusal: 'internal_error',
      field: 'events',
      subject: 'referenceId',
    },
  );
  assert.equal(
    serviceFixture.store.getReference('tenant-A', link.referenceId)?.liveLink?.source.cursor,
    null,
  );

  // Monotonic cursor: valid batch, duplicate suppressed, next higher sequence advances.
  serviceFixture.publication.scriptChanges('wiki-A', undefined, {
    ok: true,
    value: batchOf('wiki-A', [makeEvent('wiki-A', 1), makeEvent('wiki-A', 2)], 'cur-2' as never),
  });
  const first = expectOk(
    await serviceFixture.interlink.pullLiveUpdate({
      ctx: makeContext({ requestId: 'r1', correlationId: 'c1' }),
      authority: authorityA(),
      referenceId: link.referenceId,
      end: 'source',
    }),
  );
  assert.equal(first.nextCursor, 'cur-2');
  serviceFixture.publication.scriptChanges('wiki-A', 'cur-2' as never, {
    ok: true,
    value: batchOf('wiki-A', [makeEvent('wiki-A', 2)], 'cur-2' as never),
  });
  const duplicate = expectOk(
    await serviceFixture.interlink.pullLiveUpdate({
      ctx: makeContext({ requestId: 'r2', correlationId: 'c2' }),
      authority: authorityA(),
      referenceId: link.referenceId,
      end: 'source',
    }),
  );
  assert.equal(duplicate.deliveries.length, 0);
  assert.equal(duplicate.nextCursor, 'cur-2');
  serviceFixture.publication.scriptChanges('wiki-A', 'cur-2' as never, {
    ok: true,
    value: batchOf('wiki-A', [makeEvent('wiki-A', 3)], 'cur-3' as never),
  });
  const next = expectOk(
    await serviceFixture.interlink.pullLiveUpdate({
      ctx: makeContext({ requestId: 'r3', correlationId: 'c3' }),
      authority: authorityA(),
      referenceId: link.referenceId,
      end: 'source',
    }),
  );
  assert.equal(next.nextCursor, 'cur-3');
});

test('ILK-R-04: remote copy continuation rejects truncation/inconsistent hasMore without mutation', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  fixture.transportAdapter.scriptCatalogPage('wiki-B', undefined, {
    items: [makeItem('item-1')],
    nextCursor: 'cat-cur-2' as never,
    hasMore: true,
  });
  const copy = expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
      limit: 5,
    }),
  );
  fixture.transportAdapter.scriptCatalogPage('wiki-B', 'cat-cur-2', {
    items: [makeItem('item-2')],
    nextCursor: null,
    hasMore: true,
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.continueCopy({
        ctx: makeContext({ requestId: 'r2', correlationId: 'c2' }),
        authority: authorityA(),
        referenceId: copy.referenceId,
      }),
    {
      operation: 'continueCopy',
      refusal: 'internal_error',
      subject: 'targetWikiId',
    },
  );
  fixture.transportAdapter.scriptCatalogPage('wiki-B', 'cat-cur-2', {
    items: [makeItem('item-2')],
    nextCursor: 'cat-cur-3' as never,
    hasMore: false,
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.continueCopy({
        ctx: makeContext({ requestId: 'r3', correlationId: 'c3' }),
        authority: authorityA(),
        referenceId: copy.referenceId,
      }),
    {
      operation: 'continueCopy',
      refusal: 'internal_error',
      subject: 'targetWikiId',
    },
  );
  assert.deepEqual(
    fixture.store.getReference('tenant-A', copy.referenceId)?.copy?.items.map((i) => i.itemId),
    ['item-1'],
  );
});

test('ILK-R-05: hanging dependency/mutation time out; slow successful mutation is not refused post-hoc', async () => {
  const readFixture = makeInterlinkFixture();
  publishedPair(readFixture);
  readFixture.timeout.raceMs = 10;
  (
    readFixture.publication as unknown as {
      getPublicationTombstone: (input: unknown) => Promise<never>;
    }
  ).getPublicationTombstone = () => new Promise<never>(() => {});
  await expectInertRefused(
    readFixture,
    () =>
      readFixture.interlink.createLiveLink({
        ctx: makeContext(),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
      }),
    {
      operation: 'createLiveLink',
      refusal: 'upstream_unavailable',
      subject: 'sourceWikiId',
    },
  );

  const transportHang = makeInterlinkFixture();
  transportHang.timeout.raceMs = 10;
  (transportHang.transportAdapter as unknown as {
    fetchPublishedCatalogPage: (input: unknown) => Promise<never>;
  }).fetchPublishedCatalogPage = () => new Promise<never>(() => {});
  await expectInertRefused(
    transportHang,
    () =>
      transportHang.transport.fetchPublishedCatalogPage({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 5,
      }),
    {
      operation: 'fetchPublishedCatalogPage',
      refusal: 'upstream_unavailable',
      subject: 'wiki-B',
    },
  );

  const hangFixture = makeInterlinkFixture();
  publishedPair(hangFixture);
  const link = expectOk(
    await hangFixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  (hangFixture.identity as unknown as {
    issueCapabilityGrant: (input: unknown) => Promise<never>;
  }).issueCapabilityGrant = () => new Promise<never>(() => {});
  hangFixture.timeout.raceMs = 10;
  await expectInertRefused(
    hangFixture,
    () =>
      hangFixture.interlink.issueCapabilityLinkGrant({
        ctx: makeContext({ requestId: 'req-hang', correlationId: 'corr-hang' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        referenceId: link.referenceId,
      }),
    {
      operation: 'issueCapabilityLinkGrant',
      refusal: 'upstream_unavailable',
      subject: 'wikiId',
    },
  );
  const hangLog = hangFixture.logs.at(-1)!;
  assert.equal(hangLog.detail.identityOutcome, 'unknown');
  assert.equal(hangFixture.store.listBindings('tenant-A', 'wiki-A').length, 0);

  const slowFixture = makeInterlinkFixture();
  publishedPair(slowFixture);
  const slowLink = expectOk(
    await slowFixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const originalIssue = slowFixture.identity.issueCapabilityGrant.bind(slowFixture.identity);
  const mutableIdentity = slowFixture.identity as unknown as {
    issueCapabilityGrant: typeof slowFixture.identity.issueCapabilityGrant;
  };
  mutableIdentity.issueCapabilityGrant = async (input) => {
    slowFixture.clock.advanceSeconds(getLimitNumber('request_timeout_seconds') + 1);
    return originalIssue(input);
  };
  const slowIssued = expectOk(
    await slowFixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'req-slow', correlationId: 'corr-slow' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: slowLink.referenceId,
    }),
  );
  assert.equal(slowIssued.ownership, 'source_owned');
  assert.equal(slowFixture.store.listBindings('tenant-A', 'wiki-A').length, 1);
});

test('ILK-R-06: rate limiting applies to non-create operations after authorization, keyed by verified authority', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.rateLimiter.deny = true;
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listReferences({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
      }),
    { operation: 'listReferences', refusal: 'rate_limited', subject: 'wikiId' },
  );
  assert.equal(fixture.identity.authorizeCalls.length, 1);
  assert.equal(fixture.rateLimiter.calls.length, 1);
  assert.equal(
    fixture.rateLimiter.calls[0]?.key,
    'listReferences|tenant-A|wiki-A|account-A',
  );
  assert.equal(fixture.publication.authorityGateCalls.length, 0);

  const orderFixture = makeInterlinkFixture();
  publishedPair(orderFixture);
  orderFixture.rateLimiter.deny = true;
  orderFixture.identity.denyAction('wiki-A', 'wiki.read');
  await expectInertRefused(
    orderFixture,
    () =>
      orderFixture.interlink.listReferences({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
      }),
    { operation: 'listReferences', refusal: 'forbidden', subject: 'wikiId' },
  );
  assert.equal(orderFixture.rateLimiter.calls.length, 0);

  const keyFixture = makeInterlinkFixture();
  publishedPair(keyFixture);
  keyFixture.rateLimiter.maxPerKey = 1;
  expectOk(
    await keyFixture.interlink.listReferences({
      ctx: makeContext({ requestId: 'r1', correlationId: 'c1' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  await expectInertRefused(
    keyFixture,
    () =>
      keyFixture.interlink.listReferences({
        ctx: makeContext({ requestId: 'r2-varied', correlationId: 'c2-varied' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
      }),
    { operation: 'listReferences', refusal: 'rate_limited', subject: 'wikiId' },
  );
  expectOk(
    await keyFixture.interlink.listReferences({
      ctx: makeContext({ requestId: 'r3', correlationId: 'c3' }),
      authority: authorityA({ principalId: 'account-other' }),
      wikiId: 'wiki-A',
    }),
  );
});

test('ILK-R-07: keyset pagination survives purged/tombstoned rows across pages', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.publication.publishPublicWiki('wiki-C');
  fixture.publication.publishPublicWiki('wiki-D');
  const ref1 = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'r1', correlationId: 'c1' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const ref2 = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'r2', correlationId: 'c2' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-C',
      direction: 'local_to_remote',
    }),
  );
  const ref3 = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'r3', correlationId: 'c3' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-D',
      direction: 'local_to_remote',
    }),
  );
  fixture.publication.closeWiki('wiki-C');
  const p1 = expectOk(
    await fixture.interlink.revalidateReferences({
      ctx: makeContext({ requestId: 'rv1', correlationId: 'cv1' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 1,
    }),
  );
  assert.deepEqual(
    p1.items.map((i) => [i.referenceId, i.state]),
    [[ref1.referenceId, 'active']],
  );
  assert.ok(p1.nextCursor);
  const p2 = expectOk(
    await fixture.interlink.revalidateReferences({
      ctx: makeContext({ requestId: 'rv2', correlationId: 'cv2' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 1,
      cursor: p1.nextCursor!,
    }),
  );
  assert.deepEqual(
    p2.items.map((i) => [i.referenceId, i.state]),
    [[ref2.referenceId, 'tombstoned']],
  );
  assert.ok(p2.nextCursor);
  const p3 = expectOk(
    await fixture.interlink.revalidateReferences({
      ctx: makeContext({ requestId: 'rv3', correlationId: 'cv3' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 1,
      cursor: p2.nextCursor!,
    }),
  );
  assert.deepEqual(
    p3.items.map((i) => [i.referenceId, i.state]),
    [[ref3.referenceId, 'active']],
  );

  // Purge between pages: page 1 then advance window and continue with cursor.
  const purgeFixture = makeInterlinkFixture();
  publishedPair(purgeFixture);
  purgeFixture.publication.publishPublicWiki('wiki-C');
  const first = expectOk(
    await purgeFixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'q1', correlationId: 'qc1' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const second = expectOk(
    await purgeFixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'q2', correlationId: 'qc2' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-C',
      direction: 'local_to_remote',
    }),
  );
  const pagedList1 = expectOk(
    await purgeFixture.interlink.listReferences({
      ctx: makeContext({ requestId: 'l1', correlationId: 'lc1' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 1,
    }),
  );
  assert.deepEqual(pagedList1.items.map((i) => i.referenceId), [first.referenceId]);
  assert.ok(pagedList1.nextCursor);
  // Tombstone and purge the first row while retaining the cursor.
  purgeFixture.publication.closeWiki('wiki-B');
  await expectRefused(
    purgeFixture,
    () =>
      purgeFixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'res', correlationId: 'resc' }),
        authority: authorityA(),
        referenceId: first.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  purgeFixture.clock.advanceDays(30);
  expectOk(
    await purgeFixture.interlink.revalidateReferences({
      ctx: makeContext({ requestId: 'purge', correlationId: 'purgec' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 10,
    }),
  );
  assert.equal(purgeFixture.store.getReference('tenant-A', first.referenceId), undefined);
  const pagedList2 = expectOk(
    await purgeFixture.interlink.listReferences({
      ctx: makeContext({ requestId: 'l2', correlationId: 'lc2' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 1,
      cursor: pagedList1.nextCursor!,
    }),
  );
  assert.deepEqual(pagedList2.items.map((i) => i.referenceId), [second.referenceId]);

  // Revalidation purges a due tombstone without shifting the next page.
  const purgeRef2 = expectOk(
    await purgeFixture.interlink.revalidateReferences({
      ctx: makeContext({ requestId: 'rv-p1', correlationId: 'rvp1' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 1,
    }),
  );
  assert.equal(purgeRef2.items[0]?.referenceId, second.referenceId);
});

test('ILK-R-08: grants are not issued or listed for closed references', async () => {
  const issueFixture = makeInterlinkFixture();
  const issueLink = await makeLink(issueFixture);
  issueFixture.publication.closeWiki('wiki-B');
  await expectRefused(
    issueFixture,
    () =>
      issueFixture.interlink.issueCapabilityLinkGrant({
        ctx: makeContext({ requestId: 'i1', correlationId: 'ic1' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        referenceId: issueLink.referenceId,
      }),
    {
      operation: 'issueCapabilityLinkGrant',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  assert.equal(issueFixture.identity.issueGrantCalls.length, 0);
  assert.equal(
    issueFixture.store.getReference('tenant-A', issueLink.referenceId)?.state,
    'tombstoned',
  );

  const listFixture = makeInterlinkFixture();
  const listLink = await makeLink(listFixture);
  expectOk(
    await listFixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'i2', correlationId: 'ic2' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: listLink.referenceId,
    }),
  );
  listFixture.publication.closeWiki('wiki-B');
  const listed = expectOk(
    await listFixture.interlink.listCapabilityLinkGrants({
      ctx: makeContext({ requestId: 'l1', correlationId: 'lc1' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(listed.items.length, 0);
  assert.equal(
    listFixture.store.getReference('tenant-A', listLink.referenceId)?.state,
    'tombstoned',
  );
});

test('ILK-R-09/R-16: canonical event row/byte bounds, no misleading classification, canonical refusal only', async () => {
  const event = makeEvent('wiki-B', 1);
  const rowsLimited = validatePublishedChangeEvents({
    rawEvents: [event, { ...makeEvent('wiki-B', 2) }, { ...makeEvent('wiki-B', 3) }],
    expectedWikiId: 'wiki-B',
    limits: {
      publicationEventLogRowsMax: () => 2,
      publicationEventLogBytesMax: () => 100_000,
      jsonRequestBodyBytesMax: () => 65_536,
    },
  });
  assert.equal(rowsLimited.ok, false);
  if (!rowsLimited.ok) {
    assert.equal(rowsLimited.refusal, 'payload_too_large');
    assert.equal(rowsLimited.field, 'events');
    assert.equal(mapEventValidationFailure(rowsLimited, 'wiki-B').refusal, 'payload_too_large');
  }
  const bytesLimited = validatePublishedChangeEvents({
    rawEvents: [makeEvent('wiki-B', 1), makeEvent('wiki-B', 2)],
    expectedWikiId: 'wiki-B',
    limits: {
      publicationEventLogRowsMax: () => 100,
      publicationEventLogBytesMax: () => 80,
      jsonRequestBodyBytesMax: () => 200,
    },
  });
  assert.equal(bytesLimited.ok, false);
  if (!bytesLimited.ok) {
    assert.equal(bytesLimited.refusal, 'payload_too_large');
    assert.equal(bytesLimited.field, 'events');
  }
  const malformed = validatePublishedChangeEvents({
    rawEvents: [{ ...makeEvent('wiki-B', 1), extra: 1 }],
    expectedWikiId: 'wiki-B',
    limits: {
      publicationEventLogRowsMax: () => 100,
      publicationEventLogBytesMax: () => 100_000,
      jsonRequestBodyBytesMax: () => 200,
    },
  });
  assert.equal(malformed.ok, false);
  if (!malformed.ok) {
    assert.equal(mapEventValidationFailure(malformed, 'wiki-B').refusal, 'internal_error');
  }

  const fixture = makeInterlinkFixture();
  assert.equal(
    typeof (fixture.composition.eventBounds as unknown as { classifyCursorRefusal?: unknown })
      .classifyCursorRefusal,
    'undefined',
  );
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
  fixture.publication.scriptChanges('wiki-A', undefined, {
    ok: false,
    refusal: 'resync_required',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
        end: 'source',
      }),
    {
      operation: 'pullLiveUpdate',
      refusal: 'resync_required',
      subject: 'referenceId',
    },
  );
  assert.equal(
    fixture.store.getReference('tenant-A', link.referenceId)?.liveLink?.source.cursor,
    null,
  );

  // Hostile dependency refusal outside the declared unions maps to internal_error.
  const hostile = makeInterlinkFixture();
  publishedPair(hostile);
  (
    hostile.publication as unknown as {
      checkPublicationGate: (input: unknown) => Promise<unknown>;
    }
  ).checkPublicationGate = async () => ({
    ok: false,
    refusal: 'snapshot_conflict',
    subject: 'wiki-A',
  });
  await expectInertRefused(
    hostile,
    () =>
      hostile.interlink.createLiveLink({
        ctx: makeContext(),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
      }),
    {
      operation: 'createLiveLink',
      refusal: 'internal_error',
      subject: 'sourceWikiId',
    },
  );

  // Kinds arrays larger than the old invented cap are accepted when body-bounded.
  const kindsFixture = makeInterlinkFixture();
  publishedPair(kindsFixture);
  const manyKinds = Array.from({ length: 24 }, () => 'document' as const);
  expectOk(
    await kindsFixture.interlink.createCopy({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { kinds: manyKinds },
    }),
  );
});

test('ILK-R-10: copy pages validate wiki/limit/payload/dedup and enforce max pages/bytes', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.catalog.scriptPage('wiki-B', undefined, {
    ok: true,
    value: {
      wikiId: 'wiki-X',
      tier: 'public',
      items: [],
      total: 0,
    },
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ctx: makeContext({ requestId: 'w1', correlationId: 'wc1' }),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
        query: { text: 'note' },
      }),
    {
      operation: 'createCopy',
      refusal: 'internal_error',
      subject: 'targetWikiId',
    },
  );
  fixture.catalog.scriptPage('wiki-B', undefined, {
    ok: true,
    value: {
      wikiId: 'wiki-B',
      tier: 'public',
      items: [makeItem('i1'), makeItem('i2')],
      total: 2,
    },
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ctx: makeContext({ requestId: 'w2', correlationId: 'wc2' }),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
        query: { text: 'note' },
        limit: 1,
      }),
    {
      operation: 'createCopy',
      refusal: 'payload_too_large',
      field: 'items',
      subject: 'targetWikiId',
    },
  );
  fixture.catalog.scriptPage('wiki-B', undefined, {
    ok: true,
    value: {
      wikiId: 'wiki-B',
      tier: 'public',
      items: [
        makeItem('big', {
          payload: { title: 'x'.repeat(getLimitNumber('json_request_body_bytes_max') + 10) },
        }),
      ],
      total: 1,
    },
  });
  const bigItemCopy = expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext({ requestId: 'w3', correlationId: 'wc3' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  assert.equal(bigItemCopy.copy?.items.length, 1);
  assert.equal(
    (bigItemCopy.copy?.items[0]?.payload.title as string).length,
    getLimitNumber('json_request_body_bytes_max') + 10,
  );

  const dedupFixture = makeInterlinkFixture();
  publishedPair(dedupFixture);
  dedupFixture.catalog.scriptPage('wiki-B', undefined, {
    ok: true,
    value: {
      wikiId: 'wiki-B',
      tier: 'public',
      items: [makeItem('item-1'), makeItem('item-1')],
      total: 2,
      nextCursor: 'cat-cur-2' as never,
    },
  });
  dedupFixture.catalog.scriptPage('wiki-B', 'cat-cur-2', {
    ok: true,
    value: {
      wikiId: 'wiki-B',
      tier: 'public',
      items: [makeItem('item-1'), makeItem('item-2')],
      total: 2,
    },
  });
  const copy = expectOk(
    await dedupFixture.interlink.createCopy({
      ctx: makeContext({ requestId: 'd1', correlationId: 'dc1' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
      limit: 5,
    }),
  );
  assert.deepEqual(copy.copy?.items.map((i) => i.itemId), ['item-1']);
  const continued = expectOk(
    await dedupFixture.interlink.continueCopy({
      ctx: makeContext({ requestId: 'd2', correlationId: 'dc2' }),
      authority: authorityA(),
      referenceId: copy.referenceId,
      limit: 5,
    }),
  );
  assert.deepEqual(continued.copy?.items.map((i) => i.itemId), ['item-1', 'item-2']);
  assert.deepEqual(dedupFixture.store.getCopyProgress('tenant-A', copy.referenceId), {
    pages: 2,
    bytes: dedupFixture.store.getCopyProgress('tenant-A', copy.referenceId)!.bytes,
  });

  const pagesFixture = makeInterlinkFixture();
  publishedPair(pagesFixture);
  pagesFixture.catalog.scriptPage('wiki-B', undefined, {
    ok: true,
    value: {
      wikiId: 'wiki-B',
      tier: 'public',
      items: [makeItem('item-1')],
      total: 1,
      nextCursor: 'cat-cur-2' as never,
    },
  });
  const pagedCopy = expectOk(
    await pagesFixture.interlink.createCopy({
      ctx: makeContext({ requestId: 'p1', correlationId: 'pc1' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  pagesFixture.store.saveCopyProgress('tenant-A', pagedCopy.referenceId, {
    pages: pagesFixture.composition.limits.copyMaxPages(),
    bytes: 10,
  });
  const catalogCallsBefore = pagesFixture.catalog.calls.length;
  await expectInertRefused(
    pagesFixture,
    () =>
      pagesFixture.interlink.continueCopy({
        ctx: makeContext({ requestId: 'p2', correlationId: 'pc2' }),
        authority: authorityA(),
        referenceId: pagedCopy.referenceId,
      }),
    {
      operation: 'continueCopy',
      refusal: 'payload_too_large',
      field: 'pages',
      subject: 'referenceId',
    },
  );
  assert.equal(pagesFixture.catalog.calls.length, catalogCallsBefore);
  pagesFixture.store.saveCopyProgress('tenant-A', pagedCopy.referenceId, {
    pages: 1,
    bytes: pagesFixture.composition.limits.copyMaxBytes(),
  });
  await expectInertRefused(
    pagesFixture,
    () =>
      pagesFixture.interlink.continueCopy({
        ctx: makeContext({ requestId: 'p3', correlationId: 'pc3' }),
        authority: authorityA(),
        referenceId: pagedCopy.referenceId,
      }),
    {
      operation: 'continueCopy',
      refusal: 'payload_too_large',
      field: 'bytes',
      subject: 'referenceId',
    },
  );
  assert.equal(pagesFixture.catalog.calls.length, catalogCallsBefore);

  // Transport catalog pages reject oversized item lists and wrong wiki ids.
  const transportFixture = makeInterlinkFixture();
  transportFixture.transportAdapter.configureWiki('wiki-B', { published: true });
  transportFixture.transportAdapter.scriptCatalogPage('wiki-B', undefined, {
    items: [makeItem('item-1'), makeItem('item-2')],
    nextCursor: null,
    hasMore: false,
  });
  await expectInertRefused(
    transportFixture,
    () =>
      transportFixture.transport.fetchPublishedCatalogPage({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 1,
      }),
    {
      operation: 'fetchPublishedCatalogPage',
      refusal: 'payload_too_large',
      field: 'items',
      subject: 'wiki-B',
    },
  );
  transportFixture.transportAdapter.scriptCatalogPage('wiki-B', undefined, {
    items: [makeItem('item-1')],
    nextCursor: null,
    hasMore: false,
  });
  transportFixture.transportAdapter.setHooks({
    afterCall: (operation, _input, outcome) => {
      if (operation === 'fetchPublishedCatalogPage' && outcome && typeof outcome === 'object') {
        const value = (outcome as { value?: { targetWikiId?: string } }).value;
        if (value) value.targetWikiId = 'wiki-X';
      }
    },
  });
  await expectInertRefused(
    transportFixture,
    () =>
      transportFixture.transport.fetchPublishedCatalogPage({
        ctx: makeContext({ requestId: 't2', correlationId: 'tc2' }),
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 1,
      }),
    {
      operation: 'fetchPublishedCatalogPage',
      refusal: 'internal_error',
      subject: 'wiki-B',
    },
  );
});

test('ILK-R-11: external identity mutation compensation and partial-failure reconciliation', async () => {
  let failBinding = false;
  const fixture = makeInterlinkFixture({
    storeHooks: {
      shouldFail: (ctx) => failBinding && ctx.point === 'save_binding',
    },
  });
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
  failBinding = true;
  await expectRefused(
    fixture,
    () =>
      fixture.interlink.issueCapabilityLinkGrant({
        ctx: makeContext({ requestId: 'i1', correlationId: 'ic1' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        referenceId: link.referenceId,
      }),
    {
      operation: 'issueCapabilityLinkGrant',
      refusal: 'internal_error',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  assert.equal(fixture.identity.issueGrantCalls.length, 1);
  assert.equal(fixture.identity.revokeGrantCalls.length, 1);
  assert.equal(fixture.identity.grantsById.get('grant-0001')?.state, 'revoked');
  assert.equal(fixture.store.listBindings('tenant-A', 'wiki-A').length, 0);
  assert.equal(fixture.logs.at(-1)?.detail.compensation, 'revoked');
  assert.equal(JSON.stringify(fixture.logs).includes('tok-valid-0001'), false);

  // Cross-tenant issue compensation.
  const crossFixture = makeInterlinkFixture({
    storeHooks: {
      shouldFail: (ctx) => failBinding && ctx.point === 'save_binding',
    },
  });
  publishedPair(crossFixture);
  crossFixture.transportAdapter.configureWiki('wiki-B', { published: true });
  const crossLink = expectOk(
    await crossFixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'x0', correlationId: 'xc0' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      direction: 'local_to_remote',
    }),
  );
  await expectRefused(
    crossFixture,
    () =>
      crossFixture.interlink.issueCapabilityLinkGrant({
        ctx: makeContext({ requestId: 'x1', correlationId: 'xc1' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        referenceId: crossLink.referenceId,
        targetTenantId: 'tenant-B',
        targetWikiId: 'wiki-B',
        targetReference: crossLink.referenceId,
        bindingScope: 'interlink.reference',
      }),
    {
      operation: 'issueCapabilityLinkGrant',
      refusal: 'internal_error',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  assert.equal(crossFixture.identity.issueCrossCalls.length, 1);
  assert.equal(crossFixture.identity.revokeCrossCalls.length, 1);
  assert.equal(crossFixture.store.listBindings('tenant-A', 'wiki-A').length, 0);

  // Revoke grant: identity success then store failure is explicitly partial and retryable.
  failBinding = false;
  const revokeFixture = makeInterlinkFixture({
    storeHooks: {
      shouldFail: (ctx) => failBinding && ctx.point === 'save_binding',
    },
  });
  publishedPair(revokeFixture);
  const revokeLink = expectOk(
    await revokeFixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'v0', correlationId: 'vc0' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const issued = expectOk(
    await revokeFixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'v1', correlationId: 'vc1' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: revokeLink.referenceId,
    }),
  );
  if (issued.ownership !== 'source_owned') assert.fail('expected source-owned');
  failBinding = true;
  await expectRefused(
    revokeFixture,
    () =>
      revokeFixture.interlink.revokeCapabilityLinkGrant({
        ctx: makeContext({ requestId: 'v2', correlationId: 'vc2' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        bindingId: issued.binding.bindingId,
      }),
    {
      operation: 'revokeCapabilityLinkGrant',
      refusal: 'internal_error',
      subject: 'bindingId',
      allowMutation: true,
    },
  );
  assert.equal(revokeFixture.logs.at(-1)?.detail.partial, 'identity_revoked');
  assert.equal(revokeFixture.logs.at(-1)?.detail.reconciliation, 'required');
  failBinding = false;
  const revokeRetry = expectOk(
    await revokeFixture.interlink.revokeCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'v3', correlationId: 'vc3' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      bindingId: issued.binding.bindingId,
    }),
  );
  assert.equal(revokeRetry.state, 'revoked');

  // Multi-binding revokeLiveLink persists revoked prefix and reports partial failure on retry.
  const multiFixture = makeInterlinkFixture();
  publishedPair(multiFixture);
  const multiLink = expectOk(
    await multiFixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'm0', correlationId: 'mc0' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  for (const n of [1, 2]) {
    expectOk(
      await multiFixture.interlink.issueCapabilityLinkGrant({
        ctx: makeContext({ requestId: `m${n}`, correlationId: `mc${n}` }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        referenceId: multiLink.referenceId,
      }),
    );
  }
  const originalRevoke = multiFixture.identity.revokeCapabilityGrant.bind(multiFixture.identity);
  let revokeCount = 0;
  const mutableIdentity = multiFixture.identity as unknown as {
    revokeCapabilityGrant: typeof multiFixture.identity.revokeCapabilityGrant;
  };
  mutableIdentity.revokeCapabilityGrant = async (input) => {
    revokeCount += 1;
    if (revokeCount === 2) {
      return { ok: false, refusal: 'upstream_unavailable' };
    }
    return originalRevoke(input);
  };
  await expectRefused(
    multiFixture,
    () =>
      multiFixture.interlink.revokeLiveLink({
        ctx: makeContext({ requestId: 'm3', correlationId: 'mc3' }),
        authority: authorityA(),
        referenceId: multiLink.referenceId,
      }),
    {
      operation: 'revokeLiveLink',
      refusal: 'upstream_unavailable',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  assert.equal(multiFixture.logs.at(-1)?.detail.partial, 'revoked_prefix_persisted');
  const storedBindings = multiFixture.store
    .listBindings('tenant-A', 'wiki-A')
    .filter((entry) => entry.binding.referenceId === multiLink.referenceId);
  assert.deepEqual(
    storedBindings.map((entry) => entry.binding.state).sort(),
    ['active', 'revoked'],
  );
  assert.equal(
    multiFixture.store.getReference('tenant-A', multiLink.referenceId)?.state,
    'active',
  );
  mutableIdentity.revokeCapabilityGrant = originalRevoke;
  const finalRevoke = expectOk(
    await multiFixture.interlink.revokeLiveLink({
      ctx: makeContext({ requestId: 'm4', correlationId: 'mc4' }),
      authority: authorityA(),
      referenceId: multiLink.referenceId,
    }),
  );
  assert.equal(finalRevoke.state, 'revoked');
  assert.equal(
    multiFixture.store
      .listBindings('tenant-A', 'wiki-A')
      .filter((entry) => entry.binding.referenceId === multiLink.referenceId)
      .every((entry) => entry.binding.state === 'revoked'),
    true,
  );
});

test('ILK-R-12: authorization runs first and forged caller encryptionLevel is ignored across operations', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.publication.publishPublicWiki('wiki-C');
  const link = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'r0', correlationId: 'c0' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const copy = expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext({ requestId: 'r1', correlationId: 'c1' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  const binding = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'r2', correlationId: 'c2' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link.referenceId,
    }),
  );
  if (binding.ownership !== 'source_owned') assert.fail('expected source-owned');
  fixture.publication.configureWiki('wiki-A', {
    published: true,
    available: true,
    tombstoned: false,
    encryptionLevel: 'client_no_escrow',
  });
  const forged = authorityA({ encryptionLevel: 'public' });
  const cases: {
    readonly operation: string;
    readonly subject: string;
    readonly call: () => Promise<import('../../src/interlink/ports/interlink-port.ts').Outcome<unknown>>;
  }[] = [
    {
      operation: 'createLiveLink',
      subject: 'sourceWikiId',
      call: () =>
        fixture.interlink.createLiveLink({
          ctx: makeContext({ requestId: 'e1', correlationId: 'ec1' }),
          authority: forged,
          sourceWikiId: 'wiki-A',
          targetWikiId: 'wiki-B',
          direction: 'local_to_remote',
        }),
    },
    {
      operation: 'createCopy',
      subject: 'sourceWikiId',
      call: () =>
        fixture.interlink.createCopy({
          ctx: makeContext({ requestId: 'e2', correlationId: 'ec2' }),
          authority: forged,
          sourceWikiId: 'wiki-A',
          targetWikiId: 'wiki-B',
          direction: 'local_to_remote',
          query: { text: 'note' },
        }),
    },
    {
      operation: 'resolveReference',
      subject: 'wiki-A',
      call: () =>
        fixture.interlink.resolveReference({
          ctx: makeContext({ requestId: 'e3', correlationId: 'ec3' }),
          authority: forged,
          referenceId: link.referenceId,
        }),
    },
    {
      operation: 'continueCopy',
      subject: 'wiki-A',
      call: () =>
        fixture.interlink.continueCopy({
          ctx: makeContext({ requestId: 'e4', correlationId: 'ec4' }),
          authority: forged,
          referenceId: copy.referenceId,
        }),
    },
    {
      operation: 'pullLiveUpdate',
      subject: 'wiki-A',
      call: () =>
        fixture.interlink.pullLiveUpdate({
          ctx: makeContext({ requestId: 'e5', correlationId: 'ec5' }),
          authority: forged,
          referenceId: link.referenceId,
          end: 'source',
        }),
    },
    {
      operation: 'resyncLiveLink',
      subject: 'wiki-A',
      call: () =>
        fixture.interlink.resyncLiveLink({
          ctx: makeContext({ requestId: 'e6', correlationId: 'ec6' }),
          authority: forged,
          referenceId: link.referenceId,
        }),
    },
    {
      operation: 'revokeLiveLink',
      subject: 'wiki-A',
      call: () =>
        fixture.interlink.revokeLiveLink({
          ctx: makeContext({ requestId: 'e7', correlationId: 'ec7' }),
          authority: forged,
          referenceId: link.referenceId,
        }),
    },
    {
      operation: 'revalidateReferences',
      subject: 'wikiId',
      call: () =>
        fixture.interlink.revalidateReferences({
          ctx: makeContext({ requestId: 'e8', correlationId: 'ec8' }),
          authority: forged,
          wikiId: 'wiki-A',
        }),
    },
    {
      operation: 'issueCapabilityLinkGrant',
      subject: 'wikiId',
      call: () =>
        fixture.interlink.issueCapabilityLinkGrant({
          ctx: makeContext({ requestId: 'e9', correlationId: 'ec9' }),
          authority: forged,
          wikiId: 'wiki-A',
          referenceId: link.referenceId,
        }),
    },
    {
      operation: 'revokeCapabilityLinkGrant',
      subject: 'wikiId',
      call: () =>
        fixture.interlink.revokeCapabilityLinkGrant({
          ctx: makeContext({ requestId: 'e10', correlationId: 'ec10' }),
          authority: forged,
          wikiId: 'wiki-A',
          bindingId: binding.binding.bindingId,
        }),
    },
    {
      operation: 'listReferences',
      subject: 'wikiId',
      call: () =>
        fixture.interlink.listReferences({
          ctx: makeContext({ requestId: 'e11', correlationId: 'ec11' }),
          authority: forged,
          wikiId: 'wiki-A',
        }),
    },
    {
      operation: 'listCapabilityLinkGrants',
      subject: 'wikiId',
      call: () =>
        fixture.interlink.listCapabilityLinkGrants({
          ctx: makeContext({ requestId: 'e12', correlationId: 'ec12' }),
          authority: forged,
          wikiId: 'wiki-A',
        }),
    },
  ];
  for (const entry of cases) {
    await expectInertRefused(fixture, entry.call, {
      operation: entry.operation,
      refusal: 'encryption_lift_required',
      subject: entry.subject,
    });
  }

  // Identity revalidation refusal + rate limit deny: authorization wins and rate limiter is not called.
  const authFixture = makeInterlinkFixture();
  publishedPair(authFixture);
  authFixture.rateLimiter.deny = true;
  authFixture.identity.setOverride('authorizeAction:wiki-A:wiki.write', {
    ok: false,
    refusal: 'encryption_lift_required',
  });
  await expectInertRefused(
    authFixture,
    () =>
      authFixture.interlink.createLiveLink({
        ctx: makeContext(),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
      }),
    {
      operation: 'createLiveLink',
      refusal: 'encryption_lift_required',
      subject: 'sourceWikiId',
    },
  );
  assert.equal(authFixture.rateLimiter.calls.length, 0);
  assert.equal(authFixture.identity.authorizeCalls.length, 1);

  // Verified decision encryptionLevel is honored before rate limiting.
  const decisionFixture = makeInterlinkFixture();
  publishedPair(decisionFixture);
  decisionFixture.rateLimiter.deny = true;
  decisionFixture.identity.setOverride('authorizeAction:wiki-A:wiki.write', {
    ok: true,
    value: {
      allowed: true,
      action: 'wiki.write',
      tenantId: 'tenant-A',
      wikiId: 'wiki-A',
      encryptionLevel: 'client_no_escrow',
    },
  });
  await expectInertRefused(
    decisionFixture,
    () =>
      decisionFixture.interlink.createLiveLink({
        ctx: makeContext(),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
      }),
    {
      operation: 'createLiveLink',
      refusal: 'encryption_lift_required',
      subject: 'sourceWikiId',
    },
  );
  assert.equal(decisionFixture.rateLimiter.calls.length, 0);
});

test('ILK-R-13: remote targets use remote availability/tombstone instead of local publication', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  const link = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'r1', correlationId: 'c1' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      direction: 'local_to_remote',
    }),
  );
  fixture.transportAdapter.setAvailabilityOutcome('wiki-B', {
    ok: false,
    refusal: 'not_published',
    subject: 'wiki-B',
  });
  const localAvailabilityBefore = fixture.publication.availabilityCalls.filter(
    (call) => call.wikiId === 'wiki-B',
  ).length;
  await expectRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'r2', correlationId: 'c2' }),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  assert.equal(
    fixture.publication.availabilityCalls.filter((call) => call.wikiId === 'wiki-B').length,
    localAvailabilityBefore,
  );
  assert.equal(
    fixture.store.getReference('tenant-A', link.referenceId)?.state,
    'tombstoned',
  );
  assert.equal(
    fixture.store.getReference('tenant-A', link.referenceId)?.tombstone?.end,
    'target',
  );
});

test('ILK-R-14: expired token, resync closed/tombstoned, continueCopy complete', async () => {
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
      expiresAt: '2027-01-01T00:00:00.000Z',
    }),
  );
  if (issued.ownership !== 'source_owned') assert.fail('expected source-owned');
  const grant = fixture.identity.grantsById.get(issued.binding.grantId)!;
  fixture.identity.grantsById.set(issued.binding.grantId, {
    ...grant,
    expiresAt: '2026-12-22T00:00:00.000Z',
  });
  const tokenEntry = fixture.identity.grantsByToken.get(issued.token)!;
  fixture.identity.grantsByToken.set(issued.token, {
    ...tokenEntry,
    grant: { ...tokenEntry.grant, expiresAt: '2026-12-22T00:00:00.000Z' },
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
    {
      operation: 'resolveCapabilityLink',
      refusal: 'capability_revoked',
      subject: 'referenceId',
    },
  );

  const copy = expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext({ requestId: 'c3', correlationId: 'cc3' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.continueCopy({
        ctx: makeContext({ requestId: 'c4', correlationId: 'cc4' }),
        authority: authorityA(),
        referenceId: copy.referenceId,
      }),
    { operation: 'continueCopy', refusal: 'validation_error', field: 'state' },
  );

  const closeFixture = makeInterlinkFixture();
  const closeLink = await makeLink(closeFixture);
  closeFixture.publication.closeWiki('wiki-B');
  await expectRefused(
    closeFixture,
    () =>
      closeFixture.interlink.resyncLiveLink({
        ctx: makeContext({ requestId: 'rs1', correlationId: 'rsc1' }),
        authority: authorityA(),
        referenceId: closeLink.referenceId,
      }),
    {
      operation: 'resyncLiveLink',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  assert.equal(
    closeFixture.store.getReference('tenant-A', closeLink.referenceId)?.state,
    'tombstoned',
  );
  await expectInertRefused(
    closeFixture,
    () =>
      closeFixture.interlink.resyncLiveLink({
        ctx: makeContext({ requestId: 'rs2', correlationId: 'rsc2' }),
        authority: authorityA(),
        referenceId: closeLink.referenceId,
      }),
    { operation: 'resyncLiveLink', refusal: 'not_published', subject: 'referenceId' },
  );
});

test('ILK-R-15/DR-05: public transport exposes only declared operations; baseline reset is public and not internal resetTargetBaseline', async () => {
  const fixture = makeInterlinkFixture();
  const transportMethods = Object.getOwnPropertyNames(
    Object.getPrototypeOf(fixture.transport),
  )
    .filter((name) => name !== 'constructor')
    .sort();
  assert.deepEqual(transportMethods, [
    'checkPublicGate',
    'fetchPublishedCatalogPage',
    'fetchPublishedChanges',
    'fetchTargetAuthority',
    'getRemoteAvailability',
    'resetPublishedBaseline',
  ]);
  assert.equal(transportMethods.includes('resetTargetBaseline'), false);
  const interlinkMethods = Object.getOwnPropertyNames(
    Object.getPrototypeOf(fixture.interlink),
  )
    .filter((name) => name !== 'constructor')
    .sort();
  assert.deepEqual(interlinkMethods, [
    'continueCopy',
    'createCopy',
    'createLiveLink',
    'issueCapabilityLinkGrant',
    'listCapabilityLinkGrants',
    'listReferences',
    'pullLiveUpdate',
    'resolveCapabilityLink',
    'resolveReference',
    'resyncLiveLink',
    'revalidateReferences',
    'revokeCapabilityLinkGrant',
    'revokeLiveLink',
  ]);
});

