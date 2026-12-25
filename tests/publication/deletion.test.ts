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
import { derivePublicationDeletionGate } from '../../src/publication/ports/publication-port.ts';

test('PUB-UT-19/20/22/23/24/89 request, sweep immediate steps, status and deletion gate', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-del');
  const requestedAt = f.clock.now();
  const status = expectOk(
    await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-del' }),
  );
  assert.equal(status.retentionWindowDays, 30);
  assert.equal(status.requestedAt, requestedAt);
  assert.equal(status.earliestFinalizeAt, '2026-07-02T00:00:00.000Z');
  assert.equal(status.gateClosed, true);
  assert.equal(status.sweepInitialized, true);
  assert.equal(status.state, 'requested');
  assert.equal(status.tombstonePropagation, 'pending');
  assert.equal(status.catalogPublicRowsWithdrawn, false);
  assert.equal(status.privateRowsPurged, false);
  assert.equal(status.discoveryWithdrawn, false);
  const step = (name: string) => status.steps.find((s) => s.step === name);
  assert.equal(step('discovery_withdrawal')?.status, 'pending');
  assert.equal(step('interlink_resolution_fence')?.status, 'pending');
  assert.equal(step('interlink_resolution_fence')?.blockedBy, 'tombstone_propagation');
  assert.equal(step('backup_generations')?.blockedBy, 'retention_window');
  assert.equal(step('tenant_deletion_finalize')?.blockedBy, 'retention_window');
  assert.ok(status.completionBlockedBy.includes('retention_window'));
  assert.ok(status.completionBlockedBy.includes('tombstone_propagation'));
  const record = await f.store.load('wiki-del');
  assert.equal(record?.closure.state, 'closed');
  assert.equal(record?.closure.tombstoned, true);
  assert.equal(record?.closure.reason, 'deletion');
  assert.ok(record?.closure.tombstoneId);
  assert.equal(record?.publicProjection.state, 'withdrawn');
  assert.equal(record?.factSheet.state, 'withdrawn');
  assert.equal(record?.pendingTransition, null);
  const ad = await f.store.loadDiscovery('wiki-del');
  assert.equal(ad?.state, 'withdraw_pending');
  assert.ok(f.logger.entries.some((e) => e.event === 'publication.deletion_requested'));

  const gate = derivePublicationDeletionGate(status);
  assert.equal(gate.wikiId, 'wiki-del');
  assert.equal(gate.tenantId, 'tenant-1');
  assert.equal(gate.publicationState, 'deletion_pending');
  assert.equal(gate.gateClosed, true);
  assert.equal(gate.sweepInitialized, true);
  assert.equal(gate.sweepId, status.sweepId);
  assert.equal(gate.source, 'publication_deletion_sweep');
  assert.equal(gate.__brand, 'PublicationDeletionGate');

  const beforeRepeat = captureState(f);
  const repeat = expectOk(
    await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-del' }),
  );
  assert.equal(repeat.sweepId, status.sweepId);
  assert.equal(captureState(f), beforeRepeat, 'idempotent deletion request');

  // Public availability is immediately closed.
  await expectRefused(
    f,
    () => f.publication.checkPublicAvailability({ ctx, wikiId: 'wiki-del' }),
    {
      operation: 'checkPublicAvailability',
      event: 'publication.gate_refused',
      refusal: 'not_published',
      field: 'wikiId',
      subject: 'wiki-del',
    },
  );

  const swept = expectOk(
    await f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-del' }),
  );
  assert.equal(swept.state, 'in_progress');
  assert.equal(swept.discoveryWithdrawn, true);
  assert.equal(swept.catalogPublicRowsWithdrawn, true);
  assert.equal(swept.privateRowsPurged, true);
  assert.equal(swept.steps.find((s) => s.step === 'discovery_withdrawal')?.status, 'done');
  assert.equal(swept.steps.find((s) => s.step === 'catalog_delete')?.status, 'done');
  assert.equal(swept.steps.find((s) => s.step === 'tenant_deletion_request')?.status, 'done');
  assert.equal(swept.steps.find((s) => s.step === 'interlink_resolution_fence')?.status, 'pending');
  assert.equal(swept.steps.find((s) => s.step === 'backup_generations')?.status, 'pending');
  assert.equal(swept.steps.find((s) => s.step === 'tenant_deletion_finalize')?.status, 'pending');
  assert.ok(swept.completionBlockedBy.includes('retention_window'));
  assert.ok(swept.completionBlockedBy.includes('tombstone_propagation'));
  assert.equal(f.solomon.withdrawCalls('wiki-del'), 1);
  assert.equal(f.catalog.deleteCount, 1);
  assert.equal(f.identity.count('requestTenantDeletion'), 1);
  assert.equal(f.backup.count(), 0);
  assert.equal(f.identity.count('finalizeTenantDeletion'), 0);
  assert.equal(f.keyCustody.calls.length, 0);
  assert.equal(f.keyCustody.calls.includes('releaseEscrowKey'), false);
  const discovery = await f.store.loadDiscovery('wiki-del');
  assert.equal(discovery?.state, 'withdrawn');

  const statusRead = expectOk(
    await f.publication.getDeletionSweepStatus({ ctx, authority, wikiId: 'wiki-del' }),
  );
  assert.equal(statusRead.sweepId, status.sweepId);
  assert.equal(statusRead.retentionWindowDays, 30);
  assert.equal(statusRead.earliestFinalizeAt, status.earliestFinalizeAt);
  assert.equal(statusRead.gateClosed, true);
  assert.equal(statusRead.privateRowsPurged, true);
  assert.equal(statusRead.tombstonePropagation, 'pending');
  assert.ok(statusRead.completionBlockedBy.includes('tombstone_propagation'));
  assert.equal(derivePublicationDeletionGate(statusRead).publicationState, 'deletion_pending');
});

