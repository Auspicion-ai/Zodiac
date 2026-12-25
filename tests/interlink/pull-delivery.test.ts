import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  authorityA,
  authorityB,
  batchOf,
  makeContext,
  makeEvent,
  makeInterlinkFixture,
  publishedPair,
} from './fixtures.ts';
import {
  expectInertRefused,
  expectOk,
  expectRefused,
} from './helpers.ts';

async function createLiveLink(fixture: ReturnType<typeof makeInterlinkFixture>, targetTenantId?: string) {
  publishedPair(fixture);
  const input = {
    ctx: makeContext(),
    authority: authorityA(),
    sourceWikiId: 'wiki-A',
    targetWikiId: 'wiki-B',
    direction: 'local_to_remote' as const,
    ...(targetTenantId !== undefined ? { targetTenantId } : {}),
  };
  return expectOk(await fixture.interlink.createLiveLink(input));
}

test('ILK-UT-06: source end live pull delivers real-time outbox events and advances cursor', async () => {
  const fixture = makeInterlinkFixture();
  const link = await createLiveLink(fixture);
  fixture.publication.scriptChanges('wiki-A', undefined, {
    ok: true,
    value: batchOf('wiki-A', [makeEvent('wiki-A', 1), makeEvent('wiki-A', 2)], 'cur-2' as never),
  });
  const pulled = await fixture.interlink.pullLiveUpdate({
    ctx: makeContext({ requestId: 'req-pull', correlationId: 'corr-pull' }),
    authority: authorityA(),
    referenceId: link.referenceId,
    end: 'source',
  });
  const result = expectOk(pulled);
  assert.equal(result.end, 'source');
  assert.equal(result.deliveries.length, 2);
  assert.equal(result.deliveries[0]?.deliveryId, `delivery-${link.referenceId}-source-1`);
  assert.equal(result.deliveries[1]?.deliveryId, `delivery-${link.referenceId}-source-2`);
  assert.equal(result.nextCursor, 'cur-2');
  assert.equal(result.delivery.state, 'idle');
  assert.equal(result.liveLink.source.cursor, 'cur-2');
  assert.equal(result.liveLink.source.lastDeliveredSequence, 2);
  assert.equal(result.liveLink.target.cursor, null);
  assert.equal(fixture.publication.pullCalls.length, 1);
  assert.equal(fixture.logs.some((l) => l.event === 'interlink.live_link.delivered' && l.level === 'info'), true);
});

test('ILK-UT-07: target end live pull uses outbound transport and advances target cursor only', async () => {
  const fixture = makeInterlinkFixture();
  const link = await createLiveLink(fixture, 'tenant-B');
  fixture.transportAdapter.scriptChangeBatch('wiki-B', undefined, {
    events: [makeEvent('wiki-B', 1), makeEvent('wiki-B', 2)],
    nextCursor: 'cur-2' as never,
    hasMore: false,
  });
  const pulled = await fixture.interlink.pullLiveUpdate({
    ctx: makeContext(),
    authority: authorityA(),
    referenceId: link.referenceId,
    end: 'target',
    targetAccess: { mode: 'authority', authority: authorityB() },
    targetTenantId: 'tenant-B',
  });
  const result = expectOk(pulled);
  assert.equal(result.end, 'target');
  assert.equal(result.deliveries.length, 2);
  assert.equal(result.nextCursor, 'cur-2');
  assert.equal(result.liveLink.target.cursor, 'cur-2');
  assert.equal(result.liveLink.source.cursor, null);
  assert.equal(
    fixture.transportAdapter.calls.some((c) => c.operation === 'fetchPublishedChanges' && c.targetWikiId === 'wiki-B'),
    true,
  );
});

