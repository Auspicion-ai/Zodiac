import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  authorityA,
  authorityB,
  makeContext,
  makeInterlinkFixture,
  publishedPair,
} from './fixtures.ts';
import { captureState, expectInertRefused, expectOk, expectRefused } from './helpers.ts';

async function makeLink(fixture: ReturnType<typeof makeInterlinkFixture>) {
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

test('ILK-UT-37/96: closure tombstones reference; retention 30d retained then purged by revalidation', async () => {
  const fixture = makeInterlinkFixture();
  const link = await makeLink(fixture);
  fixture.publication.closeWiki('wiki-B');
  const refused = await expectRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext(),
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
  assert.equal(refused.ok, false);
  const stored = fixture.store.getReference('tenant-A', link.referenceId);
  assert.equal(stored?.state, 'tombstoned');
  assert.equal(stored?.tombstone?.reason, 'publication_gate_closed');
  assert.equal(stored?.tombstone?.end, 'target');
  assert.equal(stored?.tombstone?.retentionWindowDays, 30);
  assert.equal(stored?.tombstone?.purgeAfter, '2027-01-22T00:00:00.000Z');

  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'not_published',
      subject: 'referenceId',
    },
  );

  const listed = expectOk(
    await fixture.interlink.listReferences({
      ctx: makeContext({ requestId: 'req-list', correlationId: 'corr-list' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      state: 'tombstoned',
    }),
  );
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0]?.tombstone?.retentionWindowDays, 30);

  fixture.clock.advanceDays(29);
  const stillRetained = expectOk(
    await fixture.interlink.revalidateReferences({
      ctx: makeContext({ requestId: 'req-29', correlationId: 'corr-29' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(stillRetained.items[0]?.state, 'tombstoned');
  assert.ok(fixture.store.getReference('tenant-A', link.referenceId));

  fixture.clock.advanceDays(1);
  const purged = expectOk(
    await fixture.interlink.revalidateReferences({
      ctx: makeContext({ requestId: 'req-30', correlationId: 'corr-30' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(purged.items[0]?.state, 'purged');
  assert.equal(fixture.store.getReference('tenant-A', link.referenceId), undefined);
  const listedAfter = expectOk(
    await fixture.interlink.listReferences({
      ctx: makeContext({ requestId: 'req-after', correlationId: 'corr-after' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(listedAfter.items.length, 0);
  assert.equal(fixture.logs.some((l) => l.event === 'interlink.reference.purged'), true);
});

test('ILK-UT-25 custom retention window is honored', async () => {
  const fixture = makeInterlinkFixture({ retentionWindowDays: 10 });
  const link = await makeLink(fixture);
  fixture.publication.closeWiki('wiki-B');
  await expectRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext(),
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
  const stored = fixture.store.getReference('tenant-A', link.referenceId);
  assert.equal(stored?.tombstone?.retentionWindowDays, 10);
  assert.equal(stored?.tombstone?.purgeAfter, '2027-01-02T00:00:00.000Z');
  fixture.clock.advanceDays(10);
  const result = expectOk(
    await fixture.interlink.revalidateReferences({
      ctx: makeContext(),
      authority: authorityA(),
      wikiId: 'wiki-A',
    }),
  );
  assert.equal(result.items[0]?.state, 'purged');
});

test('ILK-UT-10: revalidate page tombstones closed active refs atomically and reports statuses', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.publication.publishPublicWiki('wiki-C');
  fixture.transportAdapter.configureWiki('wiki-C', { published: true });
  const active = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
    }),
  );
  const closing = expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-C',
      targetTenantId: 'tenant-C',
      direction: 'local_to_remote',
    }),
  );
  fixture.publication.closeWiki('wiki-C');
  fixture.transportAdapter.closeWiki('wiki-C');
  const result = expectOk(
    await fixture.interlink.revalidateReferences({
      ctx: makeContext({ requestId: 'req-3', correlationId: 'corr-3' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 10,
    }),
  );
  assert.equal(result.wikiId, 'wiki-A');
  assert.deepEqual(
    result.items.map((item) => [item.referenceId, item.state]),
    [
      [active.referenceId, 'active'],
      [closing.referenceId, 'tombstoned'],
    ],
  );
  const tombstoned = fixture.store.getReference('tenant-A', closing.referenceId);
  assert.equal(tombstoned?.state, 'tombstoned');
  assert.equal(tombstoned?.tombstone?.end, 'target');
  assert.equal(fixture.store.getReference('tenant-A', active.referenceId)?.state, 'active');
});

test('ILK-UT-33/34/32: resolve revoked, tombstoned and foreign references', async () => {
  const fixture = makeInterlinkFixture();
  const link = await makeLink(fixture);
  const revoked = expectOk(
    await fixture.interlink.revokeLiveLink({
      ctx: makeContext({ requestId: 'req-rev', correlationId: 'corr-rev' }),
      authority: authorityA(),
      referenceId: link.referenceId,
    }),
  );
  assert.equal(revoked.state, 'revoked');
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-2', correlationId: 'corr-2' }),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'forbidden',
      subject: 'referenceId',
    },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-3', correlationId: 'corr-3' }),
        authority: authorityB({ wikiId: 'wiki-A', tenantId: 'tenant-B' }),
        referenceId: link.referenceId,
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
        ctx: makeContext({ requestId: 'req-4', correlationId: 'corr-4' }),
        authority: authorityA(),
        referenceId: 'reference-9999',
      }),
    {
      operation: 'resolveReference',
      refusal: 'wiki_not_found',
      subject: 'referenceId',
    },
  );
});

test('ILK-UT-76/77/83/84: malformed, foreign-tenant and filter-mismatched cursors are rejected', async () => {
  const fixture = makeInterlinkFixture();
  await makeLink(fixture);
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listReferences({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
        cursor: 'not-a-cursor' as never,
      }),
    { operation: 'listReferences', refusal: 'cursor_invalid', field: 'cursor' },
  );

  // Build a real foreign-tenant signed cursor.
  for (const n of [1, 2]) {
    expectOk(
      await fixture.interlink.createLiveLink({
        ctx: makeContext({ requestId: `rb${n}`, correlationId: `rcb${n}` }),
        authority: authorityB(),
        sourceWikiId: 'wiki-B',
        targetWikiId: 'wiki-A',
        direction: 'local_to_remote',
      }),
    );
  }
  const tenantBPage = expectOk(
    await fixture.interlink.listReferences({
      ctx: makeContext({ requestId: 'rb-list', correlationId: 'rcb-list' }),
      authority: authorityB(),
      wikiId: 'wiki-B',
      limit: 1,
    }),
  );
  assert.ok(tenantBPage.nextCursor);
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listReferences({
        ctx: makeContext({ requestId: 'foreign', correlationId: 'foreign-c' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        limit: 1,
        cursor: tenantBPage.nextCursor!,
      }),
    { operation: 'listReferences', refusal: 'cursor_invalid', field: 'cursor' },
  );

  // Build a same-tenant cursor and use it with a different filter shape.
  expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext({ requestId: 'req-3', correlationId: 'corr-3' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'x' },
    }),
  );
  const paged = expectOk(
    await fixture.interlink.listReferences({
      ctx: makeContext({ requestId: 'req-4', correlationId: 'corr-4' }),
      authority: authorityA(),
      wikiId: 'wiki-A',
      limit: 1,
    }),
  );
  assert.ok(paged.nextCursor);
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listReferences({
        ctx: makeContext({ requestId: 'req-5', correlationId: 'corr-5' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        kind: 'copy',
        limit: 1,
        cursor: paged.nextCursor!,
      }),
    { operation: 'listReferences', refusal: 'cursor_invalid', field: 'cursor' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listReferences({
        ctx: makeContext({ requestId: 'req-6', correlationId: 'corr-6' }),
        authority: authorityA({ wikiId: 'wiki-Z' }),
        wikiId: 'wiki-A',
      }),
    { operation: 'listReferences', refusal: 'wiki_not_found', subject: 'wikiId' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.revalidateReferences({
        ctx: makeContext({ requestId: 'req-7', correlationId: 'corr-7' }),
        authority: authorityA(),
        wikiId: 'wiki-A',
        cursor: 'bad' as never,
      }),
    { operation: 'revalidateReferences', refusal: 'cursor_invalid', field: 'cursor' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.revalidateReferences({
        ctx: makeContext({ requestId: 'req-8', correlationId: 'corr-8' }),
        authority: authorityA(),
        wikiId: 'wiki-B',
      }),
    { operation: 'revalidateReferences', refusal: 'wiki_not_found', subject: 'wikiId' },
  );
});