test('PUB-UT-25/26/167 D-29 tombstone propagation, lazy audit and truthful blockers', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-tombprop');
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-tombprop' }));
  expectOk(await f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-tombprop' }));
  await expectRefused(
    f,
    () => f.publication.recordTombstonePropagation({
      ctx,
      authority,
      wikiId: 'wiki-tombprop',
      propagation: 'recorded_lazy',
    } as never),
    {
      operation: 'recordTombstonePropagation',
      event: 'publication.deletion_refused',
      refusal: 'validation_error',
      field: 'auditRef',
      subject: 'wiki-tombprop',
    },
  );
  const propagated = expectOk(
    await f.publication.recordTombstonePropagation({
      ctx,
      authority,
      wikiId: 'wiki-tombprop',
      propagation: 'propagated',
    }),
  );
  assert.equal(propagated.tombstonePropagation, 'propagated');
  assert.equal(propagated.tombstoneAuditRef, undefined);
  assert.equal(
    propagated.steps.find((s) => s.step === 'interlink_resolution_fence')?.status,
    'done',
  );
  assert.equal(propagated.completionBlockedBy.includes('tombstone_propagation'), false);
  assert.equal(propagated.completionBlockedBy.includes('retention_window'), true);
  assert.ok(f.logger.entries.some((e) => e.event === 'publication.tombstone_propagated'));

  const lazy = expectOk(
    await f.publication.recordTombstonePropagation({
      ctx,
      authority,
      wikiId: 'wiki-tombprop',
      propagation: 'recorded_lazy',
      auditRef: 'safe-audit-ref',
    }),
  );
  assert.equal(lazy.tombstonePropagation, 'recorded_lazy');
  assert.equal(lazy.tombstoneAuditRef, 'safe-audit-ref');
  assert.equal(
    lazy.steps.find((s) => s.step === 'interlink_resolution_fence')?.status,
    'done',
  );

  const f2 = createPublicationFixture();
  const { authority: auth2 } = await publishWiki(f2, 'wiki-lazy');
  expectOk(await f2.publication.requestWikiDeletion({
    ctx: makeContext(),
    authority: auth2,
    wikiId: 'wiki-lazy',
  }));
  f2.clock.advanceDays(30);
  expectOk(await f2.publication.finalizeWikiDeletion({
    ctx: makeContext(),
    authority: auth2,
    wikiId: 'wiki-lazy',
  }));
  const beforeLazy = f2.store.exportSnapshot();
  void beforeLazy;
  const lazyDone = expectOk(
    await f2.publication.recordTombstonePropagation({
      ctx: makeContext(),
      authority: auth2,
      wikiId: 'wiki-lazy',
      propagation: 'recorded_lazy',
      auditRef: 'lazy-ref-1',
    }),
  );
  assert.equal(lazyDone.state, 'complete');
  assert.equal(lazyDone.completionBlockedBy.length, 0);
  assert.equal(lazyDone.tombstoneAuditRef, 'lazy-ref-1');
  assert.ok(f2.logger.entries.some((e) => e.event === 'publication.sweep_completed'));
});

