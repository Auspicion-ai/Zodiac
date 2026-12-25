import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  authorityA,
  authorityB,
  makeContext,
  makeInterlinkFixture,
  makeItem,
  publishedPair,
} from './fixtures.ts';
import { expectInertRefused, expectOk } from './helpers.ts';

test('ILK-UT-01/03: create and resolve live link between published public wikis', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const ctx = makeContext();
  const created = await fixture.interlink.createLiveLink({
    ctx,
    authority: authorityA(),
    sourceWikiId: 'wiki-A',
    targetWikiId: 'wiki-B',
    direction: 'local_to_remote',
  });
  const record = expectOk(created);
  assert.equal(record.kind, 'live_link');
  assert.equal(record.state, 'active');
  assert.equal(record.direction, 'local_to_remote');
  assert.equal(record.createdByAccountId, 'account-A');
  assert.ok(record.liveLink);
  assert.equal(record.liveLink.changeTriggers, 'either_end');
  assert.equal(record.liveLink.source.cursor, null);
  assert.equal(record.liveLink.target.cursor, null);
  assert.deepEqual(record.leakDisclosure, {
    kind: 'live_link',
    existenceLeak: 'disclosed',
    livenessLeak: 'disclosed',
    eventDelivery: 'real_time_outbox',
    changeEventMaxDelaySeconds: 0,
    notificationDelivery: 'batched',
    notificationBatchDelaySeconds: 300,
    exceptionRef: 'EX-04',
  });
  assert.equal(fixture.publication.authorityGateCalls.some((c) => c.wikiId === 'wiki-A' && c.path === 'reference'), true);
  assert.equal(fixture.publication.publicGateCalls.some((c) => c.wikiId === 'wiki-B' && c.path === 'reference'), true);
  assert.equal(fixture.publication.availabilityCalls.some((c) => c.wikiId === 'wiki-A'), true);
  assert.equal(fixture.publication.availabilityCalls.some((c) => c.wikiId === 'wiki-B'), true);
  assert.equal(fixture.publication.citationCalls.length, 0);

  const resolved = await fixture.interlink.resolveReference({
    ctx,
    authority: authorityA(),
    referenceId: record.referenceId,
  });
  const resolvedRecord = expectOk(resolved);
  assert.equal(resolvedRecord.referenceId, record.referenceId);
  assert.equal('copy' in resolvedRecord, false);
  assert.equal(resolvedRecord.liveLink?.subscriptionId, record.liveLink.subscriptionId);
  assert.equal(fixture.publication.citationCalls.length, 0);
  assert.equal(fixture.logs.some((l) => l.event === 'interlink.reference.resolved' && l.level === 'info'), true);
});

test('ILK-UT-02/15/04/16/94: create, continue and resolve local copy with no liveness or EX-04', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const item1 = makeItem('item-1');
  const item2 = makeItem('item-2');
  fixture.catalog.scriptPage('wiki-B', undefined, {
    ok: true,
    value: {
      wikiId: 'wiki-B',
      tier: 'public',
      items: [item1],
      total: 1,
      nextCursor: 'cat-cur-2' as never,
    },
  });
  fixture.catalog.scriptPage('wiki-B', 'cat-cur-2', {
    ok: true,
    value: {
      wikiId: 'wiki-B',
      tier: 'public',
      items: [item2],
      total: 1,
    },
  });
  const ctx = makeContext({ requestId: 'req-copy', correlationId: 'corr-copy' });
  const created = await fixture.interlink.createCopy({
    ctx,
    authority: authorityA(),
    sourceWikiId: 'wiki-A',
    targetWikiId: 'wiki-B',
    direction: 'local_to_remote',
    query: { text: 'note' },
    limit: 1,
  });
  const record = expectOk(created);
  assert.equal(record.kind, 'copy');
  assert.equal(record.state, 'active');
  assert.equal(record.liveLink, undefined);
  assert.ok(record.copy);
  assert.equal(record.copy.hasMore, true);
  assert.equal(record.copy.nextSourceCursor, 'cat-cur-2');
  assert.equal(record.copy.complete, false);
  assert.equal(record.copy.livenessChannel, 'none');
  assert.equal(record.copy.notificationDelivery, 'not_applicable');
  assert.deepEqual(record.leakDisclosure, {
    kind: 'copy',
    existenceLeak: 'none_beyond_publication',
    livenessLeak: 'none',
    livenessChannel: 'none',
    eventDelivery: 'none',
    notificationDelivery: 'not_applicable',
  });
  assert.equal(JSON.stringify(record).includes('EX-04'), false);
  assert.equal(JSON.stringify(record).includes('embedding'), false);
  assert.equal(fixture.catalog.includeVectorsViolation, false);
  assert.equal(fixture.catalog.embeddingViolation, false);
  assert.equal(fixture.catalog.calls[0]?.includeVectors, false);
  assert.equal(Object.hasOwn(fixture.catalog.calls[0]?.query ?? {}, 'embedding'), false);

  const continued = await fixture.interlink.continueCopy({
    ctx,
    authority: authorityA(),
    referenceId: record.referenceId,
    limit: 1,
  });
  const updated = expectOk(continued);
  assert.deepEqual(updated.copy?.items.map((i) => i.itemId), ['item-1', 'item-2']);
  assert.equal(updated.copy?.complete, true);
  assert.equal(updated.copy?.hasMore, false);
  assert.equal(updated.copy?.nextSourceCursor, null);

  const resolved = await fixture.interlink.resolveReference({
    ctx,
    authority: authorityA(),
    referenceId: record.referenceId,
  });
  const resolvedRecord = expectOk(resolved);
  assert.equal(resolvedRecord.copy?.items.length, 2);
  assert.equal(JSON.stringify(resolvedRecord).includes('EX-04'), false);
  assert.equal(fixture.logs.some((l) => l.event === 'interlink.reference.resolved' && l.level === 'info'), true);
});

