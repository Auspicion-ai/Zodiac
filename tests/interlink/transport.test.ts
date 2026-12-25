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
} from './fixtures.ts';
import {
  assertLogsClean,
  expectInertRefused,
  expectOk,
  expectRefused,
} from './helpers.ts';

test('ILK-IT-30: cross-instance transport published catalog/change pages, gates and target authority', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  fixture.transportAdapter.scriptCatalogPage('wiki-B', undefined, {
    items: [makeItem('item-1', { embedding: [0.5, 0.5] } as never)],
    nextCursor: 'cat-cur-2' as never,
    hasMore: true,
  });
  fixture.transportAdapter.scriptChangeBatch('wiki-B', undefined, {
    events: [makeEvent('wiki-B', 1)],
    nextCursor: 'cur-1' as never,
    hasMore: false,
  });
  fixture.transportAdapter.setAuthority('wiki-B', authorityB());

  const page = expectOk(
    await fixture.transport.fetchPublishedCatalogPage({
      ctx: makeContext(),
      targetWikiId: 'wiki-B',
      query: { text: 'note' },
      limit: 10,
    }),
  );
  assert.equal(page.targetWikiId, 'wiki-B');
  assert.equal(page.items.length, 1);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextCursor, 'cat-cur-2');
  assert.equal(Object.hasOwn(page.items[0]!, 'embedding'), false);
  assert.equal(JSON.stringify(page).includes('embedding'), false);

  const changes = expectOk(
    await fixture.transport.fetchPublishedChanges({
      ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
      targetWikiId: 'wiki-B',
      limit: 10,
    }),
  );
  assert.equal(changes.events.length, 1);
  assert.equal(changes.events[0]?.sequence, 1);
  assert.equal(changes.nextCursor, 'cur-1');

  for (const path of ['searchability', 'reference', 'citation', 'vector_egress'] as const) {
    const decision = expectOk(
      await fixture.transport.checkPublicGate({
        ctx: makeContext({ requestId: `req-${path}`, correlationId: `corr-${path}` }),
        targetWikiId: 'wiki-B',
        path,
      }),
    );
    assert.equal(decision.path, path);
    assert.equal(decision.wikiId, 'wiki-B');
  }
  const gateCalls = fixture.transportAdapter.calls.filter((c) => c.operation === 'checkPublicGate');
  assert.deepEqual(
    gateCalls.map((c) => c.path),
    ['searchability', 'reference', 'citation', 'vector_egress'],
  );
  assert.equal(
    fixture.transportAdapter.calls.some(
      (c) => c.operation === 'checkPublicGate' && c.path === 'citation',
    ),
    true,
  );

  fixture.identity.scriptCrossBinding(
    {
      bindingId: 'ctb-0001',
      sourceTenantId: 'tenant-A',
      sourceWikiId: 'wiki-A',
      targetTenantId: 'tenant-B',
      targetWikiId: 'wiki-B',
      targetReference: 'reference-0001',
      scope: 'interlink.reference',
      state: 'active',
      issuedByAccountId: 'account-A',
      issuedAt: '2026-12-23T00:00:00.000Z',
    },
    'tok-cross-0001',
  );
  const authority = expectOk(
    await fixture.transport.fetchTargetAuthority({
      ctx: makeContext({ requestId: 'req-auth', correlationId: 'corr-auth' }),
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      targetReference: 'reference-0001',
      capabilityToken: 'tok-cross-0001',
      bindingScope: 'interlink.reference',
    }),
  );
  assert.equal(authority.wikiId, 'wiki-B');
  assert.equal(authority.tenantId, 'tenant-B');
  assert.equal(
    fixture.logs.some((l) => l.event === 'interlink.transport.called' && l.level === 'info'),
    true,
  );
  assert.equal(fixture.logs.some((l) => l.event === 'interlink.refusal'), false);
});

