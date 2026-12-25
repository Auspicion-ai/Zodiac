import assert from 'node:assert/strict';
import { getLimitNumber } from '../../src/shared/canonical.ts';
import type {
  InterlinkRefusalName,
  Outcome,
} from '../../src/interlink/ports/interlink-port.ts';
import type { InterlinkLogEntry } from '../../src/interlink/logging/redacted-events.ts';
import type { InterlinkFixture } from './fixtures.ts';

export function expectOk<T>(outcome: Outcome<T>, message = 'expected ok'): T {
  assert.equal(outcome.ok, true, `${message}: ${JSON.stringify(outcome)}`);
  if (!outcome.ok) throw new Error('unreachable');
  return outcome.value;
}

export function expectRefusal(
  outcome: Outcome<unknown>,
  refusal: InterlinkRefusalName,
  expected: { readonly field?: string; readonly subject?: string } = {},
): void {
  assert.equal(outcome.ok, false, `expected refusal ${refusal}, got ok`);
  if (outcome.ok) return;
  assert.equal(outcome.refusal, refusal);
  if (expected.field !== undefined) assert.equal(outcome.field, expected.field);
  if (expected.subject !== undefined) assert.equal(outcome.subject, expected.subject);
}

export function captureState(fixture: InterlinkFixture): string {
  return JSON.stringify({
    store: fixture.store.exportSnapshot(),
    identity: fixture.identity.exportState(),
    publication: fixture.publication.exportState(),
    catalog: fixture.catalog.exportState(),
  });
}

export function captureCallCounts(fixture: InterlinkFixture): string {
  return JSON.stringify({
    authorize: fixture.identity.authorizeCalls.length,
    issueGrant: fixture.identity.issueGrantCalls.length,
    verifyGrant: fixture.identity.verifyGrantCalls.length,
    revokeGrant: fixture.identity.revokeGrantCalls.length,
    issueCross: fixture.identity.issueCrossCalls.length,
    verifyCross: fixture.identity.verifyCrossCalls.length,
    revokeCross: fixture.identity.revokeCrossCalls.length,
    authorityGate: fixture.publication.authorityGateCalls.length,
    publicGate: fixture.publication.publicGateCalls.length,
    availability: fixture.publication.availabilityCalls.length,
    tombstone: fixture.publication.tombstoneCalls.length,
    pull: fixture.publication.pullCalls.length,
    resync: fixture.publication.resyncCalls.length,
    citation: fixture.publication.citationCalls.length,
    catalog: fixture.catalog.calls.length,
    transport: fixture.transportAdapter.calls.length,
    transportBaseline: fixture.transportAdapter.baselineResets.length,
    rateLimiter: fixture.rateLimiter.calls.length,
  });
}

export function assertLogEntry(
  entry: InterlinkLogEntry,
  expected: {
    readonly operation: string;
    readonly event: string;
    readonly refusal?: InterlinkRefusalName;
    readonly level?: 'info' | 'warn' | 'error';
    readonly field?: string;
    readonly subject?: string;
  },
): void {
  assert.equal(entry.subsystem, 'interlink');
  assert.equal(entry.operation, expected.operation);
  assert.equal(entry.event, expected.event);
  if (expected.level !== undefined) assert.equal(entry.level, expected.level);
  if (expected.refusal !== undefined) assert.equal(entry.refusal, expected.refusal);
  if (expected.field !== undefined) assert.equal(entry.field, expected.field);
  if (expected.subject !== undefined) assert.equal(entry.subject, expected.subject);
  assert.ok(entry.requestId.length > 0);
  assert.ok(entry.correlationId.length > 0);
  assert.ok(
    Buffer.byteLength(entry.requestId, 'utf8') <= getLimitNumber('correlation_id_bytes_max'),
  );
  assert.ok(
    Buffer.byteLength(entry.correlationId, 'utf8') <= getLimitNumber('correlation_id_bytes_max'),
  );
  assert.ok(
    Buffer.byteLength(JSON.stringify(entry.detail), 'utf8') <= getLimitNumber('log_detail_bytes_max'),
  );
}

export async function runOutcome<T>(
  call: () => Promise<Outcome<T>>,
): Promise<Outcome<T>> {
  try {
    return await call();
  } catch (error) {
    assert.fail(`operation threw: ${String(error)}`);
  }
}

export async function expectInertRefused<T>(
  fixture: InterlinkFixture,
  call: () => Promise<Outcome<T>>,
  expected: {
    readonly operation: string;
    readonly refusal: InterlinkRefusalName;
    readonly level?: 'warn' | 'error';
    readonly field?: string;
    readonly subject?: string;
    readonly expectNoDependencyCalls?: boolean;
  },
): Promise<Outcome<T>> {
  const logStart = fixture.logs.length;
  const before = captureState(fixture);
  const callsBefore = captureCallCounts(fixture);
  const outcome = await runOutcome(call);
  expectRefusal(outcome, expected.refusal, {
    ...(expected.field !== undefined ? { field: expected.field } : {}),
    ...(expected.subject !== undefined ? { subject: expected.subject } : {}),
  });
  const added = fixture.logs.slice(logStart);
  assert.equal(added.length, 1, `expected exactly one log entry, got ${JSON.stringify(added)}`);
  const entry = added[0]!;
  const defaultLevel =
    expected.refusal === 'upstream_unavailable' || expected.refusal === 'internal_error'
      ? 'error'
      : 'warn';
  assertLogEntry(entry, {
    operation: expected.operation,
    event: 'interlink.refusal',
    refusal: expected.refusal,
    level: expected.level ?? defaultLevel,
    ...(expected.field !== undefined ? { field: expected.field } : {}),
    ...(expected.subject !== undefined ? { subject: expected.subject } : {}),
  });
  assert.equal(captureState(fixture), before, 'refusal must not mutate interlink state');
  if (expected.expectNoDependencyCalls === true) {
    assert.equal(captureCallCounts(fixture), callsBefore, 'refusal must not call dependencies');
  }
  return outcome;
}