test('PUB-UT-27/160/161 D-17 retention window and finalize at/after window', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-ret');
  const requested = expectOk(
    await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-ret' }),
  );
  const earliest = requested.earliestFinalizeAt;
  assert.equal(earliest, '2026-07-02T00:00:00.000Z');

  f.clock.set('2026-07-01T00:00:00.000Z'); // t0 + 29 days
  await expectRefused(
    f,
    () => f.publication.finalizeWikiDeletion({ ctx, authority, wikiId: 'wiki-ret' }),
    {
      operation: 'finalizeWikiDeletion',
      event: 'publication.deletion_refused',
      refusal: 'forbidden',
      subject: 'deletion.retention_window',
    },
  );
  assert.equal(f.backup.count(), 0);
  assert.equal(f.identity.count('finalizeTenantDeletion'), 0);
  assert.equal(f.keyCustody.calls.length, 0);
  assert.equal(f.backup.generations, 2);

  f.clock.set('2026-08-01T00:00:00.000Z'); // well after window
  expectOk(
    await f.publication.recordTombstonePropagation({
      ctx,
      authority,
      wikiId: 'wiki-ret',
      propagation: 'propagated',
    }),
  );
  const finalized = expectOk(
    await f.publication.finalizeWikiDeletion({ ctx, authority, wikiId: 'wiki-ret' }),
  );
  assert.equal(finalized.state, 'complete');
  assert.ok(finalized.completedAt);
  assert.equal(finalized.completionBlockedBy.length, 0);
  assert.equal(finalized.steps.every((s) => s.status === 'done'), true);
  assert.equal(finalized.keyState, 'active');
  assert.equal(f.backup.count(), 1);
  assert.equal(f.backup.calls[0]?.mode, 'deleted_wiki_generations');
  assert.equal(f.backup.generations, 0);
  assert.equal(f.keyCustody.calls.filter((c) => c === 'getKeyRecord').length, 1);
  assert.equal(f.keyCustody.calls.includes('releaseEscrowKey'), false);
  assert.equal(f.identity.count('finalizeTenantDeletion'), 1);
  const events = f.logger.entries.map((e) => e.event);
  assert.ok(events.includes('publication.deletion_finalized'));
  assert.ok(events.includes('publication.sweep_completed'));
});

test('PUB-REV4-17 sweep at/after window also executes backup and tenant finalize', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-sweep-late');
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-sweep-late' }));
  f.clock.advanceDays(31);
  expectOk(
    await f.publication.recordTombstonePropagation({
      ctx,
      authority,
      wikiId: 'wiki-sweep-late',
      propagation: 'propagated',
    }),
  );
  const status = expectOk(
    await f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-sweep-late' }),
  );
  assert.equal(status.state, 'complete');
  assert.equal(f.backup.count(), 1);
  assert.equal(f.identity.count('finalizeTenantDeletion'), 1);
  assert.equal(status.completionBlockedBy.length, 0);
});

