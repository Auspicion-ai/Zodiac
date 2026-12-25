import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPublicationFixture,
  makeAuthority,
  makeContext,
} from './fixtures.ts';
import {
  captureState,
  expectOk,
  expectRefused,
  publishWiki,
} from './helpers.ts';
import { defaultPublicationRecord } from '../../src/publication/one-way-publication/record.ts';

test('PUB-UT-42..50 transition validation and state rules', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-t' });

  await expectRefused(
    f,
    () => f.publication.transitionPublication({ ctx, authority, wikiId: 'wiki-t', to: 'published' } as never),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'validation_error',
      field: 'step',
      subject: 'wiki-t',
    },
  );
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'published',
      step: 'request',
      extra: true,
    } as never),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'validation_error',
      field: 'extra',
      subject: 'wiki-t',
    },
  );
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 1,
      step: 'request',
    } as never),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'validation_error',
      field: 'to',
      subject: 'wiki-t',
    },
  );
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'archived',
      step: 'request',
    } as never),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'validation_error',
      field: 'to',
      subject: 'wiki-t',
    },
  );
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'private',
      step: 'complete',
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'validation_error',
      field: 'to',
      subject: 'wiki-t',
    },
  );
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-t', role: 'viewer' }),
      wikiId: 'wiki-t',
      to: 'published',
      step: 'request',
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'forbidden',
      field: 'authority',
      subject: 'wiki-t',
    },
  );
  f.identity.missingAcl.add('wiki-missing');
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-missing' }),
      wikiId: 'wiki-missing',
      to: 'published',
      step: 'request',
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'wiki_not_found',
      field: 'wikiId',
      subject: 'wiki-missing',
    },
  );
  f.identity.missingAcl.clear();

  const requested = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'published',
      step: 'request',
    }),
  );
  const transitionId = requested.pendingTransition?.transitionId ?? '';
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'published',
      step: 'request',
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'validation_error',
      field: 'transition',
      subject: 'wiki-t',
    },
  );
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'published',
      step: 'confirm',
      transitionId: 'transition-wrong',
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'validation_error',
      field: 'transition',
      subject: 'wiki-t',
    },
  );
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'published',
      step: 'complete',
      transitionId,
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'validation_error',
      field: 'transition',
      subject: 'wiki-t',
    },
  );

  expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'published',
      step: 'confirm',
      transitionId,
    }),
  );
  const beforeEarly = captureState(f);
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'published',
      step: 'complete',
      transitionId,
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'validation_error',
      field: 'publishAfter',
      subject: 'wiki-t',
    },
  );
  assert.equal(captureState(f), beforeEarly);

  f.clock.advanceSeconds(86400);
  const cancelledLate = await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'published',
      step: 'cancel',
      transitionId,
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'publication_irreversible',
      subject: 'publication.confirm_delay',
    },
  );
  assert.equal(cancelledLate.ok, false);

  const published = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'published',
      step: 'complete',
      transitionId,
    }),
  );
  assert.equal(published.state, 'published');
  const beforeUnpublish = captureState(f);
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-t',
      to: 'private',
      step: 'complete',
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'publication_irreversible',
      field: 'to',
      subject: 'wiki-t',
    },
  );
  assert.equal(captureState(f), beforeUnpublish);
  assert.equal(f.catalog.projectCount, 1);
  assert.equal(f.solomon.calls.length, 0);
});

