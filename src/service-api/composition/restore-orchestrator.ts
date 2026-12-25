import { createHash } from 'node:crypto';
import { isPlainObject } from '../../shared/validation.ts';
import type { BackupRepositoryPort } from '../../backup/ports/backup-repository-port.ts';
import type {
  RestoreQuarantineDirective,
  RestoreResult,
  RestoreStatus,
  RestoreId,
  RepositoryId,
  SnapshotId,
} from '../../backup/ports/backup-repository-port.ts';
import type { CatalogPort, CatalogQuarantineState, RestoreQuarantineDirective as CatalogDirective } from '../../catalog/ports/catalog-port.ts';
import type { PublicationPort, RestoreGateClosureDirective } from '../../publication/ports/publication-port.ts';
import type { IdentityPort, RestoreAuthorization, ResolvedAuthority } from '../../identity-tenancy/ports/identity-port.ts';
import type {
  ComposeGetRestoreStatusInput,
  ComposeQuarantineWikiInput,
  ComposeReconcileRestoreInput,
  ComposeRestoreStoreInput,
  QuarantineStepResult,
  ReconciliationOrchestrationResult,
  RestoreOrchestrationResult,
  RestoreStatusView,
} from '../ports/composition-operations.ts';
import type {
  Clock,
  ExternalOperationContext,
  Outcome,
  ServiceRefusalName,
} from '../ports/service-surface-port.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import {
  authorizeBoundWiki,
  checkAllowedKeys,
  normalizePort,
  ok,
  optionalString,
  refuse,
  requiredString,
  safeRecord,
  validateAuthContext,
  validateContext,
  validateIsoDateString,
  validateOptionalSecondFactor,
  validateResolvedAuthorityShape,
  validateSessionAuth,
} from './shared.ts';
import { deadlineExpired, withDeadlineSignal } from './deadline.ts';

export class RestoreQuarantineBarrier {
  readonly #blocked: Set<string> = new Set();

  markBlocked(wikiIds: readonly string[]): void {
    for (const wikiId of wikiIds) {
      if (typeof wikiId === 'string' && wikiId.length > 0) this.#blocked.add(wikiId);
    }
  }

  release(wikiId: string): void {
    this.#blocked.delete(wikiId);
  }

  isBlocked(wikiId: string): boolean {
    return this.#blocked.has(wikiId);
  }

  blockedWikiIds(): readonly string[] {
    return [...this.#blocked];
  }
}

function uniqueNonEmptyStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  if (!value.every((v) => typeof v === 'string' && v.length > 0)) return false;
  return new Set(value).size === value.length;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  if (set.size !== b.length) return false;
  return b.every((v) => set.has(v));
}

export class RestoreDirectiveMapper {
  mapToCatalog(
    backup: RestoreQuarantineDirective,
    restoreResult: RestoreResult,
    restoreAuthorization: RestoreAuthorization,
  ): Outcome<CatalogDirective> {
    if (!isPlainObject(backup) || !isPlainObject(restoreResult) || !isPlainObject(restoreAuthorization)) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    const b = backup as unknown as Record<string, unknown>;
    const r = restoreResult as unknown as Record<string, unknown>;
    const a = restoreAuthorization as unknown as Record<string, unknown>;
    if (b.state !== 'quarantined' || b.durable !== true) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    if (!validateIsoDateString(b.persistedAt)) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    if (typeof b.restoreId !== 'string' || b.restoreId.length === 0) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    if (!uniqueNonEmptyStringArray(b.affectedWikiIds)) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    if (typeof r.restoreId !== 'string' || typeof a.restoreId !== 'string') {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    if (b.restoreId !== r.restoreId || b.restoreId !== a.restoreId) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    if (!uniqueNonEmptyStringArray(r.affectedWikiIds) || !uniqueNonEmptyStringArray(a.affectedWikiIds)) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    const backupAffected = b.affectedWikiIds as string[];
    const resultAffected = r.affectedWikiIds as string[];
    const authAffected = a.affectedWikiIds as string[];
    if (!sameStringSet(backupAffected, resultAffected)) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    if (!sameStringSet(backupAffected, authAffected)) {
      return refuse('forbidden', { subject: 'restore.authority' });
    }
    const provenance = r.provenance;
    if (!isPlainObject(provenance)) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    const watermark = (provenance as Record<string, unknown>).watermark;
    if (typeof watermark !== 'string' || watermark.length === 0) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    if (typeof a.restoreAuthorityId !== 'string' || a.restoreAuthorityId.length === 0) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    const restoreRef = b.restoreId;
    if (/[\\/]/.test(restoreRef)) {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    const directiveId = `rq-${createHash('sha256').update(restoreRef).digest('hex').slice(0, 24)}`;
    if (directiveId.length === 0 || typeof a.restoreAuthorityId !== 'string') {
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    const directive: CatalogDirective = {
      directiveId,
      restoreId: restoreRef,
      affectedWikiIds: [...backupAffected],
      restoreRef,
      sourceWatermark: watermark as never,
      issuedBy: a.restoreAuthorityId,
      issuedAt: b.persistedAt as string,
    };
    return ok(directive);
  }
}

function validateRestoreAuthorization(
  value: unknown,
  restoreId: string,
  affectedWikiIds: readonly string[],
  nowIso: string,
): Outcome<RestoreAuthorization> {
  if (!isPlainObject(value)) {
    return refuse('validation_error', { field: 'restoreAuthorization' });
  }
  const v = value as Record<string, unknown>;
  if (
    typeof v.restoreAuthorityId !== 'string' ||
    v.restoreAuthorityId.length === 0 ||
    typeof v.restoreId !== 'string' ||
    v.restoreId.length === 0 ||
    !Array.isArray(v.affectedWikiIds) ||
    typeof v.authorityKind !== 'string' ||
    !validateIsoDateString(v.issuedAt) ||
    !validateIsoDateString(v.expiresAt) ||
    typeof v.state !== 'string'
  ) {
    return refuse('validation_error', { field: 'restoreAuthorization' });
  }
  if (!uniqueNonEmptyStringArray(v.affectedWikiIds)) {
    return refuse('validation_error', { field: 'restoreAuthorization' });
  }
  const authAffected = v.affectedWikiIds as string[];
  const expired = Date.parse(v.expiresAt as string) <= Date.parse(nowIso);
  if (
    v.authorityKind !== 'system_operator' ||
    v.state !== 'active' ||
    v.restoreId !== restoreId ||
    expired ||
    !sameStringSet(authAffected, affectedWikiIds)
  ) {
    return refuse('forbidden', { subject: 'restore.authority' });
  }
  return ok(value as unknown as RestoreAuthorization);
}

function safeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) return undefined;
    out.push(item);
  }
  return out;
}

