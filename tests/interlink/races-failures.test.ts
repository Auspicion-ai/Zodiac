import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  authorityA,
  authorityB,
  makeContext,
  makeEvent,
  makeInterlinkFixture,
  makeItem,
  publishedPair,
} from './fixtures.ts';
import {
  captureState,
  expectInertRefused,
  expectOk,
  expectRefused,
} from './helpers.ts';

test('ILK-UT-86: continueCopy propagates catalog cursor_invalid without mutating the copy', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.catalog.scriptPage('wiki-B', undefined, {
    ok: true,
    value: {
      wikiId: 'wiki-B',
      tier: 'public',
      items: [makeItem('item-1')],
      total: 1,
      nextCursor: 'cat-cur-2' as never,
    },
  });
  const copy = expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  fixture.catalog.scriptPage('wiki-B', 'cat-cur-2', {
    ok: false,
    refusal: 'cursor_invalid',
    field: 'cursor',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.continueCopy({
        ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
        authority: authorityA(),
        referenceId: copy.referenceId,
      }),
    {
      operation: 'continueCopy',
      refusal: 'cursor_invalid',
      subject: 'referenceId',
    },
  );
});

test('ILK-UT-87/30 + transport faults: create/continue copy map transport fault to upstream_unavailable', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  fixture.faults.inject('fault.interlink.transport');
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ctx: makeContext(),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        targetTenantId: 'tenant-B',
        direction: 'local_to_remote',
        query: { text: 'note' },
      }),
    {
      operation: 'createCopy',
      refusal: 'upstream_unavailable',
      subject: 'targetWikiId',
    },
  );
  fixture.faults.clear();
  fixture.transportAdapter.scriptCatalogPage('wiki-B', undefined, {
    items: [makeItem('item-1')],
    nextCursor: 'cat-cur-2' as never,
    hasMore: true,
  });
  const copy = expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  fixture.transportAdapter.scriptCatalogPage('wiki-B', 'cat-cur-2', {
    items: [makeItem('item-2')],
    nextCursor: null,
    hasMore: false,
  });
  fixture.faults.inject('fault.interlink.transport');
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.continueCopy({
        ctx: makeContext({ requestId: 'req-3', correlationId: 'corr-3' }),
        authority: authorityA(),
        referenceId: copy.referenceId,
      }),
    {
      operation: 'continueCopy',
      refusal: 'upstream_unavailable',
      subject: 'targetWikiId',
    },
  );
});

