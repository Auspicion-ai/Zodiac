import { isPlainObject } from '../../shared/validation.ts';
import type {
  CatalogPort,
  CatalogCursor,
  CatalogQueryResult,
  CatalogQuerySpec,
} from '../../catalog/ports/catalog-port.ts';
import type {
  PublicationPort,
  PublicationGateDecision,
  PublicAvailabilityDecision,
} from '../../publication/ports/publication-port.ts';
import type {
  ComposeQueryPrivateInput,
  ComposeQueryPublicInput,
} from '../ports/composition-operations.ts';
import type { Outcome } from '../ports/service-surface-port.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import type { RestoreQuarantineBarrier } from './restore-orchestrator.ts';
import { validateCatalogQuerySpec } from './catalog-orchestrator.ts';
import {
  authorizeBoundWiki,
  checkAllowedKeys,
  enrichPublicOutcome,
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
} from './shared.ts';
import { deadlineExpired, withDeadlineSignal } from './deadline.ts';

function stripEmbeddings(result: CatalogQueryResult): CatalogQueryResult {
  if (!isPlainObject(result) || !Array.isArray(result.items)) return result;
  const items = result.items.map((item) => {
    if (!isPlainObject(item) || !Object.hasOwn(item, 'embedding')) return item;
    const copy: Record<string, unknown> = { ...(item as unknown as Record<string, unknown>) };
    delete copy.embedding;
    return copy as unknown as CatalogQueryResult['items'][number];
  });
  return { ...result, items };
}

export class SearchOrchestrator {
  readonly publication: PublicationPort;
  readonly catalog: CatalogPort;
  readonly authz: AuthorizationGate;
  readonly barrier: RestoreQuarantineBarrier;
  readonly log: RedactedLogEmitter;
  readonly limits: LimitsAdapter;

  constructor(
    publication: PublicationPort,
    catalog: CatalogPort,
    authz: AuthorizationGate,
    barrier: RestoreQuarantineBarrier,
    log: RedactedLogEmitter,
    limits: LimitsAdapter = new LimitsAdapter(),
  ) {
    this.publication = publication;
    this.catalog = catalog;
    this.authz = authz;
    this.barrier = barrier;
    this.log = log;
    this.limits = limits;
  }

  async queryPrivate(input: ComposeQueryPrivateInput): Promise<Outcome<CatalogQueryResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'query', 'limit', 'cursor']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const query = validateCatalogQuerySpec(r.query);
    if (!query.ok) return query;
    const limit = validatePageLimit(this.limits, r.limit);
    if (!limit.ok) return limit;
    const cursor = optionalString(r, 'cursor');
    if (!cursor.ok) return cursor;
    if (this.barrier.isBlocked(wikiId.value)) {
      return refuse('quarantined', { subject: 'wikiId' });
    }
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    const outcome = normalizeCursorOutcome<CatalogQueryResult>(
      await this.catalog.queryCatalogPrivate({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        query: query.value,
        limit: resolvedPageLimit(this.limits, limit.value),
        ...(cursor.value !== undefined ? { cursor: cursor.value as CatalogCursor } : {}),
      }),
    );
    if (!outcome.ok) return outcome;
    return ok(stripEmbeddings(outcome.value));
  }

  async queryPublic(input: ComposeQueryPublicInput): Promise<Outcome<CatalogQueryResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, [
      'ctx',
      'auth',
      'wikiId',
      'query',
      'limit',
      'cursor',
      'includeVectors',
    ]);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const query = validateCatalogQuerySpec(r.query);
    if (!query.ok) return query;
    const limit = validatePageLimit(this.limits, r.limit);
    if (!limit.ok) return limit;
    const cursor = optionalString(r, 'cursor');
    if (!cursor.ok) return cursor;
    if (Object.hasOwn(r, 'includeVectors') && r.includeVectors !== undefined) {
      if (typeof r.includeVectors !== 'boolean') {
        return refuse('validation_error', { field: 'includeVectors' });
      }
    }
    const includeVectors = r.includeVectors === true;
    if (this.barrier.isBlocked(wikiId.value)) {
      return refuse('quarantined', { subject: 'wikiId' });
    }
    if (deadlineExpired()) return refuse('upstream_unavailable');
    const preOutcome = normalizePort<PublicAvailabilityDecision>(
      await this.publication.checkPublicAvailability(
        withDeadlineSignal({ ctx: ctx.value, wikiId: wikiId.value }),
      ),
    );
    if (!preOutcome.ok) return enrichPublicOutcome(preOutcome);
    if (deadlineExpired()) return refuse('upstream_unavailable');
    const pre = preOutcome.value;
    if (!isPlainObject(pre) || typeof pre.publicationRevision !== 'number') {
      return refuse('internal_error');
    }
    const preRevision = pre.publicationRevision;
    if (includeVectors) {
      const gateOutcome = normalizePort<PublicationGateDecision>(
        await this.publication.checkPublicPublicationGate(
          withDeadlineSignal({
            ctx: ctx.value,
            wikiId: wikiId.value,
            path: 'vector_egress',
          }),
        ),
      );
      if (!gateOutcome.ok) return enrichPublicOutcome(gateOutcome);
      if (deadlineExpired()) return refuse('upstream_unavailable');
      const gate = gateOutcome.value;
      if (
        !isPlainObject(gate) ||
        gate.allowed !== true ||
        gate.path !== 'vector_egress' ||
        gate.wikiId !== wikiId.value
      ) {
        return refuse('internal_error');
      }
      if (typeof gate.publicationRevision !== 'number') {
        return refuse('internal_error');
      }
    }
    if (deadlineExpired()) return refuse('upstream_unavailable');
    const catalogOutcome = normalizeCursorOutcome<CatalogQueryResult>(
      await this.catalog.queryCatalogPublic(
        withDeadlineSignal({
          ctx: ctx.value,
          wikiId: wikiId.value,
          query: query.value,
          limit: resolvedPageLimit(this.limits, limit.value),
          ...(cursor.value !== undefined ? { cursor: cursor.value as CatalogCursor } : {}),
          includeVectors,
        }),
      ),
    );
    if (!catalogOutcome.ok) return catalogOutcome;
    if (deadlineExpired()) return refuse('upstream_unavailable');
    const postOutcome = normalizePort<PublicAvailabilityDecision>(
      await this.publication.checkPublicAvailability(
        withDeadlineSignal({ ctx: ctx.value, wikiId: wikiId.value }),
      ),
    );
    if (!postOutcome.ok) {
      return refuse('not_published', { subject: 'wikiId' });
    }
    const post = postOutcome.value;
    if (
      !isPlainObject(post) ||
      typeof post.publicationRevision !== 'number' ||
      post.publicationRevision !== preRevision
    ) {
      return refuse('not_published', { subject: 'wikiId' });
    }
    if (!includeVectors) {
      return ok(stripEmbeddings(catalogOutcome.value));
    }
    return catalogOutcome;
  }
}
