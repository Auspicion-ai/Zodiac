import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OWNER_PROOF,
  OPERATOR_SESSION,
  assertLog,
  assertOutcomeRefusal,
  allCanaries,
  assertNoCanaries,
  asRepositoryId,
  asRestoreId,
  asSnapshotId,
  createHarness,
  makeAuthority,
  makeCtx,
  makeExportSnapshot,
  makeRole,
  writeInput,
} from './fixtures.ts';
import type {
  BackupLogRecord,
  BackupRefusalName,
  OperationContext,
} from '../../src/backup/ports/backup-repository-port.ts';
import type { BackupRefusalName as PortRefusal } from '../../src/backup/ports/backup-repository-port.ts';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function assertNoDependencyCalls(h: ReturnType<typeof createHarness>): void {
  assert.equal(h.identity.authorizeActionCalls.length, 0);
  assert.equal(h.identity.authorizeSystemRestoreCalls.length, 0);
  assert.equal(h.identity.getAclRowCalls.length, 0);
  assert.equal(h.identity.getTenantRecordCalls.length, 0);
  assert.equal(h.keyCustody.getKeyRecordCalls.length, 0);
  assert.equal(h.keyCustody.issueCalls.length, 0);
  assert.equal(h.keyCustody.redeemCalls.length, 0);
  assert.equal(h.exportPort.pullCalls.length, 0);
  assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).tokenCounter, 0);
  assert.equal(h.backdrop.commitCount('repo-1'), 0);
}

test('BKP-UT-13 validation order refuses malformed write before any dependency call', async () => {
  const h = createHarness();
  const ctx = makeCtx();
  const input = writeInput({ ctx, omit: ['wikiId'] });
  const outcome = await h.service.writeSnapshot(input as never);
  assertOutcomeRefusal(outcome, { refusal: 'validation_error', field: 'wikiId' });
  assertNoDependencyCalls(h);
  assertLog(h.logs, 0, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'validation_error',
    field: 'wikiId',
    ctx,
  });
});

test('BKP-UT-17 writeSnapshot malformed envelope and oversized local fields', async () => {
  const cases: Array<{
    readonly label: string;
    readonly input: unknown;
    readonly refusal: BackupRefusalName;
    readonly field: string;
    readonly origin?: 'local';
  }> = [
    { label: 'missing wikiId', input: writeInput({ omit: ['wikiId'] }), refusal: 'validation_error', field: 'wikiId' },
    { label: 'extra key', input: writeInput({ extra: { snapshotBody: 'raw' } }), refusal: 'validation_error', field: 'input' },
    { label: 'bad posture', input: writeInput({ posture: 'scheduled' as never }), refusal: 'validation_error', field: 'posture' },
    { label: 'non-object', input: 'not-an-object', refusal: 'validation_error', field: 'input' },
    {
      label: 'non-string wikiId',
      input: { ...writeInput(), wikiId: 17 },
      refusal: 'validation_error',
      field: 'wikiId',
    },
    {
      label: 'oversized wikiId',
      input: { ...writeInput(), wikiId: 'w'.repeat(70000) },
      refusal: 'payload_too_large',
      field: 'wikiId',
      origin: 'local',
    },
    {
      label: 'oversized correlationId',
      input: writeInput({ ctx: makeCtx({ correlationId: 'c'.repeat(200) }) }),
      refusal: 'payload_too_large',
      field: 'correlationId',
      origin: 'local',
    },
  ];
  for (const c of cases) {
    const h = createHarness();
    const outcome = await h.service.writeSnapshot(c.input as never);
    assertOutcomeRefusal(outcome, { refusal: c.refusal, field: c.field });
    assertNoDependencyCalls(h);
    assert.equal(h.logs.entries.length, 1, c.label);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: c.refusal,
      field: c.field,
      ...(c.origin !== undefined ? { detailSubset: { origin: c.origin } } : {}),
    });
  }
});