test('ILK-UT-15: remote local->remote copy and bounded continuation via outbound transport', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.publication.publishPublicWiki('wiki-B');
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  fixture.transportAdapter.scriptCatalogPage('wiki-B', undefined, {
    items: [makeItem('item-1')],
    nextCursor: 'cat-cur-2' as never,
    hasMore: true,
  });
  fixture.transportAdapter.scriptCatalogPage('wiki-B', 'cat-cur-2', {
    items: [makeItem('item-2')],
    nextCursor: null,
    hasMore: false,
  });
  const created = await fixture.interlink.createCopy({
    ctx: makeContext(),
    authority: authorityA(),
    sourceWikiId: 'wiki-A',
    targetWikiId: 'wiki-B',
    targetTenantId: 'tenant-B',
    direction: 'local_to_remote',
    query: { text: 'note' },
    limit: 1,
  });
  const record = expectOk(created);
  assert.equal(record.copy?.items[0]?.itemId, 'item-1');
  assert.equal(record.copy?.nextSourceCursor, 'cat-cur-2');
  assert.equal(record.copy?.complete, false);
  const continued = await fixture.interlink.continueCopy({
    ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
    authority: authorityA(),
    referenceId: record.referenceId,
    limit: 1,
  });
  const updated = expectOk(continued);
  assert.deepEqual(updated.copy?.items.map((i) => i.itemId), ['item-1', 'item-2']);
  assert.equal(updated.copy?.complete, true);
  assert.equal(
    fixture.transportAdapter.calls.filter((c) => c.operation === 'fetchPublishedCatalogPage').length,
    2,
  );
});

test('ILK-UT-08: resync live link resets cursors and requests local feed baseline', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const created = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  fixture.publication.scriptChanges('wiki-A', undefined, {
    ok: true,
    value: {
      wikiId: 'wiki-A',
      events: [
        {
          wikiId: 'wiki-A',
          cursor: 'cur-1' as never,
          sequence: 1,
          kind: 'document.updated',
          enqueuedAt: '2026-12-23T00:00:00.000Z',
          releasedAt: '2026-12-23T00:00:00.000Z',
        },
      ],
      nextCursor: 'cur-1' as never,
      hasMore: false,
    },
  });
  const pulled = expectOk(
    await fixture.interlink.pullLiveUpdate({
      ctx: makeContext(),
      authority: authorityA(),
      referenceId: created.referenceId,
      end: 'source',
    }),
  );
  assert.equal(pulled.nextCursor, 'cur-1');
  const resynced = expectOk(
    await fixture.interlink.resyncLiveLink({
      ctx: makeContext({ requestId: 'req-resync', correlationId: 'corr-resync' }),
      authority: authorityA(),
      referenceId: created.referenceId,
    }),
  );
  assert.equal(resynced.state, 'active');
  assert.equal(resynced.liveLink?.source.cursor, null);
  assert.equal(resynced.liveLink?.target.cursor, null);
  assert.equal(resynced.liveLink?.source.lastDeliveredSequence, 0);
  assert.equal(resynced.liveLink?.source.delivery.state, 'idle');
  assert.equal(fixture.publication.resyncCalls.some((c) => c.wikiId === 'wiki-A'), true);
  assert.equal(fixture.logs.some((l) => l.event === 'interlink.live_link.resynced'), true);
});