// Project durable RestoreStatus down to a public read-only status view. The
// durable restoreAuthorization/restoreResult/provenance stay internal to the
// quarantine retry path and are never returned to wiki.read callers.
function toExternalRestoreStatus(value: unknown): Outcome<RestoreStatusView> {
  if (!isPlainObject(value)) return refuse('validation_error', { field: 'restore' });
  const record = value as Record<string, unknown>;
  const restoreId = typeof record.restoreId === 'string' && record.restoreId.length > 0 ? record.restoreId : undefined;
  const snapshotId = typeof record.snapshotId === 'string' && record.snapshotId.length > 0 ? record.snapshotId : undefined;
  const wikiId = typeof record.wikiId === 'string' && record.wikiId.length > 0 ? record.wikiId : undefined;
  const affected = safeStringArray(record.affectedWikiIds);
  const quarantined = safeStringArray(record.quarantinedWikiIds);
  const reconciled = safeStringArray(record.reconciledWikiIds);
  const createdAt = typeof record.createdAt === 'string' && record.createdAt.length > 0 ? record.createdAt : undefined;
  const quarantineRaw = record.quarantine;
  if (
    restoreId === undefined ||
    snapshotId === undefined ||
    wikiId === undefined ||
    affected === undefined ||
    quarantined === undefined ||
    reconciled === undefined ||
    createdAt === undefined ||
    !isPlainObject(quarantineRaw)
  ) {
    return refuse('validation_error', { field: 'restore' });
  }
  const q = quarantineRaw as Record<string, unknown>;
  const qAffected = safeStringArray(q.affectedWikiIds);
  const qState = q.state;
  const persistedAt = typeof q.persistedAt === 'string' && q.persistedAt.length > 0 ? q.persistedAt : undefined;
  if (
    typeof q.restoreId !== 'string' ||
    typeof q.snapshotId !== 'string' ||
    typeof q.wikiId !== 'string' ||
    qAffected === undefined ||
    qState !== 'quarantined' ||
    q.durable !== true ||
    persistedAt === undefined
  ) {
    return refuse('validation_error', { field: 'restore' });
  }
  const reconciledAt =
    typeof record.reconciledAt === 'string' && record.reconciledAt.length > 0 ? record.reconciledAt : undefined;
  return ok({
    restoreId: restoreId as RestoreId,
    snapshotId: snapshotId as SnapshotId,
    wikiId,
    affectedWikiIds: affected,
    quarantinedWikiIds: quarantined,
    reconciledWikiIds: reconciled,
    quarantine: {
      restoreId: q.restoreId as RestoreId,
      snapshotId: q.snapshotId as SnapshotId,
      wikiId: q.wikiId,
      affectedWikiIds: qAffected,
      state: qState,
      durable: q.durable,
      persistedAt,
    },
    createdAt,
    ...(reconciledAt !== undefined ? { reconciledAt } : {}),
  });
}

export class RestoreOrchestrator {
  readonly backup: BackupRepositoryPort;
  readonly catalog: CatalogPort;
  readonly publication: PublicationPort;
  readonly identity: IdentityPort;
  readonly authz: AuthorizationGate;
  readonly barrier: RestoreQuarantineBarrier;
  readonly log: RedactedLogEmitter;
  readonly clock: Clock;
  readonly mapper: RestoreDirectiveMapper = new RestoreDirectiveMapper();