test('BKP-UT-18 verifySnapshot/listSnapshots malformed envelope exact fields', async () => {
  const h = createHarness();
  const auth = makeAuthority();
  const cases: Array<{
    readonly run: () => Promise<unknown>;
    readonly refusal: BackupRefusalName;
    readonly field: string;
    readonly operation: 'verifySnapshot' | 'listSnapshots';
  }> = [
    {
      operation: 'verifySnapshot',
      refusal: 'validation_error',
      field: 'snapshotId',
      run: () =>
        h.service.verifySnapshot({ ctx: makeCtx(), authority: auth, wikiId: 'w-1' } as never),
    },
    {
      operation: 'verifySnapshot',
      refusal: 'validation_error',
      field: 'snapshotId',
      run: () =>
        h.service.verifySnapshot({ ctx: makeCtx(), authority: auth, wikiId: 'w-1', snapshotId: 42 } as never),
    },
    {
      operation: 'verifySnapshot',
      refusal: 'validation_error',
      field: 'expectedProvenance',
      run: () =>
        h.service.verifySnapshot({
          ctx: makeCtx(),
          authority: auth,
          wikiId: 'w-1',
          snapshotId: asSnapshotId('s-1'),
          expectedProvenance: { formatVersion: 2 },
        } as never),
    },
    {
      operation: 'listSnapshots',
      refusal: 'validation_error',
      field: 'limit',
      run: () =>
        h.service.listSnapshots({ ctx: makeCtx(), authority: auth, wikiId: 'w-1', limit: 0 } as never),
    },
    {
      operation: 'listSnapshots',
      refusal: 'validation_error',
      field: 'limit',
      run: () =>
        h.service.listSnapshots({ ctx: makeCtx(), authority: auth, wikiId: 'w-1', limit: 101 } as never),
    },
    {
      operation: 'listSnapshots',
      refusal: 'validation_error',
      field: 'limit',
      run: () =>
        h.service.listSnapshots({ ctx: makeCtx(), authority: auth, wikiId: 'w-1', limit: 1.5 } as never),
    },
    {
      operation: 'listSnapshots',
      refusal: 'validation_error',
      field: 'cursor',
      run: () =>
        h.service.listSnapshots({ ctx: makeCtx(), authority: auth, wikiId: 'w-1', cursor: 42 } as never),
    },
  ];
  let index = 0;
  for (const c of cases) {
    const before = h.logs.entries.length;
    const outcome = (await c.run()) as { ok: boolean; refusal?: string; field?: string };
    assert.equal(outcome.ok, false);
    assert.equal(outcome.refusal, c.refusal);
    assert.equal(outcome.field, c.field);
    assert.equal(h.logs.entries.length, before + 1);
    assertLog(h.logs, before, {
      level: 'warn',
      event: 'backup.refusal',
      operation: c.operation,
      refusal: c.refusal,
      field: c.field,
    });
    index += 1;
  }
  assert.ok(index === 7);
  assertNoDependencyCalls(h);
});

test('BKP-19 pruneSnapshots malformed selector and mode pairing', async () => {
  const cases: Array<{ readonly input: Record<string, unknown>; readonly field: string }> = [
    { input: { ctx: makeCtx(), authority: makeAuthority(), wikiId: 'w-1', mode: 'all' }, field: 'mode' },
    { input: { ctx: makeCtx(), authority: makeAuthority(), wikiId: 'w-1', mode: 'explicit_snapshots' }, field: 'snapshotIds' },
    { input: { ctx: makeCtx(), authority: makeAuthority(), wikiId: 'w-1', mode: 'explicit_snapshots', snapshotIds: [] }, field: 'snapshotIds' },
    {
      input: {
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'w-1',
        mode: 'explicit_snapshots',
        snapshotIds: ['s-1', 's-1'],
      },
      field: 'snapshotIds',
    },
    {
      input: {
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'w-1',
        mode: 'deleted_wiki_generations',
        snapshotIds: ['s-1'],
      },
      field: 'snapshotIds',
    },
    {
      input: {
        ctx: makeCtx(),
        authority: makeAuthority(),
        wikiId: 'w-1',
        mode: 'explicit_snapshots',
        snapshotIds: ['s-1'],
        expectedLatestSnapshotId: 'bad/id',
      },
      field: 'expectedLatestSnapshotId',
    },
  ];
  for (const c of cases) {
    const h = createHarness();
    const outcome = await h.service.pruneSnapshots(c.input as never);
    assertOutcomeRefusal(outcome, { refusal: 'validation_error', field: c.field });
    assertNoDependencyCalls(h);
    assert.equal(h.logs.entries.length, 1);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'pruneSnapshots',
      refusal: 'validation_error',
      field: c.field,
    });
  }
});

