import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OWNER_PROOF,
  assertOutcomeRefusal,
  asRestoreId,
  asSnapshotId,
  createHarness,
  makeAuthority,
  makeCtx,
  sleep,
  writeInput,
} from './fixtures.ts';

test('BKP-REV-14 explicit unhandledRejection/uncaughtException guard across refusal/timeout paths', async () => {
  const unhandled: unknown[] = [];
  const uncaught: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  const onUncaught = (error: unknown): void => {
    uncaught.push(error);
  };
  process.on('unhandledRejection', onUnhandled);
  process.on('uncaughtException', onUncaught);
  try {
    const h = createHarness();
    // Malformed and refusal paths must not throw or leak rejections.
    const malformed = await h.service.writeSnapshot({
      ...writeInput(),
      wikiId: 42,
    } as never);
    assertOutcomeRefusal(malformed, { refusal: 'validation_error', field: 'wikiId' });
    const listInvalid = await h.service.listSnapshots({
      ctx: makeCtx(),
      authority: makeAuthority(),
      wikiId: 'w-1',
      cursor: asSnapshotId('bad/id'),
    } as never);
    assertOutcomeRefusal(listInvalid, { refusal: 'cursor_invalid', field: 'cursor' });
    const restoreInvalid = await h.service.restoreStore({
      ctx: makeCtx(),
      restoreId: asRestoreId('r-1'),
      operatorSessionRef: 'x',
      authority: makeAuthority(),
      wikiId: 'w-1',
      snapshotId: asSnapshotId('s-1'),
      scope: 'per_wiki',
    } as never);
    assertOutcomeRefusal(restoreInvalid, { refusal: 'validation_error', field: 'scope' });

    // Logger sink failure is swallowed (no uncaught throw, no unhandled rejection).
    const hLog = createHarness();
    hLog.logs.throwNext = true;
    const logged = await hLog.service.writeSnapshot(writeInput() as never);
    assert.equal(logged.ok, true);

    // Late rejection after timeout must be handled (no unhandledRejection).
    const hLate = createHarness({ requestTimeoutMs: 5 });
    hLate.exportPort.setHandler(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('late export rejection')), 20);
        }),
    );
    const lateAdditive = await hLate.service.writeSnapshot(
      writeInput({ posture: 'additive', secondFactor: OWNER_PROOF }) as never,
    );
    assert.equal(lateAdditive.ok, true);
    if (lateAdditive.ok) assert.equal(lateAdditive.value.status, 'deferred');
    await sleep(40);
    assert.deepEqual(unhandled, []);
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    process.off('uncaughtException', onUncaught);
  }
});