  constructor(
    backup: BackupRepositoryPort,
    catalog: CatalogPort,
    publication: PublicationPort,
    identity: IdentityPort,
    authz: AuthorizationGate,
    barrier: RestoreQuarantineBarrier,
    log: RedactedLogEmitter,
    clock: Clock = { now: () => new Date().toISOString() },
  ) {
    this.backup = backup;
    this.catalog = catalog;
    this.publication = publication;
    this.identity = identity;
    this.authz = authz;
    this.barrier = barrier;
    this.log = log;
    this.clock = clock;
  }

  async restoreStore(input: ComposeRestoreStoreInput): Promise<Outcome<RestoreOrchestrationResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'auth',
      'wikiId',
      'repositoryId',
      'restoreId',
      'snapshotId',
      'scope',
      'operatorSessionAuth',
      'keyAuthorities',
      'secondFactor',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const restoreId = requiredString(r, 'restoreId');
    if (!restoreId.ok) return restoreId;
    const snapshotId = requiredString(r, 'snapshotId');
    if (!snapshotId.ok) return snapshotId;
    const repositoryId = optionalString(r, 'repositoryId');
    if (!repositoryId.ok) return repositoryId;
    if (r.scope !== 'whole_store') {
      return refuse('validation_error', { field: 'scope' });
    }
    const operatorSession = validateSessionAuth(r.operatorSessionAuth);
    if (!operatorSession.ok) {
      return refuse('unauthenticated', { field: 'operatorSessionAuth' });
    }
    const validatedKeyAuthorities: ResolvedAuthority[] = [];
    if (Object.hasOwn(r, 'keyAuthorities') && r.keyAuthorities !== undefined) {
      if (!Array.isArray(r.keyAuthorities) || r.keyAuthorities.length === 0) {
        return refuse('validation_error', { field: 'keyAuthorities' });
      }
      for (const rawAuthority of r.keyAuthorities) {
        const checked = validateResolvedAuthorityShape(rawAuthority, {
          field: 'keyAuthorities',
          requireOwner: true,
        });
        if (!checked.ok) return checked;
        validatedKeyAuthorities.push(checked.value);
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
    if (validatedKeyAuthorities.length > 0) {
      const primaryAuthorities = validatedKeyAuthorities.filter((a) => a.wikiId === wikiId.value);
      if (primaryAuthorities.length === 0) {
        return refuse('validation_error', { field: 'keyAuthorities' });
      }
      for (const primary of primaryAuthorities) {
        if (
          primary.tenantId !== auth.value.authority.tenantId ||
          primary.encryptionLevel !== auth.value.authority.encryptionLevel
        ) {
          return refuse('validation_error', { field: 'keyAuthorities' });
        }
      }
    }
    if (deadlineExpired()) return refuse('upstream_unavailable');

    const verified = normalizePort<{
      manifest?: { affectedWikiIds?: unknown };
    }>(
      await this.backup.verifySnapshot(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
          snapshotId: snapshotId.value as SnapshotId,
          ...(repositoryId.value !== undefined ? { repositoryId: repositoryId.value as RepositoryId } : {}),
          ...(factor.value !== undefined ? { secondFactor: factor.value as never } : {}),
        }),
      ),
    );
    if (!verified.ok) return verified;
    if (deadlineExpired()) return refuse('upstream_unavailable');
    let affectedWikiIds: string[];
    const manifestAffected = isPlainObject(verified.value) &&
      isPlainObject(verified.value.manifest) &&
      verified.value.manifest.affectedWikiIds;
    if (manifestAffected === undefined) {
      affectedWikiIds = [wikiId.value];
    } else if (uniqueNonEmptyStringArray(manifestAffected)) {
      affectedWikiIds = [...manifestAffected];
    } else {
      return refuse('validation_error', { field: 'affectedWikiIds' });
    }
    for (const keyAuthority of validatedKeyAuthorities) {
      if (!affectedWikiIds.includes(keyAuthority.wikiId)) {
        return refuse('validation_error', { field: 'keyAuthorities' });
      }
    }
    if (deadlineExpired()) return refuse('upstream_unavailable');

    const authOutcome = normalizePort<RestoreAuthorization>(
      await this.identity.authorizeSystemRestore(
        withDeadlineSignal({
          ctx: ctx.value,
          sessionRef: operatorSession.value.sessionRef,
          restoreId: restoreId.value,
          affectedWikiIds: [...affectedWikiIds],
        }),
      ),
      { refusal: 'forbidden', subject: 'restore.authority' },
    );
    if (deadlineExpired()) return refuse('upstream_unavailable');
    if (!authOutcome.ok) {
      if (authOutcome.refusal === 'forbidden') {
        return { ok: false, refusal: 'forbidden', subject: 'restore.authority' };
      }
      if (authOutcome.refusal === 'validation_error') {
        return { ok: false, refusal: 'validation_error', field: authOutcome.field ?? 'affectedWikiIds' };
      }
      return authOutcome;
    }
    const validatedAuth = validateRestoreAuthorization(
      authOutcome.value,
      restoreId.value,
      affectedWikiIds,
      this.clock.now(),
    );
    if (!validatedAuth.ok) return validatedAuth;
    const restoreAuthorization = validatedAuth.value;

