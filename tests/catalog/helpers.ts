import assert from 'node:assert/strict';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import type {
  CatalogRefusalName,
  Outcome,
  StructuredLogRecord,
} from '../../src/catalog/ports/catalog-port.ts';
import type { CatalogFixture } from './fixtures.ts';

export function expectOk<T>(outcome: Outcome<T>, message = 'expected ok outcome'): T {
  assert.equal(outcome.ok, true, `${message}: ${JSON.stringify(outcome)}`);
  if (!outcome.ok) throw new Error('unreachable');
  return outcome.value;
}

export function expectRefusal(
  outcome: Outcome<unknown>,
  refusal: CatalogRefusalName,
  details: { readonly field?: string; readonly subject?: string } = {},
): void {
  assert.equal(outcome.ok, false, `expected refusal ${refusal}, got ok`);
  if (outcome.ok) return;
  assert.equal(outcome.refusal, refusal);
  if (details.field !== undefined) assert.equal(outcome.field, details.field);
  if (details.subject !== undefined) assert.equal(outcome.subject, details.subject);
}

export function captureState(fixture: CatalogFixture, wikiId: string): unknown {
  return {
    wiki: fixture.store.fixtureView(wikiId),
    directory: fixture.directory.entry(wikiId),
    quarantinedWikiIds: fixture.directiveStore.quarantinedWikiIds(),
    directiveCount: fixture.directiveStore.directiveCount(),
  };
}

export function assertRefusalLogRecord(
  record: StructuredLogRecord,
  expected: {
    readonly operation: string;
    readonly refusal: CatalogRefusalName;
    readonly level?: 'warn' | 'error';
    readonly field?: string;
    readonly subject?: string;
  },
): void {
  assert.equal(record.level, expected.level ?? (expected.refusal === 'upstream_unavailable' || expected.refusal === 'internal_error' ? 'error' : 'warn'));
  assert.equal(record.subsystem, 'catalog');
  assert.equal(record.event, 'catalog.refusal');
  assert.equal(record.operation, expected.operation);
  assert.equal(record.refusal, expected.refusal);
  if (expected.field !== undefined) assert.equal(record.field, expected.field);
  if (expected.subject !== undefined) assert.equal(record.subject, expected.subject);
  assert.ok(typeof record.correlationId === 'string' && record.correlationId.length > 0);
  assert.ok(typeof record.requestId === 'string' && record.requestId.length > 0);
  assert.ok(
    Buffer.byteLength(record.correlationId, 'utf8') <= getLimitNumber('correlation_id_bytes_max'),
  );
  assert.ok(
    Buffer.byteLength(record.requestId, 'utf8') <= getLimitNumber('correlation_id_bytes_max'),
  );
  if (record.detail !== undefined) {
    assert.ok(
      Buffer.byteLength(JSON.stringify(record.detail), 'utf8') <=
        getLimitNumber('log_detail_bytes_max'),
    );
  }
}

export async function expectRefusedCall<T>(
  fixture: CatalogFixture,
  call: () => Promise<Outcome<T>>,
  expected: {
    readonly operation: string;
    readonly refusal: CatalogRefusalName;
    readonly level?: 'warn' | 'error';
    readonly field?: string;
    readonly subject?: string;
  },
): Promise<Outcome<T>> {
  const start = fixture.logger.entries.length;
  let outcome: Outcome<T>;
  try {
    outcome = await call();
  } catch (error) {
    assert.fail(`unexpected thrown error: ${String(error)}`);
  }
  expectRefusal(outcome, expected.refusal, {
    ...(expected.field !== undefined ? { field: expected.field } : {}),
    ...(expected.subject !== undefined ? { subject: expected.subject } : {}),
  });
  const newEntries = fixture.logger.entries.slice(start);
  const refusalLogs = newEntries.filter((entry) => entry.event === 'catalog.refusal');
  assert.equal(refusalLogs.length, 1, `expected exactly one refusal log for ${expected.operation}`);
  const record = refusalLogs[0];
  if (!record) throw new Error('missing refusal log');
  assertRefusalLogRecord(record, expected);
  return outcome;
}

export async function expectNoThrow<T>(call: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  try {
    return await call();
  } catch (error) {
    assert.fail(`operation threw: ${String(error)}`);
  }
}

export function assertLogsClean(
  fixture: CatalogFixture,
  canaries: readonly string[] = [],
): void {
  const detailMax = getLimitNumber('log_detail_bytes_max');
  const idMax = getLimitNumber('correlation_id_bytes_max');
  for (const entry of fixture.logger.entries) {
    assert.equal(entry.subsystem, 'catalog');
    assert.ok(entry.correlationId.length > 0);
    assert.ok(entry.requestId.length > 0);
    assert.ok(Buffer.byteLength(entry.correlationId, 'utf8') <= idMax);
    assert.ok(Buffer.byteLength(entry.requestId, 'utf8') <= idMax);
    if (entry.detail !== undefined) {
      const serialized = JSON.stringify(entry.detail);
      assert.ok(Buffer.byteLength(serialized, 'utf8') <= detailMax);
      for (const key of Object.keys(entry.detail)) {
        assert.ok(
          ['tier', 'mode', 'generation', 'policy', 'policyState', 'result', 'state'].includes(key),
          `unexpected log detail key ${key}`,
        );
      }
    }
    const text = JSON.stringify(entry);
    for (const canary of canaries) {
      assert.equal(text.includes(canary), false, `forbidden canary leaked: ${canary}`);
    }
    assert.equal(/\/home\/|file:\/\/|postgres:\/\/|dsn:\/\//.test(text), false, 'host path/DSN leaked');
    assert.equal(/\bat\s+\w+\s+\(/.test(text), false, 'stack trace leaked');
  }
}
