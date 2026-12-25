import { isPlainObject } from '../../shared/validation.ts';
import { derivePublicationDeletionGate } from '../../publication/ports/publication-port.ts';
import type { PublicationPort } from '../../publication/ports/publication-port.ts';
import type {
  DeletionSweepStatus,
  TenantDeletionCoordination,
} from '../ports/composition-operations.ts';
import type { InterlinkPort, InterlinkCursor, RevalidateReferencesResult } from '../../interlink/ports/interlink-port.ts';
import type { DeploymentLicenceSurface, ValidatedDeploymentProfile } from '../../deployment-licence/interface.ts';
import type {
  ComposeCoordinateTenantDeletionInput,
  ComposeFinalizeWikiDeletionInput,
  ComposeGetDeletionSweepStatusInput,
  ComposeRecordTombstonePropagationInput,
  ComposeRequestDeletionInput,
  ComposeRunDeletionSweepInput,
  DeletionOrchestrationResult,
} from '../ports/composition-operations.ts';
import type { Outcome } from '../ports/service-surface-port.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import {
  authorizeBoundWiki,
  checkAllowedKeys,
  enrichRefusal,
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
  validatePageLimit,
  validateValidatedProfileShape,
} from './shared.ts';
import { deadlineExpired, withDeadlineSignal } from './deadline.ts';
import { isServiceRefusalName } from '../errors/refusal-mapping.ts';

export class DeletionSweepOrchestrator {
  readonly publication: PublicationPort;
  readonly interlink: InterlinkPort;
  readonly deployment: DeploymentLicenceSurface;
  readonly authz: AuthorizationGate;
  readonly log: RedactedLogEmitter;
  readonly limits: LimitsAdapter;

  constructor(
    publication: PublicationPort,
    interlink: InterlinkPort,
    deployment: DeploymentLicenceSurface,
    authz: AuthorizationGate,
    log: RedactedLogEmitter,
    limits: LimitsAdapter = new LimitsAdapter(),
  ) {
    this.publication = publication;
    this.interlink = interlink;
    this.deployment = deployment;
    this.authz = authz;
    this.log = log;
    this.limits = limits;
  }

