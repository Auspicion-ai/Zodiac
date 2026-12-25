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
  type InterlinkFixture,
} from './fixtures.ts';
import {
  expectInertRefused,
  expectOk,
  expectRefused,
} from './helpers.ts';
import type { ReferenceRecord } from '../../src/interlink/ports/interlink-port.ts';

function assertSourceTombstone(record: ReferenceRecord | undefined): void {
  assert.equal(record?.state, 'tombstoned');
  assert.equal(record?.tombstone?.reason, 'publication_gate_closed');
  assert.equal(record?.tombstone?.end, 'source');
  assert.equal(record?.tombstone?.at, '2026-12-23T00:00:00.000Z');
  assert.equal(record?.tombstone?.retentionWindowDays, 30);
  assert.equal(record?.tombstone?.purgeAfter, '2027-01-22T00:00:00.000Z');
}

async function createLink(fixture: InterlinkFixture) {
  publishedPair(fixture);
  return expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
}

async function createCopyWithMore(fixture: InterlinkFixture) {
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
  return expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
}

function closeSource(fixture: InterlinkFixture): void {
  fixture.publication.closeWiki('wiki-A');
}

test('ILK-R-28: source gate closure tombstones references across resolve/pull/continue/resync', async () => {
  // resolveReference
  const resolveFixture = makeInterlinkFixture();
  const resolveLink = await createLink(resolveFixture);
  closeSource(resolveFixture);
  await expectRefused(
    resolveFixture,
    () =>
      resolveFixture.interlink.resolveReference({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: resolveLink.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  const resolvedStored = resolveFixture.store.getReference('tenant-A', resolveLink.referenceId);
  assertSourceTombstone(resolvedStored);
  assert.equal(resolvedStored?.liveLink?.source.cursor, null);
  assert.equal(resolvedStored?.liveLink?.target.cursor, null);

  // pullLiveUpdate: existing cursor is preserved, no pull after closure
  const pullFixture = makeInterlinkFixture();
  const pullLink = await createLink(pullFixture);
  pullFixture.publication.scriptChanges('wiki-A', undefined, {
    ok: true,
    value: {
      wikiId: 'wiki-A',
      events: [makeEvent('wiki-A', 1)],
      nextCursor: 'cur-1' as never,
      hasMore: false,
    },
  });
  expectOk(
    await pullFixture.interlink.pullLiveUpdate({
      ctx: makeContext({ requestId: 'p0', correlationId: 'pc0' }),
      authority: authorityA(),
      referenceId: pullLink.referenceId,
      end: 'source',
    }),
  );
  closeSource(pullFixture);
  const pullCallsBefore = pullFixture.publication.pullCalls.length;
  await expectRefused(
    pullFixture,
    () =>
      pullFixture.interlink.pullLiveUpdate({
        ctx: makeContext({ requestId: 'p1', correlationId: 'pc1' }),
        authority: authorityA(),
        referenceId: pullLink.referenceId,
        end: 'source',
      }),
    {
      operation: 'pullLiveUpdate',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  const pulledStored = pullFixture.store.getReference('tenant-A', pullLink.referenceId);
  assertSourceTombstone(pulledStored);
  assert.equal(pulledStored?.liveLink?.source.cursor, 'cur-1');
  assert.equal(pulledStored?.liveLink?.source.lastDeliveredSequence, 1);
  assert.equal(pulledStored?.liveLink?.target.cursor, null);
  assert.equal(pullFixture.publication.pullCalls.length, pullCallsBefore);

  // continueCopy: copy snapshot/cursor is preserved, no catalog call
  const copyFixture = makeInterlinkFixture();
  const copy = await createCopyWithMore(copyFixture);
  closeSource(copyFixture);
  const catalogCallsBefore = copyFixture.catalog.calls.length;
  await expectRefused(
    copyFixture,
    () =>
      copyFixture.interlink.continueCopy({
        ctx: makeContext({ requestId: 'c1', correlationId: 'cc1' }),
        authority: authorityA(),
        referenceId: copy.referenceId,
      }),
    {
      operation: 'continueCopy',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  const copyStored = copyFixture.store.getReference('tenant-A', copy.referenceId);
  assertSourceTombstone(copyStored);
  assert.deepEqual(copyStored?.copy?.items.map((i) => i.itemId), ['item-1']);
  assert.equal(copyStored?.copy?.nextSourceCursor, 'cat-cur-2');
  assert.equal(copyStored?.copy?.complete, false);
  assert.equal(copyFixture.catalog.calls.length, catalogCallsBefore);

  // resyncLiveLink: cursors/delivery state are not reset
  const resyncFixture = makeInterlinkFixture();
  const resyncLink = await createLink(resyncFixture);
  resyncFixture.publication.scriptChanges('wiki-A', undefined, {
    ok: true,
    value: {
      wikiId: 'wiki-A',
      events: [makeEvent('wiki-A', 1)],
      nextCursor: 'cur-1' as never,
      hasMore: false,
    },
  });
  expectOk(
    await resyncFixture.interlink.pullLiveUpdate({
      ctx: makeContext({ requestId: 'rs0', correlationId: 'rsc0' }),
      authority: authorityA(),
      referenceId: resyncLink.referenceId,
      end: 'source',
    }),
  );
  closeSource(resyncFixture);
  const resyncCallsBefore = resyncFixture.publication.resyncCalls.length;
  await expectRefused(
    resyncFixture,
    () =>
      resyncFixture.interlink.resyncLiveLink({
        ctx: makeContext({ requestId: 'rs1', correlationId: 'rsc1' }),
        authority: authorityA(),
        referenceId: resyncLink.referenceId,
      }),
    {
      operation: 'resyncLiveLink',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  const resyncStored = resyncFixture.store.getReference('tenant-A', resyncLink.referenceId);
  assertSourceTombstone(resyncStored);
  assert.equal(resyncStored?.liveLink?.source.cursor, 'cur-1');
  assert.equal(resyncStored?.liveLink?.source.lastDeliveredSequence, 1);
  assert.equal(resyncFixture.publication.resyncCalls.length, resyncCallsBefore);
});

test('ILK-R-28: source gate closure tombstones/observes references across grant and list/revalidate paths', async () => {
  // revalidateReferences
  const revalidateFixture = makeInterlinkFixture();
  const revalidateLink = await createLink(revalidateFixture);
  closeSource(revalidateFixture);
  const revalidated = expectOk(
    await revalidateFixture.interlink.revalidateReferences({
      ctx: makeContext({ requestId: 'rv1', correlationId: 'rvc1' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(revalidated.items.length, 1);
  assert.equal(revalidated.items[0]?.referenceId, revalidateLink.referenceId);
  assert.equal(revalidated.items[0]?.state, 'tombstoned');
  assert.equal(revalidated.items[0]?.tombstone?.reason, 'publication_gate_closed');
  assert.equal(revalidated.items[0]?.tombstone?.end, 'source');
  assert.equal(revalidated.items[0]?.tombstone?.retentionWindowDays, 30);
  assertSourceTombstone(
    revalidateFixture.store.getReference('tenant-A', revalidateLink.referenceId),
  );

  // issueCapabilityLinkGrant: no identity issue; tombstone persisted
  const issueFixture = makeInterlinkFixture();
  const issueLink = await createLink(issueFixture);
  closeSource(issueFixture);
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
  assertSourceTombstone(issueFixture.store.getReference('tenant-A', issueLink.referenceId));

  // revokeCapabilityLinkGrant: no identity revoke; tombstone persisted; binding untouched
  const revokeFixture = makeInterlinkFixture();
  const revokeLink = await createLink(revokeFixture);
  const issued = expectOk(
    await revokeFixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'i2', correlationId: 'ic2' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: revokeLink.referenceId,
    }),
  );
  if (issued.ownership !== 'source_owned') assert.fail('expected source-owned');
  closeSource(revokeFixture);
  await expectRefused(
    revokeFixture,
    () =>
      revokeFixture.interlink.revokeCapabilityLinkGrant({
        ctx: makeContext({ requestId: 'r1', correlationId: 'rc1' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        bindingId: issued.binding.bindingId,
      }),
    {
      operation: 'revokeCapabilityLinkGrant',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  assert.equal(revokeFixture.identity.revokeGrantCalls.length, 0);
  assertSourceTombstone(revokeFixture.store.getReference('tenant-A', revokeLink.referenceId));
  assert.equal(
    revokeFixture.store.getBinding('tenant-A', issued.binding.bindingId)?.binding.state,
    'active',
  );

  // listReferences: observes/persists source tombstone in returned summary
  const listFixture = makeInterlinkFixture();
  const listLink = await createLink(listFixture);
  closeSource(listFixture);
  const listed = expectOk(
    await listFixture.interlink.listReferences({
      ctx: makeContext({ requestId: 'l1', correlationId: 'lc1' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0]?.state, 'tombstoned');
  assert.equal(listed.items[0]?.tombstone?.reason, 'publication_gate_closed');
  assert.equal(listed.items[0]?.tombstone?.end, 'source');
  assertSourceTombstone(listFixture.store.getReference('tenant-A', listLink.referenceId));

  // listCapabilityLinkGrants: closed reference tombstoned and grants excluded
  const grantsFixture = makeInterlinkFixture();
  const grantsLink = await createLink(grantsFixture);
  expectOk(
    await grantsFixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'i3', correlationId: 'ic3' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: grantsLink.referenceId,
    }),
  );
  closeSource(grantsFixture);
  const grants = expectOk(
    await grantsFixture.interlink.listCapabilityLinkGrants({
      ctx: makeContext({ requestId: 'lg1', correlationId: 'lgc1' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(grants.items.length, 0);
  assertSourceTombstone(
    grantsFixture.store.getReference('tenant-A', grantsLink.referenceId),
  );

  // revokeLiveLink also follows lifecycle on source closure
  const revokeLiveFixture = makeInterlinkFixture();
  const revokeLiveLink = await createLink(revokeLiveFixture);
  closeSource(revokeLiveFixture);
  await expectRefused(
    revokeLiveFixture,
    () =>
      revokeLiveFixture.interlink.revokeLiveLink({
        ctx: makeContext({ requestId: 'rl1', correlationId: 'rlc1' }),
        authority: authorityA(),
        referenceId: revokeLiveLink.referenceId,
      }),
    {
      operation: 'revokeLiveLink',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  assertSourceTombstone(
    revokeLiveFixture.store.getReference('tenant-A', revokeLiveLink.referenceId),
  );
});

test('ILK-R-28: source gate outage still propagates unchanged with no tombstone', async () => {
  const fixture = makeInterlinkFixture();
  const link = await createLink(fixture);
  fixture.publication.setAuthorityGateOutcome('wiki-A', 'reference', {
    ok: false,
    refusal: 'upstream_unavailable',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    { operation: 'resolveReference', refusal: 'upstream_unavailable', subject: 'referenceId' },
  );
  assert.equal(fixture.store.getReference('tenant-A', link.referenceId)?.state, 'active');
  assert.equal(
    fixture.store.getReference('tenant-A', link.referenceId)?.tombstone,
    undefined,
  );
});

test('ILK-R-29: fetchTargetAuthority requires all declared fields and fetchPublishedChanges targetReference is capability-only', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', {
    published: true,
    tenantId: 'tenant-B',
  });
  fixture.transportAdapter.setAuthority('wiki-B', authorityB());
  const valid = {
    ctx: makeContext(),
    targetWikiId: 'wiki-B',
    targetTenantId: 'tenant-B',
    targetReference: 'reference-0001',
    capabilityToken: 'tok-cross-0001',
    bindingScope: 'interlink.reference' as const,
  };
  for (const [field, missing] of [
    ['targetTenantId', { ...valid, targetTenantId: undefined }],
    ['targetReference', { ...valid, targetReference: undefined }],
    ['capabilityToken', { ...valid, capabilityToken: undefined }],
    ['bindingScope', { ...valid, bindingScope: undefined }],
  ] as const) {
    await expectInertRefused(
      fixture,
      () => fixture.transport.fetchTargetAuthority(missing as never),
      {
        operation: 'fetchTargetAuthority',
        refusal: 'validation_error',
        field,
      },
    );
  }

  fixture.transportAdapter.scriptChangeBatch('wiki-B', undefined, {
    events: [makeEvent('wiki-B', 1)],
    nextCursor: 'cur-1' as never,
    hasMore: false,
  });
  const authorityPage = expectOk(
    await fixture.transport.fetchPublishedChanges({
      ctx: makeContext({ requestId: 'a1', correlationId: 'ac1' }),
      targetWikiId: 'wiki-B',
      limit: 10,
      targetAccess: { mode: 'authority', authority: authorityB() },
      targetTenantId: 'tenant-B',
    }),
  );
  assert.equal(authorityPage.events.length, 1);
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedChanges({
        ctx: makeContext({ requestId: 'c1', correlationId: 'cc1' }),
        targetWikiId: 'wiki-B',
        limit: 10,
        targetAccess: { mode: 'capability', capabilityToken: 'tok-cross-0001' },
        targetTenantId: 'tenant-B',
        bindingScope: 'interlink.reference',
      } as never),
    {
      operation: 'fetchPublishedChanges',
      refusal: 'validation_error',
      field: 'targetReference',
    },
  );
});

test('ILK-R-31: direct fetchPublishedChanges authority-mode targetAccess requires identity wiki.read authorization', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', {
    published: true,
    tenantId: 'tenant-B',
  });
  fixture.transportAdapter.scriptChangeBatch('wiki-B', undefined, {
    events: [makeEvent('wiki-B', 1)],
    nextCursor: 'cur-1' as never,
    hasMore: false,
  });
  fixture.identity.denyAction('wiki-B', 'wiki.read');
  const callsBefore = fixture.transportAdapter.calls.length;
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedChanges({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        limit: 10,
        targetAccess: { mode: 'authority', authority: authorityB() },
        targetTenantId: 'tenant-B',
      }),
    { operation: 'fetchPublishedChanges', refusal: 'forbidden', subject: 'wiki-B' },
  );
  assert.equal(fixture.transportAdapter.calls.length, callsBefore);
  assert.equal(
    fixture.identity.authorizeCalls.some(
      (call) => call.wikiId === 'wiki-B' && call.action === 'wiki.read',
    ),
    true,
  );
  fixture.identity.allowAction('wiki-B', 'wiki.read');
  const page = expectOk(
    await fixture.transport.fetchPublishedChanges({
      ctx: makeContext({ requestId: 'ok1', correlationId: 'okc1' }),
      targetWikiId: 'wiki-B',
      limit: 10,
      targetAccess: { mode: 'authority', authority: authorityB() },
      targetTenantId: 'tenant-B',
    }),
  );
  assert.equal(page.events.length, 1);
  assert.equal(
    fixture.transportAdapter.calls.some(
      (call) =>
        call.operation === 'fetchPublishedChanges' &&
        call.targetAccessMode === 'authority' &&
        call.targetTenantId === 'tenant-B',
    ),
    true,
  );
});
