import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import {
  authorityA,
  authorityB,
  makeContext,
  makeInterlinkFixture,
  publishedPair,
  type InterlinkFixture,
} from './fixtures.ts';
import {
  assertLogsClean,
  expectInertRefused,
  expectOk,
  expectRefused,
} from './helpers.ts';

async function makeLink(fixture: InterlinkFixture, targetTenantId?: string) {
  publishedPair(fixture);
  return expectOk(
    await fixture.interlink.createLiveLink({
      ctx: makeContext(),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      ...(targetTenantId !== undefined ? { targetTenantId } : {}),
    }),
  );
}

test('ILK-UT-17..22/26..31/33/35/36/37: input validation and public gate refusals', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  const base = {
    ctx: makeContext(),
    authority: authorityA(),
    sourceWikiId: 'wiki-A',
    targetWikiId: 'wiki-B',
    direction: 'local_to_remote' as const,
  };
  await expectInertRefused(
    fixture,
    () => fixture.interlink.createLiveLink({ ...base, targetWikiId: undefined } as never),
    { operation: 'createLiveLink', refusal: 'validation_error', field: 'targetWikiId', expectNoDependencyCalls: true },
  );
  await expectInertRefused(
    fixture,
    () => fixture.interlink.createLiveLink({ ...base, extra: 1 } as never),
    { operation: 'createLiveLink', refusal: 'validation_error', field: 'extra', expectNoDependencyCalls: true },
  );
  await expectInertRefused(
    fixture,
    () => fixture.interlink.createLiveLink({ ...base, direction: 'remote_to_local' }),
    { operation: 'createLiveLink', refusal: 'validation_error', field: 'direction', expectNoDependencyCalls: true },
  );
  await expectInertRefused(
    fixture,
    () => fixture.interlink.createLiveLink({ ...base, targetWikiId: 'wiki-A' }),
    { operation: 'createLiveLink', refusal: 'validation_error', field: 'targetWikiId', expectNoDependencyCalls: true },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ...base,
        direction: 'remote_to_local',
        query: { text: 'note' },
      } as never),
    { operation: 'createCopy', refusal: 'validation_error', field: 'direction', expectNoDependencyCalls: true },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ctx: makeContext(),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
      } as never),
    { operation: 'createCopy', refusal: 'validation_error', field: 'query', expectNoDependencyCalls: true },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ...base,
        query: { text: 'note', embedding: [0.1, 0.2] },
      } as never),
    { operation: 'createCopy', refusal: 'validation_error', field: 'query.embedding', expectNoDependencyCalls: true },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ...base,
        limit: 0,
        query: { text: 'note' },
      }),
    { operation: 'createCopy', refusal: 'validation_error', field: 'limit', expectNoDependencyCalls: true },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ...base,
        limit: getLimitNumber('api_page_size_max') + 1,
        query: { text: 'note' },
      }),
    { operation: 'createCopy', refusal: 'validation_error', field: 'limit', expectNoDependencyCalls: true },
  );
  const recursive: Record<string, unknown> = { text: 'note' };
  recursive.self = recursive;
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ...base,
        query: recursive,
      } as never),
    { operation: 'createCopy', refusal: 'validation_error', field: 'query', expectNoDependencyCalls: true },
  );
  assert.equal(fixture.catalog.calls.length, 0);

  fixture.catalog.scriptPage('wiki-B', undefined, {
    ok: false,
    refusal: 'payload_too_large',
    subject: 'wiki-B',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createCopy({
        ...base,
        query: { text: 'note' },
      }),
    { operation: 'createCopy', refusal: 'payload_too_large', subject: 'targetWikiId' },
  );

  fixture.publication.configureWiki('wiki-B', { published: false, available: false });
  await expectInertRefused(
    fixture,
    () => fixture.interlink.createLiveLink(base),
    { operation: 'createLiveLink', refusal: 'not_published', subject: 'targetWikiId' },
  );
  await expectInertRefused(
    fixture,
    () => fixture.interlink.createLiveLink({ ...base, targetWikiId: 'wiki-unknown' }),
    { operation: 'createLiveLink', refusal: 'not_published', subject: 'targetWikiId' },
  );
  fixture.publication.publishPublicWiki('wiki-B');
  fixture.publication.configureWiki('wiki-A', { published: false, available: false });
  await expectInertRefused(
    fixture,
    () => fixture.interlink.createLiveLink(base),
    { operation: 'createLiveLink', refusal: 'not_published', subject: 'sourceWikiId' },
  );

  // body oversize
  const oversizeFixture = makeInterlinkFixture();
  publishedPair(oversizeFixture);
  await expectInertRefused(
    oversizeFixture,
    () =>
      oversizeFixture.interlink.createLiveLink({
        ...base,
        targetWikiId: 'y'.repeat(getLimitNumber('json_request_body_bytes_max') + 10),
      }),
    { operation: 'createLiveLink', refusal: 'payload_too_large', field: 'body', expectNoDependencyCalls: true },
  );

  // target gate encryption and resolve propagation
  const encryptionFixture = makeInterlinkFixture();
  const link = await makeLink(encryptionFixture);
  encryptionFixture.publication.setPublicGateOutcome('wiki-B', 'reference', {
    ok: false,
    refusal: 'encryption_lift_required',
    subject: 'wiki-B',
  });
  await expectInertRefused(
    encryptionFixture,
    () =>
      encryptionFixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-enc', correlationId: 'corr-enc' }),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'encryption_lift_required',
      subject: 'referenceId',
    },
  );
  encryptionFixture.publication.setPublicGateOutcome('wiki-B', 'reference', {
    ok: false,
    refusal: 'upstream_unavailable',
    subject: 'wiki-B',
  });
  await expectInertRefused(
    encryptionFixture,
    () =>
      encryptionFixture.interlink.resolveReference({
        ctx: makeContext({ requestId: 'req-up', correlationId: 'corr-up' }),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    {
      operation: 'resolveReference',
      refusal: 'upstream_unavailable',
      subject: 'referenceId',
    },
  );
});

