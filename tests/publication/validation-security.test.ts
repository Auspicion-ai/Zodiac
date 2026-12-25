import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPublicationFixture,
  makeAuthority,
  makeContext,
  makeRestoreAuthorization,
  ThrowingLogSink,
  type PublicationFixture,
} from './fixtures.ts';
import {
  assertLogsClean,
  captureState,
  expectOk,
  expectRefused,
  publishWiki,
} from './helpers.ts';
import type { Outcome } from '../../src/publication/ports/publication-port.ts';

type AnyOp = (input: unknown) => Promise<Outcome<unknown>>;

function callOperation(
  f: PublicationFixture,
  op: string,
  input: unknown,
): Promise<Outcome<unknown>> {
  const target =
    op === 'advertiseWiki' || op === 'withdrawWiki' || op === 'getDiscoveryRecord'
      ? (f.discovery as unknown as Record<string, AnyOp>)
      : (f.publication as unknown as Record<string, AnyOp>);
  const fn = target[op];
  if (!fn) throw new Error(`missing operation ${op}`);
  return fn.call(target, input);
}

test('PUB-UT-38/39/40/41/181 getPublicationState validation, ACL and correlation bounds', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-s' });
  await expectRefused(
    f,
    () => f.publication.getPublicationState({ ctx, authority } as never),
    {
      operation: 'getPublicationState',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'wikiId',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicationState({ ctx, authority, wikiId: 'wiki-s', extra: true } as never),
    {
      operation: 'getPublicationState',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'extra',
      subject: 'wiki-s',
    },
  );
  f.identity.missingAcl.add('wiki-missing-s');
  await expectRefused(
    f,
    () => f.publication.getPublicationState({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-missing-s' }),
      wikiId: 'wiki-missing-s',
    }),
    {
      operation: 'getPublicationState',
      event: 'publication.state_refused',
      refusal: 'wiki_not_found',
      field: 'wikiId',
      subject: 'wiki-missing-s',
    },
  );
  f.identity.missingAcl.clear();
  f.identity.denyAction('wiki-s', 'wiki.read');
  await expectRefused(
    f,
    () => f.publication.getPublicationState({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-s' }),
      wikiId: 'wiki-s',
    }),
    {
      operation: 'getPublicationState',
      event: 'publication.state_refused',
      refusal: 'forbidden',
      field: 'authority',
      subject: 'wiki-s',
    },
  );
  f.identity.allowAction('wiki-s', 'wiki.read');
  await expectRefused(
    f,
    () => f.publication.getPublicationState({
      ctx: makeContext({ correlationId: 'c'.repeat(129) }),
      authority,
      wikiId: 'wiki-s',
    }),
    {
      operation: 'getPublicationState',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'correlationId',
      subject: 'wiki-s',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicationState({
      ctx: makeContext({ requestId: 'r'.repeat(129) }),
      authority,
      wikiId: 'wiki-s',
    }),
    {
      operation: 'getPublicationState',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'requestId',
      subject: 'wiki-s',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicationState({
      ctx: makeContext({ surface: 'carrier-pigeon' as never }),
      authority,
      wikiId: 'wiki-s',
    }),
    {
      operation: 'getPublicationState',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'surface',
      subject: 'wiki-s',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicationState({
      ctx,
      authority: { ...authority, role: 'admin' } as never,
      wikiId: 'wiki-s',
    }),
    {
      operation: 'getPublicationState',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'authority',
      subject: 'wiki-s',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicationState({
      ctx,
      authority,
      wikiId: 'wiki-other',
    }),
    {
      operation: 'getPublicationState',
      event: 'publication.state_refused',
      refusal: 'wiki_not_found',
      field: 'wikiId',
      subject: 'wiki-other',
    },
  );
  // Tenant isolation: a record under another tenant is invisible.
  const { authority: pubAuth } = await publishWiki(f, 'wiki-tenant');
  const record = await f.store.load('wiki-tenant');
  assert.ok(record);
  await f.store.saveRecord({
    wikiId: 'wiki-tenant',
    expectedRevision: record.revision,
    record: { ...record, tenantId: 'tenant-other' },
  });
  await expectRefused(
    f,
    () => f.publication.getPublicationState({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-tenant' }),
      wikiId: 'wiki-tenant',
    }),
    {
      operation: 'getPublicationState',
      event: 'publication.state_refused',
      refusal: 'wiki_not_found',
      field: 'wikiId',
      subject: 'wiki-tenant',
    },
  );
  void pubAuth;
});

test('PUB-UT-42..59/101..103/175 all 22 port operations reject unexpected keys with one redacted log', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-x' });
  const restoreAuth = makeRestoreAuthorization({
    restoreId: 'restore-x',
    affectedWikiIds: ['wiki-x'],
  });
  const cases: Array<{
    op: string;
    event: string;
    input: Record<string, unknown>;
    subject?: string;
  }> = [
    { op: 'getPublicationState', event: 'publication.state_refused', input: { ctx, authority, wikiId: 'wiki-x' } },
    { op: 'transitionPublication', event: 'publication.transition_refused', input: { ctx, authority, wikiId: 'wiki-x', to: 'published', step: 'request' } },
    { op: 'checkPublicationGate', event: 'publication.gate_refused', input: { ctx, authority, wikiId: 'wiki-x', path: 'searchability' } },
    { op: 'checkPublicPublicationGate', event: 'publication.gate_refused', input: { ctx, wikiId: 'wiki-x', path: 'searchability' } },
    { op: 'checkPublicAvailability', event: 'publication.gate_refused', input: { ctx, wikiId: 'wiki-x' } },
    { op: 'getPublicationTombstone', event: 'publication.gate_refused', input: { ctx, wikiId: 'wiki-x' } },
    { op: 'recordTombstonePropagation', event: 'publication.deletion_refused', input: { ctx, authority, wikiId: 'wiki-x', propagation: 'propagated' } },
    { op: 'reprojectPublishedWiki', event: 'publication.projection_refused', input: { ctx, authority, wikiId: 'wiki-x' } },
    { op: 'gateCitation', event: 'publication.citation_refused', input: { ctx, wikiId: 'wiki-x' } },
    { op: 'getPublicFactSheet', event: 'publication.citation_refused', input: { ctx, wikiId: 'wiki-x' } },
    { op: 'pullPublishedChanges', event: 'publication.feed_refused', input: { ctx, authority, wikiId: 'wiki-x' } },
    { op: 'resyncPublishedFeed', event: 'publication.feed_refused', input: { ctx, authority, wikiId: 'wiki-x' } },
    { op: 'pullNotificationBatches', event: 'publication.feed_refused', input: { ctx, authority, wikiId: 'wiki-x' } },
    { op: 'requestWikiDeletion', event: 'publication.deletion_refused', input: { ctx, authority, wikiId: 'wiki-x' } },
    { op: 'runDeletionSweep', event: 'publication.deletion_refused', input: { ctx, authority, wikiId: 'wiki-x' } },
    { op: 'finalizeWikiDeletion', event: 'publication.deletion_refused', input: { ctx, authority, wikiId: 'wiki-x' } },
    { op: 'getDeletionSweepStatus', event: 'publication.deletion_refused', input: { ctx, authority, wikiId: 'wiki-x' } },
    { op: 'closePublicGatesForRestore', event: 'publication.state_refused', input: { ctx, restoreAuthorization: restoreAuth, restoreId: 'restore-x', affectedWikiIds: ['wiki-x'] }, subject: 'request' },
    { op: 'releaseRestorePublicGate', event: 'publication.gate_refused', input: { ctx, authority, wikiId: 'wiki-x', restoreId: 'restore-x' } },
    { op: 'advertiseWiki', event: 'discovery.advertise_refused', input: { ctx, authority, wikiId: 'wiki-x', advertiseVectors: false } },
    { op: 'withdrawWiki', event: 'discovery.withdraw_refused', input: { ctx, authority, wikiId: 'wiki-x' } },
    { op: 'getDiscoveryRecord', event: 'discovery.read_refused', input: { ctx, authority, wikiId: 'wiki-x' } },
  ];
  assert.equal(cases.length, 22);
  for (const c of cases) {
    await expectRefused(
      f,
      () => callOperation(f, c.op, { ...c.input, extra: true }),
      {
        operation: c.op,
        event: c.event,
        refusal: 'validation_error',
        field: 'extra',
        ...(c.subject !== undefined ? { subject: c.subject } : { subject: 'wiki-x' }),
      },
    );
  }
  assertLogsClean(f);
});

test('PUB-UT-59/64/79/84/87..90/108/127..136/186 input validation matrix', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-v' });
  await expectRefused(
    f,
    () => f.publication.checkPublicationGate({
      ctx,
      authority,
      wikiId: 'wiki-v',
      path: 'export' as never,
    }),
    {
      operation: 'checkPublicationGate',
      event: 'publication.gate_refused',
      refusal: 'validation_error',
      field: 'path',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.checkPublicPublicationGate({
      ctx,
      wikiId: 'wiki-v',
      path: 'discoverability' as never,
    }),
    {
      operation: 'checkPublicPublicationGate',
      event: 'publication.gate_refused',
      refusal: 'validation_error',
      field: 'path',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.gateCitation({ ctx, wikiId: 'wiki-v', extra: true } as never),
    {
      operation: 'gateCitation',
      event: 'publication.citation_refused',
      refusal: 'validation_error',
      field: 'extra',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicFactSheet({ ctx, wikiId: 'wiki-v', extra: true } as never),
    {
      operation: 'getPublicFactSheet',
      event: 'publication.citation_refused',
      refusal: 'validation_error',
      field: 'extra',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-v',
      limit: 101,
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'limit',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-v',
      limit: '50' as never,
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'limit',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-v',
      cadenceOverride: 1,
    } as never),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'cadenceOverride',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.pullNotificationBatches({
      ctx,
      authority,
      wikiId: 'wiki-v',
      limit: 101,
    }),
    {
      operation: 'pullNotificationBatches',
      event: 'publication.feed_refused',
      refusal: 'validation_error',
      field: 'limit',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-v',
      advertiseVectors: 'yes' as never,
    }),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'validation_error',
      field: 'advertiseVectors',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-v',
    } as never),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'validation_error',
      field: 'advertiseVectors',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.discovery.withdrawWiki({ ctx, authority, wikiId: 'wiki-v', extra: true } as never),
    {
      operation: 'withdrawWiki',
      event: 'discovery.withdraw_refused',
      refusal: 'validation_error',
      field: 'extra',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.discovery.getDiscoveryRecord({ ctx, authority, wikiId: 'wiki-v', extra: true } as never),
    {
      operation: 'getDiscoveryRecord',
      event: 'discovery.read_refused',
      refusal: 'validation_error',
      field: 'extra',
      subject: 'wiki-v',
    },
  );
  const restoreAuth = makeRestoreAuthorization({
    restoreId: 'restore-v',
    affectedWikiIds: ['wiki-v'],
  });
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: restoreAuth,
      restoreId: 'restore-v',
      affectedWikiIds: ['wiki-v'],
      extra: true,
    } as never),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'validation_error',
      field: 'extra',
      subject: 'request',
    },
  );
  await expectRefused(
    f,
    () => f.publication.releaseRestorePublicGate({
      ctx,
      authority,
      restoreId: 'restore-v',
      wikiId: 'wiki-v',
      extra: true,
    } as never),
    {
      operation: 'releaseRestorePublicGate',
      event: 'publication.gate_refused',
      refusal: 'validation_error',
      field: 'extra',
      subject: 'wiki-v',
    },
  );
});

