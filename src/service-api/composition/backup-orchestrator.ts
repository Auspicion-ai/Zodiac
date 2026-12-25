import { isPlainObject } from '../../shared/validation.ts';
import type { BackupRepositoryPort } from '../../backup/ports/backup-repository-port.ts';
import type {
  RepositoryId,
  SnapshotCursor,
  SnapshotId,
} from '../../backup/ports/backup-repository-port.ts';
import type {
  ComposeBackupSnapshotInput,
  ComposeListSnapshotsInput,
  ComposePruneSnapshotsInput,
  ComposeVerifySnapshotInput,
  SnapshotPage,
  SnapshotVerification,
  SnapshotWriteOutcome,
  PruneResult,
} from '../ports/composition-operations.ts';
import type { Outcome } from '../ports/service-surface-port.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import {
  authorizeBoundWiki,
  checkAllowedKeys,
  normalizeCursorOutcome,
  normalizePort,
  ok,
  optionalString,
  refuse,
  requiredString,
  resolvedPageLimit,
  safeRecord,
  validateAuthContext,
  validateContext,
  validateOptionalSecondFactor,
  validatePageLimit,
} from './shared.ts';
import { deadlineExpired, withDeadlineSignal } from './deadline.ts';

export class BackupOrchestrator {
  readonly backup: BackupRepositoryPort;
  readonly authz: AuthorizationGate;
  readonly log: RedactedLogEmitter;
  readonly limits: LimitsAdapter;

  constructor(
    backup: BackupRepositoryPort,
    authz: AuthorizationGate,
    log: RedactedLogEmitter,
    limits: LimitsAdapter = new LimitsAdapter(),
  ) {
    this.backup = backup;
    this.authz = authz;
    this.log = log;
    this.limits = limits;
  }