test('ILK-UT-23/27/60/61/62: partial delivery, duplicate suppression, retry bound and failed-state refusal', async () => {
  const fixture = makeInterlinkFixture();
  const link = await createLiveLink(fixture);
  const events = [makeEvent('wiki-A', 1), makeEvent('wiki-A', 2), makeEvent('wiki-A', 3)];
  fixture.publication.scriptChanges('wiki-A', undefined, {
    ok: true,
    value: batchOf('wiki-A', events, 'cur-3' as never),
  });
  fixture.publication.scriptChanges('wiki-A', 'cur-1' as never, {
    ok: true,
    value: batchOf('wiki-A', [events[1]!, events[2]!], 'cur-3' as never),
  });
  fixture.faults.inject('fault.interlink.delivery', (ctx) => ctx.eventIndex === 1);
  const first = await fixture.interlink.pullLiveUpdate({
    ctx: makeContext(),
    authority: authorityA(),
    referenceId: link.referenceId,
    end: 'source',
  });
  const firstResult = expectOk(first);
  assert.equal(firstResult.deliveries.length, 1);
  assert.equal(firstResult.deliveries[0]?.event.sequence, 1);
  assert.equal(firstResult.nextCursor, 'cur-1');
  assert.equal(firstResult.delivery.state, 'retrying');
  assert.equal(firstResult.delivery.attempts, 1);
  assert.equal(firstResult.delivery.lastRefusal, 'internal_error');
  assert.equal(fixture.logs.at(-1)?.event, 'interlink.live_link.delivery_failed');
  assert.equal(fixture.logs.at(-1)?.level, 'error');
  assert.equal(fixture.logs.at(-1)?.operation, 'pullLiveUpdate');
  fixture.faults.clear();

  // Retry is idempotent: the fake may replay already delivered events.
  fixture.publication.scriptChanges('wiki-A', 'cur-1' as never, {
    ok: true,
    value: batchOf('wiki-A', events, 'cur-3' as never),
  });
  const retry = expectOk(
    await fixture.interlink.pullLiveUpdate({
      ctx: makeContext({ requestId: 'req-retry', correlationId: 'corr-retry' }),
      authority: authorityA(),
      referenceId: link.referenceId,
      end: 'source',
    }),
  );
  assert.deepEqual(retry.deliveries.map((d) => d.event.sequence), [2, 3]);
  assert.equal(retry.nextCursor, 'cur-3');
  assert.equal(retry.delivery.state, 'idle');
  assert.equal(retry.delivery.attempts, 0);

  // Replaying event 3 is suppressed by deterministic sequence/delivery id.
  fixture.publication.scriptChanges('wiki-A', 'cur-3' as never, {
    ok: true,
    value: batchOf('wiki-A', [events[2]!], 'cur-3' as never),
  });
  const replay = expectOk(
    await fixture.interlink.pullLiveUpdate({
      ctx: makeContext({ requestId: 'req-replay', correlationId: 'corr-replay' }),
      authority: authorityA(),
      referenceId: link.referenceId,
      end: 'source',
    }),
  );
  assert.equal(replay.deliveries.length, 0);
  assert.equal(replay.nextCursor, 'cur-3');

  // Exhaust retry bound => failed state, further pull refuses internal_error.
  const failureFixture = makeInterlinkFixture();
  const failureLink = await createLiveLink(failureFixture);
  failureFixture.publication.scriptChanges('wiki-A', undefined, {
    ok: true,
    value: batchOf('wiki-A', [makeEvent('wiki-A', 1)], 'cur-1' as never),
  });
  failureFixture.faults.inject('fault.interlink.delivery', (ctx) => ctx.eventIndex === 0);
  let lastState = '';
  for (let i = 0; i < 5; i += 1) {
    const outcome = expectOk(
      await failureFixture.interlink.pullLiveUpdate({
        ctx: makeContext({ requestId: `req-${i}`, correlationId: `corr-${i}` }),
        authority: authorityA(),
        referenceId: failureLink.referenceId,
        end: 'source',
      }),
    );
    lastState = outcome.delivery.state;
    assert.equal(outcome.deliveries.length, 0);
    assert.equal(outcome.nextCursor, null);
  }
  assert.equal(lastState, 'failed');
  await expectInertRefused(
    failureFixture,
    () =>
      failureFixture.interlink.pullLiveUpdate({
        ctx: makeContext({ requestId: 'req-fail', correlationId: 'corr-fail' }),
        authority: authorityA(),
        referenceId: failureLink.referenceId,
        end: 'source',
      }),
    {
      operation: 'pullLiveUpdate',
      refusal: 'internal_error',
      subject: 'referenceId',
    },
  );
  const resynced = expectOk(
    await failureFixture.interlink.resyncLiveLink({
      ctx: makeContext({ requestId: 'req-resync-fail', correlationId: 'corr-resync-fail' }),
      authority: authorityA(),
      referenceId: failureLink.referenceId,
    }),
  );
  assert.equal(resynced.liveLink?.source.delivery.state, 'idle');
  assert.equal(resynced.liveLink?.source.delivery.attempts, 0);
});