test('BKP-UT-20 restore/status/reconcile malformed envelopes exact fields', async () => {
  const authority = makeAuthority();
  const baseRestore: Record<string, unknown> = {
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority,
    wikiId: 'w-1',
    snapshotId: asSnapshotId('s-1'),
    scope: 'whole_store',
  };
  const cases: Array<{
    readonly op: 'restoreStore' | 'getRestoreStatus' | 'reconcileRestore';
    readonly input: Record<string, unknown>;
    readonly field: string;
  }> = [
    { op: 'restoreStore', input: { ...baseRestore, scope: 'per_wiki' }, field: 'scope' },
    { op: 'restoreStore', input: (() => { const c = { ...baseRestore }; delete c['scope']; return c; })(), field: 'scope' },
    { op: 'restoreStore', input: { ...baseRestore, snapshotId: 'bad/id' }, field: 'snapshotId' },
    { op: 'restoreStore', input: { ...baseRestore, secondFactor: { method: 'totp' } }, field: 'secondFactor' },
    { op: 'restoreStore', input: { ...baseRestore, restoreId: 'bad/id' }, field: 'restoreId' },
    { op: 'getRestoreStatus', input: { ctx: makeCtx(), authority, wikiId: 'w-1' }, field: 'restoreId' },
    { op: 'getRestoreStatus', input: { ctx: makeCtx(), authority, wikiId: 'w-1', restoreId: 12 }, field: 'restoreId' },
    { op: 'reconcileRestore', input: { ctx: makeCtx(), authority, restoreId: asRestoreId('r-1') }, field: 'wikiId' },
  ];
  for (const c of cases) {
    const h = createHarness();
    let outcome;
    if (c.op === 'restoreStore') outcome = await h.service.restoreStore(c.input as never);
    else if (c.op === 'getRestoreStatus') outcome = await h.service.getRestoreStatus(c.input as never);
    else outcome = await h.service.reconcileRestore(c.input as never);
    assertOutcomeRefusal(outcome, { refusal: 'validation_error', field: c.field });
    assertNoDependencyCalls(h);
    assert.equal(h.logs.entries.length, 1);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: c.op,
      refusal: 'validation_error',
      field: c.field,
    });
  }
});

test('BKP-UT-21 wiki/authority mismatch and malformed authority refused before dependencies', async () => {
  const h = createHarness();
  const mismatchInput = writeInput({ wikiId: 'w-2' });
  const mismatch = await h.service.writeSnapshot(mismatchInput as never);
  assertOutcomeRefusal(mismatch, { refusal: 'wiki_not_found', field: 'wikiId' });
  assertNoDependencyCalls(h);
  assertLog(h.logs, 0, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'wiki_not_found',
    field: 'wikiId',
  });
  const h2 = createHarness();
  const malformedAuthority = await h2.service.writeSnapshot({
    ...writeInput(),
    authority: { wikiId: 'w-1' },
  } as never);
  assertOutcomeRefusal(malformedAuthority, { refusal: 'validation_error', field: 'authority' });
  assertNoDependencyCalls(h2);
  assertLog(h2.logs, 0, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'validation_error',
    field: 'authority',
  });
  const h3 = createHarness();
  const restoreMismatch = await h3.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-1'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-2',
    snapshotId: asSnapshotId('s-1'),
    scope: 'whole_store',
  } as never);
  assertOutcomeRefusal(restoreMismatch, { refusal: 'wiki_not_found', field: 'wikiId' });
  assertNoDependencyCalls(h3);
});

test('BKP-UT-22 identity authority refusals propagate unchanged with no later calls', async () => {
  const refusals: Array<{
    readonly refusal: BackupRefusalName;
    readonly field?: string;
    readonly subject?: string;
  }> = [
    { refusal: 'forbidden' },
    { refusal: 'unauthenticated' },
    { refusal: 'wiki_not_found', field: 'wikiId' },
    { refusal: 'rate_limited' },
  ];
  for (const configured of refusals) {
    const h = createHarness();
    h.identity.actionHandler = (input) => {
      if (input.action === 'key.repository') {
        return {
          ok: false,
          refusal: configured.refusal as never,
          ...(configured.field !== undefined ? { field: configured.field } : {}),
          ...(configured.subject !== undefined ? { subject: configured.subject } : {}),
        };
      }
      return undefined;
    };
    const outcome = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(outcome, {
      refusal: configured.refusal,
      ...(configured.refusal === 'forbidden' && configured.field === undefined
        ? { field: 'authority' }
        : configured.field !== undefined
          ? { field: configured.field }
          : {}),
      ...(configured.subject !== undefined ? { subject: configured.subject } : {}),
    });
    assert.equal(h.keyCustody.issueCalls.length, 0);
    assert.equal(h.keyCustody.redeemCalls.length, 0);
    assert.equal(h.exportPort.pullCalls.length, 0);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.logs.entries.length, 1);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: configured.refusal,
      ...(configured.field !== undefined ? { field: configured.field } : {}),
      ...(configured.subject !== undefined ? { subject: configured.subject } : {}),
    });
  }
});

