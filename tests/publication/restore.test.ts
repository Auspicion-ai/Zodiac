import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPublicationFixture,
  makeAuthority,
  makeContext,
  makeRestoreAuthorization,
} from './fixtures.ts';
import {
  captureState,
  expectOk,
  expectRefused,
  publishWiki,
} from './helpers.ts';

test('PUB-UT-28/96 D-27 closePublicGatesForRestore closes all affected wikis and is idempotent', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  await publishWiki(f, 'wiki-w1');
  await publishWiki(f, 'wiki-w2');
  const authorization = makeRestoreAuthorization({
    restoreId: 'restore-1',
    affectedWikiIds: ['wiki-w1', 'wiki-w2'],
  });
  const directive = expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: authorization,
      restoreId: 'restore-1',
      affectedWikiIds: ['wiki-w1', 'wiki-w2'],
    }),
  );
  assert.equal(directive.complete, true);
  assert.deepEqual(directive.closedWikiIds, ['wiki-w1', 'wiki-w2']);
  assert.deepEqual(directive.pendingWikiIds, []);
  assert.deepEqual(directive.affectedWikiIds, ['wiki-w1', 'wiki-w2']);
  assert.ok(directive.directiveId);
  assert.ok(directive.persistedAt);
  for (const wikiId of ['wiki-w1', 'wiki-w2']) {
    const record = await f.store.load(wikiId);
    assert.equal(record?.closure.state, 'closed');
    assert.equal(record?.closure.reason, 'restore_quarantine');
    assert.equal(record?.closure.tombstoned, false);
    assert.equal(record?.state, 'published');
    await expectRefused(
      f,
      () => f.publication.checkPublicAvailability({ ctx, wikiId }),
      {
        operation: 'checkPublicAvailability',
        event: 'publication.gate_refused',
        refusal: 'not_published',
        field: 'wikiId',
        subject: wikiId,
      },
    );
  }
  assert.ok(f.logger.entries.some((e) => e.event === 'publication.restore_gates_closed'));
  const beforeRetry = captureState(f);
  const retried = expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: authorization,
      restoreId: 'restore-1',
      affectedWikiIds: ['wiki-w1', 'wiki-w2'],
    }),
  );
  assert.equal(retried.complete, true);
  assert.equal(retried.directiveId, directive.directiveId);
  assert.equal(retried.persistedAt, directive.persistedAt);
  assert.equal(captureState(f), beforeRetry);
});

test('PUB-UT-189/166 D-27 partial restore closure stays fail-closed and retry completes', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  await publishWiki(f, 'wiki-r1');
  await publishWiki(f, 'wiki-r2');
  const authorization = makeRestoreAuthorization({
    restoreId: 'restore-partial',
    affectedWikiIds: ['wiki-r1', 'wiki-r2'],
  });
  f.setStoreFaultHook('closeWikiForRestore', ({ wikiId }) => {
    if (wikiId === 'wiki-r2') return { fail: true, refusal: 'internal_error' };
    return undefined;
  });
  const logStart = f.logger.entries.length;
  const partial = expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: authorization,
      restoreId: 'restore-partial',
      affectedWikiIds: ['wiki-r1', 'wiki-r2'],
    }),
  );
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.closedWikiIds, ['wiki-r1']);
  assert.deepEqual(partial.pendingWikiIds, ['wiki-r2']);
  const r1 = await f.store.load('wiki-r1');
  assert.equal(r1?.closure.state, 'closed');
  assert.equal(r1?.closure.reason, 'restore_quarantine');
  await expectRefused(
    f,
    () => f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-r1' }),
    {
      operation: 'checkPublicAvailability',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-r1',
    },
  );
  const errorLogs = f.logger.entries
    .slice(logStart)
    .filter((e) => e.event === 'publication.state_refused' && e.refusal === 'internal_error');
  assert.equal(errorLogs.length, 1);
  assert.equal(errorLogs[0]?.operation, 'closePublicGatesForRestore');
  assert.equal(errorLogs[0]?.level, 'error');
  assert.equal(errorLogs[0]?.field, 'affectedWikiIds');
  assert.equal(errorLogs[0]?.subject, 'wiki-r2');

  f.clearStoreFaultHooks('closeWikiForRestore');
  const completed = expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: authorization,
      restoreId: 'restore-partial',
      affectedWikiIds: ['wiki-r1', 'wiki-r2'],
    }),
  );
  assert.equal(completed.complete, true);
  assert.deepEqual(completed.closedWikiIds, ['wiki-r1', 'wiki-r2']);
  assert.deepEqual(completed.pendingWikiIds, []);
  const r2 = await f.store.load('wiki-r2');
  assert.equal(r2?.closure.state, 'closed');
});