test('PUB-UT-141 backup failure after window records step failure and retry completes', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-bkpfail');
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-bkpfail' }));
  f.clock.advanceDays(30);
  expectOk(
    await f.publication.recordTombstonePropagation({
      ctx,
      authority,
      wikiId: 'wiki-bkpfail',
      propagation: 'propagated',
    }),
  );
  f.backup.failMode = 'upstream_unavailable';
  const logStart = f.logger.entries.length;
  const failed = expectOk(
    await f.publication.finalizeWikiDeletion({ ctx, authority, wikiId: 'wiki-bkpfail' }),
  );
  assert.equal(
    failed.steps.find((s) => s.step === 'backup_generations')?.status,
    'failed',
  );
  assert.equal(
    failed.steps.find((s) => s.step === 'backup_generations')?.lastRefusal,
    'upstream_unavailable',
  );
  assert.equal(f.backup.generations, 2);
  assert.equal(f.identity.count('finalizeTenantDeletion'), 0);
  const failureLogs = f.logger.entries.slice(logStart).filter((e) => e.event === 'publication.sweep_step_failed');
  assert.equal(failureLogs.length, 1);
  assert.equal(failureLogs[0]?.operation, 'finalizeWikiDeletion');
  assert.equal(failureLogs[0]?.refusal, 'upstream_unavailable');
  assert.equal(failureLogs[0]?.field, 'backup');
  assert.equal(failureLogs[0]?.level, 'error');

  f.backup.failMode = 'none';
  const retried = expectOk(
    await f.publication.finalizeWikiDeletion({ ctx, authority, wikiId: 'wiki-bkpfail' }),
  );
  assert.equal(retried.state, 'complete');
  assert.equal(retried.steps.find((s) => s.step === 'backup_generations')?.status, 'done');
  assert.equal(f.backup.generations, 0);
  assert.equal(f.identity.count('finalizeTenantDeletion'), 1);
});

test('PUB-UT-140 fault.publication.delete_sweep marks step failed and retry completes', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-sweepfault');
  expectOk(
    await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-sweepfault' }),
  );
  f.faults.inject('fault.publication.delete_sweep');
  const logStart = f.logger.entries.length;
  const failed = expectOk(
    await f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-sweepfault' }),
  );
  const failedStep = failed.steps.find((s) => s.status === 'failed');
  assert.ok(failedStep);
  assert.equal(failedStep.lastRefusal, 'internal_error');
  assert.equal(failed.completionBlockedBy.includes('step_failed'), true);
  assert.equal(f.solomon.withdrawCalls('wiki-sweepfault'), 0);
  assert.equal(f.catalog.deleteCount, 0);
  assert.equal(f.identity.count('requestTenantDeletion'), 0);
  const logs = f.logger.entries.slice(logStart).filter((e) => e.event === 'publication.sweep_step_failed');
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.operation, 'runDeletionSweep');
  assert.equal(logs[0]?.refusal, 'internal_error');
  assert.equal(logs[0]?.field, 'sweep');
  assert.equal(logs[0]?.level, 'error');
  assert.equal(logs[0]?.detail.step, 'sweep');

  f.faults.clear('fault.publication.delete_sweep');
  const retried = expectOk(
    await f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-sweepfault' }),
  );
  assert.equal(retried.state, 'in_progress');
  assert.equal(f.solomon.withdrawCalls('wiki-sweepfault'), 1);
  assert.equal(f.catalog.deleteCount, 1);
  assert.equal(f.identity.count('requestTenantDeletion'), 1);
});

