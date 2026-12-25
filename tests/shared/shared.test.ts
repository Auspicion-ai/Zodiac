import test from 'node:test';
import assert from 'node:assert/strict';
import { ok, refuse } from '../../src/shared/outcome.ts';
import { canonical, getLimitNumber, getRefusal } from '../../src/shared/canonical.ts';
import { InMemoryLogger, redactDetail, assertNoSecretLeak } from '../../src/shared/logging.ts';
import { DeterministicClock, createIdSource } from '../../src/shared/clock.ts';
import { isSafeLogicalId, isUniqueStringArray, isPositiveInt } from '../../src/shared/validation.ts';

test('outcome constructors produce canonical shapes', () => {
  assert.deepEqual(ok(7), { ok: true, value: 7 });
  assert.deepEqual(refuse('validation_error', { field: 'x' }), {
    ok: false,
    refusal: 'validation_error',
    field: 'x',
  });
  assert.deepEqual(refuse('forbidden', { subject: 'restore.authority' }), {
    ok: false,
    refusal: 'forbidden',
    subject: 'restore.authority',
  });
});

test('canonical facts load single-source limits/refusals/decisions', () => {
  assert.equal(getLimitNumber('retention_window_days'), 30);
  assert.equal(getLimitNumber('publication_confirm_delay_seconds'), 86400);
  assert.equal(getLimitNumber('change_event_max_delay_seconds'), 0);
  assert.equal(getLimitNumber('notification_batch_delay_seconds'), 300);
  assert.equal(getLimitNumber('publication_event_log_rows_max'), 10000);
  assert.equal(getRefusal('encryption_lift_required')?.httpStatus, 409);
  assert.equal(getRefusal('settings_ownership_conflict')?.httpStatus, 409);
  assert.ok(canonical.decisions.every((d) => d.status === 'accepted'));
  assert.equal(canonical.limits.find((l) => l.key === 'catalog_count_floor')?.status, 'not_applicable');
  assert.equal(canonical.limits.find((l) => l.key === 'gnosis_export_page_bytes_max')?.status, 'not_applicable');
});

test('redaction removes secrets and raw paths and truncates detail', () => {
  const canaries = ['sk-secret-token', '/var/private/wiki.db', 'wrapped-blob'];
  const redacted = redactDetail({
    token: canaries[0],
    path: canaries[1],
    escrowWrappedKey: canaries[2],
    login: 'alice',
    operation: 'auth',
  });
  assert.equal(redacted.token, '[redacted]');
  assert.equal(redacted.escrowWrappedKey, '[redacted]');
  assert.equal(redacted.path, '[redacted-path]');
  assert.equal(redacted.login, 'alice');
  assert.equal(assertNoSecretLeak(redacted, canaries), true);
});

test('in-memory logger stores redacted entries only', () => {
  const logger = new InMemoryLogger();
  logger.refusal({
    level: 'warn',
    subsystem: 'identity-tenancy',
    event: 'identity.refusal',
    operation: 'createLocalAccount',
    refusal: 'validation_error',
    requestId: 'req-1',
    correlationId: 'corr-1',
    field: 'login',
    detail: { token: 'secret', note: 'ok' },
  });
  assert.equal(logger.entries.length, 1);
  assert.equal(JSON.stringify(logger.entries).includes('secret'), false);
});

test('deterministic clock and id source are stable', () => {
  const clock = new DeterministicClock('2026-12-23T00:00:00.000Z');
  const t0 = clock.now().toISOString();
  clock.advanceDays(30);
  assert.equal(t0, '2026-12-23T00:00:00.000Z');
  assert.equal(clock.now().toISOString(), '2027-01-22T00:00:00.000Z');
  const ids = createIdSource();
  assert.equal(ids.next('wiki'), 'wiki-000001');
  assert.equal(ids.next('wiki'), 'wiki-000002');
});

test('validation helpers reject path-like ids and malformed arrays', () => {
  assert.equal(isSafeLogicalId('wiki-1'), true);
  assert.equal(isSafeLogicalId('/var/secret/wiki'), false);
  assert.equal(isSafeLogicalId('a/b'), false);
  assert.equal(isUniqueStringArray(['a', 'b']), true);
  assert.equal(isUniqueStringArray(['a', 'a']), false);
  assert.equal(isPositiveInt(1), true);
  assert.equal(isPositiveInt(0), false);
});