  async writeSnapshot(input: ComposeBackupSnapshotInput): Promise<Outcome<SnapshotWriteOutcome>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'auth',
      'wikiId',
      'repositoryId',
      'posture',
      'expectedPreviousSnapshotId',
      'secondFactor',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const repositoryId = optionalString(r, 'repositoryId');
    if (!repositoryId.ok) return repositoryId;
    const posture = requiredString(r, 'posture');
    if (!posture.ok) return posture;
    if (posture.value !== 'direct' && posture.value !== 'additive') {
      return refuse('validation_error', { field: 'posture' });
    }
    if (Object.hasOwn(r, 'expectedPreviousSnapshotId') && r.expectedPreviousSnapshotId !== undefined) {
      const prev = r.expectedPreviousSnapshotId;
      if (prev !== null && typeof prev !== 'string') {
        return refuse('validation_error', { field: 'expectedPreviousSnapshotId' });
      }
    }
    const factor = validateOptionalSecondFactor(r);
    if (!factor.ok) return factor;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'key.repository',
      ownerRequired: true,
    });
    if (!authz.ok) return authz;
    const outcome = normalizePort<SnapshotWriteOutcome>(
      await this.backup.writeSnapshot(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
          ...(repositoryId.value !== undefined ? { repositoryId: repositoryId.value as RepositoryId } : {}),
          posture: posture.value,
          ...(Object.hasOwn(r, 'expectedPreviousSnapshotId')
            ? { expectedPreviousSnapshotId: r.expectedPreviousSnapshotId as SnapshotId | null }
            : {}),
          ...(factor.value !== undefined ? { secondFactor: factor.value as never } : {}),
        }),
      ),
    );
    const timedOut = deadlineExpired();
    if (outcome.ok) {
      if (isPlainObject(outcome.value) && outcome.value.status === 'deferred') {
        this.#logDeferred(ctx.value, auth.value, wikiId.value);
        return outcome;
      }
      if (timedOut) {
        return ok({
          status: 'ambiguous',
          ambiguous: true,
          timedOut: true,
          recoveryRequired: true,
          complete: false,
          partial: true,
          refusal: 'upstream_unavailable',
        } as unknown as SnapshotWriteOutcome);
      }
      return outcome;
    }
    if (posture.value === 'additive' && outcome.refusal === 'upstream_unavailable') {
      this.#logDeferred(ctx.value, auth.value, wikiId.value);
      return ok({
        status: 'deferred',
        refusal: 'upstream_unavailable',
      } as SnapshotWriteOutcome);
    }
    return outcome;
  }

  async listSnapshots(input: ComposeListSnapshotsInput): Promise<Outcome<SnapshotPage>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'repositoryId', 'cursor', 'limit']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const repositoryId = optionalString(r, 'repositoryId');
    if (!repositoryId.ok) return repositoryId;
    const cursor = optionalString(r, 'cursor');
    if (!cursor.ok) return cursor;
    const limit = validatePageLimit(this.limits, r.limit);
    if (!limit.ok) return limit;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    const outcome = normalizeCursorOutcome<SnapshotPage>(
      await this.backup.listSnapshots(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
          ...(repositoryId.value !== undefined ? { repositoryId: repositoryId.value as RepositoryId } : {}),
          ...(cursor.value !== undefined ? { cursor: cursor.value as SnapshotCursor } : {}),
          limit: resolvedPageLimit(this.limits, limit.value),
        }),
      ),
    );
    return outcome;
  }

  async verifySnapshot(input: ComposeVerifySnapshotInput): Promise<Outcome<SnapshotVerification>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'auth',
      'wikiId',
      'repositoryId',
      'snapshotId',
      'expectedProvenance',
      'secondFactor',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const snapshotId = requiredString(r, 'snapshotId');
    if (!snapshotId.ok) return snapshotId;
    const repositoryId = optionalString(r, 'repositoryId');
    if (!repositoryId.ok) return repositoryId;
    if (Object.hasOwn(r, 'expectedProvenance') && r.expectedProvenance !== undefined) {
      if (!isPlainObject(r.expectedProvenance)) {
        return refuse('validation_error', { field: 'expectedProvenance' });
      }
    }
    const factor = validateOptionalSecondFactor(r);
    if (!factor.ok) return factor;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'key.repository',
      ownerRequired: true,
    });
    if (!authz.ok) return authz;
    return normalizePort<SnapshotVerification>(
      await this.backup.verifySnapshot(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
          snapshotId: snapshotId.value as SnapshotId,
          ...(repositoryId.value !== undefined ? { repositoryId: repositoryId.value as RepositoryId } : {}),
          ...(r.expectedProvenance !== undefined
            ? { expectedProvenance: r.expectedProvenance as never }
            : {}),
          ...(factor.value !== undefined ? { secondFactor: factor.value as never } : {}),
        }),
      ),
    );
  }

  async pruneSnapshots(input: ComposePruneSnapshotsInput): Promise<Outcome<PruneResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'auth',
      'wikiId',
      'repositoryId',
      'snapshotIds',
      'expectedLatestSnapshotId',
      'secondFactor',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const repositoryId = optionalString(r, 'repositoryId');
    if (!repositoryId.ok) return repositoryId;
    const snapshotIds = r.snapshotIds;
    if (
      !Array.isArray(snapshotIds) ||
      snapshotIds.length === 0 ||
      !snapshotIds.every((id) => typeof id === 'string' && id.length > 0)
    ) {
      return refuse('validation_error', { field: 'snapshotIds' });
    }
    if (Object.hasOwn(r, 'expectedLatestSnapshotId') && r.expectedLatestSnapshotId !== undefined) {
      const latest = r.expectedLatestSnapshotId;
      if (latest !== null && typeof latest !== 'string') {
        return refuse('validation_error', { field: 'expectedLatestSnapshotId' });
      }
    }
    const factor = validateOptionalSecondFactor(r);
    if (!factor.ok) return factor;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'key.repository',
      ownerRequired: true,
    });
    if (!authz.ok) return authz;
    return normalizePort<PruneResult>(
      await this.backup.pruneSnapshots(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
          ...(repositoryId.value !== undefined ? { repositoryId: repositoryId.value as RepositoryId } : {}),
          mode: 'explicit_snapshots',
          snapshotIds: snapshotIds as SnapshotId[],
          ...(Object.hasOwn(r, 'expectedLatestSnapshotId')
            ? { expectedLatestSnapshotId: r.expectedLatestSnapshotId as SnapshotId | null }
            : {}),
          ...(factor.value !== undefined ? { secondFactor: factor.value as never } : {}),
        }),
      ),
    );
  }

  #logDeferred(
    ctx: { readonly requestId: string; readonly correlationId: string },
    _auth: unknown,
    _wikiId: string,
  ): void {
    this.log.event({
      level: 'warn',
      event: 'backup.deferred',
      operation: 'composeBackupSnapshot',
      refusal: 'upstream_unavailable',
      ids: { requestId: ctx.requestId, correlationId: ctx.correlationId },
      detail: { deferred: true },
    });
  }
}