test('PUB-UT-144 partial sweep retry skips done steps and no duplicate calls', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-partial');
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-partial' }));
  f.solomon.failWithdrawOnly = true;
  const first = expectOk(
    await f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-partial' }),
  );
  assert.equal(
    first.steps.find((s) => s.step === 'discovery_withdrawal')?.status,
    'failed',
  );
  assert.equal(
    first.steps.find((s) => s.step === 'discovery_withdrawal')?.lastRefusal,
    'upstream_unavailable',
  );
  assert.equal(first.steps.find((s) => s.step === 'catalog_delete')?.status, 'done');
  assert.equal(first.steps.find((s) => s.step === 'tenant_deletion_request')?.status, 'done');
  assert.equal(f.catalog.deleteCount, 1);
  assert.equal(f.identity.count('requestTenantDeletion'), 1);
  assert.equal((await f.store.loadDiscovery('wiki-partial'))?.state, 'withdraw_pending');
  f.solomon.failWithdrawOnly = false;
  const second = expectOk(
    await f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-partial' }),
  );
  assert.equal(second.steps.find((s) => s.step === 'discovery_withdrawal')?.status, 'done');
  assert.equal(f.catalog.deleteCount, 1, 'retry must skip completed catalog step');
  assert.equal(f.identity.count('requestTenantDeletion'), 1);
  assert.equal(f.solomon.withdrawCalls('wiki-partial'), 2, 'failed withdraw + successful retry');
  assert.equal((await f.store.loadDiscovery('wiki-partial'))?.state, 'withdrawn');
});

test('PUB-UT-143 discovery withdrawal failure keeps withdraw_pending then retry succeeds', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-wfail');
  expectOk(
    await f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-wfail',
      advertiseVectors: false,
    }),
  );
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-wfail' }));
  f.solomon.failWithdrawOnly = true;
  const before = captureState(f);
  let outcome;
  try {
    outcome = await f.discovery.withdrawWiki({ ctx, authority, wikiId: 'wiki-wfail' });
  } catch (error) {
    assert.fail(`unexpected throw: ${String(error)}`);
  }
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.refusal, 'upstream_unavailable');
    assert.equal(outcome.field, 'discovery');
  }
  assert.equal(captureState(f), before);
  assert.equal((await f.store.loadDiscovery('wiki-wfail'))?.state, 'withdraw_pending');
  const log = f.logger.entries[f.logger.entries.length - 1];
  assert.equal(log?.event, 'discovery.withdraw_refused');
  assert.equal(log?.operation, 'withdrawWiki');
  assert.equal(log?.refusal, 'upstream_unavailable');
  assert.equal(log?.level, 'error');
  f.solomon.failWithdrawOnly = false;
  const withdrawn = expectOk(
    await f.discovery.withdrawWiki({ ctx, authority, wikiId: 'wiki-wfail' }),
  );
  assert.equal(withdrawn.state, 'withdrawn');
});

test('PUB-UT-142 discovery advertise failure is inert and retry works', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-advfail');
  f.faults.inject('fault.discovery.advertise');
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-advfail',
      advertiseVectors: false,
    }),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'upstream_unavailable',
      field: 'discovery',
      level: 'error',
      subject: 'wiki-advfail',
    },
  );
  assert.equal(f.solomon.advertiseCalls('wiki-advfail'), 0);
  f.faults.clear('fault.discovery.advertise');
  f.solomon.failAdvertiseOnly = true;
  await expectRefused(
    f,
    () => f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-advfail',
      advertiseVectors: false,
    }),
    {
      operation: 'advertiseWiki',
      event: 'discovery.advertise_refused',
      refusal: 'upstream_unavailable',
      field: 'discovery',
      level: 'error',
      subject: 'wiki-advfail',
    },
  );
  f.solomon.failAdvertiseOnly = false;
  const advertised = expectOk(
    await f.discovery.advertiseWiki({
      ctx,
      authority,
      wikiId: 'wiki-advfail',
      advertiseVectors: false,
    }),
  );
  assert.equal(advertised.state, 'advertised');
  assert.equal(f.solomon.advertiseCalls('wiki-advfail'), 2);
});