test('BKP-UT-23 bad repository binding config refused with no repository/lease access', async () => {
  const cases: Array<{ readonly repositoryId: unknown; readonly op: 'write' | 'list' }> = [
    { repositoryId: '', op: 'write' },
    { repositoryId: 42, op: 'write' },
    { repositoryId: 'repo-9', op: 'write' },
    { repositoryId: '', op: 'list' },
    { repositoryId: 42, op: 'list' },
    { repositoryId: 'repo-9', op: 'list' },
  ];
  for (const c of cases) {
    const h = createHarness();
    const input =
      c.op === 'write'
        ? { ...writeInput(), repositoryId: c.repositoryId }
        : { ctx: makeCtx(), authority: makeAuthority(), wikiId: 'w-1', repositoryId: c.repositoryId };
    const outcome =
      c.op === 'write'
        ? await h.service.writeSnapshot(input as never)
        : await h.service.listSnapshots(input as never);
    assertOutcomeRefusal(outcome, { refusal: 'validation_error', field: 'repositoryId' });
    assert.equal(h.keyCustody.issueCalls.length, 0);
    assert.equal(h.exportPort.pullCalls.length, 0);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).tokenCounter, 0);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.logs.entries.length, 1);
    const log = assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: c.op === 'write' ? 'writeSnapshot' : 'listSnapshots',
      refusal: 'validation_error',
      field: 'repositoryId',
    });
    const canaryList = typeof c.repositoryId === 'string' && c.repositoryId.length > 0
      ? [c.repositoryId, '/var/']
      : ['/var/'];
    assertNoCanaries(log, canaryList);
  }
});

function mutateSnapshot(
  snapshot: ReturnType<typeof makeExportSnapshot>,
  mutate: (draft: Record<string, unknown>) => void,
): unknown {
  const draft = clone(snapshot) as unknown as Record<string, unknown>;
  mutate(draft);
  return draft;
}

test('BKP-UT-24 export provenance/format/version/watermark/wikiId failures exact', async () => {
  const valid = makeExportSnapshot();
  const cases: Array<{ readonly snapshot: unknown; readonly field: string }> = [
    { snapshot: {}, field: 'provenance' },
    { snapshot: mutateSnapshot(valid, (d) => { (d['provenance'] as Record<string, unknown>)['format'] = 'other'; }), field: 'format' },
    { snapshot: mutateSnapshot(valid, (d) => { (d['provenance'] as Record<string, unknown>)['formatVersion'] = 2; }), field: 'formatVersion' },
    { snapshot: mutateSnapshot(valid, (d) => { (d['provenance'] as Record<string, unknown>)['watermark'] = ''; }), field: 'watermark' },
    { snapshot: mutateSnapshot(valid, (d) => { (d['provenance'] as Record<string, unknown>)['wikiId'] = 'w-2'; }), field: 'wikiId' },
  ];
  for (const c of cases) {
    const h = createHarness();
    h.exportPort.setHandler(() => ({
      ok: true,
      value: { status: 'ready', snapshot: c.snapshot as never },
    }));
    const outcome = await h.service.writeSnapshot(writeInput({ posture: 'direct' }) as never);
    assertOutcomeRefusal(outcome, { refusal: 'snapshot_integrity_failed', field: c.field });
    assert.equal(h.keyCustody.issueCalls.length, 0);
    assert.equal(h.keyCustody.redeemCalls.length, 0);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assert.equal(h.leaseBacking.snapshot(asRepositoryId('repo-1')).tokenCounter, 0);
    assert.equal(h.logs.entries.length, 1);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'snapshot_integrity_failed',
      field: c.field,
    });
  }
});

test('BKP-UT-25 malformed revisions/counts/item kinds exact and inert', async () => {
  const valid = makeExportSnapshot();
  const cases: Array<{ readonly snapshot: unknown; readonly field: string }> = [
    { snapshot: mutateSnapshot(valid, (d) => { (d['provenance'] as Record<string, unknown>)['perItemRevisions'] = [{ kind: 'document' }]; }), field: 'perItemRevisions' },
    { snapshot: mutateSnapshot(valid, (d) => { (d['provenance'] as Record<string, unknown>)['counts'] = { documents: -1, facts: 0, ignoredUnknown: 0 }; }), field: 'counts' },
    { snapshot: mutateSnapshot(valid, (d) => { (d['items'] as Record<string, unknown>[])[0] = { itemId: 'x' }; }), field: 'kind' },
    { snapshot: mutateSnapshot(valid, (d) => { (d['items'] as Record<string, unknown>[])[0] = { kind: 12 }; }), field: 'kind' },
    { snapshot: mutateSnapshot(valid, (d) => { (d['items'] as unknown[])[0] = 'not-object'; }), field: 'items' },
  ];
  for (const c of cases) {
    const h = createHarness();
    h.exportPort.setHandler(() => ({
      ok: true,
      value: { status: 'ready', snapshot: c.snapshot as never },
    }));
    const outcome = await h.service.writeSnapshot(writeInput() as never);
    assertOutcomeRefusal(outcome, { refusal: 'snapshot_integrity_failed', field: c.field });
    assert.equal(h.keyCustody.issueCalls.length, 0);
    assert.equal(h.backdrop.commitCount('repo-1'), 0);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'writeSnapshot',
      refusal: 'snapshot_integrity_failed',
      field: c.field,
    });
  }
});