export async function expectRefused<T>(
  fixture: InterlinkFixture,
  call: () => Promise<Outcome<T>>,
  expected: {
    readonly operation: string;
    readonly refusal: InterlinkRefusalName;
    readonly level?: 'warn' | 'error';
    readonly event?: string;
    readonly field?: string;
    readonly subject?: string;
    readonly allowMutation?: boolean;
  },
): Promise<Outcome<T>> {
  const logStart = fixture.logs.length;
  const before = captureState(fixture);
  const outcome = await runOutcome(call);
  expectRefusal(outcome, expected.refusal, {
    ...(expected.field !== undefined ? { field: expected.field } : {}),
    ...(expected.subject !== undefined ? { subject: expected.subject } : {}),
  });
  const added = fixture.logs.slice(logStart);
  assert.equal(added.length, 1, `expected exactly one log entry, got ${JSON.stringify(added)}`);
  const entry = added[0]!;
  const defaultLevel =
    expected.refusal === 'upstream_unavailable' || expected.refusal === 'internal_error'
      ? 'error'
      : 'warn';
  assertLogEntry(entry, {
    operation: expected.operation,
    event: expected.event ?? 'interlink.refusal',
    refusal: expected.refusal,
    level: expected.level ?? defaultLevel,
    ...(expected.field !== undefined ? { field: expected.field } : {}),
    ...(expected.subject !== undefined ? { subject: expected.subject } : {}),
  });
  if (expected.allowMutation !== true) {
    assert.equal(captureState(fixture), before, 'refusal must not mutate interlink state');
  }
  return outcome;
}

export function assertLogsClean(
  fixture: InterlinkFixture,
  canaries: readonly string[] = [],
): void {
  const maxDetail = getLimitNumber('log_detail_bytes_max');
  const maxId = getLimitNumber('correlation_id_bytes_max');
  for (const entry of fixture.logs) {
    assert.equal(entry.subsystem, 'interlink');
    assert.ok(['info', 'warn', 'error'].includes(entry.level));
    assert.ok(Buffer.byteLength(JSON.stringify(entry.detail), 'utf8') <= maxDetail);
    assert.ok(Buffer.byteLength(entry.requestId, 'utf8') <= maxId);
    assert.ok(Buffer.byteLength(entry.correlationId, 'utf8') <= maxId);
    const text = JSON.stringify(entry);
    for (const canary of canaries) {
      assert.equal(text.includes(canary), false, `log leaked canary ${canary}: ${text}`);
    }
    assert.equal(/stack|Error:\s/.test(text), false);
  }
}

export async function createLink(
  fixture: InterlinkFixture,
  input: {
    readonly ctx?: import('../../src/identity-tenancy/ports/identity-port.ts').OperationContext;
    readonly authority?: import('../../src/identity-tenancy/ports/identity-port.ts').ResolvedAuthority;
    readonly sourceWikiId?: string;
    readonly targetWikiId?: string;
    readonly targetTenantId?: string;
    readonly direction?: 'local_to_remote' | 'remote_to_local';
    readonly targetAccess?: import('../../src/interlink/ports/interlink-port.ts').TargetEndAccess;
  } = {},
): Promise<import('../../src/interlink/ports/interlink-port.ts').ReferenceRecord> {
  const inputValue = {
    ctx: input.ctx ?? import0Ctx(),
    authority: input.authority ?? import0Authority(),
    sourceWikiId: input.sourceWikiId ?? 'wiki-A',
    targetWikiId: input.targetWikiId ?? 'wiki-B',
    direction: input.direction ?? 'local_to_remote',
    ...(input.targetTenantId !== undefined ? { targetTenantId: input.targetTenantId } : {}),
    ...(input.targetAccess !== undefined ? { targetAccess: input.targetAccess } : {}),
  };
  const outcome = await fixture.interlink.createLiveLink(inputValue);
  return expectOk(outcome);
}

function import0Ctx() {
  return {
    requestId: 'req-0001',
    correlationId: 'corr-0001',
    surface: 'http' as const,
  };
}

function import0Authority() {
  return {
    authorityRef: 'auth-A',
    principalId: 'account-A',
    tenantId: 'tenant-A',
    wikiId: 'wiki-A',
    role: 'owner' as const,
    encryptionLevel: 'public' as const,
    authMethod: 'device_token' as const,
    issuedAt: '2026-12-01T00:00:00.000Z',
    expiresAt: '2027-12-01T00:00:00.000Z',
  };
}