  async #cleanup(
    operation: 'composeRequestDeletion' | 'composeRunDeletionSweep',
    ctx: { requestId: string; correlationId: string; surface: 'http' | 'mcp' },
    authority: import('../ports/composition-operations.ts').ResolvedAuthority,
    wikiId: string,
    limit: number,
    cursor: InterlinkCursor | undefined,
  ): Promise<{
    cleanup?: RevalidateReferencesResult;
    nextCursor?: InterlinkCursor;
    refusal?: import('../ports/service-surface-port.ts').ServiceRefusalName;
  }> {
    const outcome = normalizeCursorOutcome<RevalidateReferencesResult>(
      await this.interlink.revalidateReferences({
        ctx,
        authority,
        wikiId,
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
      }),
    );
    if (!outcome.ok) {
      this.log.event({
        level: 'warn',
        event: 'interlink.cleanup_pending',
        operation,
        refusal: outcome.refusal,
        subject: wikiId,
        ids: { requestId: ctx.requestId, correlationId: ctx.correlationId },
        detail: { step: 'interlink_cleanup' },
      });
      return { refusal: outcome.refusal };
    }
    const result = outcome.value;
    const nextCursor =
      isPlainObject(result) && typeof result.nextCursor === 'string' && result.nextCursor.length > 0
        ? result.nextCursor
        : undefined;
    return {
      cleanup: result,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  async requestDeletion(input: ComposeRequestDeletionInput): Promise<Outcome<DeletionOrchestrationResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'interlinkLimit']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const interlinkLimit = validatePageLimit(this.limits, r.interlinkLimit);
    if (!interlinkLimit.ok) return interlinkLimit;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.delete',
    });
    if (!authz.ok) return authz;
    const status = normalizePort<DeletionSweepStatus>(
      await this.publication.requestWikiDeletion(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
        }),
      ),
    );
    if (!status.ok) return status;
    if (deadlineExpired()) {
      this.log.event({
        level: 'warn',
        event: 'interlink.cleanup_pending',
        operation: 'composeRequestDeletion',
        refusal: 'upstream_unavailable',
        subject: wikiId.value,
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { step: 'interlink_cleanup' },
      });
      return ok({ sweep: status.value, timedOut: true, ambiguous: true });
    }
    const cleanup = await this.#cleanup(
      'composeRequestDeletion',
      ctx.value,
      auth.value.authority,
      wikiId.value,
      resolvedPageLimit(this.limits, interlinkLimit.value),
      undefined,
    );
    return ok({
      sweep: status.value,
      ...(cleanup.cleanup !== undefined ? { interlinkCleanup: cleanup.cleanup } : {}),
      ...(cleanup.nextCursor !== undefined ? { interlinkNextCursor: cleanup.nextCursor } : {}),
      ...(cleanup.refusal !== undefined ? { interlinkRefusal: cleanup.refusal } : {}),
    });
  }

  async runSweep(input: ComposeRunDeletionSweepInput): Promise<Outcome<DeletionOrchestrationResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'interlinkCursor', 'interlinkLimit']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const cursor = optionalString(r, 'interlinkCursor');
    if (!cursor.ok) return cursor;
    const interlinkLimit = validatePageLimit(this.limits, r.interlinkLimit);
    if (!interlinkLimit.ok) return interlinkLimit;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.delete',
    });
    if (!authz.ok) return authz;
    const status = normalizePort<DeletionSweepStatus>(
      await this.publication.runDeletionSweep(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
        }),
      ),
    );
    if (!status.ok) return status;
    if (deadlineExpired()) {
      return ok({ sweep: status.value, timedOut: true, ambiguous: true });
    }
    if (isPlainObject(status.value) && Array.isArray(status.value.steps)) {
      for (const step of status.value.steps) {
        if (
          isPlainObject(step) &&
          step.status === 'failed'
        ) {
          const refusal = isServiceRefusalName(step.lastRefusal)
            ? step.lastRefusal
            : 'internal_error';
          try {
            this.log.event({
              level: 'warn',
              event: 'sweep.step_failed',
              operation: 'composeRunDeletionSweep',
              refusal: refusal as never,
              subject: typeof step.step === 'string' ? step.step : 'step',
              ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
              detail: { step: typeof step.step === 'string' ? step.step : 'step' },
            });
          } catch {
            // never throw from logging
          }
        }
      }
    }
    const cleanup = await this.#cleanup(
      'composeRunDeletionSweep',
      ctx.value,
      auth.value.authority,
      wikiId.value,
      resolvedPageLimit(this.limits, interlinkLimit.value),
      cursor.value as InterlinkCursor | undefined,
    );
    return ok({
      sweep: status.value,
      ...(cleanup.cleanup !== undefined ? { interlinkCleanup: cleanup.cleanup } : {}),
      ...(cleanup.nextCursor !== undefined ? { interlinkNextCursor: cleanup.nextCursor } : {}),
      ...(cleanup.refusal !== undefined ? { interlinkRefusal: cleanup.refusal } : {}),
    });
  }

  async finalize(input: ComposeFinalizeWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId']);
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
      action: 'wiki.delete',
    });
    if (!authz.ok) return authz;
    const outcome = normalizePort<DeletionSweepStatus>(
      await this.publication.finalizeWikiDeletion({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
      }),
    );
    if (outcome.ok) return outcome;
    if (
      outcome.refusal === 'forbidden' &&
      outcome.subject === undefined &&
      outcome.field === undefined
    ) {
      return enrichRefusal(outcome, { refusal: 'forbidden', subject: 'deletion.retention_window' });
    }
    return outcome;
  }

  async recordTombstonePropagation(
    input: ComposeRecordTombstonePropagationInput,
  ): Promise<Outcome<DeletionSweepStatus>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'propagation', 'auditRef']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    if (r.propagation !== 'propagated' && r.propagation !== 'recorded_lazy') {
      return refuse('validation_error', { field: 'propagation' });
    }
    const auditRef = optionalString(r, 'auditRef');
    if (!auditRef.ok) return auditRef;
    if (r.propagation === 'recorded_lazy') {
      if (typeof auditRef.value !== 'string' || /[\\/]|\.\./.test(auditRef.value)) {
        return refuse('validation_error', { field: 'auditRef' });
      }
    } else if (auditRef.value !== undefined) {
      return refuse('validation_error', { field: 'auditRef' });
    }
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.delete',
    });
    if (!authz.ok) return authz;
    return normalizePort<DeletionSweepStatus>(
      await this.publication.recordTombstonePropagation({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        propagation: r.propagation,
        ...(auditRef.value !== undefined ? { auditRef: auditRef.value } : {}),
      }),
    );
  }

  async getStatus(input: ComposeGetDeletionSweepStatusInput): Promise<Outcome<DeletionSweepStatus>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId']);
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
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    return normalizePort<DeletionSweepStatus>(
      await this.publication.getDeletionSweepStatus({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
      }),
    );
  }

  async coordinateTenantDeletion(
    input: ComposeCoordinateTenantDeletionInput,
  ): Promise<Outcome<import('../ports/composition-operations.ts').TenantDeletionCoordinationResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'profile', 'wikiId']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const profileCheck = validateValidatedProfileShape(r.profile);
    if (!profileCheck.ok) return profileCheck;
    const profile = profileCheck.value;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.delete',
      ownerRequired: true,
    });
    if (!authz.ok) return authz;
    if (deadlineExpired()) return refuse('upstream_unavailable');
    const status = normalizePort<DeletionSweepStatus>(
      await this.publication.requestWikiDeletion(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          wikiId: wikiId.value,
        }),
      ),
    );
    if (!status.ok) return status;
    const gate = derivePublicationDeletionGate(status.value);
    if (deadlineExpired()) {
      this.log.event({
        level: 'warn',
        event: 'tenant_deletion.partial',
        operation: 'composeCoordinateTenantDeletion',
        refusal: 'upstream_unavailable',
        subject: wikiId.value,
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { partial: true },
      });
      return ok({
        state: 'partial',
        sweep: status.value,
        deletionGate: gate,
        complete: false,
        lastRefusal: 'upstream_unavailable',
        timedOut: true,
        ambiguous: true,
      });
    }
    const tenantId =
      isPlainObject(status.value) && typeof status.value.tenantId === 'string' && status.value.tenantId.length > 0
        ? status.value.tenantId
        : auth.value.authority.tenantId;
    const coordination = normalizePort<import('../ports/composition-operations.ts').TenantDeletionCoordination>(
      await this.deployment.coordinateTenantDeletionRequest(
        withDeadlineSignal({
          ctx: ctx.value,
          authority: auth.value.authority,
          profile,
          tenantId,
          deletionGate: gate,
        }),
      ),
    );
    if (!coordination.ok) {
      this.log.event({
        level: 'warn',
        event: 'tenant_deletion.partial',
        operation: 'composeCoordinateTenantDeletion',
        refusal: coordination.refusal,
        subject: wikiId.value,
        ids: { requestId: ctx.value.requestId, correlationId: ctx.value.correlationId },
        detail: { partial: true },
      });
      return ok({
        state: 'partial',
        sweep: status.value,
        deletionGate: gate,
        complete: false,
        lastRefusal: coordination.refusal,
      });
    }
    const coordinationValue = coordination.value;
    let tenant = coordinationValue.tenant;
    if (isPlainObject(tenant)) {
      const copy: Record<string, unknown> = { ...(tenant as unknown as Record<string, unknown>) };
      delete copy.databaseId;
      tenant = copy as unknown as import('../ports/composition-operations.ts').TenantRecord;
    }
    const timedOut = deadlineExpired();
    return ok({
      tenant,
      posture: coordinationValue.posture,
      state: timedOut ? 'partial' : 'coordinated',
      sweep: status.value,
      deletionGate: gate,
      complete: !timedOut,
      ...(timedOut ? { lastRefusal: 'upstream_unavailable', timedOut: true, ambiguous: true } : {}),
    });
  }
}