test('BKP-UT-26 large documents accepted; upstream payload refusal propagated with origin gnosis-sync', async () => {
  // (a) local oversized field -> payload_too_large origin local.
  const hLocal = createHarness();
  const local = await hLocal.service.writeSnapshot({
    ...writeInput(),
    wikiId: 'w'.repeat(70000),
  } as never);
  assertOutcomeRefusal(local, { refusal: 'payload_too_large', field: 'wikiId' });
  assertLog(hLocal.logs, 0, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'payload_too_large',
    field: 'wikiId',
    detailSubset: { origin: 'local' },
  });

  // (b) upstream total staging/pages bound breach -> payload_too_large, not deferral.
  const hUpstream = createHarness();
  hUpstream.exportPort.setRefusal('payload_too_large');
  const upstream = await hUpstream.service.writeSnapshot(writeInput({ posture: 'additive' }) as never);
  assertOutcomeRefusal(upstream, { refusal: 'payload_too_large' });
  assert.equal(hUpstream.backdrop.commitCount('repo-1'), 0);
  assert.equal(hUpstream.logs.entries.length, 1);
  assertLog(hUpstream.logs, 0, {
    level: 'warn',
    event: 'backup.refusal',
    operation: 'writeSnapshot',
    refusal: 'payload_too_large',
    detailSubset: { origin: 'gnosis-sync' },
  });

  // (c) arbitrarily large document accepted via pagination; no per-page byte cap.
  const hLarge = createHarness();
  hLarge.exportPort.setSnapshot(
    makeExportSnapshot({
      items: [
        {
          kind: 'document',
          itemId: 'doc-large',
          revision: 'rev-1',
          payload: { body: 'L'.repeat(240_000) },
        },
      ],
    }),
  );
  const large = await hLarge.service.writeSnapshot(writeInput({ posture: 'additive' }) as never);
  assert.equal(large.ok, true);
  if (large.ok) assert.equal(large.value.status, 'written');
  assert.ok(hLarge.backdrop.chunkCount('repo-1') > 1);
  assertLog(hLarge.logs, 0, { level: 'info', event: 'backup.snapshot.written', operation: 'writeSnapshot' });
});

test('BKP-UT-27 invalid/tampered/foreign cursor refused cursor_invalid without silent restart', async () => {
  const bindings = [
    { repositoryId: asRepositoryId('repo-1'), tenantId: 't-1', wikiId: 'w-1', primary: true },
    { repositoryId: asRepositoryId('repo-1'), tenantId: 't-1', wikiId: 'w-2', primary: true },
    { repositoryId: 'repo-2', tenantId: 't-1', wikiId: 'w-1', primary: false },
  ];
  const h = createHarness({ bindings });
  for (let i = 0; i < 3; i += 1) {
    h.clock.advanceMs(1000);
    const out = await h.service.writeSnapshot(writeInput() as never);
    assert.equal(out.ok, true);
  }
  const page1 = await h.service.listSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    limit: 1,
  } as never);
  assert.equal(page1.ok, true);
  if (!page1.ok || page1.value.nextCursor === null) return;
  const cursor = page1.value.nextCursor;
  h.logs.entries.length = 0;
  const tamperedCursor = cursor.slice(0, -1) + (cursor.endsWith('A') ? 'B' : 'A');
  const cases: Array<{ readonly name: string; readonly input: Record<string, unknown> }> = [
    { name: 'malformed', input: { ctx: makeCtx(), authority: makeAuthority(), wikiId: 'w-1', cursor: 'not-a-cursor' } },
    { name: 'tampered', input: { ctx: makeCtx(), authority: makeAuthority(), wikiId: 'w-1', cursor: tamperedCursor } },
    { name: 'foreign repository', input: { ctx: makeCtx(), authority: makeAuthority(), wikiId: 'w-1', repositoryId: 'repo-2', cursor } },
    {
      name: 'foreign wiki',
      input: {
        ctx: makeCtx(),
        authority: makeAuthority({ wikiId: 'w-2', authorityRef: 'auth-w-2' }),
        wikiId: 'w-2',
        cursor,
      },
    },
  ];
  for (const c of cases) {
    const before = h.logs.entries.length;
    const outcome = await h.service.listSnapshots(c.input as never);
    assertOutcomeRefusal(outcome, { refusal: 'cursor_invalid', field: 'cursor' });
    assert.equal(h.logs.entries.length, before + 1);
    assertLog(h.logs, before, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'listSnapshots',
      refusal: 'cursor_invalid',
      field: 'cursor',
    });
  }
});