    if (deadlineExpired()) return refuse('upstream_unavailable');
    const gateOutcome = normalizePort<RestoreGateClosureDirective>(
      await this.publication.closePublicGatesForRestore(
        withDeadlineSignal({
          ctx: ctx.value,
          restoreAuthorization,
          restoreId: restoreId.value,
          affectedWikiIds: [...affectedWikiIds],
        }),
      ),
    );
    if (!gateOutcome.ok) {
      this.barrier.markBlocked(affectedWikiIds);
      const fallbackClosure: RestoreGateClosureDirective = {
        directiveId: `rg-refused-${restoreId.value}`,
        restoreId: restoreId.value,
        affectedWikiIds: [...affectedWikiIds],
        closedWikiIds: [],
        pendingWikiIds: [...affectedWikiIds],
        complete: false,
        persistedAt: this.clock.now(),
      };
      this.log.event({
        level: 'warn',
        event: 'restore.quarantine_pending',
        operation: 'composeRestoreStore',
        refusal: gateOutcome.refusal,
        subject: affectedWikiIds[0],
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { partial: true },
      });
      return ok({
        restoreAuthorization,
        gateClosure: fallbackClosure,
        quarantine: affectedWikiIds.map((wiki) => ({
          wikiId: wiki,
          state: 'refused',
          refusal: gateOutcome.refusal,
          publicExposureBlocked: true,
        })),
        complete: false,
        blockedWikiIds: this.barrier.blockedWikiIds(),
        ...(deadlineExpired() ? { timedOut: true, ambiguous: true } : {}),
      });
    }
    const timedOutAfterGate = deadlineExpired();
    const gateClosure = gateOutcome.value;
    if (!isPlainObject(gateClosure) || typeof gateClosure.complete !== 'boolean') {
      return refuse('internal_error');
    }
    if (!gateClosure.complete || timedOutAfterGate) {
      const closed = new Set<string>(
        Array.isArray(gateClosure.closedWikiIds)
          ? gateClosure.closedWikiIds.filter((w): w is string => typeof w === 'string')
          : [],
      );
      this.barrier.markBlocked(affectedWikiIds);
      const quarantine: QuarantineStepResult[] = affectedWikiIds.map((wiki) => ({
        wikiId: wiki,
        state: 'pending',
        refusal: timedOutAfterGate ? 'upstream_unavailable' : 'quarantined',
        publicExposureBlocked: true,
      }));
      this.log.event({
        level: 'warn',
        event: 'restore.quarantine_pending',
        operation: 'composeRestoreStore',
        refusal: timedOutAfterGate ? 'upstream_unavailable' : 'quarantined',
        subject: affectedWikiIds[0],
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { partial: true },
      });
      return ok({
        restoreAuthorization,
        gateClosure,
        quarantine,
        complete: false,
        blockedWikiIds: this.barrier.blockedWikiIds(),
        ...(timedOutAfterGate ? { timedOut: true, ambiguous: true } : {}),
      });
    }
    if (deadlineExpired()) {
      this.barrier.markBlocked(affectedWikiIds);
      this.log.event({
        level: 'warn',
        event: 'restore.quarantine_pending',
        operation: 'composeRestoreStore',
        refusal: 'upstream_unavailable',
        subject: affectedWikiIds[0],
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { partial: true },
      });
      return ok({
        restoreAuthorization,
        gateClosure,
        quarantine: affectedWikiIds.map((wiki) => ({
          wikiId: wiki,
          state: 'pending',
          refusal: 'upstream_unavailable',
          publicExposureBlocked: true,
        })),
        complete: false,
        blockedWikiIds: this.barrier.blockedWikiIds(),
        timedOut: true,
        ambiguous: true,
      });
    }