test('PUB-UT-85 cancel within delay leaves wiki private', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-cancel' });
  const requested = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-cancel',
      to: 'published',
      step: 'request',
    }),
  );
  const transitionId = requested.pendingTransition?.transitionId ?? '';
  const cancelled = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-cancel',
      to: 'published',
      step: 'cancel',
      transitionId,
    }),
  );
  assert.equal(cancelled.state, 'private');
  assert.equal(cancelled.pendingTransition, null);
  assert.equal(f.catalog.projectCount, 0);
  assert.equal(f.solomon.calls.length, 0);
  assert.ok(f.logger.entries.some((e) => e.event === 'publication.transition_cancelled'));

  const requested2 = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-cancel',
      to: 'published',
      step: 'request',
    }),
  );
  const transitionId2 = requested2.pendingTransition?.transitionId ?? '';
  expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-cancel',
      to: 'published',
      step: 'confirm',
      transitionId: transitionId2,
    }),
  );
  f.clock.advanceSeconds(100);
  const cancelled2 = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-cancel',
      to: 'published',
      step: 'cancel',
      transitionId: transitionId2,
    }),
  );
  assert.equal(cancelled2.pendingTransition, null);
  assert.equal(cancelled2.state, 'private');
});

test('PUB-UT-52/53/163 D-25 client-encrypted refused and lift flow', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const clientAuth = makeAuthority({ wikiId: 'wiki-client', encryptionLevel: 'client_escrow_wrapped' });
  for (const step of ['request', 'confirm', 'complete'] as const) {
    await expectRefused(
      f,
      () => f.publication.transitionPublication({
        ctx,
        authority: clientAuth,
        wikiId: 'wiki-client',
        to: 'published',
        step,
        ...(step === 'request' ? {} : { transitionId: 'transition-000001' }),
      }),
      {
        operation: 'transitionPublication',
        event: 'publication.transition_refused',
        refusal: 'encryption_lift_required',
        field: 'encryptionLevel',
        subject: 'wiki-client',
      },
    );
  }
  assert.equal(f.catalog.projectCount, 0);
  assert.equal(f.keyCustody.calls.includes('releaseEscrowKey'), false);

  const publicAuth = makeAuthority({ wikiId: 'wiki-client', encryptionLevel: 'public' });
  const requested = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority: publicAuth,
      wikiId: 'wiki-client',
      to: 'published',
      step: 'request',
    }),
  );
  assert.equal(requested.encryptionLevel, 'public');
  const transitionId = requested.pendingTransition?.transitionId ?? '';
  expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority: publicAuth,
      wikiId: 'wiki-client',
      to: 'published',
      step: 'confirm',
      transitionId,
    }),
  );
  f.clock.advanceSeconds(86400);
  const published = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority: publicAuth,
      wikiId: 'wiki-client',
      to: 'published',
      step: 'complete',
      transitionId,
    }),
  );
  assert.equal(published.state, 'published');
  assert.equal(published.publicProjection.state, 'projected');
  assert.equal(published.factSheet.state, 'ready');
});