test('PUB-UT-154 concurrent sweeps serialize and stale conditional attempt is refused', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-conc');
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-conc' }));
  const [a, b] = await Promise.all([
    f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-conc' }),
    f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-conc' }),
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(f.solomon.withdrawCalls('wiki-conc'), 1);
  assert.equal(f.catalog.deleteCount, 1);
  assert.equal(f.identity.count('requestTenantDeletion'), 1);

  const f2 = createPublicationFixture();
  const { authority: auth2 } = await publishWiki(f2, 'wiki-stale');
  expectOk(
    await f2.publication.requestWikiDeletion({ ctx, authority: auth2, wikiId: 'wiki-stale' }),
  );
  let hooked = false;
  f2.setStoreFaultHook('saveSweepStep', ({ wikiId }) => {
    if (!hooked && wikiId === 'wiki-stale') {
      hooked = true;
      f2.store.mutateRecordForTest('wiki-stale', (record) => ({
        ...record,
        revision: record.revision + 1,
      }));
    }
  });
  const logStart = f2.logger.entries.length;
  const stale = await f2.publication.runDeletionSweep({
    ctx,
    authority: auth2,
    wikiId: 'wiki-stale',
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.refusal, 'validation_error');
    assert.equal(stale.field, 'attempt');
    assert.equal(stale.subject, 'wiki-stale');
  }
  const logs = f2.logger.entries.slice(logStart);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.event, 'publication.deletion_refused');
  assert.equal(logs[0]?.operation, 'runDeletionSweep');
  assert.equal(logs[0]?.refusal, 'validation_error');
  assert.equal(logs[0]?.field, 'attempt');
  const record = await f2.store.load('wiki-stale');
  assert.equal(
    record?.deletion?.steps.find((s) => s.step === 'discovery_withdrawal')?.status,
    'pending',
  );
});

test('deletion request clears pending transition and publish races are refused', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-race' });
  const requested = expectOk(
    await f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-race',
      to: 'published',
      step: 'request',
    }),
  );
  const transitionId = requested.pendingTransition?.transitionId ?? '';
  const deletion = expectOk(
    await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-race' }),
  );
  assert.equal(deletion.gateClosed, true);
  const record = await f.store.load('wiki-race');
  assert.equal(record?.pendingTransition, null);
  await expectRefused(
    f,
    () => f.publication.transitionPublication({
      ctx,
      authority,
      wikiId: 'wiki-race',
      to: 'published',
      step: 'complete',
      transitionId,
    }),
    {
      operation: 'transitionPublication',
      event: 'publication.transition_refused',
      refusal: 'validation_error',
      field: 'state',
      subject: 'wiki-race',
    },
  );
});