test('BKP-UT-28 unknown vs foreign snapshot ID malformed/indistinguishable for verify/restore/prune', async () => {
  const bindings = [
    { repositoryId: asRepositoryId('repo-1'), tenantId: 't-1', wikiId: 'w-1', primary: true },
    { repositoryId: asRepositoryId('repo-1'), tenantId: 't-1', wikiId: 'w-2', primary: true },
  ];
  const h = createHarness({ bindings });
  h.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
  const w1 = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w1.ok, true);
  h.exportPort.setSnapshot(makeExportSnapshot({ wikiId: 'w-2' }));
  const w2 = await h.service.writeSnapshot(
    writeInput({ authority: makeAuthority({ wikiId: 'w-2', authorityRef: 'auth-w-2' }), wikiId: 'w-2' }) as never,
  );
  assert.equal(w2.ok, true);
  if (!w1.ok || w1.value.status !== 'written' || !w2.ok || w2.value.status !== 'written') return;
  const foreign = w2.value.snapshot.snapshotId;
  const unknown = asSnapshotId('s-999');
  h.logs.entries.length = 0;

  const verifyOutcomes = [];
  const verifyLogs: BackupLogRecord[] = [];
  for (const id of [unknown, foreign]) {
    const ctx = makeCtx();
    const outcome = await h.service.verifySnapshot({
      ctx,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: id,
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'snapshot_not_found', field: 'snapshotId' });
    verifyOutcomes.push(outcome);
    verifyLogs.push(h.logs.last() as BackupLogRecord);
  }
  assert.deepEqual(verifyOutcomes[0], verifyOutcomes[1]);
  const stripCtx = (r: BackupLogRecord) => ({ ...r, requestId: 'x', correlationId: 'x' });
  assert.deepEqual(stripCtx(verifyLogs[0] as BackupLogRecord), stripCtx(verifyLogs[1] as BackupLogRecord));

  const restoreOutcomes = [];
  for (const id of [unknown, foreign]) {
    const outcome = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: id,
      scope: 'whole_store',
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'snapshot_not_found', field: 'snapshotId' });
    restoreOutcomes.push(outcome);
  }
  assert.deepEqual(restoreOutcomes[0], restoreOutcomes[1]);
  // Unknown/foreign plan failure runs strict-order system authorization and
  // posture checks before returning snapshot_not_found, with zero key capability calls.
  assert.equal(h.identity.authorizeSystemRestoreCalls.length, 2);
  assert.equal(
    h.identity.authorizeSystemRestoreCalls.every(
      (call) => call.affectedWikiIds.length === 1 && call.affectedWikiIds[0] === 'w-1',
    ),
    true,
  );
  assert.equal(h.keyCustody.issueCalls.filter((c) => c.operation === 'repository.decrypt').length, 0);

  // Malformed IDs distinct validation_error.
  const malformedVerify = await h.service.verifySnapshot({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: asSnapshotId('bad/id'),
  } as never);
  assertOutcomeRefusal(malformedVerify, { refusal: 'validation_error', field: 'snapshotId' });
  const malformedRestore = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('bad/id'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority(),
    wikiId: 'w-1',
    snapshotId: asSnapshotId('s-1'),
    scope: 'whole_store',
  } as never);
  assertOutcomeRefusal(malformedRestore, { refusal: 'validation_error', field: 'restoreId' });
  const malformedPrune = await h.service.pruneSnapshots({
    ctx: makeCtx(),
    authority: makeAuthority(),
    wikiId: 'w-1',
    mode: 'explicit_snapshots',
    snapshotIds: ['bad/id'],
  } as never);
  assertOutcomeRefusal(malformedPrune, { refusal: 'validation_error', field: 'snapshotIds' });

  // Prune unknown vs foreign snapshotIds indistinguishable and inert.
  const pruneOutcomes = [];
  const pruneLogs: BackupLogRecord[] = [];
  for (const id of [unknown, foreign]) {
    const outcome = await h.service.pruneSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      mode: 'explicit_snapshots',
      snapshotIds: [id],
      secondFactor: OWNER_PROOF,
    } as never);
    assertOutcomeRefusal(outcome, { refusal: 'snapshot_not_found', field: 'snapshotIds' });
    pruneOutcomes.push(outcome);
    pruneLogs.push(h.logs.last() as BackupLogRecord);
  }
  assert.deepEqual(pruneOutcomes[0], pruneOutcomes[1]);
  assert.deepEqual(stripCtx(pruneLogs[0] as BackupLogRecord), stripCtx(pruneLogs[1] as BackupLogRecord));
  assert.equal(h.backdrop.snapshotIds('repo-1').length, 2);
});