    const restoreOutcome = normalizePort<RestoreResult>(
      await this.backup.restoreStore(
        withDeadlineSignal({
          ctx: ctx.value,
          restoreId: restoreId.value as RestoreId,
          operatorSessionRef: operatorSession.value.sessionRef,
          authority: auth.value.authority,
          ...(validatedKeyAuthorities.length > 0
            ? { keyAuthorities: validatedKeyAuthorities }
            : {}),
          wikiId: wikiId.value,
          ...(repositoryId.value !== undefined ? { repositoryId: repositoryId.value as RepositoryId } : {}),
          snapshotId: snapshotId.value as SnapshotId,
          scope: 'whole_store',
          ...(factor.value !== undefined ? { secondFactor: factor.value as never } : {}),
        }),
      ),
    );
    if (!restoreOutcome.ok) {
      this.barrier.markBlocked(affectedWikiIds);
      this.log.event({
        level: 'warn',
        event: 'restore.quarantine_pending',
        operation: 'composeRestoreStore',
        refusal: restoreOutcome.refusal,
        subject: affectedWikiIds[0],
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { partial: true },
      });
      return ok({
        restoreAuthorization,
        gateClosure,
        quarantine: affectedWikiIds.map((wiki) => ({
          wikiId: wiki,
          state: 'refused',
          refusal: restoreOutcome.refusal,
          publicExposureBlocked: true,
        })),
        complete: false,
        blockedWikiIds: this.barrier.blockedWikiIds(),
      });
    }
    const restore = restoreOutcome.value;
    if (deadlineExpired()) {
      this.barrier.markBlocked(affectedWikiIds);
      this.log.event({
        level: 'warn',
        event: 'restore.quarantine_pending',
        operation: 'composeRestoreStore',
        refusal: 'upstream_unavailable',
        subject: affectedWikiIds[0],
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { partial: true },
      });
      return ok({
        restore,
        restoreAuthorization,
        gateClosure,
        quarantine: affectedWikiIds.map((wiki) => ({
          wikiId: wiki,
          state: 'pending',
          refusal: 'upstream_unavailable',
          publicExposureBlocked: true,
        })),
        complete: false,
        blockedWikiIds: this.barrier.blockedWikiIds(),
        timedOut: true,
        ambiguous: true,
      });
    }

    const mapped = this.mapper.mapToCatalog(
      (restore as unknown as { quarantine?: RestoreQuarantineDirective }).quarantine as RestoreQuarantineDirective,
      restore,
      restoreAuthorization,
    );
    if (!mapped.ok) {
      this.barrier.markBlocked(affectedWikiIds);
      return mapped;
    }
    const catalogDirective = mapped.value;

