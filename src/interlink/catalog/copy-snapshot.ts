import type {
  CatalogPort,
  CatalogCursor,
  CatalogItemView,
  CatalogQuerySpec,
} from '../../catalog/ports/catalog-port.ts';
import type { OperationContext } from '../../identity-tenancy/ports/identity-port.ts';
import type { InterlinkLimitsAdapter } from '../bounds/limits-adapter.ts';
import type { CopyQuerySpec, Outcome } from '../ports/interlink-port.ts';
import { refuse, sanitizeDependencyRefusal, ok } from '../errors/refusal-mapping.ts';
import { measureJsonBytes, safeGet, safePlainObject } from '../errors/input-validation.ts';

export interface CopyPage {
  readonly items: readonly CatalogItemView[];
  readonly nextCursor: CatalogCursor | null;
  readonly hasMore: boolean;
  readonly bytes: number;
}

export type CopyItemsFailure = {
  readonly ok: false;
  readonly refusal: 'payload_too_large' | 'internal_error';
  readonly field?: string;
};

export function toCatalogQuery(query: CopyQuerySpec): CatalogQuerySpec {
  return {
    ...(query.text !== undefined ? { text: query.text } : {}),
    ...(query.kinds !== undefined ? { kinds: query.kinds } : {}),
    ...(query.itemId !== undefined ? { itemId: query.itemId } : {}),
  };
}

function sanitizeItem(raw: unknown): CatalogItemView | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  let source: Record<string, unknown>;
  try {
    source = raw as Record<string, unknown>;
    const kind = source.kind;
    const itemId = source.itemId;
    const revision = source.revision;
    const watermark = source.watermark;
    const payload = source.payload;
    if (kind !== 'document' && kind !== 'fact') return undefined;
    if (typeof itemId !== 'string' || itemId.length === 0) return undefined;
    if (typeof revision !== 'string' || revision.length === 0) return undefined;
    if (!watermark || typeof watermark !== 'object') return undefined;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
    return structuredClone({
      kind,
      itemId,
      revision,
      watermark,
      payload,
    }) as CatalogItemView;
  } catch {
    return undefined;
  }
}

export function sanitizeCatalogItems(rawItems: unknown): CatalogItemView[] | undefined {
  if (!Array.isArray(rawItems)) return undefined;
  const out: CatalogItemView[] = [];
  for (const raw of rawItems) {
    const item = sanitizeItem(raw);
    if (!item) return undefined;
    out.push(item);
  }
  return out;
}

export function copyItemKey(item: CatalogItemView): string {
  return `${item.kind}:${item.itemId}`;
}

export function copyItemsBytes(items: readonly CatalogItemView[]): number {
  try {
    return Buffer.byteLength(JSON.stringify(items), 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function validateCopyItems(
  rawItems: unknown,
  options: { readonly limit: number; readonly limits: InterlinkLimitsAdapter },
): { readonly ok: true; readonly items: readonly CatalogItemView[]; readonly bytes: number } | CopyItemsFailure {
  if (!Array.isArray(rawItems)) return { ok: false, refusal: 'internal_error', field: 'items' };
  const maxItems = Math.min(options.limit, options.limits.apiPageSizeMax());
  if (rawItems.length > maxItems) {
    return { ok: false, refusal: 'payload_too_large', field: 'items' };
  }
  const maxCopyBytes = options.limits.copyMaxBytes();
  const seenRaw = new Set<string>();
  const seen = new Set<string>();
  const deduped: CatalogItemView[] = [];
  let totalBytes = 0;

  for (const raw of rawItems) {
    const rawObj = safePlainObject(raw);
    if (!rawObj) return { ok: false, refusal: 'internal_error', field: 'items' };
    const rawKind = safeGet(rawObj, 'kind');
    const rawItemId = safeGet(rawObj, 'itemId');
    if (typeof rawKind === 'string' && typeof rawItemId === 'string') {
      const rawKey = `${rawKind}:${rawItemId}`;
      if (seenRaw.has(rawKey)) continue;
      seenRaw.add(rawKey);
    }
    // Measure raw item/payload bytes before sanitize/structuredClone so hostile
    // oversized payloads are rejected without clone/traverse amplification.
    const measured = measureJsonBytes(rawObj, maxCopyBytes);
    if (measured.status === 'too_large') {
      return { ok: false, refusal: 'payload_too_large', field: 'items' };
    }
    if (measured.status === 'unsafe') {
      return { ok: false, refusal: 'internal_error', field: 'items' };
    }
    const item = sanitizeItem(rawObj);
    if (!item) return { ok: false, refusal: 'internal_error', field: 'items' };
    const key = copyItemKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    let itemBytes: number;
    try {
      itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    } catch {
      return { ok: false, refusal: 'internal_error', field: 'items' };
    }
    totalBytes += itemBytes;
    if (totalBytes > maxCopyBytes) {
      return { ok: false, refusal: 'payload_too_large', field: 'items' };
    }
    deduped.push(item);
  }
  return { ok: true, items: deduped, bytes: totalBytes };
}

export async function fetchLocalPublicCopyPage(input: {
  readonly catalog: CatalogPort;
  readonly limits: InterlinkLimitsAdapter;
  readonly ctx: OperationContext;
  readonly targetWikiId: string;
  readonly query: CopyQuerySpec;
  readonly limit: number;
  readonly cursor?: CatalogCursor;
  readonly call: <T>(fn: () => Promise<Outcome<T>>) => Promise<Outcome<T>>;
}): Promise<Outcome<CopyPage>> {
  const catalogQuery = toCatalogQuery(input.query);
  const outcome = await input.call(() =>
    input.catalog.queryCatalogPublic({
      ctx: input.ctx,
      wikiId: input.targetWikiId,
      query: catalogQuery,
      limit: input.limit,
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      includeVectors: false,
    }),
  );
  if (!outcome.ok) {
    return refuse(sanitizeDependencyRefusal(outcome.refusal), {
      ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
    });
  }
  try {
    if (outcome.value.tier !== 'public') return refuse('internal_error', { subject: input.targetWikiId });
    if (outcome.value.wikiId !== input.targetWikiId) {
      return refuse('internal_error', { subject: input.targetWikiId });
    }
    const validated = validateCopyItems(outcome.value.items, {
      limit: input.limit,
      limits: input.limits,
    });
    if (!validated.ok) {
      return refuse(validated.refusal, {
        ...(validated.field !== undefined ? { field: validated.field } : {}),
        subject: input.targetWikiId,
      });
    }
    let nextCursor: CatalogCursor | null = null;
    if (outcome.value.nextCursor !== undefined) {
      if (typeof outcome.value.nextCursor !== 'string' || outcome.value.nextCursor.length === 0) {
        return refuse('internal_error', { subject: input.targetWikiId });
      }
      nextCursor = outcome.value.nextCursor;
    }
    return ok({
      items: validated.items,
      nextCursor,
      hasMore: nextCursor !== null,
      bytes: validated.bytes,
    });
  } catch {
    return refuse('internal_error', { subject: input.targetWikiId });
  }
}