test('BKP-UT-32 unknown/foreign restore ID indistinguishable for status/reconcile', async () => {
  const bindings = [
    { repositoryId: asRepositoryId('repo-1'), tenantId: 't-1', wikiId: 'w-1', primary: true },
    { repositoryId: asRepositoryId('repo-1'), tenantId: 't-1', wikiId: 'w-2', primary: true },
  ];
  const h = createHarness({ bindings });
  h.keyCustody.seedWikiKey('w-2', 't-1', 'client_escrow_wrapped');
  const w1 = await h.service.writeSnapshot(writeInput() as never);
  assert.equal(w1.ok, true);
  h.exportPort.setSnapshot(makeExportSnapshot({ wikiId: 'w-2' }));
  const w2 = await h.service.writeSnapshot(
    writeInput({ authority: makeAuthority({ wikiId: 'w-2', authorityRef: 'auth-w-2' }), wikiId: 'w-2' }) as never,
  );
  assert.equal(w2.ok, true);
  if (!w1.ok || w1.value.status !== 'written' || !w2.ok || w2.value.status !== 'written') return;
  const restore2 = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-foreign'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: makeAuthority({ wikiId: 'w-2', authorityRef: 'auth-w-2' }),
    wikiId: 'w-2',
    snapshotId: w2.value.snapshot.snapshotId,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restore2.ok, true);
  h.logs.entries.length = 0;
  const unknown = asRestoreId('r-unknown');
  const foreign = asRestoreId('r-foreign');

  for (const op of ['status', 'reconcile'] as const) {
    const outcomes = [];
    const logs: BackupLogRecord[] = [];
    for (const id of [unknown, foreign]) {
      const ctx = makeCtx();
      const outcome =
        op === 'status'
          ? await h.service.getRestoreStatus({
              ctx,
              authority: makeAuthority(),
              wikiId: 'w-1',
              restoreId: id,
            } as never)
          : await h.service.reconcileRestore({
              ctx,
              authority: makeAuthority(),
              wikiId: 'w-1',
              restoreId: id,
            } as never);
      assertOutcomeRefusal(outcome, { refusal: 'snapshot_not_found', field: 'restoreId' });
      outcomes.push(outcome);
      logs.push(h.logs.last() as BackupLogRecord);
    }
    assert.deepEqual(outcomes[0], outcomes[1]);
    const stripCtx = (r: BackupLogRecord) => ({ ...r, requestId: 'x', correlationId: 'x' });
    assert.deepEqual(stripCtx(logs[0] as BackupLogRecord), stripCtx(logs[1] as BackupLogRecord));
    assertLog(h.logs, h.logs.entries.length - 1, {
      level: 'warn',
      event: 'backup.refusal',
      operation: op === 'status' ? 'getRestoreStatus' : 'reconcileRestore',
      refusal: 'snapshot_not_found',
      field: 'restoreId',
    });
  }
});

test('BKP-UT-34 whole-store only restore; import fault never invoked', async () => {
  for (const scope of ['per_wiki', 'selected_items', undefined]) {
    const h = createHarness();
    const input: Record<string, unknown> = {
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: OPERATOR_SESSION,
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: asSnapshotId('s-1'),
    };
    if (scope !== undefined) input['scope'] = scope;
    const outcome = await h.service.restoreStore(input as never);
    assertOutcomeRefusal(outcome, { refusal: 'validation_error', field: 'scope' });
    assert.equal(h.faults.count('fault.gnosis.import'), 0);
    assert.equal(h.identity.authorizeSystemRestoreCalls.length, 0);
    assert.equal(h.keyCustody.issueCalls.length, 0);
    assert.equal(h.logs.entries.length, 1);
    assertLog(h.logs, 0, {
      level: 'warn',
      event: 'backup.refusal',
      operation: 'restoreStore',
      refusal: 'validation_error',
      field: 'scope',
    });
  }
});