test('PUB-UT-51/80/101/133/175 oversize payloads refuse before shape with redaction', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-big' });
  const canary = 'SECRET_CANARY_OVERSIZE_123';
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-big',
      to: 'published',
      step: 'request',
      transitionId: `${'x'.repeat(65536)}${canary}`,
    } as never),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'payload_too_large',
      field: 'body',
      subject: 'wiki-big',
    },
  );
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId: 'wiki-big',
      since: `${'y'.repeat(65536)}${canary}` as never,
    }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'payload_too_large',
      field: 'body',
      subject: 'wiki-big',
    },
  );
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-big',
      advertiseVectors: false,
      body: `${'z'.repeat(65536)}${canary}`,
    } as never),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'payload_too_large',
      field: 'body',
      subject: 'wiki-big',
    },
  );
  await expectRefused(
    f,
    () => f.publication.gateCitation({
      ctx,
      wikiId: `${'w'.repeat(65536)}${canary}`,
    }),
    {
      operation: 'gateCitation',
      event: 'publication.citation_refused',
      refusal: 'payload_too_large',
      field: 'body',
    },
  );
  assertLogsClean(f, [canary]);
});

test('PUB-UT-63/86/102/138/182/46/186 rate limits and discovery read refusals', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-rate' });
  f.rateLimiter.deny = true;
  await expectRefused(
    f,
    () => f.publication.gateCitation({ ctx, wikiId: 'wiki-rate' }),
    {
      operation: 'gateCitation',
      event: 'publication.citation_refused',
      refusal: 'rate_limited',
      field: 'rateLimit',
      subject: 'wiki-rate',
    },
  );
  await expectRefused(
    f,
    () => f.publication.checkPublicationGate({
      ctx,
      authority,
      wikiId: 'wiki-rate',
      path: 'searchability',
    }),
    {
      operation: 'checkPublicationGate',
      event: 'publication.gate_refused',
      refusal: 'rate_limited',
      field: 'rateLimit',
      subject: 'wiki-rate',
    },
  );
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-rate' }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'rate_limited',
      field: 'rateLimit',
      subject: 'wiki-rate',
    },
  );
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-rate',
      advertiseVectors: false,
    }),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'rate_limited',
      field: 'rateLimit',
      subject: 'wiki-rate',
    },
  );
  await expectRefused(
    f,
    () => f.discovery.getDiscoveryRecord({ ctx, authority, wikiId: 'wiki-rate' }),
    {
      operation: 'getDiscoveryRecord',
      event: 'discovery.read_refused',
      refusal: 'rate_limited',
      field: 'rateLimit',
      subject: 'wiki-rate',
    },
  );
  const auth = makeRestoreAuthorization({
    restoreId: 'restore-rate',
    affectedWikiIds: ['wiki-rate'],
  });
  await expectRefused(
    f,
    () => f.publication.closePublicGatesForRestore({
      ctx,
      restoreAuthorization: auth,
      restoreId: 'restore-rate',
      affectedWikiIds: ['wiki-rate'],
    }),
    {
      operation: 'closePublicGatesForRestore',
      event: 'publication.state_refused',
      refusal: 'rate_limited',
      field: 'rateLimit',
      subject: 'request',
    },
  );
  f.rateLimiter.deny = false;
  f.identity.missingAcl.add('wiki-invisible-disc');
  await expectRefused(
    f,
    () => f.discovery.getDiscoveryRecord({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-invisible-disc' }),
      wikiId: 'wiki-invisible-disc',
    }),
    {
      operation: 'getDiscoveryRecord',
      event: 'discovery.read_refused',
      refusal: 'wiki_not_found',
      field: 'wikiId',
      subject: 'wiki-invisible-disc',
    },
  );
});