test('PUB-UT-66/82 D-25 client-encrypted public gates, citation, feed and advertise', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const clientRecord = {
    ...defaultPublicationRecord({
      wikiId: 'wiki-enc',
      tenantId: 'tenant-1',
      encryptionLevel: 'client_escrow_wrapped',
      now: '2026-06-01T00:00:00.000Z',
    }),
  };
  expectOk(
    await f.store.saveRecord({ wikiId: 'wiki-enc', expectedRevision: 1, record: clientRecord }),
  );
  for (const path of ['searchability', 'reference', 'citation', 'vector_egress'] as const) {
    await expectRefused(
      f,
      () => f.publication.checkPublicPublicationGate({ ctx, wikiId: 'wiki-enc', path }),
      {
        operation: 'checkPublicPublicationGate',
        event: 'publication.gate_refused',
        refusal: 'not_published',
        field: 'path',
        subject: 'wiki-enc',
      },
    );
  }
  await expectRefused(
    f,
    () => f.publication.checkPublicationGate({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-enc', encryptionLevel: 'client_escrow_wrapped' }),
      wikiId: 'wiki-enc',
      path: 'vector_egress',
    }),
    {
      operation: 'checkPublicationGate',
      event: 'publication.gate_refused',
      refusal: 'encryption_lift_required',
      field: 'path',
      subject: 'wiki-enc',
    },
  );
  await expectRefused(
    f,
    () => f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-enc' }),
    {
      operation: 'checkPublicAvailability',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-enc',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicationTombstone({ ctx, wikiId: 'wiki-enc' }),
    {
      operation: 'getPublicationTombstone',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-enc',
    },
  );
  await expectRefused(
    f,
    () => f.publication.gateCitation({ ctx, wikiId: 'wiki-enc' }),
    {
      operation: 'gateCitation',
      event: 'publication.citation_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-enc',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicFactSheet({ ctx, wikiId: 'wiki-enc' }),
    {
      operation: 'getPublicFactSheet',
      event: 'publication.citation_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-enc',
    },
  );
  // Authority-free probes collapse client-encrypted and unknown records to the
  // same refusal shape (only the echoed wiki subject differs).
  const clientProbe = await f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-enc' });
  const unknownProbe = await f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-unknown-enc' });
  assert.equal(clientProbe.ok, false);
  assert.equal(unknownProbe.ok, false);
  if (!clientProbe.ok && !unknownProbe.ok) {
    assert.equal(clientProbe.refusal, unknownProbe.refusal);
    assert.equal(clientProbe.field, unknownProbe.field);
  }
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-enc', encryptionLevel: 'client_escrow_wrapped' }),
      wikiId: 'wiki-enc',
      advertiseVectors: true,
    }),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'encryption_lift_required',
      field: 'encryptionLevel',
      subject: 'wiki-enc',
    },
  );
  assert.equal(f.solomon.calls.length, 0);
  assert.equal(f.keyCustody.calls.includes('releaseEscrowKey'), false);
});

test('PUB-UT-60/65/68/70/81/83/169 private/unknown/deleted no-oracle refusals', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const privateAuth = makeAuthority({ wikiId: 'wiki-private' });
  await expectRefused(
    f,
    () => f.publication.checkPublicationGate({
      ctx,
      authority: privateAuth,
      wikiId: 'wiki-private',
      path: 'searchability',
    }),
    {
      operation: 'checkPublicationGate',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'path',
      subject: 'wiki-private',
    },
  );
  for (const path of ['searchability', 'reference', 'citation', 'vector_egress'] as const) {
    await expectRefused(
      f,
      () => f.publication.checkPublicPublicationGate({ ctx, wikiId: 'wiki-private', path }),
      {
        operation: 'checkPublicPublicationGate',
        event: 'publication.gate_refused',
        refusal: 'not_published',
        field: 'path',
        subject: 'wiki-private',
      },
    );
    await expectRefused(
      f,
      () => f.publication.checkPublicPublicationGate({ ctx, wikiId: 'wiki-unknown', path }),
      {
        operation: 'checkPublicPublicationGate',
        event: 'publication.gate_refused',
        refusal: 'not_published',
        field: 'path',
        subject: 'wiki-unknown',
      },
    );
  }
  await expectRefused(
    f,
    () => f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-private' }),
    {
      operation: 'checkPublicAvailability',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-private',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicationTombstone({ ctx, wikiId: 'wiki-unknown' }),
    {
      operation: 'getPublicationTombstone',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-unknown',
    },
  );
  await expectRefused(
    f,
    () => f.publication.gateCitation({ ctx, wikiId: 'wiki-private' }),
    {
      operation: 'gateCitation',
      event: 'publication.citation_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-private',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getPublicFactSheet({ ctx, wikiId: 'wiki-unknown' }),
    {
      operation: 'getPublicFactSheet',
      event: 'publication.citation_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-unknown',
    },
  );
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority: privateAuth,
      wikiId: 'wiki-private',
      advertiseVectors: false,
    }),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-private',
    },
  );
  assert.equal(f.solomon.calls.length, 0);
});