test('BKP-UT-39 recursive/extra/wrong-shape input and no throw; logger throw does not escape', async () => {
  const h = createHarness();
  const cyclic: Record<string, unknown> = { ...writeInput() };
  cyclic['self'] = cyclic;
  const outcome = await h.service.writeSnapshot(cyclic as never);
  assertOutcomeRefusal(outcome, { refusal: 'validation_error', field: 'input' });
  assertNoDependencyCalls(h);

  const h2 = createHarness();
  h2.logs.throwNext = true;
  const okWrite = await h2.service.writeSnapshot(writeInput() as never);
  assert.equal(okWrite.ok, true);
  assert.equal(h2.logs.entries.length, 0);
  assert.equal(h2.faults.count('fault.gnosis.import'), 0);
});

test('BKP-UT-37 cross-tenant isolation, viewer delete refusal and foreign restore ID', async () => {
  const bindings = [
    { repositoryId: 'repo-1', tenantId: 't-1', wikiId: 'w-1', primary: true },
    { repositoryId: 'repo-1', tenantId: 't-2', wikiId: 'w-2', primary: true },
  ];
  const h = createHarness({ bindings });
  h.keyCustody.seedWikiKey('w-1', 't-1', 'client_escrow_wrapped');
  h.keyCustody.seedWikiKey('w-2', 't-2', 'client_escrow_wrapped');
  const authA = makeAuthority();
  const authB = makeAuthority({
    wikiId: 'w-2',
    tenantId: 't-2',
    authorityRef: 'auth-w-2',
    principalId: 'acct-owner-w-2',
  });
  const w1 = await h.service.writeSnapshot(writeInput() as never);
  h.exportPort.setSnapshot(makeExportSnapshot({ wikiId: 'w-2' }));
  const w2 = await h.service.writeSnapshot(writeInput({ authority: authB, wikiId: 'w-2' }) as never);
  assert.equal(w1.ok, true);
  assert.equal(w2.ok, true);
  if (!w1.ok || w1.value.status !== 'written' || !w2.ok || w2.value.status !== 'written') return;
  const foreignSnapshot = w2.value.snapshot.snapshotId;
  const ownSnapshot = w1.value.snapshot.snapshotId;
  h.logs.entries.length = 0;
  const verifyForeign = await h.service.verifySnapshot({
    ctx: makeCtx(),
    authority: authA,
    wikiId: 'w-1',
    snapshotId: foreignSnapshot,
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(verifyForeign, { refusal: 'snapshot_not_found', field: 'snapshotId' });
  const restoreForeign = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-foreign'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: authA,
    wikiId: 'w-1',
    snapshotId: foreignSnapshot,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(restoreForeign, { refusal: 'snapshot_not_found', field: 'snapshotId' });
  const pruneForeign = await h.service.pruneSnapshots({
    ctx: makeCtx(),
    authority: authA,
    wikiId: 'w-1',
    mode: 'explicit_snapshots',
    snapshotIds: [foreignSnapshot],
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(pruneForeign, { refusal: 'snapshot_not_found', field: 'snapshotIds' });
  // Viewer deletion/repack authority refused before key capability calls.
  const issueBefore = h.keyCustody.issueCalls.length;
  const viewerPrune = await h.service.pruneSnapshots({
    ctx: makeCtx(),
    authority: makeRole('viewer'),
    wikiId: 'w-1',
    mode: 'explicit_snapshots',
    snapshotIds: [ownSnapshot],
    secondFactor: OWNER_PROOF,
  } as never);
  assertOutcomeRefusal(viewerPrune, { refusal: 'forbidden', field: 'authority' });
  assert.equal(h.keyCustody.issueCalls.length, issueBefore);
  assert.equal(h.backdrop.snapshotIds('repo-1').length, 2);
  // Foreign restore ID under w-1 authority is indistinguishable snapshot_not_found.
  const restoreB = await h.service.restoreStore({
    ctx: makeCtx(),
    restoreId: asRestoreId('r-b'),
    operatorSessionRef: OPERATOR_SESSION,
    authority: authB,
    wikiId: 'w-2',
    snapshotId: foreignSnapshot,
    scope: 'whole_store',
    secondFactor: OWNER_PROOF,
  } as never);
  assert.equal(restoreB.ok, true);
  const statusForeign = await h.service.getRestoreStatus({
    ctx: makeCtx(),
    authority: authA,
    wikiId: 'w-1',
    restoreId: asRestoreId('r-b'),
  } as never);
  assertOutcomeRefusal(statusForeign, { refusal: 'snapshot_not_found', field: 'restoreId' });
  assert.equal(await h.quarantine.isQuarantined('w-2', 't-2').then((o) => (o.ok ? o.value : true)), true);
});