test('PUB-UT-110..120/122 deletion validation, authority and malformed inputs', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const authority = makeAuthority({ wikiId: 'wiki-v' });
  await expectRefused(
    f,
    () => f.publication.requestWikiDeletion({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-v', role: 'editor' }),
      wikiId: 'wiki-v',
    }),
    {
      operation: 'requestWikiDeletion',
      event: 'publication.deletion_refused',
      refusal: 'forbidden',
      field: 'authority',
      subject: 'wiki-v',
    },
  );
  f.identity.missingAcl.add('wiki-noacl');
  await expectRefused(
    f,
    () => f.publication.requestWikiDeletion({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-noacl' }),
      wikiId: 'wiki-noacl',
    }),
    {
      operation: 'requestWikiDeletion',
      event: 'publication.deletion_refused',
      refusal: 'wiki_not_found',
      field: 'wikiId',
      subject: 'wiki-noacl',
    },
  );
  f.identity.missingAcl.clear();
  await expectRefused(
    f,
    () => f.publication.requestWikiDeletion({
      ctx,
      authority,
      wikiId: 'wiki-v',
      extra: true,
    } as never),
    {
      operation: 'requestWikiDeletion',
      event: 'publication.deletion_refused',
      refusal: 'validation_error',
      field: 'extra',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.runDeletionSweep({ ctx, authority, wikiId: 'wiki-v' }),
    {
      operation: 'runDeletionSweep',
      event: 'publication.deletion_refused',
      refusal: 'validation_error',
      field: 'state',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.finalizeWikiDeletion({ ctx, authority, wikiId: 'wiki-v' }),
    {
      operation: 'finalizeWikiDeletion',
      event: 'publication.deletion_refused',
      refusal: 'validation_error',
      field: 'state',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.getDeletionSweepStatus({ ctx, authority, wikiId: 'wiki-v' }),
    {
      operation: 'getDeletionSweepStatus',
      event: 'publication.deletion_refused',
      refusal: 'validation_error',
      field: 'state',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.recordTombstonePropagation({
      ctx,
      authority,
      wikiId: 'wiki-v',
      propagation: 'propagated',
    }),
    {
      operation: 'recordTombstonePropagation',
      event: 'publication.deletion_refused',
      refusal: 'validation_error',
      field: 'state',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.runDeletionSweep({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-v', expiresAt: '2020-01-01T00:00:00.000Z' }),
      wikiId: 'wiki-v',
    }),
    {
      operation: 'runDeletionSweep',
      event: 'publication.deletion_refused',
      refusal: 'forbidden',
      field: 'authority',
      subject: 'wiki-v',
    },
  );
  await expectRefused(
    f,
    () => f.publication.finalizeWikiDeletion({
      ctx,
      authority: makeAuthority({ wikiId: 'wiki-v', role: 'editor' }),
      wikiId: 'wiki-v',
    }),
    {
      operation: 'finalizeWikiDeletion',
      event: 'publication.deletion_refused',
      refusal: 'forbidden',
      field: 'authority',
      subject: 'wiki-v',
    },
  );
});

test('PUB-UT-121 recordTombstonePropagation rejects unsafe lazy audit refs without mutation', async () => {
  const f = createPublicationFixture();
  const ctx = makeContext();
  const { authority } = await publishWiki(f, 'wiki-audit');
  expectOk(await f.publication.requestWikiDeletion({ ctx, authority, wikiId: 'wiki-audit' }));
  await expectRefused(
    f,
    () => f.publication.recordTombstonePropagation({
      ctx,
      authority,
      wikiId: 'wiki-audit',
      propagation: 'recorded_lazy',
      auditRef: '../escape/path',
    }),
    {
      operation: 'recordTombstonePropagation',
      event: 'publication.deletion_refused',
      refusal: 'validation_error',
      field: 'auditRef',
      subject: 'wiki-audit',
    },
  );
  await expectRefused(
    f,
    () => f.publication.recordTombstonePropagation({
      ctx,
      authority,
      wikiId: 'wiki-audit',
      propagation: 'propagated',
      auditRef: 'unexpected-audit',
    } as never),
    {
      operation: 'recordTombstonePropagation',
      event: 'publication.deletion_refused',
      refusal: 'validation_error',
      field: 'auditRef',
      subject: 'wiki-audit',
    },
  );
});

test('derivePublicationDeletionGate fail-closed mapping for malformed/partial status', () => {
  const partial = derivePublicationDeletionGate({
    wikiId: 'wiki-x',
    tenantId: 'tenant-x',
    sweepId: 'sweep-x',
    state: 'requested',
    requestedAt: '2026-06-01T00:00:00.000Z',
    retentionWindowDays: 30,
    earliestFinalizeAt: '2026-07-01T00:00:00.000Z',
    gateClosed: true,
    sweepInitialized: false,
    steps: [],
    catalogPublicRowsWithdrawn: false,
    privateRowsPurged: false,
    discoveryWithdrawn: false,
    tombstonePropagation: 'pending',
    completionBlockedBy: ['step_pending'],
  });
  assert.equal(partial.publicationState, 'private');
  assert.equal(partial.sweepInitialized, false);
  assert.equal(partial.gateClosed, true);
  assert.equal(partial.source, 'publication_deletion_sweep');
  const malformed = derivePublicationDeletionGate({} as never);
  assert.equal(malformed.publicationState, 'private');
  assert.equal(malformed.gateClosed, false);
  assert.equal(malformed.sweepInitialized, false);
});