test('ILK-UT-38..43/88/93/97: capability token validation, revocation and redaction', async () => {
  const fixture = makeInterlinkFixture();
  const link = await makeLink(fixture);
  const ctx = makeContext();
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx,
        sharedWikiId: 'wiki-A',
        referenceId: link.referenceId,
        capabilityToken: '',
      }),
    { operation: 'resolveCapabilityLink', refusal: 'capability_invalid', field: 'capabilityToken' },
  );
  assert.equal(fixture.identity.verifyGrantCalls.length, 0);
  const oversize = 'a'.repeat(getLimitNumber('capability_token_bytes_max') + 1);
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx,
        sharedWikiId: 'wiki-A',
        referenceId: link.referenceId,
        capabilityToken: oversize,
      }),
    { operation: 'resolveCapabilityLink', refusal: 'capability_invalid', field: 'capabilityToken' },
  );
  assert.equal(fixture.identity.verifyGrantCalls.length, 0);

  const jwt = 'eyJhbGciOiJub25lIn0.e30.sig';
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx,
        sharedWikiId: 'wiki-A',
        referenceId: link.referenceId,
        capabilityToken: jwt,
      }),
    { operation: 'resolveCapabilityLink', refusal: 'capability_invalid', field: 'capabilityToken' },
  );
  assertLogsClean(fixture, [oversize, jwt]);

  // Valid identity token without a local source binding is forbidden.
  fixture.identity.scriptGrant({
    token: 'tok-orphan',
    grant: {
      grantId: 'grant-orphan',
      wikiId: 'wiki-A',
      tenantId: 'tenant-A',
      scope: 'read',
      state: 'active',
      issuedByAccountId: 'account-A',
      issuedAt: '2026-12-23T00:00:00.000Z',
    },
    resolved: {
      grantId: 'grant-orphan',
      wikiId: 'wiki-A',
      tenantId: 'tenant-A',
      scope: 'read',
      role: 'viewer',
      authority: authorityA(),
    },
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx,
        sharedWikiId: 'wiki-A',
        referenceId: link.referenceId,
        capabilityToken: 'tok-orphan',
      }),
    { operation: 'resolveCapabilityLink', refusal: 'forbidden', subject: 'referenceId' },
  );

  // Issued and then identity-revoked grant -> capability_revoked.
  const issued = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx,
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link.referenceId,
    }),
  );
  if (issued.ownership !== 'source_owned') assert.fail('expected source-owned');
  const issuedEntry = fixture.identity.grantsByToken.get(issued.token)!;
  fixture.identity.grantsByToken.set(issued.token, {
    ...issuedEntry,
    grant: { ...issuedEntry.grant, state: 'revoked' },
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx,
        sharedWikiId: 'wiki-A',
        referenceId: link.referenceId,
        capabilityToken: issued.token,
      }),
    { operation: 'resolveCapabilityLink', refusal: 'capability_revoked', subject: 'referenceId' },
  );
});