    if (deadlineExpired()) {
      this.barrier.markBlocked(affectedWikiIds);
      this.log.event({
        level: 'warn',
        event: 'restore.quarantine_pending',
        operation: 'composeRestoreStore',
        refusal: 'upstream_unavailable',
        subject: affectedWikiIds[0],
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { partial: true },
      });
      return ok({
        restore,
        restoreAuthorization,
        gateClosure,
        quarantine: affectedWikiIds.map((wiki) => ({
          wikiId: wiki,
          state: 'pending',
          refusal: 'upstream_unavailable',
          publicExposureBlocked: true,
        })),
        complete: false,
        blockedWikiIds: this.barrier.blockedWikiIds(),
        timedOut: true,
        ambiguous: true,
      });
    }
    const applyOutcome = normalizePort<readonly CatalogQuarantineState[]>(
      await this.catalog.applyRestoreQuarantineDirective(
        withDeadlineSignal({
          ctx: ctx.value,
          authorization: restoreAuthorization,
          directive: catalogDirective,
        }),
      ),
    );
    if (!applyOutcome.ok) {
      this.barrier.markBlocked(affectedWikiIds);
      this.log.event({
        level: 'warn',
        event: 'restore.quarantine_pending',
        operation: 'composeRestoreStore',
        refusal: applyOutcome.refusal,
        subject: affectedWikiIds[0],
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { partial: true },
      });
      return ok({
        restore,
        restoreAuthorization,
        gateClosure,
        quarantine: affectedWikiIds.map((wiki) => ({
          wikiId: wiki,
          state: 'refused',
          refusal: applyOutcome.refusal,
          publicExposureBlocked: true,
        })),
        complete: false,
        blockedWikiIds: this.barrier.blockedWikiIds(),
      });
    }
    if (deadlineExpired()) {
      this.barrier.markBlocked(affectedWikiIds);
      this.log.event({
        level: 'warn',
        event: 'restore.quarantine_pending',
        operation: 'composeRestoreStore',
        refusal: 'upstream_unavailable',
        subject: affectedWikiIds[0],
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { partial: true },
      });
      return ok({
        restore,
        restoreAuthorization,
        gateClosure,
        quarantine: affectedWikiIds.map((wiki) => ({
          wikiId: wiki,
          state: 'pending',
          refusal: 'upstream_unavailable',
          publicExposureBlocked: true,
        })),
        complete: false,
        blockedWikiIds: this.barrier.blockedWikiIds(),
        timedOut: true,
        ambiguous: true,
      });
    }
    const states = Array.isArray(applyOutcome.value) ? applyOutcome.value : [];
    let firstFailedRefusal: ServiceRefusalName | undefined;
    const quarantine: QuarantineStepResult[] = [];
    for (const wiki of affectedWikiIds) {
      const state = states.find((s) => isPlainObject(s) && s.wikiId === wiki);
      if (state && state.state === 'quarantined') {
        this.barrier.release(wiki);
        quarantine.push({ wikiId: wiki, state: 'quarantined', publicExposureBlocked: false });
      } else {
        this.barrier.markBlocked([wiki]);
        const refusal: ServiceRefusalName = 'quarantined';
        if (firstFailedRefusal === undefined) firstFailedRefusal = refusal;
        quarantine.push({ wikiId: wiki, state: 'pending', refusal, publicExposureBlocked: true });
      }
    }
    const complete = quarantine.every((q) => q.state === 'quarantined') && gateClosure.complete === true;
    if (!complete) {
      const failed = quarantine.find((q) => q.state !== 'quarantined');
      this.log.event({
        level: 'warn',
        event: 'restore.quarantine_pending',
        operation: 'composeRestoreStore',
        refusal: firstFailedRefusal ?? 'quarantined',
        subject: failed?.wikiId ?? affectedWikiIds[0],
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { partial: true },
      });
    }
    return ok({
      restore,
      restoreAuthorization,
      gateClosure,
      quarantine,
      complete,
      blockedWikiIds: this.barrier.blockedWikiIds(),
    });
  }

  async getRestoreStatus(input: ComposeGetRestoreStatusInput): Promise<Outcome<RestoreStatusView>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'restoreId']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const restoreId = requiredString(r, 'restoreId');
    if (!restoreId.ok) return restoreId;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    const statusOutcome = normalizePort<RestoreStatus>(
      await this.backup.getRestoreStatus({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        restoreId: restoreId.value as RestoreId,
      }),
    );
    if (!statusOutcome.ok) return statusOutcome;
    return toExternalRestoreStatus(statusOutcome.value);
  }

  async reconcileRestore(input: ComposeReconcileRestoreInput): Promise<Outcome<ReconciliationOrchestrationResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'restoreId']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const restoreId = requiredString(r, 'restoreId');
    if (!restoreId.ok) return restoreId;
    const ownerRead = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.manage_acl',
      ownerRequired: true,
      ownerOnlyRead: true,
    });
    if (!ownerRead.ok) return ownerRead;
    const writeAuth = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.write',
    });
    if (!writeAuth.ok) return writeAuth;
    if (deadlineExpired()) return refuse('upstream_unavailable');
    const accountId = auth.value.principal.accountId;
    const acl = normalizePort<import('../../identity-tenancy/ports/identity-port.ts').AclLookup>(
      await this.identity.getAclRow(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
          accountId,
        }),
      ),
    );
    if (!acl.ok) return acl;
    if (!isPlainObject(acl.value) || acl.value.row === null || acl.value.row === undefined) {
      return refuse('wiki_not_found', { subject: 'acl' });
    }
    const ids = { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId };
    const base: ReconciliationOrchestrationResult = {
      restoreId: restoreId.value as RestoreId,
      wikiId: wikiId.value,
      state: 'partial',
      backupState: 'pending',
      catalogQuarantine: 'quarantined',
      publicGate: 'closed',
    };
    const backupStatus = normalizePort<import('../ports/composition-operations.ts').RestoreStatus>(
      await this.backup.getRestoreStatus({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        restoreId: restoreId.value as RestoreId,
      }),
    );
    if (!backupStatus.ok) return backupStatus;
    let backupState: 'reconciled' | 'pending' = 'pending';
    const status = backupStatus.value;
    const alreadyReconciled =
      Array.isArray(status?.reconciledWikiIds) &&
      status.reconciledWikiIds.includes(wikiId.value) &&
      !(Array.isArray(status?.quarantinedWikiIds) && status.quarantinedWikiIds.includes(wikiId.value));
    if (alreadyReconciled) {
      backupState = 'reconciled';
    } else {
      if (deadlineExpired()) {
        return ok({ ...base, lastRefusal: 'upstream_unavailable', timedOut: true, ambiguous: true });
      }
      const backupRec = normalizePort(
        await this.backup.reconcileRestore(
          withDeadlineSignal({
            ctx: ctx.value,
            authority: auth.value.authority,
            wikiId: wikiId.value,
            restoreId: restoreId.value as RestoreId,
          }),
        ),
      );
      if (deadlineExpired()) {
        this.log.event({
          level: 'warn',
          event: 'reconcile.partial',
          operation: 'composeReconcileRestore',
          refusal: 'upstream_unavailable',
          subject: wikiId.value,
          ids,
          detail: { partial: true },
        });
        return ok({ ...base, lastRefusal: 'upstream_unavailable', timedOut: true, ambiguous: true });
      }
      if (!backupRec.ok) {
        this.log.event({
          level: 'warn',
          event: 'reconcile.partial',
          operation: 'composeReconcileRestore',
          refusal: backupRec.refusal,
          subject: wikiId.value,
          ids,
          detail: { partial: true },
        });
        return ok({ ...base, lastRefusal: backupRec.refusal });
      }
      backupState = 'reconciled';
    }
    const catalogState = normalizePort<import('../ports/composition-operations.ts').CatalogStateView>(
      await this.catalog.getCatalogState({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
      }),
    );
    if (!catalogState.ok) {
      this.log.event({
        level: 'warn',
        event: 'reconcile.partial',
        operation: 'composeReconcileRestore',
        refusal: catalogState.refusal,
        subject: wikiId.value,
        ids,
        detail: { partial: true },
      });
      return ok({ ...base, backupState, lastRefusal: catalogState.refusal });
    }
    let catalogQuarantine: 'released' | 'quarantined' = 'quarantined';
    const quarantineState = isPlainObject(catalogState.value) && isPlainObject(catalogState.value.quarantine)
      ? catalogState.value.quarantine.state
      : undefined;
    if (quarantineState === 'active') {
      catalogQuarantine = 'released';
    } else {
      if (deadlineExpired()) {
        return ok({ ...base, backupState, lastRefusal: 'upstream_unavailable', timedOut: true, ambiguous: true });
      }
      const catalogRec = normalizePort<CatalogQuarantineState>(
        await this.catalog.reconcileWikiQuarantine(
          withDeadlineSignal({
            ctx: ctx.value,
            authority: auth.value.authority,
            wikiId: wikiId.value,
          }),
        ),
      );
      if (deadlineExpired()) {
        this.log.event({
          level: 'warn',
          event: 'reconcile.partial',
          operation: 'composeReconcileRestore',
          refusal: 'upstream_unavailable',
          subject: wikiId.value,
          ids,
          detail: { partial: true },
        });
        return ok({ ...base, backupState, lastRefusal: 'upstream_unavailable', timedOut: true, ambiguous: true });
      }
      if (!catalogRec.ok) {
        this.log.event({
          level: 'warn',
          event: 'reconcile.partial',
          operation: 'composeReconcileRestore',
          refusal: catalogRec.refusal,
          subject: wikiId.value,
          ids,
          detail: { partial: true },
        });
        return ok({ ...base, backupState, lastRefusal: catalogRec.refusal });
      }
      if (isPlainObject(catalogRec.value) && catalogRec.value.state === 'active') {
        catalogQuarantine = 'released';
      } else {
        this.log.event({
          level: 'warn',
          event: 'reconcile.partial',
          operation: 'composeReconcileRestore',
          refusal: 'quarantined',
          subject: wikiId.value,
          ids,
          detail: { partial: true },
        });
        return ok({ ...base, backupState, lastRefusal: 'quarantined' });
      }
    }
    if (deadlineExpired()) {
      return ok({ ...base, backupState, catalogQuarantine, lastRefusal: 'upstream_unavailable', timedOut: true, ambiguous: true });
    }
    const release = normalizePort<import('../ports/composition-operations.ts').ReleaseRestorePublicGateResult>(
      await this.publication.releaseRestorePublicGate(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          restoreId: restoreId.value,
          wikiId: wikiId.value,
        }),
      ),
    );
    if (deadlineExpired()) {
      this.log.event({
        level: 'warn',
        event: 'reconcile.partial',
        operation: 'composeReconcileRestore',
        refusal: 'upstream_unavailable',
        subject: wikiId.value,
        ids,
        detail: { partial: true },
      });
      return ok({ ...base, backupState, catalogQuarantine, lastRefusal: 'upstream_unavailable', timedOut: true, ambiguous: true });
    }
    if (!release.ok) {
      this.log.event({
        level: 'warn',
        event: 'reconcile.partial',
        operation: 'composeReconcileRestore',
        refusal: release.refusal,
        subject: wikiId.value,
        ids,
        detail: { partial: true },
      });
      return ok({ ...base, backupState, catalogQuarantine, lastRefusal: release.refusal });
    }
    if (
      !isPlainObject(release.value) ||
      release.value.released !== true ||
      release.value.closureState !== 'open'
    ) {
      this.log.event({
        level: 'warn',
        event: 'reconcile.partial',
        operation: 'composeReconcileRestore',
        refusal: 'quarantined',
        subject: wikiId.value,
        ids,
        detail: { partial: true },
      });
      return ok({ ...base, backupState, catalogQuarantine, lastRefusal: 'quarantined' });
    }
    this.barrier.release(wikiId.value);
    return ok({
      restoreId: restoreId.value as RestoreId,
      wikiId: wikiId.value,
      state: 'reconciled',
      backupState: 'reconciled',
      catalogQuarantine: 'released',
      publicGate: 'released',
    });
  }

  async quarantineWiki(input: ComposeQuarantineWikiInput): Promise<Outcome<CatalogQuarantineState>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'restoreRef']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.write',
    });
    if (!authz.ok) return authz;
    const restoreRef = requiredString(r, 'restoreRef');
    if (!restoreRef.ok) return restoreRef;
    if (
      Buffer.byteLength(restoreRef.value, 'utf8') > 256 ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:@-]*$/.test(restoreRef.value) ||
      /[\\/]|\.\.|\0|\r|\n/.test(restoreRef.value)
    ) {
      return refuse('validation_error', { field: 'restoreRef' });
    }
    const failQuarantine = <T = never>(): Outcome<T> => {
      this.barrier.markBlocked([wikiId.value]);
      return refuse<T>('validation_error', { field: 'restore.quarantine' });
    };
    const statusOutcome = normalizePort<RestoreStatus>(
      await this.backup.getRestoreStatus(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
          restoreId: restoreRef.value as RestoreId,
        }),
      ),
    );
    if (!statusOutcome.ok) {
      this.barrier.markBlocked([wikiId.value]);
      return statusOutcome;
    }
    const statusRaw = statusOutcome.value as unknown as Record<string, unknown>;
    if (!isPlainObject(statusRaw)) return failQuarantine();
    const statusQuarantine = statusRaw.quarantine;
    if (
      statusRaw.restoreId !== restoreRef.value ||
      statusRaw.wikiId !== wikiId.value ||
      !uniqueNonEmptyStringArray(statusRaw.affectedWikiIds) ||
      !(statusRaw.affectedWikiIds as string[]).includes(wikiId.value) ||
      !isPlainObject(statusQuarantine)
    ) {
      return failQuarantine();
    }
    const statusAffected = statusRaw.affectedWikiIds as string[];
    const rawAuthorization = statusRaw.restoreAuthorization;
    if (!isPlainObject(rawAuthorization)) return failQuarantine();
    const validatedAuthorization = validateRestoreAuthorization(
      rawAuthorization,
      restoreRef.value,
      statusAffected,
      this.clock.now(),
    );
    if (!validatedAuthorization.ok) {
      this.barrier.markBlocked([wikiId.value]);
      if (validatedAuthorization.refusal === 'forbidden') {
        return refuse('forbidden', { subject: 'restore.authority' });
      }
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    const restoreAuthorization = validatedAuthorization.value;

    const rawResult = statusRaw.restoreResult;
    if (!isPlainObject(rawResult)) return failQuarantine();
    const rr = rawResult as Record<string, unknown>;
    const rq = statusQuarantine as Record<string, unknown>;
    if (
      rr.restoreId !== statusRaw.restoreId ||
      rr.wikiId !== statusRaw.wikiId ||
      rr.snapshotId !== statusRaw.snapshotId ||
      rr.snapshotId !== rq.snapshotId ||
      rr.repositoryId !== rq.repositoryId ||
      !uniqueNonEmptyStringArray(rr.affectedWikiIds) ||
      !sameStringSet(rr.affectedWikiIds as string[], statusAffected) ||
      rr.scope !== 'whole_store' ||
      rr.state !== 'quarantined' ||
      !isPlainObject(rr.quarantine) ||
      (rr.quarantine as Record<string, unknown>).restoreId !== rq.restoreId ||
      (rr.quarantine as Record<string, unknown>).repositoryId !== rq.repositoryId ||
      (rr.quarantine as Record<string, unknown>).snapshotId !== rq.snapshotId ||
      (rr.quarantine as Record<string, unknown>).wikiId !== rq.wikiId ||
      (rr.quarantine as Record<string, unknown>).state !== rq.state ||
      (rr.quarantine as Record<string, unknown>).durable !== rq.durable ||
      (rr.quarantine as Record<string, unknown>).persistedAt !== rq.persistedAt ||
      !uniqueNonEmptyStringArray((rr.quarantine as Record<string, unknown>).affectedWikiIds) ||
      !sameStringSet(
        (rr.quarantine as Record<string, unknown>).affectedWikiIds as string[],
        rq.affectedWikiIds as string[],
      ) ||
      !isPlainObject(rr.provenance) ||
      typeof (rr.provenance as Record<string, unknown>).watermark !== 'string' ||
      ((rr.provenance as Record<string, unknown>).watermark as string).length === 0 ||
      !validateIsoDateString(rr.restoredAt)
    ) {
      return failQuarantine();
    }
    const restoreResult = rawResult as unknown as RestoreResult;
    const mapped = this.mapper.mapToCatalog(
      statusQuarantine as unknown as RestoreQuarantineDirective,
      restoreResult,
      restoreAuthorization,
    );
    if (!mapped.ok) {
      this.barrier.markBlocked([wikiId.value]);
      if (mapped.refusal === 'forbidden') {
        return refuse('forbidden', { subject: 'restore.authority' });
      }
      return refuse('validation_error', { field: 'restore.quarantine' });
    }
    if (deadlineExpired()) {
      this.barrier.markBlocked([wikiId.value]);
      return refuse('upstream_unavailable');
    }
    const applyOutcome = normalizePort<readonly CatalogQuarantineState[]>(
      await this.catalog.applyRestoreQuarantineDirective(
        withDeadlineSignal({
          ctx: ctx.value,
          authorization: restoreAuthorization,
          directive: mapped.value,
        }),
      ),
    );
    if (!applyOutcome.ok) {
      this.barrier.markBlocked([wikiId.value]);
      return applyOutcome;
    }
    const states = Array.isArray(applyOutcome.value) ? applyOutcome.value : [];
    const state = states.find((s) => isPlainObject(s) && s.wikiId === wikiId.value);
    if (state && state.state === 'quarantined') {
      this.barrier.release(wikiId.value);
      return ok(state);
    }
    this.barrier.markBlocked([wikiId.value]);
    return state ? ok(state) : refuse('validation_error', { field: 'restore.quarantine' });
  }
}

export type { ExternalOperationContext };
