import { isPlainObject } from '../../shared/validation.ts';
import type { CatalogPort } from '../../catalog/ports/catalog-port.ts';
import type {
  CatalogCursor,
  CatalogIndexState,
  CatalogChangeSyncResult,
  CatalogStateView,
  CatalogQueryResult,
  CatalogQuerySpec,
} from '../../catalog/ports/catalog-port.ts';
import type { GnosisExportPort, FeedCursor, ExportPullResult } from '../../gnosis-sync/ports/gnosis-export-port.ts';
import type {
  ComposeExportSnapshotInput,
  ComposeGetCatalogStateInput,
  ComposeQueryPrivateInput,
  ComposeRebuildCatalogInput,
  ComposeSyncCatalogInput,
} from '../ports/composition-operations.ts';
import type { Outcome } from '../ports/service-surface-port.ts';
import type { AuthorizationGate } from '../auth/authorization-gate.ts';
import { LimitsAdapter } from '../bounds/limits-adapter.ts';
import type { RestoreQuarantineBarrier } from './restore-orchestrator.ts';
import {
  authorizeBoundWiki,
  checkAllowedKeys,
  normalizeCursorOutcome,
  normalizePort,
  ok,
  optionalString,
  refuse,
  requiredString,
  safeRecord,
  validateAuthContext,
  validateContext,
  validatePageLimit,
} from './shared.ts';

export function validateCatalogQuerySpec(value: unknown): Outcome<CatalogQuerySpec> {
  if (!isPlainObject(value)) return refuse('validation_error', { field: 'query' });
  const q = value as Record<string, unknown>;
  for (const key of Object.keys(q)) {
    if (!['text', 'embedding', 'kinds', 'itemId'].includes(key)) {
      return refuse('validation_error', { field: 'query' });
    }
  }
  if (Object.hasOwn(q, 'text') && q.text !== undefined && typeof q.text !== 'string') {
    return refuse('validation_error', { field: 'query' });
  }
  if (Object.hasOwn(q, 'itemId') && q.itemId !== undefined && typeof q.itemId !== 'string') {
    return refuse('validation_error', { field: 'query' });
  }
  if (Object.hasOwn(q, 'kinds') && q.kinds !== undefined) {
    if (
      !Array.isArray(q.kinds) ||
      !q.kinds.every((k) => k === 'document' || k === 'fact')
    ) {
      return refuse('validation_error', { field: 'query' });
    }
  }
  if (Object.hasOwn(q, 'embedding') && q.embedding !== undefined) {
    if (
      !Array.isArray(q.embedding) ||
      !q.embedding.every((n) => typeof n === 'number' && Number.isFinite(n))
    ) {
      return refuse('validation_error', { field: 'query' });
    }
  }
  return ok(q as unknown as CatalogQuerySpec);
}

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

export class CatalogOrchestrator {
  readonly catalog: CatalogPort;
  readonly gnosis: GnosisExportPort;
  readonly authz: AuthorizationGate;
  readonly limits: LimitsAdapter;
  readonly barrier?: RestoreQuarantineBarrier;

  constructor(
    catalog: CatalogPort,
    gnosis: GnosisExportPort,
    authz: AuthorizationGate,
    limits: LimitsAdapter = new LimitsAdapter(),
    barrier?: RestoreQuarantineBarrier,
  ) {
    this.catalog = catalog;
    this.gnosis = gnosis;
    this.authz = authz;
    this.limits = limits;
    this.barrier = barrier;
  }

  async rebuild(input: ComposeRebuildCatalogInput): Promise<Outcome<CatalogIndexState>> {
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
      action: 'wiki.write',
    });
    if (!authz.ok) return authz;
    return normalizePort<CatalogIndexState>(
      await this.catalog.rebuildCatalog({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
      }),
    );
  }

  async sync(input: ComposeSyncCatalogInput): Promise<Outcome<CatalogChangeSyncResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'since']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    const since = optionalString(r, 'since');
    if (!since.ok) return since;
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.write',
    });
    if (!authz.ok) return authz;
    return normalizeCursorOutcome<CatalogChangeSyncResult>(
      await this.catalog.syncCatalogChanges({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        ...(since.value !== undefined ? { since: since.value as FeedCursor } : {}),
      }),
    );
  }

  async getState(input: ComposeGetCatalogStateInput): Promise<Outcome<CatalogStateView>> {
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
    return normalizePort<CatalogStateView>(
      await this.catalog.getCatalogState({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
      }),
    );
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
    if (this.barrier?.isBlocked(wikiId.value)) {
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
        limit: limit.value ?? this.limits.pageSizeDefault(),
        ...(cursor.value !== undefined ? { cursor: cursor.value as CatalogCursor } : {}),
      }),
    );
    if (!outcome.ok) return outcome;
    return ok(stripEmbeddings(outcome.value));
  }

  async exportSnapshot(input: ComposeExportSnapshotInput): Promise<Outcome<ExportPullResult>> {
    const rec = safeRecord(input);
    if (!rec.ok) return rec;
    const r = rec.value;
    const allowed = checkAllowedKeys(r, ['ctx', 'auth', 'wikiId', 'limit']);
    if (!allowed.ok) return allowed;
    const ctx = validateContext(r.ctx);
    if (!ctx.ok) return ctx;
    const auth = validateAuthContext(r.auth);
    if (!auth.ok) return auth;
    const wikiId = requiredString(r, 'wikiId');
    if (!wikiId.ok) return wikiId;
    if (Object.hasOwn(r, 'limit') && r.limit !== undefined) {
      const limit = r.limit;
      if (
        typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < this.limits.gnosisExportPageLimitMin() ||
        limit > this.limits.gnosisExportPageLimitMax()
      ) {
        return refuse('validation_error', { field: 'limit' });
      }
    }
    const authz = await authorizeBoundWiki({
      authz: this.authz,
      ctx: ctx.value,
      auth: auth.value,
      wikiId: wikiId.value,
      action: 'wiki.read',
    });
    if (!authz.ok) return authz;
    return normalizePort<ExportPullResult>(
      await this.gnosis.pullExportSnapshot({
        ctx: ctx.value,
        authority: auth.value.authority,
        wikiId: wikiId.value,
        ...(typeof r.limit === 'number' ? { limit: r.limit } : {}),
        posture: 'direct',
      }),
    );
  }
}