test('ILK-UT-68..75: revoke live link, issue/revoke capability failures', async () => {
  const fixture = makeInterlinkFixture();
  const link = await makeLink(fixture);
  const issued = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext(),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link.referenceId,
    }),
  );
  if (issued.ownership !== 'source_owned') assert.fail('expected source-owned');

  fixture.identity.denyAction('wiki-A', 'wiki.manage_capabilities');
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.revokeLiveLink({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    { operation: 'revokeLiveLink', refusal: 'forbidden', subject: 'referenceId' },
  );
  fixture.identity.allowAction('wiki-A', 'wiki.manage_capabilities');

  fixture.identity.setOverride('revokeCapabilityGrant', {
    ok: false,
    refusal: 'upstream_unavailable',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.revokeLiveLink({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    { operation: 'revokeLiveLink', refusal: 'upstream_unavailable', subject: 'referenceId' },
  );
  fixture.identity.clearOverrides();

  fixture.identity.denyAction('wiki-A', 'wiki.manage_capabilities');
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.issueCapabilityLinkGrant({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
        referenceId: link.referenceId,
      }),
    { operation: 'issueCapabilityLinkGrant', refusal: 'forbidden', subject: 'wikiId' },
  );
  fixture.identity.allowAction('wiki-A', 'wiki.manage_capabilities');

  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.issueCapabilityLinkGrant({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
        referenceId: link.referenceId,
        expiresAt: 'not-a-date',
      }),
    { operation: 'issueCapabilityLinkGrant', refusal: 'validation_error', field: 'expiresAt' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.issueCapabilityLinkGrant({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
        referenceId: link.referenceId,
        targetTenantId: 'tenant-B',
        targetWikiId: 'wiki-B',
        targetReference: 'wrong-reference',
        bindingScope: 'interlink.reference',
      }),
    { operation: 'issueCapabilityLinkGrant', refusal: 'validation_error', field: 'targetReference' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.revokeCapabilityLinkGrant({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
        bindingId: 'binding-9999',
      }),
    { operation: 'revokeCapabilityLinkGrant', refusal: 'wiki_not_found', subject: 'bindingId' },
  );

  // Cross-tenant revoke failure propagates with bindingId subject.
  const crossIssued = expectOk(
    await fixture.interlink.issueCapabilityLinkGrant({
      ctx: makeContext(),
      authority: authorityA(),
      wikiId: 'wiki-A',
      referenceId: link.referenceId,
      targetTenantId: 'tenant-B',
      targetWikiId: 'wiki-B',
      targetReference: link.referenceId,
      bindingScope: 'interlink.reference',
    }),
  );
  if (crossIssued.ownership !== 'cross_tenant') assert.fail('expected cross-tenant');
  fixture.identity.setOverride('revokeCrossTenantCapabilityBinding', {
    ok: false,
    refusal: 'upstream_unavailable',
  });
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.revokeCapabilityLinkGrant({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
        bindingId: crossIssued.binding.bindingId,
      }),
    { operation: 'revokeCapabilityLinkGrant', refusal: 'upstream_unavailable', subject: 'bindingId' },
  );
  fixture.identity.clearOverrides();

  // Tombstoned revoke refuses not_published.
  fixture.publication.closeWiki('wiki-B');
  // make link tombstoned via resolve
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
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.revokeLiveLink({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    { operation: 'revokeLiveLink', refusal: 'not_published', subject: 'referenceId' },
  );
});

test('ILK-UT-78..85/46/48/50/63/64/65/66: list, revalidate and state validation', async () => {
  const fixture = makeInterlinkFixture();
  const link = await makeLink(fixture);
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listReferences({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
        kind: 'other' as never,
      }),
    { operation: 'listReferences', refusal: 'validation_error', field: 'kind' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listReferences({
        ctx: makeContext(),
        authority: authorityA({ wikiId: 'wiki-Z' }),
        wikiId: 'wiki-A',
      }),
    { operation: 'listReferences', refusal: 'wiki_not_found', subject: 'wikiId' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listCapabilityLinkGrants({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
        referenceId: 5 as never,
      }),
    { operation: 'listCapabilityLinkGrants', refusal: 'validation_error', field: 'referenceId' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listCapabilityLinkGrants({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
        limit: getLimitNumber('api_page_size_max') + 1,
      }),
    { operation: 'listCapabilityLinkGrants', refusal: 'validation_error', field: 'limit' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.listCapabilityLinkGrants({
        ctx: makeContext(),
        authority: authorityA(),
        wikiId: 'wiki-A',
        token: 'secret',
      } as never),
    { operation: 'listCapabilityLinkGrants', refusal: 'validation_error', field: 'token' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
        end: 'source',
        targetAccess: { mode: 'other' } as never,
      }),
    { operation: 'pullLiveUpdate', refusal: 'validation_error', field: 'targetAccess' },
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.pullLiveUpdate({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link.referenceId,
        end: 'source',
        limit: 0,
      }),
    { operation: 'pullLiveUpdate', refusal: 'validation_error', field: 'limit' },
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
  const copy = expectOk(
    await fixture.interlink.createCopy({
      ctx: makeContext({ requestId: 'req-copy', correlationId: 'corr-copy' }),
      authority: authorityA(),
      sourceWikiId: 'wiki-A',
      targetWikiId: 'wiki-B',
      direction: 'local_to_remote',
      query: { text: 'note' },
    }),
  );
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resyncLiveLink({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: copy.referenceId,
      }),
    { operation: 'resyncLiveLink', refusal: 'validation_error', field: 'kind' },
  );
  const revoked = expectOk(
    await fixture.interlink.revokeLiveLink({
      ctx: makeContext({ requestId: 'req-rev', correlationId: 'corr-rev' }),
      authority: authorityA(),
      referenceId: link.referenceId,
    }),
  );
  void revoked;
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resyncLiveLink({
        ctx: makeContext({ requestId: 'req-resync-rev', correlationId: 'corr-resync-rev' }),
        authority: authorityA(),
        referenceId: link.referenceId,
      }),
    { operation: 'resyncLiveLink', refusal: 'validation_error', field: 'state' },
  );
  const fixture2 = makeInterlinkFixture();
  const link2 = await makeLink(fixture2, 'tenant-B');
  fixture2.transportAdapter.denyGate('wiki-B', 'reference', 'encryption_lift_required');
  await expectInertRefused(
    fixture2,
    () =>
      fixture2.interlink.resyncLiveLink({
        ctx: makeContext(),
        authority: authorityA(),
        referenceId: link2.referenceId,
      }),
    {
      operation: 'resyncLiveLink',
      refusal: 'encryption_lift_required',
      subject: 'targetWikiId',
    },
  );
});

test('ILK-UT-89/90 + hostile input + redaction: rate, correlation, proxy/getter safety', async () => {
  const fixture = makeInterlinkFixture();
  publishedPair(fixture);
  fixture.rateLimiter.deny = true;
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
    { operation: 'createLiveLink', refusal: 'rate_limited', subject: 'sourceWikiId' },
  );
  fixture.rateLimiter.deny = false;

  const longCorrelation = 'c'.repeat(getLimitNumber('correlation_id_bytes_max') + 1);
  const outcome = await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.createLiveLink({
        ctx: makeContext({ correlationId: longCorrelation }),
        authority: authorityA(),
        sourceWikiId: 'wiki-A',
        targetWikiId: 'wiki-B',
        direction: 'local_to_remote',
      }),
    { operation: 'createLiveLink', refusal: 'validation_error', field: 'ctx.correlationId' },
  );
  assert.equal(outcome.ok, false);
  const lastLog = fixture.logs.at(-1)!;
  assert.ok(Buffer.byteLength(lastLog.correlationId, 'utf8') <= getLimitNumber('correlation_id_bytes_max'));

  const throwing = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('boom');
      },
    },
  );
  await expectRefused(
    fixture,
    () => fixture.interlink.createLiveLink(throwing as never),
    {
      operation: 'createLiveLink',
      refusal: 'validation_error',
      field: 'body',
    },
  );
  const getterInput = {
    get ctx() {
      throw new Error('boom');
    },
  };
  await expectRefused(
    fixture,
    () => fixture.interlink.createLiveLink(getterInput as never),
    {
      operation: 'createLiveLink',
      refusal: 'validation_error',
      field: 'ctx',
    },
  );
  const canary = 'tok-canary-secret-0001';
  await expectInertRefused(
    fixture,
    () =>
      fixture.interlink.resolveCapabilityLink({
        ctx: makeContext({ requestId: 'req-token', correlationId: 'corr-token' }),
        sharedWikiId: 'wiki-A',
        referenceId: 'reference-9999',
        capabilityToken: canary,
      }),
    { operation: 'resolveCapabilityLink', refusal: 'capability_invalid', field: 'capabilityToken' },
  );
  assertLogsClean(fixture, [canary, longCorrelation]);
  assert.equal(JSON.stringify(fixture.store.exportSnapshot()).includes(canary), false);
});

test('ILK-UT-98: D-24 internal ports only; no external route or MCP operation exposed', async () => {
  const fixture = makeInterlinkFixture();
  assert.equal(typeof (fixture.composition as unknown as { route?: unknown }).route, 'undefined');
  assert.equal(typeof (fixture.composition as unknown as { listen?: unknown }).listen, 'undefined');
  const interlinkMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(fixture.interlink)).filter(
    (name) => name !== 'constructor',
  );
  assert.equal(interlinkMethods.includes('route'), false);
  assert.equal(interlinkMethods.includes('handleHttp'), false);
  const transportMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(fixture.transport)).filter(
    (name) => name !== 'constructor',
  );
  assert.deepEqual(
    [...transportMethods].sort(),
    [
      'checkPublicGate',
      'fetchPublishedCatalogPage',
      'fetchPublishedChanges',
      'fetchTargetAuthority',
      'getRemoteAvailability',
      'resetPublishedBaseline',
    ].sort(),
  );
});
