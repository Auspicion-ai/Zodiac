import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getLimitNumber } from '../../src/shared/canonical.ts';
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
  expectInertRefused,
  expectOk,
  expectRefused,
} from './helpers.ts';
import {
  readDeletionSweepStatus,
  recordTombstonePropagationStatus,
} from '../../src/interlink/publication/sweep-status-adapter.ts';

test('list operations enforce authorized source encryption gate (forged caller level ignored)', async () => {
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
      fixture.interlink.listReferences({
        ctx: makeContext(),
        authority: authorityA({ encryptionLevel: 'public' }),
        wikiId: 'wiki-A',
      }),
    { operation: 'listReferences', refusal: 'encryption_lift_required', subject: 'wikiId' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listCapabilityLinkGrants({
        ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
        authority: authorityA({ encryptionLevel: 'public' }),
        wikiId: 'wiki-A',
      }),
    {
      operation: 'listCapabilityLinkGrants',
      refusal: 'encryption_lift_required',
      subject: 'wikiId',
    },
  );
});

test('throwing dependency maps to upstream_unavailable without uncaught throw', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  (fixture.publication as unknown as { getPublicationTombstone: () => Promise<never> }).getPublicationTombstone =
    async () => {
      throw new Error('raw upstream failure with /secret/path');
    };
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
    { operation: 'createLiveLink', refusal: 'upstream_unavailable', subject: 'sourceWikiId' },
  );
});

test('transport rejects oversized change batch without forwarding', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  const events = Array.from({ length: getLimitNumber('api_page_size_max') + 1 }, (_, i) =>
    makeEvent('wiki-B', i + 1),
  );
  fixture.transportAdapter.scriptChangeBatch('wiki-B', undefined, {
    events,
    nextCursor: 'cur-last' as never,
    hasMore: true,
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.transport.fetchPublishedChanges({
        ctx: makeContext(),
        targetWikiId: 'wiki-B',
        limit: getLimitNumber('api_page_size_max'),
      }),
    {
      operation: 'fetchPublishedChanges',
      refusal: 'payload_too_large',
      field: 'events',
      subject: 'wiki-B',
    },
  );
});

test('resolveCapabilityLink target binding missing and source gate closure', async () => {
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
  fixture.identity.setOverride('verifyCrossTenantCapabilityBinding', {
    ok: false,
    refusal: 'forbidden',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx: makeContext(),
        sharedWikiId: 'wiki-B',
        referenceId: link.referenceId,
        capabilityToken: 'tok-valid-0001',
        targetTenantId: 'tenant-B',
        bindingScope: 'interlink.reference',
      }),
    { operation: 'resolveCapabilityLink', refusal: 'forbidden', subject: 'referenceId' },
  );
  fixture.identity.clearOverrides();

  const sourceIssued = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'req-issue', correlationId: 'corr-issue' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link.referenceId,
    }),
  );
  if (sourceIssued.ownership !== 'source_owned') assert.fail('expected source-owned');
  fixture.publication.closeWiki('wiki-A');
  await expectRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx: makeContext({ requestId: 'req-resolve', correlationId: 'corr-resolve' }),
        sharedWikiId: 'wiki-A',
        referenceId: link.referenceId,
        capabilityToken: sourceIssued.token,
      }),
    {
      operation: 'resolveCapabilityLink',
      refusal: 'not_published',
      subject: 'referenceId',
      allowMutation: true,
    },
  );
  assert.equal(fixture.store.getReference('tenant-A', link.referenceId)?.state, 'tombstoned');
});