test('ILK-IT-18/19: target closure tombstones live link and copy on access and list', async () => {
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
  const copy = expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  fixture.publication.closeWiki('wiki-B');
  await expectRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-3', correlationId: 'corr-3' }),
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
  const copyResolve = await expectRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-4', correlationId: 'corr-4' }),
        authority: authorityA(),
        referenceId: copy.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  assert.equal(copyResolve.ok, false);
  const storedCopy = fixture.store.getReference('tenant-A', copy.referenceId);
  assert.equal(storedCopy?.state, 'tombstoned');
  assert.equal(storedCopy?.tombstone?.end, 'target');
  assert.equal(fixture.store.getReference('tenant-A', link.referenceId)?.state, 'tombstoned');

  const listed = expectOk(
    await fixture.interlink.listReferences({
      ctx: makeContext({ requestId: 'req-5', correlationId: 'corr-5' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(listed.items.length, 2);
  assert.equal(listed.items.every((i) => i.state === 'tombstoned'), true);
  assert.equal(listed.items.every((i) => i.tombstone?.reason === 'publication_gate_closed'), true);
});

test('ILK-UT-37: listReferences durable tombstone check tombstones active closed refs', async () => {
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
  fixture.publication.closeWiki('wiki-B');
  const listed = expectOk(
    await fixture.interlink.listReferences({
      ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0]?.state, 'tombstoned');
  assert.equal(fixture.store.getReference('tenant-A', link.referenceId)?.state, 'tombstoned');
  assert.equal(fixture.publication.availabilityCalls.some((c) => c.wikiId === 'wiki-B'), true);
});

test('ILK-IT-17/28: cross-tenant isolation during revalidation and access', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const refA = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const refB = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'req-b', correlationId: 'corr-b' }),
      authority: authorityB(),
      sourceWikiId: 'wiki-B',
      targetWikiId: 'wiki-A',
      direction: 'local_to_remote',
    }),
  );
  fixture.publication.closeWiki('wiki-B');
  const revalidated = expectOk(
    await fixture.interlink.revalidateReferences({
      ctx: makeContext({ requestId: 'req-rev', correlationId: 'corr-rev' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(revalidated.items.length, 1);
  assert.equal(revalidated.items[0]?.referenceId, refA.referenceId);
  assert.equal(fixture.store.getReference('tenant-A', refA.referenceId)?.state, 'tombstoned');
  assert.equal(fixture.store.getReference('tenant-B', refB.referenceId)?.state, 'active');

  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-cross', correlationId: 'corr-cross' }),
        authority: authorityA(),
        referenceId: refB.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'wiki_not_found',
      subject: 'referenceId',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-b-cross', correlationId: 'corr-b-cross' }),
        authority: authorityB(),
        referenceId: refA.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'wiki_not_found',
      subject: 'referenceId',
    },
  );
  assert.equal(fixture.store.getReference('tenant-B', refB.referenceId)?.state, 'active');
});

test('ILK-UT-35/57/96: upstream outage leaves active refs unchanged and does not tombstone', async () => {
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
  fixture.publication.setAvailabilityOverride('wiki-A', {
    ok: false,
    refusal: 'upstream_unavailable',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.revalidateReferences({
        ctx: makeContext({ requestId: 'req-rev', correlationId: 'corr-rev' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
      }),
    {
      operation: 'revalidateReferences',
      refusal: 'upstream_unavailable',
      subject: 'wikiId',
    },
  );
  assert.equal(fixture.store.getReference('tenant-A', link.referenceId)?.state, 'active');
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-res', correlationId: 'corr-res' }),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'upstream_unavailable',
      subject: 'referenceId',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listReferences({
        ctx: makeContext({ requestId: 'req-list', correlationId: 'corr-list' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
      }),
    {
      operation: 'listReferences',
      refusal: 'upstream_unavailable',
      subject: 'wikiId',
    },
  );
  assert.equal(fixture.store.getReference('tenant-A', link.referenceId)?.state, 'active');
});

test('store fault hooks: save failure is internal_error with no mutation; purge rollback is atomic', async () => {
  let failPoint: 'save_reference' | 'delete_reference' | null = 'save_reference';
  const fixture = makeInterlinkFixture({
    storeHooks: {
      shouldFail: (ctx) =>
        failPoint === 'save_reference'
          ? ctx.point === 'save_reference'
          : failPoint === 'delete_reference'
            ? ctx.point === 'delete_reference'
            : false,
    },
  });
  publishedPair(fixture);
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createLiveLink({
        ctx: makeContext(),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
      }),
    {
      operation: 'createLiveLink',
      refusal: 'internal_error',
      subject: 'reference-0001',
    },
  );
  failPoint = null;
  const link = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  fixture.publication.closeWiki('wiki-B');
  await expectRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-3', correlationId: 'corr-3' }),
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
  fixture.clock.advanceDays(30);
  failPoint = 'delete_reference';
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.revalidateReferences({
        ctx: makeContext({ requestId: 'req-4', correlationId: 'corr-4' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
      }),
    {
      operation: 'revalidateReferences',
      refusal: 'internal_error',
      subject: 'wikiId',
    },
  );
  assert.ok(fixture.store.getReference('tenant-A', link.referenceId));
  failPoint = null;
  const purged = expectOk(
    await fixture.interlink.revalidateReferences({
      ctx: makeContext({ requestId: 'req-5', correlationId: 'corr-5' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(purged.items[0]?.state, 'purged');
});

test('ILK-UT-54/45: target pull closes mid-flight and target gate client-encrypted refuses', async () => {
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
  fixture.transportAdapter.scriptChangeBatch('wiki-B', undefined, {
    events: [makeEvent('wiki-B', 1)],
    nextCursor: 'cur-1' as never,
    hasMore: false,
  });
  fixture.transportAdapter.setHooks({
    afterCall: (operation) => {
      if (operation === 'fetchPublishedChanges') {
        fixture.publication.closeWiki('wiki-B');
        fixture.transportAdapter.closeWiki('wiki-B');
      }
    },
  });
  await expectRefused(
    fixture,
    () =>
      fixture.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
        end: 'target',
        targetAccess: { mode: 'authority', authority: authorityB() },
        targetTenantId: 'tenant-B',
      }),
    {
      operation: 'pullLiveUpdate',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  const stored = fixture.store.getReference('tenant-A', link.referenceId);
  assert.equal(stored?.state, 'tombstoned');
  assert.equal(stored?.liveLink?.target.cursor, null);
});

test('ILK-UT-24: local target client-encrypted gate refusal leaves no record', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.publication.configureWiki('wiki-B', {
    published: true,
    available: true,
    tombstoned: false,
    encryptionLevel: 'client_escrow_wrapped',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createLiveLink({
        ctx: makeContext(),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
      }),
    {
      operation: 'createLiveLink',
      refusal: 'encryption_lift_required',
      subject: 'targetWikiId',
    },
  );
  assert.equal(captureState(fixture).includes('reference-'), false);
});