test('PUB-UT-72..78 reproject validation, state and catalog failures', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const auth = makeAuthority({ wikiId: 'wiki-r' });
  await expectRefused(
    f,
    () => f.publication.reprojectPublishedWiki({ ctx, authority: auth, wikiId: 'wiki-r' }),
    {
      operation: 'reprojectPublishedWiki',
      event: 'publication.projection_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-r',
    },
  );
  await expectRefused(
    f,
    () => f.publication.reprojectPublishedWiki({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-r', encryptionLevel: 'client_no_escrow' }),
      wikiId: 'wiki-r',
    }),
    {
      operation: 'reprojectPublishedWiki',
      event: 'publication.projection_refused',
      refusal: 'encryption_lift_required',
      field: 'encryptionLevel',
      subject: 'wiki-r',
    },
  );
  await expectRefused(
    f,
    () => f.publication.reprojectPublishedWiki({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-r', role: 'editor' }),
      wikiId: 'wiki-r',
    }),
    {
      operation: 'reprojectPublishedWiki',
      event: 'publication.projection_refused',
      refusal: 'forbidden',
      field: 'authority',
      subject: 'wiki-r',
    },
  );
  await expectRefused(
    f,
    () => f.publication.reprojectPublishedWiki({
      ctx,
      authority: auth,
      wikiId: 'wiki-r',
      extra: true,
    } as never),
    {
      operation: 'reprojectPublishedWiki',
      event: 'publication.projection_refused',
      refusal: 'validation_error',
      field: 'extra',
      subject: 'wiki-r',
    },
  );
  const { authority } = await publishWiki(f, 'wiki-r');
  f.catalog.projectMode = 'unavailable';
  await expectRefused(
    f,
    () => f.publication.reprojectPublishedWiki({ ctx, authority, wikiId: 'wiki-r' }),
    {
      operation: 'reprojectPublishedWiki',
      event: 'publication.projection_refused',
      refusal: 'upstream_unavailable',
      field: 'catalog',
      level: 'error',
      subject: 'wiki-r',
    },
  );
  f.catalog.projectMode = 'quarantined';
  await expectRefused(
    f,
    () => f.publication.reprojectPublishedWiki({ ctx, authority, wikiId: 'wiki-r' }),
    {
      operation: 'reprojectPublishedWiki',
      event: 'publication.projection_refused',
      refusal: 'quarantined',
      field: 'catalog',
      subject: 'wiki-r',
    },
  );
  f.catalog.projectMode = 'ok';
  const record = expectOk(
    await f.publication.reprojectPublishedWiki({ ctx, authority, wikiId: 'wiki-r' }),
  );
  assert.equal(record.publicProjection.state, 'projected');
});

test('D-25 lift allows public rule operations after identity lift', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const clientAuth = makeAuthority({ wikiId: 'wiki-lift', encryptionLevel: 'client_no_escrow' });
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority: clientAuth,
      wikiId: 'wiki-lift',
      advertiseVectors: false,
    }),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'encryption_lift_required',
      field: 'encryptionLevel',
      subject: 'wiki-lift',
    },
  );
  const publicAuth = makeAuthority({ wikiId: 'wiki-lift', encryptionLevel: 'public' });
  const requested = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority: publicAuth,
      wikiId: 'wiki-lift',
      to: 'published',
      step: 'request',
    }),
  );
  const transitionId = requested.pendingTransition?.transitionId ?? '';
  expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority: publicAuth,
      wikiId: 'wiki-lift',
      to: 'published',
      step: 'confirm',
      transitionId,
    }),
  );
  f.clock.advanceSeconds(86400);
  expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority: publicAuth,
      wikiId: 'wiki-lift',
      to: 'published',
      step: 'complete',
      transitionId,
    }),
  );
  const advertised = expectOk(
    await f.discovery.advertiseWiki({
      ctx,
      authority: publicAuth,
      wikiId: 'wiki-lift',
      advertiseVectors: true,
    }),
  );
  assert.equal(advertised.state, 'advertised');
});