test('ILK-UT-07/98: authority-free gate rejects discoverability/citability and never substitutes citation for vector_egress', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  for (const path of ['discoverability', 'citability', 'bogus']) {
    await expectInertRefused(
      fixture,
      () =>
        fixture.transport.checkPublicGate({
          ctx: makeContext({ requestId: `req-${path}`, correlationId: `corr-${path}` }),
          targetWikiId: 'wiki-B',
          path: path as never,
        }),
      {
        operation: 'checkPublicGate',
        refusal: 'validation_error',
        field: 'path',
      },
    );
  }
  fixture.transportAdapter.setGateOutcome('wiki-B', 'vector_egress', {
    ok: true,
    value: {
      allowed: true,
      wikiId: 'wiki-B',
      path: 'citation',
      publicationRevision: 1,
    },
  });
  await expectRefused(
    fixture,
    () =>
      fixture.transport.checkPublicGate({
        ctx: makeContext({ requestId: 'req-vector', correlationId: 'corr-vector' }),
        targetWikiId: 'wiki-B',
        path: 'vector_egress',
      }),
    {
      operation: 'checkPublicGate',
      refusal: 'internal_error',
      subject: 'wiki-B',
    },
  );
  const calls = fixture.transportAdapter.calls.filter((c) => c.operation === 'checkPublicGate');
  assert.equal(calls.at(-1)?.path, 'vector_egress');
});

test('ILK-UT-91/87: transport fault and timeout map to upstream_unavailable with no mutation or raw path leak', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  fixture.faults.inject('fault.interlink.transport');
  const beforeCalls = fixture.transportAdapter.calls.length;
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedCatalogPage({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 10,
      }),
    {
      operation: 'fetchPublishedCatalogPage',
      refusal: 'upstream_unavailable',
      subject: 'wiki-B',
    },
  );
  assert.equal(fixture.transportAdapter.calls.length, beforeCalls);
  fixture.faults.clear();

  fixture.timeout.expire('fetchPublishedChanges');
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedChanges({
        ctx: makeContext({ requestId: 'req-t', correlationId: 'corr-t' }),
        targetWikiId: 'wiki-B',
        limit: 10,
      }),
    {
      operation: 'fetchPublishedChanges',
      refusal: 'upstream_unavailable',
      subject: 'wiki-B',
    },
  );
  fixture.timeout.clear();
  assertLogsClean(fixture, ['/var/', 'http://', 'https://']);
});