test('D-29 publication sweep status fields are read truthfully through adapter', async () => {
  const fixture = makeInterlinkFixture();
  const status = {
    sweepId: 'sweep-0001',
    wikiId: 'wiki-B',
    tenantId: 'tenant-B',
    state: 'in_progress',
    requestedAt: '2026-12-23T00:00:00.000Z',
    retentionWindowDays: 30,
    earliestFinalizeAt: '2027-01-22T00:00:00.000Z',
    gateClosed: true,
    sweepInitialized: true,
    steps: [],
    catalogPublicRowsWithdrawn: true,
    privateRowsPurged: false,
    discoveryWithdrawn: true,
    tombstonePropagation: 'recorded_lazy',
    completionBlockedBy: ['tombstone_propagation', 'retention_window'],
  } as const;
  fixture.publication.scriptSweepStatus('wiki-B', { ok: true, value: status as never });
  const read = expectOk(
    await readDeletionSweepStatus(
      fixture.composition.runtime,
      'revalidateReferences',
      makeContext(),
      authorityB(),
      'wiki-B',
    ),
  );
  assert.equal(read.tombstonePropagation, 'recorded_lazy');
  assert.deepEqual(read.completionBlockedBy, ['tombstone_propagation', 'retention_window']);

  fixture.publication.recordPropagationOutcome = {
    ok: true,
    value: {
      ...status,
      tombstonePropagation: 'propagated',
      completionBlockedBy: ['retention_window'],
    } as never,
  };
  const recorded = expectOk(
    await recordTombstonePropagationStatus(
      fixture.composition.runtime,
      'revalidateReferences',
      makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
      authorityB(),
      { wikiId: 'wiki-B', propagation: 'propagated', auditRef: 'audit-1' },
    ),
  );
  assert.equal(recorded.tombstonePropagation, 'propagated');
  assert.deepEqual(recorded.completionBlockedBy, ['retention_window']);
  assert.equal(fixture.publication.recordPropagationCalls.length, 1);
});

test('transport fetchTargetAuthority verifies exact capability binding', async () => {
  const fixture = makeInterlinkFixture();
  fixture.transportAdapter.configureWiki('wiki-B', { published: true });
  fixture.transportAdapter.setAuthority('wiki-B', authorityB());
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
      ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
      targetWikiId: 'wiki-B',
      targetTenantId: 'tenant-B',
      targetReference: 'reference-0001',
      capabilityToken: 'tok-cross-0001',
      bindingScope: 'interlink.reference',
    }),
  );
  assert.equal(authority.tenantId, 'tenant-B');
  const verifyInput = fixture.identity.verifyCrossCalls[0] as Record<string, unknown>;
  assert.equal(verifyInput.targetTenantId, 'tenant-B');
  assert.equal(verifyInput.targetWikiId, 'wiki-B');
  assert.equal(verifyInput.targetReference, 'reference-0001');
  assert.equal(verifyInput.scope, 'interlink.reference');
  assert.equal(JSON.stringify(fixture.logs).includes('tok-cross-0001'), false);
});

test('ILK-UT-88: local binding marked revoked refuses capability_revoked; grantId revoke lookup fallback', async () => {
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
      ctx: makeContext({ requestId: 'req-i', correlationId: 'corr-i' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link.referenceId,
    }),
  );
  if (issued.ownership !== 'source_owned') assert.fail('expected source-owned');
  const stored = fixture.store.getBinding('tenant-A', issued.binding.bindingId)!;
  fixture.store.saveBinding('tenant-A', {
    sourceWikiId: stored.sourceWikiId,
    binding: { ...stored.binding, state: 'revoked' } as typeof stored.binding,
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx: makeContext({ requestId: 'req-r', correlationId: 'corr-r' }),
        sharedWikiId: 'wiki-A',
        referenceId: link.referenceId,
        capabilityToken: issued.token,
      }),
    { operation: 'resolveCapabilityLink', refusal: 'capability_revoked', subject: 'referenceId' },
  );

  const fixture2 = makeInterlinkFixture();
  publishedPair(fixture2);
  const link2 = expectOk(
    await fixture2.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const issued2 = expectOk(
    await fixture2.interlink.issueCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'req-i2', correlationId: 'corr-i2' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link2.referenceId,
    }),
  );
  if (issued2.ownership !== 'source_owned') assert.fail('expected source-owned');
  const revoked = expectOk(
    await fixture2.interlink.revokeCapabilityLinkGrant({
      ctx: makeContext({ requestId: 'req-r2', correlationId: 'corr-r2' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      bindingId: issued2.binding.grantId,
    }),
  );
  assert.equal(revoked.state, 'revoked');
  assert.equal(fixture2.identity.revokeGrantCalls[0]?.grantId, issued2.binding.grantId);
});