test('ILK-UT-09: revoke live link clears cursors and revokes bound source grant', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const created = expectOk(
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
      ctx: makeContext(),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: created.referenceId,
    }),
  );
  assert.equal(issued.ownership, 'source_owned');
  if (issued.ownership !== 'source_owned') return;
  const revoked = await fixture.interlink.revokeLiveLink({
    ctx: makeContext({ requestId: 'req-revoke', correlationId: 'corr-revoke' }),
    authority: authorityA(),
    referenceId: created.referenceId,
  });
  const record = expectOk(revoked);
  assert.equal(record.state, 'revoked');
  assert.equal(record.liveLink?.source.cursor, null);
  assert.equal(fixture.identity.revokeGrantCalls.length, 1);
  assert.equal(fixture.identity.revokeGrantCalls[0]?.grantId, issued.binding.grantId);
  const second = expectOk(
    await fixture.interlink.revokeLiveLink({
      ctx: makeContext({ requestId: 'req-revoke2', correlationId: 'corr-revoke2' }),
      authority: authorityA(),
      referenceId: created.referenceId,
    }),
  );
  assert.equal(second.state, 'revoked');
  assert.equal(fixture.identity.revokeGrantCalls.length, 1);
  assert.equal(JSON.stringify(fixture.logs).includes(issued.token), false);
});

test('ILK-UT-05/11/12: source-owned capability issue, resolve, revoke, revoked resolve', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const created = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const issued = await fixture.interlink.issueCapabilityLinkGrant({
    ctx: makeContext(),
    authority: authorityA(),
    wikiId: 'wiki-A',
    referenceId: created.referenceId,
  });
  const issuedValue = expectOk(issued);
  assert.equal(issuedValue.ownership, 'source_owned');
  if (issuedValue.ownership !== 'source_owned') return;
  assert.equal(issuedValue.binding.state, 'active');
  assert.equal(issuedValue.binding.scope, 'read');
  assert.equal(issuedValue.binding.grantId, 'grant-0001');
  assert.equal(issuedValue.token, 'tok-valid-0001');
  assert.equal(JSON.stringify(fixture.store.exportSnapshot()).includes(issuedValue.token), false);
  assert.equal(JSON.stringify(fixture.logs).includes(issuedValue.token), false);

  const resolved = await fixture.interlink.resolveCapabilityLink({
    ctx: makeContext(),
    sharedWikiId: 'wiki-A',
    referenceId: created.referenceId,
    capabilityToken: issuedValue.token,
  });
  const resolvedValue = expectOk(resolved);
  assert.equal(resolvedValue.ownership, 'source_owned');
  if (resolvedValue.ownership !== 'source_owned') return;
  assert.equal(resolvedValue.grantId, issuedValue.binding.grantId);
  assert.equal(resolvedValue.role, 'viewer');
  assert.equal(resolvedValue.scope, 'read');
  assert.equal(resolvedValue.leakDisclosure.kind, 'live_link');
  if (resolvedValue.leakDisclosure.kind === 'live_link') {
    assert.equal(resolvedValue.leakDisclosure.exceptionRef, 'EX-04');
  }
  assert.equal(JSON.stringify(resolvedValue).includes(issuedValue.token), false);

  const revoked = await fixture.interlink.revokeCapabilityLinkGrant({
    ctx: makeContext(),
    authority: authorityA(),
    wikiId: 'wiki-A',
    bindingId: issuedValue.binding.bindingId,
  });
  const revokedValue = expectOk(revoked);
  assert.equal(revokedValue.state, 'revoked');
  assert.equal(fixture.identity.revokeGrantCalls.length, 1);

  const second = expectOk(
    await fixture.interlink.revokeCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      bindingId: issuedValue.binding.bindingId,
    }),
  );
  assert.equal(second.state, 'revoked');

  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx: makeContext({ requestId: 'req-3', correlationId: 'corr-3' }),
        sharedWikiId: 'wiki-A',
        referenceId: created.referenceId,
        capabilityToken: issuedValue.token,
      }),
    {
      operation: 'resolveCapabilityLink',
      refusal: 'capability_revoked',
      subject: 'referenceId',
    },
  );
});