test('ILK-UT-45/30: transport published-only/encrypted refusals and input bounds', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', { published: false });
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedCatalogPage({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 10,
      }),
    {
      operation: 'fetchPublishedCatalogPage',
      refusal: 'not_published',
      subject: 'wiki-B',
    },
  );
  fixture.transportAdapter.configureWiki('wiki-B', {
    published: true,
    encryptionLevel: 'client_no_escrow',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.checkPublicGate({
        ctx: makeContext({ requestId: 'req-enc', correlationId: 'corr-enc' }),
        targetWikiId: 'wiki-B',
        path: 'reference',
      }),
    {
      operation: 'checkPublicGate',
      refusal: 'encryption_lift_required',
      subject: 'wiki-B',
    },
  );
  fixture.transportAdapter.configureWiki('wiki-B', { published: true, encryptionLevel: 'public' });
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedCatalogPage({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        query: { embedding: [0.1] } as never,
        limit: 10,
      }),
    {
      operation: 'fetchPublishedCatalogPage',
      refusal: 'validation_error',
      field: 'query.embedding',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedCatalogPage({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: getLimitNumber('api_page_size_max') + 1,
      }),
    {
      operation: 'fetchPublishedCatalogPage',
      refusal: 'validation_error',
      field: 'limit',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedCatalogPage({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        query: { text: 'note' },
        limit: 10,
        extra: true,
      } as never),
    {
      operation: 'fetchPublishedCatalogPage',
      refusal: 'validation_error',
      field: 'extra',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchTargetAuthority({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        targetReference: 'reference-0001',
        capabilityToken: 'a'.repeat(getLimitNumber('capability_token_bytes_max') + 1),
        bindingScope: 'interlink.reference',
      }),
    {
      operation: 'fetchTargetAuthority',
      refusal: 'capability_invalid',
      field: 'capabilityToken',
    },
  );
});

test('ILK-UT-95/99/D-19/D-30: notification batching and event-log bounds are canonical and configurable', async () => {
  const defaultFixture = makeInterlinkFixture();
  assert.equal(defaultFixture.composition.notification.eventDelivery(), 'real_time_outbox');
  assert.equal(defaultFixture.composition.notification.changeEventMaxDelaySeconds(), 0);
  assert.equal(defaultFixture.composition.notification.notificationDelivery(), 'batched');
  assert.equal(defaultFixture.composition.notification.notificationBatchDelaySeconds(), 300);
  assert.equal(defaultFixture.composition.eventBounds.rowsMax(), 10000);
  assert.equal(defaultFixture.composition.eventBounds.bytesMax(), 67108864);
  assert.equal(defaultFixture.composition.limits.copyMaxPages(), 1000);
  assert.equal(defaultFixture.composition.limits.copyMaxBytes(), 67108864);

  const custom = makeInterlinkFixture({ notificationBatchDelaySeconds: 120 });
  publishedPair(custom);
  const record = expectOk(
    await custom.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  assert.equal(record.leakDisclosure.kind, 'live_link');
  if (record.leakDisclosure.kind === 'live_link') {
    assert.equal(record.leakDisclosure.notificationBatchDelaySeconds, 120);
    assert.equal(record.leakDisclosure.changeEventMaxDelaySeconds, 0);
    assert.equal(record.leakDisclosure.exceptionRef, 'EX-04');
  }
  await expectInertRefused(
    custom,
    () =>
      custom.interlink.createLiveLink({
        ctx: makeContext({ requestId: 'req-extra', correlationId: 'corr-extra' }),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
        notificationBatchDelaySeconds: 1,
      } as never),
    {
      operation: 'createLiveLink',
      refusal: 'validation_error',
      field: 'notificationBatchDelaySeconds',
    },
  );
});

test('resync remote live link resets transport baseline', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  const link = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      direction: 'local_to_remote',
    }),
  );
  const resynced = expectOk(
    await fixture.interlink.resyncLiveLink({
      ctx: makeContext({ requestId: 'req-resync', correlationId: 'corr-resync' }),
      authority: authorityA(),
      referenceId: link.referenceId,
    }),
  );
  assert.equal(resynced.liveLink?.target.cursor, null);
  assert.equal(
    fixture.transportAdapter.baselineResets.some((r) => r.targetWikiId === 'wiki-B'),
    true,
  );
});

test('DR-05: public transport resetPublishedBaseline delegates to core internal baseline reset', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  const before = fixture.transportAdapter.baselineResets.length;
  const baseline = expectOk(
    await fixture.transport.resetPublishedBaseline!({
      ctx: makeContext({ requestId: 'req-public-baseline', correlationId: 'corr-public-baseline' }),
      targetWikiId: 'wiki-B',
      targetAccess: {
        mode: 'authority',
        authority: authorityB(),
      },
      targetTenantId: 'tenant-B',
      bindingScope: 'interlink.live_pull',
    }),
  );
  assert.deepEqual(baseline, {
    targetWikiId: 'wiki-B',
    headCursor: null,
    sequence: 0,
  });
  assert.equal(fixture.transportAdapter.baselineResets.length, before + 1);
  assert.equal(
    fixture.transportAdapter.calls.some((call) => call.operation === 'resetPublishedBaseline'),
    true,
  );

  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.resetPublishedBaseline!({
        ctx: makeContext({ requestId: 'req-bad-baseline', correlationId: 'corr-bad-baseline' }),
        targetWikiId: 'wiki-B',
        extra: true,
      } as never),
    {
      operation: 'resetPublishedBaseline',
      refusal: 'validation_error',
      field: 'extra',
      expectNoDependencyCalls: true,
    },
  );
});