test('PUB-UT-132/134/135/182/184 discovery validation and withdrawal state checks', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-disc-v');
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-disc-v', role: 'editor' }),
      wikiId: 'wiki-disc-v',
      advertiseVectors: false,
    }),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'forbidden',
      field: 'authority',
      subject: 'wiki-disc-v',
    },
  );
  await expectRefused(
    f,
    () => f.discovery.withdrawWiki({ ctx, authority, wikiId: 'wiki-disc-v' }),
    {
      operation: 'withdrawWiki',
      event: 'discovery.withdraw_refused',
      refusal: 'validation_error',
      field: 'state',
      subject: 'wiki-disc-v',
    },
  );
  await expectRefused(
    f,
    () => f.discovery.withdrawWiki({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-disc-v', role: 'editor' }),
      wikiId: 'wiki-disc-v',
    }),
    {
      operation: 'withdrawWiki',
      event: 'discovery.withdraw_refused',
      refusal: 'forbidden',
      field: 'authority',
      subject: 'wiki-disc-v',
    },
  );
});

test('timeout seam maps to upstream_unavailable without mutation', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-timeout');
  f.timeout.expire('reprojectPublishedWiki');
  await expectRefused(
    f,
    () => f.publication.reprojectPublishedWiki({ ctx, authority, wikiId: 'wiki-timeout' }),
    {
      operation: 'reprojectPublishedWiki',
      event: 'publication.projection_refused',
      refusal: 'upstream_unavailable',
      field: 'identity',
      level: 'error',
      subject: 'wiki-timeout',
    },
  );
  f.timeout.expire('advertiseWiki');
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-timeout',
      advertiseVectors: false,
    }),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'upstream_unavailable',
      field: 'identity',
      level: 'error',
      subject: 'wiki-timeout',
    },
  );
  f.timeout.expire('pullPublishedChanges');
  await expectRefused(
    f,
    () => f.publication.pullPublishedChanges({ ctx, authority, wikiId: 'wiki-timeout' }),
    {
      operation: 'pullPublishedChanges',
      event: 'publication.feed_refused',
      refusal: 'upstream_unavailable',
      field: 'identity',
      level: 'error',
      subject: 'wiki-timeout',
    },
  );
  f.timeout.expire('resyncPublishedFeed');
  await expectRefused(
    f,
    () => f.publication.resyncPublishedFeed({ ctx, authority, wikiId: 'wiki-timeout' }),
    {
      operation: 'resyncPublishedFeed',
      event: 'publication.feed_refused',
      refusal: 'upstream_unavailable',
      field: 'identity',
      level: 'error',
      subject: 'wiki-timeout',
    },
  );
});