test('ILK-UT-54/55/56/57/58/91: mid-flight closure, cursor refusals, outage, revocation and timeout', async () => {
  const fixture = makeInterlinkFixture();
  const link = await createLiveLink(fixture);
  fixture.publication.scriptChanges('wiki-A', undefined, {
    ok: true,
    value: batchOf('wiki-A', [makeEvent('wiki-A', 1)], 'cur-1' as never),
  });
  fixture.publication.onPull = () => {
    fixture.publication.closeWiki('wiki-A');
  };
  await expectRefused(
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
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-closed', correlationId: 'corr-closed' }),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'not_published',
      subject: 'referenceId',
    },
  );

  const fixture2 = makeInterlinkFixture();
  const link2 = await createLiveLink(fixture2);
  fixture2.publication.scriptChanges('wiki-A', undefined, {
    ok: false,
    refusal: 'resync_required',
  });
  await expectInertRefused(
    fixture2,
    () =>
      fixture2.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link2.referenceId,
        end: 'source',
      }),
    {
      operation: 'pullLiveUpdate',
      refusal: 'resync_required',
      subject: 'referenceId',
    },
  );
  fixture2.publication.scriptChanges('wiki-A', undefined, {
    ok: false,
    refusal: 'cursor_invalid',
  });
  await expectInertRefused(
    fixture2,
    () =>
      fixture2.interlink.pullLiveUpdate({
        ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
        authority: authorityA(),
        referenceId: link2.referenceId,
        end: 'source',
      }),
    {
      operation: 'pullLiveUpdate',
      refusal: 'cursor_invalid',
      subject: 'referenceId',
    },
  );
  fixture2.publication.scriptChanges('wiki-A', undefined, {
    ok: false,
    refusal: 'upstream_unavailable',
  });
  await expectInertRefused(
    fixture2,
    () =>
      fixture2.interlink.pullLiveUpdate({
        ctx: makeContext({ requestId: 'req-3', correlationId: 'corr-3' }),
        authority: authorityA(),
        referenceId: link2.referenceId,
        end: 'source',
      }),
    {
      operation: 'pullLiveUpdate',
      refusal: 'upstream_unavailable',
      subject: 'referenceId',
    },
  );

  const fixture3 = makeInterlinkFixture();
  const link3 = await createLiveLink(fixture3, 'tenant-B');
  fixture3.transportAdapter.scriptChangeBatch('wiki-B', undefined, {
    events: [makeEvent('wiki-B', 1)],
    nextCursor: 'cur-1' as never,
    hasMore: false,
  });
  fixture3.transportAdapter.setHooks({
    afterCall: (operation) => {
      if (operation === 'fetchPublishedChanges') {
        fixture3.identity.denyAction('wiki-B', 'wiki.read');
      }
    },
  });
  await expectInertRefused(
    fixture3,
    () =>
      fixture3.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link3.referenceId,
        end: 'target',
        targetAccess: { mode: 'authority', authority: authorityB() },
        targetTenantId: 'tenant-B',
      }),
    {
      operation: 'pullLiveUpdate',
      refusal: 'forbidden',
      subject: 'targetWikiId',
    },
  );
  const stillActive = expectOk(
    await fixture3.interlink.resolveReference({
      ctx: makeContext({ requestId: 'req-still', correlationId: 'corr-still' }),
      authority: authorityA(),
      referenceId: link3.referenceId,
    }),
  );
  assert.equal(stillActive.state, 'active');
  assert.equal(stillActive.liveLink?.target.cursor, null);

  const fixture4 = makeInterlinkFixture();
  const link4 = await createLiveLink(fixture4);
  fixture4.publication.scriptChanges('wiki-A', undefined, {
    ok: false,
    refusal: 'upstream_unavailable',
  });
  fixture4.timeout.expire('pullLiveUpdate');
  await expectInertRefused(
    fixture4,
    () =>
      fixture4.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link4.referenceId,
        end: 'source',
      }),
    {
      operation: 'pullLiveUpdate',
      refusal: 'upstream_unavailable',
      subject: 'referenceId',
    },
  );
});

test('ILK-UT-45/47/49/51/52/53: pull validation, target capability binding, and copy/revoked refusals', async () => {
  const fixture = makeInterlinkFixture();
  const link = await createLiveLink(fixture, 'tenant-B');
  const copy = expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext({ requestId: 'req-copy', correlationId: 'corr-copy' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: copy.referenceId,
        end: 'source',
      }),
    { operation: 'pullLiveUpdate', refusal: 'validation_error', field: 'kind' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
        end: 'source',
        // @ts-expect-error invalid extra field intentionally probed
        cadenceSeconds: 1,
      }),
    { operation: 'pullLiveUpdate', refusal: 'validation_error', field: 'cadenceSeconds' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
        end: 'both' as never,
      }),
    { operation: 'pullLiveUpdate', refusal: 'validation_error', field: 'end' },
  );
  fixture.identity.setOverride('verifyCrossTenantCapabilityBinding', {
    ok: false,
    refusal: 'forbidden',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
        end: 'target',
        targetAccess: { mode: 'capability', capabilityToken: 'tok-valid-0001' },
        targetTenantId: 'tenant-B',
        bindingScope: 'interlink.live_pull',
      }),
    { operation: 'pullLiveUpdate', refusal: 'forbidden', subject: 'referenceId' },
  );
  fixture.identity.clearOverrides();
  fixture.transportAdapter.denyGate('wiki-B', 'reference', 'encryption_lift_required');
  await expectInertRefused(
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
      refusal: 'encryption_lift_required',
      subject: 'targetWikiId',
    },
  );
});

