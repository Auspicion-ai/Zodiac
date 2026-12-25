import assert from 'node:assert/strict';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import type {
  Outcome,
  PublicationRecord,
  PublicationRefusalName,
  ResolvedAuthority,
} from '../../src/publication/ports/publication-port.ts';
import type { PublicationLogEntry } from '../../src/publication/logging/redacted-events.ts';
import { makeAuthority, makeContext, type PublicationFixture } from './fixtures.ts';

export function expectOk<T>(outcome: Outcome<T>, message = 'expected ok'): T {
  assert.equal(outcome.ok, true, `${message}: ${JSON.stringify(outcome)}`);
  if (!outcome.ok) throw new Error('unreachable');
  return outcome.value;
}

export function expectRefusal(
  outcome: Outcome<unknown>,
  refusal: PublicationRefusalName,
  expected: { readonly field?: string; readonly subject?: string } = {},
): void {
  assert.equal(outcome.ok, false, `expected refusal ${refusal}, got ok`);
  if (outcome.ok) return;
  assert.equal(outcome.refusal, refusal);
  if (expected.field !== undefined) assert.equal(outcome.field, expected.field);
  if (expected.subject !== undefined) assert.equal(outcome.subject, expected.subject);
}

export function captureState(fixture: PublicationFixture): string {
  return JSON.stringify(fixture.store.exportSnapshot());
}

export function assertLogEntry(
  entry: PublicationLogEntry,
  expected: {
    readonly operation: string;
    readonly event: string;
    readonly refusal?: PublicationRefusalName;
    readonly level?: 'info' | 'warn' | 'error';
    readonly field?: string;
    readonly subject?: string;
  },
): void {
  assert.equal(entry.subsystem, 'publication');
  assert.equal(entry.operation, expected.operation);
  assert.equal(entry.event, expected.event);
  if (expected.level !== undefined) assert.equal(entry.level, expected.level);
  if (expected.refusal !== undefined) assert.equal(entry.refusal, expected.refusal);
  if (expected.field !== undefined) assert.equal(entry.field, expected.field);
  if (expected.subject !== undefined) assert.equal(entry.subject, expected.subject);
  if (entry.requestId !== undefined) {
    assert.ok(Buffer.byteLength(entry.requestId, 'utf8') <= getLimitNumber('correlation_id_bytes_max'));
  }
  if (entry.correlationId !== undefined) {
    assert.ok(Buffer.byteLength(entry.correlationId, 'utf8') <= getLimitNumber('correlation_id_bytes_max'));
  }
  assert.ok(
    Buffer.byteLength(JSON.stringify(entry.detail), 'utf8') <= getLimitNumber('log_detail_bytes_max'),
  );
}

export async function expectRefused<T>(
  fixture: PublicationFixture,
  call: () => Promise<Outcome<T>>,
  expected: {
    readonly operation: string;
    readonly event: string;
    readonly refusal: PublicationRefusalName;
    readonly level?: 'warn' | 'error';
    readonly field?: string;
    readonly subject?: string;
  },
): Promise<Outcome<T>> {
  const logStart = fixture.logger.entries.length;
  const before = captureState(fixture);
  let outcome: Outcome<T>;
  try {
    outcome = await call();
  } catch (error) {
    assert.fail(`operation threw: ${String(error)}`);
  }
  expectRefusal(outcome, expected.refusal, {
    ...(expected.field !== undefined ? { field: expected.field } : {}),
    ...(expected.subject !== undefined ? { subject: expected.subject } : {}),
  });
  const added = fixture.logger.entries.slice(logStart);
  assert.equal(added.length, 1, `expected exactly one log entry, got ${JSON.stringify(added)}`);
  const entry = added[0];
  if (!entry) throw new Error('missing log entry');
  const defaultLevel = expected.refusal === 'upstream_unavailable' || expected.refusal === 'internal_error'
    ? 'error'
    : 'warn';
  assertLogEntry(entry, {
    operation: expected.operation,
    event: expected.event,
    refusal: expected.refusal,
    level: expected.level ?? defaultLevel,
    ...(expected.field !== undefined ? { field: expected.field } : {}),
    ...(expected.subject !== undefined ? { subject: expected.subject } : {}),
  });
  assert.equal(captureState(fixture), before, 'refusal must not mutate publication state');
  return outcome;
}

export function assertLogsClean(fixture: PublicationFixture, canaries: readonly string[] = []): void {
  const maxDetail = getLimitNumber('log_detail_bytes_max');
  const maxId = getLimitNumber('correlation_id_bytes_max');
  for (const entry of fixture.logger.entries) {
    assert.equal(entry.subsystem, 'publication');
    assert.ok(['debug', 'info', 'warn', 'error'].includes(entry.level));
    assert.ok(Buffer.byteLength(JSON.stringify(entry.detail), 'utf8') <= maxDetail);
    if (entry.correlationId !== undefined) {
      assert.ok(Buffer.byteLength(entry.correlationId, 'utf8') <= maxId);
    }
    if (entry.requestId !== undefined) {
      assert.ok(Buffer.byteLength(entry.requestId, 'utf8') <= maxId);
    }
    const text = JSON.stringify(entry);
    for (const canary of canaries) {
      assert.equal(text.includes(canary), false, `forbidden canary leaked: ${canary}`);
    }
    assert.equal(text.includes('RAW-PAYLOAD-SECRET'), false, 'raw upstream payload leaked');
    assert.equal(/\/home\/|file:\/\/|postgres:\/\/|dsn:\/\//.test(text), false, 'host path/DSN leaked');
    assert.equal(/\bat\s+\w+\s+\(/.test(text), false, 'stack trace leaked');
    assert.equal(/releaseEscrowKey|escrowWrappedKey/.test(text), false, 'escrow material leaked');
  }
}

export async function publishWiki(
  fixture: PublicationFixture,
  wikiId: string,
  options: {
    readonly tenantId?: string;
    readonly encryptionLevel?: ResolvedAuthority['encryptionLevel'];
    readonly authorityOverrides?: Partial<ResolvedAuthority>;
  } = {},
): Promise<{ readonly authority: ResolvedAuthority; readonly record: PublicationRecord }> {
  const ctx = makeContext();
  const authority = {
    ...makeAuthority({
      wikiId,
      ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
      ...(options.encryptionLevel !== undefined ? { encryptionLevel: options.encryptionLevel } : {}),
    }),
    ...(options.authorityOverrides ?? {}),
  };
  const requested = expectOk(
    await fixture.publication.transitionPublication({
      ctx,
      authority,
      wikiId,
      to: 'published',
      step: 'request',
    }),
  );
  const transitionId = requested.pendingTransition?.transitionId;
  assert.ok(transitionId, 'request must create pending transition');
  expectOk(
    await fixture.publication.transitionPublication({
      ctx,
      authority,
      wikiId,
      to: 'published',
      step: 'confirm',
      transitionId,
    }),
  );
  fixture.clock.advanceSeconds(fixture.composition.limits.publicationConfirmDelaySeconds());
  const record = expectOk(
    await fixture.publication.transitionPublication({
      ctx,
      authority,
      wikiId,
      to: 'published',
      step: 'complete',
      transitionId,
    }),
  );
  return { authority, record };
}

export async function requestDeletion(
  fixture: PublicationFixture,
  wikiId: string,
  authority?: ResolvedAuthority,
) {
  const ctx = makeContext();
  return expectOk(
    await fixture.publication.requestWikiDeletion({
      ctx,
      authority: authority ?? makeAuthority({ wikiId }),
      wikiId,
    }),
  );
}