test('PUB-UT-168/175 hostile input, redaction canaries and throwing logger sink never throw', async () => {
  const f = createPublicationFixture({ loggerSink: new ThrowingLogSink() });
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-hostile' });
  const canary = 'CANARY_SECRET_TOKEN_XYZ';
  const cyclic: Record<string, unknown> = {
    ctx,
    authority,
    wikiId: 'wiki-hostile',
  };
  cyclic.self = cyclic;
  let outcome: Outcome<unknown>;
  try {
    outcome = await f.publication.getPublicationState(cyclic as never);
  } catch (error) {
    assert.fail(`cyclic input threw: ${String(error)}`);
  }
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.refusal, 'validation_error');
    assert.equal(outcome.field, 'body');
  }
  const withBigInt = {
    ctx,
    authority,
    wikiId: 'wiki-hostile',
    extra: 1n,
  };
  const bigOutcome = await callOperation(f, 'getPublicationState', withBigInt);
  assert.equal(bigOutcome.ok, false);
  const keyName = `password=${canary}`;
  const extraOutcome = await f.publication.getPublicationState({
    ctx,
    authority,
    wikiId: 'wiki-hostile',
    [keyName]: true,
  } as never);
  assert.equal(extraOutcome.ok, false);
  if (!extraOutcome.ok) {
    assert.equal(extraOutcome.refusal, 'validation_error');
    assert.notEqual(extraOutcome.field, keyName);
  }
  const badWiki = await f.publication.getPublicationState({
    ctx,
    authority: makeAuthority({ wikiId: 'wiki-hostile' }),
    wikiId: `${canary}/../../etc/passwd`,
  });
  assert.equal(badWiki.ok, false);
  if (!badWiki.ok) {
    assert.equal(badWiki.refusal, 'validation_error');
    assert.equal(badWiki.field, 'wikiId');
  }
  const okOutcome = await f.publication.getPublicationState({
    ctx,
    authority,
    wikiId: 'wiki-hostile',
  });
  assert.equal(okOutcome.ok, true);
  assert.ok(f.logger.entries.length >= 4, 'logger entries recorded despite throwing sink');
  assertLogsClean(f, [canary, 'passwd', 'CANARY_SECRET_TOKEN_XYZ']);
});

test('PUB-UT-176 surface does not grant authority (MCP/internal surface still revalidates identity)', async () => {
  const f = createPublicationFixture();
  const authority = makeAuthority({ wikiId: 'wiki-surface' });
  f.identity.denyAction('wiki-surface', 'wiki.publish');
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx: makeContext({ surface: 'mcp' }),
      authority,
      wikiId: 'wiki-surface',
      to: 'published',
      step: 'request',
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'forbidden',
      field: 'authority',
      subject: 'wiki-surface',
    },
  );
  assert.equal(await f.store.load('wiki-surface'), null);
});