test('PUB-UT-123/124/187/188/190 D-27 restore authorization validation', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const good = makeRestoreAuthorization({
    restoreId: 'restore-v',
    affectedWikiIds: ['wiki-a', 'wiki-b'],
  });
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: good,
      restoreId: undefined as never,
      affectedWikiIds: ['wiki-a', 'wiki-b'],
    }),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'restoreId',
      subject: 'request',
    },
  );
  const missingAuthField = { ...good } as Record<string, unknown>;
  delete missingAuthField.expiresAt;
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: missingAuthField as never,
      restoreId: 'restore-v',
      affectedWikiIds: ['wiki-a', 'wiki-b'],
    }),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'restoreAuthorization',
      subject: 'request',
    },
  );
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: { ...good, extra: true } as never,
      restoreId: 'restore-v',
      affectedWikiIds: ['wiki-a', 'wiki-b'],
    }),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'restoreAuthorization',
      subject: 'request',
    },
  );
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: { ...good, authorityKind: 1 } as never,
      restoreId: 'restore-v',
      affectedWikiIds: ['wiki-a', 'wiki-b'],
    }),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'restoreAuthorization',
      subject: 'request',
    },
  );
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: makeRestoreAuthorization({
        restoreId: 'restore-v',
        affectedWikiIds: ['wiki-a', 'wiki-b'],
        authorityKind: 'owner',
      }),
      restoreId: 'restore-v',
      affectedWikiIds: ['wiki-a', 'wiki-b'],
    }),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'forbidden',
      field: 'restoreAuthorization',
      subject: 'restore.authority',
    },
  );
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: makeRestoreAuthorization({
        restoreId: 'restore-v',
        affectedWikiIds: ['wiki-a', 'wiki-b'],
        state: 'revoked',
      }),
      restoreId: 'restore-v',
      affectedWikiIds: ['wiki-a', 'wiki-b'],
    }),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'forbidden',
      field: 'restoreAuthorization',
      subject: 'restore.authority',
    },
  );
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: makeRestoreAuthorization({
        restoreId: 'restore-v',
        affectedWikiIds: ['wiki-a', 'wiki-b'],
        expiresAt: '2020-01-01T00:00:00.000Z',
      }),
      restoreId: 'restore-v',
      affectedWikiIds: ['wiki-a', 'wiki-b'],
    }),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'forbidden',
      field: 'restoreAuthorization',
      subject: 'restore.authority',
    },
  );
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: good,
      restoreId: 'restore-other',
      affectedWikiIds: ['wiki-a', 'wiki-b'],
    }),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'forbidden',
      field: 'restoreAuthorization',
      subject: 'restore.authority',
    },
  );
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: makeRestoreAuthorization({
        restoreId: 'restore-v',
        affectedWikiIds: ['wiki-a'],
      }),
      restoreId: 'restore-v',
      affectedWikiIds: ['wiki-a', 'wiki-b'],
    }),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'forbidden',
      field: 'restoreAuthorization',
      subject: 'restore.authority',
    },
  );
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: good,
      restoreId: 'restore-v',
      affectedWikiIds: [],
    }),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'affectedWikiIds',
      subject: 'request',
    },
  );
  assert.equal(f.store.exportSnapshot().directives.length, 0, 'no closure directive persisted on refusal');
  assert.equal(f.store.exportSnapshot().restoreMarkers.length, 0);
});