test('ILK-IT-29: cross-tenant target capability binding issue, resolve, pull, revoke', async () => {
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
  const issued = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'req-issue', correlationId: 'corr-issue' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link.referenceId,
      targetTenantId: 'tenant-B',
      targetWikiId: 'wiki-B',
      targetReference: link.referenceId,
      bindingScope: 'interlink.reference',
    }),
  );
  assert.equal(issued.ownership, 'cross_tenant');
  if (issued.ownership !== 'cross_tenant') return;
  assert.equal(issued.binding.bindingId, issued.projection.bindingId);
  assert.equal(issued.binding.targetTenantId, 'tenant-B');
  assert.equal(issued.binding.targetWikiId, 'wiki-B');
  assert.equal(issued.binding.targetReference, link.referenceId);
  assert.equal(issued.binding.scope, 'interlink.reference');
  assert.equal(issued.projection.ownership, 'cross_tenant');
  assert.equal(issued.projection.sharedWikiId, 'wiki-B');
  assert.equal(fixture.identity.issueCrossCalls.length, 1);
  assert.equal(JSON.stringify(fixture.store.exportSnapshot()).includes(issued.token), false);
  assert.equal(JSON.stringify(fixture.logs).includes(issued.token), false);

  const resolved = expectOk(
    await fixture.interlink.resolveCapabilityLink({
      ctx: makeContext({ requestId: 'req-resolve', correlationId: 'corr-resolve' }),
      sharedWikiId: 'wiki-B',
      referenceId: link.referenceId,
      capabilityToken: issued.token,
      targetTenantId: 'tenant-B',
      bindingScope: 'interlink.reference',
    }),
  );
  assert.equal(resolved.ownership, 'cross_tenant');
  if (resolved.ownership !== 'cross_tenant') return;
  assert.equal(resolved.binding.bindingId, issued.binding.bindingId);
  assert.equal(resolved.scope, 'interlink.reference');
  assert.equal(fixture.identity.verifyCrossCalls.length, 1);
  const verifyInput = fixture.identity.verifyCrossCalls[0] as {
    token: string;
    targetTenantId: string;
    targetWikiId: string;
    targetReference: string;
    scope: string;
  };
  assert.equal(verifyInput.token, issued.token);
  assert.equal(verifyInput.targetTenantId, 'tenant-B');
  assert.equal(verifyInput.targetWikiId, 'wiki-B');
  assert.equal(verifyInput.targetReference, link.referenceId);
  assert.equal(verifyInput.scope, 'interlink.reference');

  const livePullIssued = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'req-issue2', correlationId: 'corr-issue2' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link.referenceId,
      targetTenantId: 'tenant-B',
      targetWikiId: 'wiki-B',
      targetReference: link.referenceId,
      bindingScope: 'interlink.live_pull',
    }),
  );
  assert.equal(livePullIssued.ownership, 'cross_tenant');
  if (livePullIssued.ownership !== 'cross_tenant') return;
  fixture.transportAdapter.scriptChangeBatch('wiki-B', undefined, {
    events: [makeEvent('wiki-B', 1)],
    nextCursor: 'cur-1' as never,
    hasMore: false,
  });
  const pulled = expectOk(
    await fixture.interlink.pullLiveUpdate({
      ctx: makeContext({ requestId: 'req-pull', correlationId: 'corr-pull' }),
      authority: authorityA(),
      referenceId: link.referenceId,
      end: 'target',
      targetAccess: { mode: 'capability', capabilityToken: livePullIssued.token },
      targetTenantId: 'tenant-B',
      bindingScope: 'interlink.live_pull',
    }),
  );
  assert.equal(pulled.deliveries.length, 1);

  const revoked = expectOk(
    await fixture.interlink.revokeCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'req-revoke', correlationId: 'corr-revoke' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      bindingId: issued.binding.bindingId,
    }),
  );
  assert.equal(revoked.state, 'revoked');
  assert.equal(fixture.identity.revokeCrossCalls.length, 1);
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx: makeContext({ requestId: 'req-resolve2', correlationId: 'corr-resolve2' }),
        sharedWikiId: 'wiki-B',
        referenceId: link.referenceId,
        capabilityToken: issued.token,
        targetTenantId: 'tenant-B',
        bindingScope: 'interlink.reference',
      }),
    {
      operation: 'resolveCapabilityLink',
      refusal: 'capability_revoked',
      subject: 'referenceId',
    },
  );
});