test('ILK-UT-13/14: list references and capability link grants with pagination', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const ctx = makeContext();
  const live = expectOk(
    await fixture.interlink.createLiveLink({
      ctx,
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const copy = expectOk(
    await fixture.interlink.createCopy({
      ctx,
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  const issued1 = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx,
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: live.referenceId,
    }),
  );
  const issued2 = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx,
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: copy.referenceId,
    }),
  );
  if (issued1.ownership !== 'source_owned' || issued2.ownership !== 'source_owned') {
    assert.fail('expected source-owned grants');
  }
  const page1 = expectOk(
    await fixture.interlink.listReferences({
      ctx,
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 1,
    }),
  );
  assert.equal(page1.items.length, 1);
  assert.ok(page1.nextCursor);
  const page2 = expectOk(
    await fixture.interlink.listReferences({
      ctx,
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 1,
      cursor: page1.nextCursor!,
    }),
  );
  assert.equal(page2.items.length, 1);
  assert.equal(page2.nextCursor, undefined);
  assert.equal(JSON.stringify(page1).includes('payload'), false);
  assert.equal(JSON.stringify(page1).includes('token'), false);

  const grants1 = expectOk(
    await fixture.interlink.listCapabilityLinkGrants({
      ctx,
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 1,
    }),
  );
  assert.equal(grants1.items.length, 1);
  assert.ok(grants1.nextCursor);
  const grants2 = expectOk(
    await fixture.interlink.listCapabilityLinkGrants({
      ctx,
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 1,
      cursor: grants1.nextCursor!,
    }),
  );
  assert.equal(grants2.items.length, 1);
  assert.equal(grants2.nextCursor, undefined);
});

test('ILK-UT-23/24 + lift: client-encrypted wiki refuses encryption_lift_required then succeeds after lift', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.publication.configureWiki('wiki-A', {
    published: true,
    available: true,
    tombstoned: false,
    encryptionLevel: 'client_no_escrow',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createLiveLink({
        ctx: makeContext(),
        authority: authorityA({ encryptionLevel: 'public' }),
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
  fixture.publication.configureWiki('wiki-A', {
    published: true,
    available: true,
    tombstoned: false,
    encryptionLevel: 'client_escrow_wrapped',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
        authority: authorityA({ encryptionLevel: 'public' }),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
        query: { text: 'note' },
      }),
    {
      operation: 'createCopy',
      refusal: 'encryption_lift_required',
      subject: 'sourceWikiId',
    },
  );
  fixture.publication.configureWiki('wiki-A', {
    published: true,
    available: true,
    tombstoned: false,
    encryptionLevel: 'public',
  });
  fixture.publication.setPublicGateOutcome('wiki-B', 'reference', {
    ok: false,
    refusal: 'encryption_lift_required',
    subject: 'wiki-B',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createLiveLink({
        ctx: makeContext({ requestId: 'req-3', correlationId: 'corr-3' }),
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
  fixture.publication.configureWiki('wiki-B', {
    published: true,
    available: true,
    tombstoned: false,
    encryptionLevel: 'public',
  });
  fixture.publication.setPublicGateOutcome('wiki-B', 'reference', {
    ok: true,
    value: {
      allowed: true,
      wikiId: 'wiki-B',
      path: 'reference',
      publicationRevision: 1,
    },
  });
  const created = await fixture.interlink.createLiveLink({
    ctx: makeContext({ requestId: 'req-4', correlationId: 'corr-4' }),
    authority: authorityA(),
    sourceWikiId: 'wiki-A',
    targetWikiId: 'wiki-B',
    direction: 'local_to_remote',
  });
  const record = expectOk(created);
  assert.equal(record.state, 'active');
});

test('ILK-UT-25: targetAccess authority wrong wiki refuses wiki_not_found', async () => {
  const fixture = makeInterlinkFixture();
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
        targetAccess: { mode: 'authority', authority: authorityB({ wikiId: 'wiki-other' }) },
      }),
    {
      operation: 'createLiveLink',
      refusal: 'wiki_not_found',
      subject: 'targetWikiId',
    },
  );
});