test('PUB-UT-29/30/99/125/126/185 release restore gate with quarantine/reconcile rules', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  await publishWiki(f, 'wiki-pub-restore');
  // wiki-priv-restore remains private with no publication record.
  const authorization = makeRestoreAuthorization({
    restoreId: 'restore-rel',
    affectedWikiIds: ['wiki-pub-restore', 'wiki-priv-restore'],
  });
  expectOk(
    await f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: authorization,
      restoreId: 'restore-rel',
      affectedWikiIds: ['wiki-pub-restore', 'wiki-priv-restore'],
    }),
  );
  const pubAuthority = makeAuthority({ wikiId: 'wiki-pub-restore' });
  const privAuthority = makeAuthority({ wikiId: 'wiki-priv-restore' });

  f.catalog.setState('wiki-pub-restore', {
    wikiId: 'wiki-pub-restore',
    tenantId: 'tenant-1',
    watermark: 'wm' as never,
    format: 'provident-graph/1',
    formatVersion: 1,
    generation: 1,
    quarantine: { wikiId: 'wiki-pub-restore', state: 'quarantined', since: '2026-06-01T00:00:00.000Z' },
    publicProjection: { projected: false },
  });
  await expectRefused(
    f,
    () => f.publication.releaseRestorePublicGate({
      ctx,
      authority: pubAuthority,
      restoreId: 'restore-rel',
      wikiId: 'wiki-pub-restore',
    }),
    {
      operation: 'releaseRestorePublicGate',
      event: 'publication.gate_refused',
      refusal: 'quarantined',
      field: 'catalog',
      subject: 'wiki-pub-restore',
    },
  );
  assert.equal((await f.store.load('wiki-pub-restore'))?.closure.state, 'closed');

  f.catalog.getStateMode = 'unavailable';
  await expectRefused(
    f,
    () => f.publication.releaseRestorePublicGate({
      ctx,
      authority: pubAuthority,
      restoreId: 'restore-rel',
      wikiId: 'wiki-pub-restore',
    }),
    {
      operation: 'releaseRestorePublicGate',
      event: 'publication.gate_refused',
      refusal: 'upstream_unavailable',
      field: 'catalog',
      level: 'error',
      subject: 'wiki-pub-restore',
    },
  );
  f.catalog.getStateMode = 'ok';
  f.catalog.setState('wiki-pub-restore', {
    wikiId: 'wiki-pub-restore',
    tenantId: 'tenant-1',
    watermark: 'wm' as never,
    format: 'provident-graph/1',
    formatVersion: 1,
    generation: 1,
    quarantine: { wikiId: 'wiki-pub-restore', state: 'active' },
    publicProjection: { projected: true, watermark: 'wm' as never },
  });
  const releasedPub = expectOk(
    await f.publication.releaseRestorePublicGate({
      ctx,
      authority: pubAuthority,
      restoreId: 'restore-rel',
      wikiId: 'wiki-pub-restore',
    }),
  );
  assert.equal(releasedPub.released, true);
  assert.equal(releasedPub.closureState, 'open');
  assert.equal(releasedPub.restoreId, 'restore-rel');
  const availability = expectOk(
    await f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-pub-restore' }),
  );
  assert.equal(availability.publiclyAvailable, true);

  const releasedPriv = expectOk(
    await f.publication.releaseRestorePublicGate({
      ctx,
      authority: privAuthority,
      restoreId: 'restore-rel',
      wikiId: 'wiki-priv-restore',
    }),
  );
  assert.equal(releasedPriv.released, false);
  assert.equal(releasedPriv.closureState, 'closed');
  assert.equal((await f.store.load('wiki-priv-restore'))?.closure.state, 'closed');

  await expectRefused(
    f,
    () => f.publication.releaseRestorePublicGate({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-pub-restore', role: 'viewer' }),
      restoreId: 'restore-rel',
      wikiId: 'wiki-pub-restore',
    }),
    {
      operation: 'releaseRestorePublicGate',
      event: 'publication.gate_refused',
      refusal: 'forbidden',
      field: 'authority',
      subject: 'wiki-pub-restore',
    },
  );
  await expectRefused(
    f,
    () => f.publication.releaseRestorePublicGate({
      ctx,
      authority: pubAuthority,
      restoreId: undefined as never,
      wikiId: 'wiki-pub-restore',
    }),
    {
      operation: 'releaseRestorePublicGate',
      event: 'publication.gate_refused',
      refusal: 'validation_error',
      field: 'restoreId',
      subject: 'wiki-pub-restore',
    },
  );
  f.identity.missingAcl.add('wiki-invisible-release');
  await expectRefused(
    f,
    () => f.publication.releaseRestorePublicGate({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-invisible-release' }),
      restoreId: 'restore-rel',
      wikiId: 'wiki-invisible-release',
    }),
    {
      operation: 'releaseRestorePublicGate',
      event: 'publication.gate_refused',
      refusal: 'wiki_not_found',
      field: 'wikiId',
      subject: 'wiki-invisible-release',
    },
  );
});
