import { isPlainObject, isSafeLogicalId } from '../../shared/validation.ts';
import type {
  CatalogConfig,
  CatalogIndexMode,
  CatalogItemInput,
  CatalogItemKind,
  CatalogQuerySpec,
  FeedCursor,
  IndexCatalogItemsInput,
  OperationContext,
  Outcome,
  QueryCatalogPrivateInput,
  QueryCatalogPublicInput,
  ResolvedAuthority,
  Watermark,
} from '../ports/catalog-port.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';
import {
  CATALOG_LIMITS,
  MAX_RETENTION_WINDOW_DAYS,
  UNKNOWN_FIELD,
  jsonEnvelopeByteLength,
} from '../bounds/limits.ts';

export interface ValidatedAuthority extends ResolvedAuthority {}

export interface ValidatedItem {
  readonly kind: CatalogItemKind;
  readonly itemId: string;
  readonly revision: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly embedding?: readonly number[];
}

export interface ValidatedIndexInput {
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly mode: CatalogIndexMode;
  readonly items: readonly ValidatedItem[];
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
}

export interface ValidatedIndexEnvelope {
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly watermark: Watermark;
  readonly format: 'provident-graph/1';
  readonly formatVersion: 1;
  readonly mode: CatalogIndexMode;
  readonly rawItems: unknown;
}

export interface ValidatedQueryInput {
  readonly authority?: ResolvedAuthority;
  readonly wikiId: string;
  readonly query: CatalogQuerySpec;
  readonly limit: number;
  readonly cursor?: string;
  readonly includeVectors: boolean;
}

const SURFACES = new Set(['http', 'mcp', 'internal']);
const ROLES = new Set(['owner', 'editor', 'viewer']);
const AUTH_METHODS = new Set(['device_token', 'local_password', 'oidc']);
const ENCRYPTION_LEVELS = new Set(['client_no_escrow', 'client_escrow_wrapped', 'public']);

const AUTHORITY_KEYS = [
  'authorityRef',
  'principalId',
  'tenantId',
  'wikiId',
  'role',
  'encryptionLevel',
  'authMethod',
  'issuedAt',
  'expiresAt',
  'capabilityGrantId',
] as const;

const CONTEXT_KEYS = ['requestId', 'correlationId', 'surface'] as const;

function isNonEmptyBoundedString(value: unknown, maxBytes = 512): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) return false;
  return Buffer.byteLength(value, 'utf8') <= maxBytes;
}

function isIsoLikeString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

export function validateOperationContext(raw: unknown): Outcome<OperationContext> {
  if (!isPlainObject(raw)) return refuseOutcome('validation_error', { field: 'ctx' });
  try {
    if (!Object.keys(raw).every((key) => (CONTEXT_KEYS as readonly string[]).includes(key))) {
      return refuseOutcome('validation_error', { field: 'ctx' });
    }
    for (const key of CONTEXT_KEYS) {
      if (!Object.hasOwn(raw, key)) return refuseOutcome('validation_error', { field: 'ctx' });
    }
    const requestId = raw.requestId;
    const correlationId = raw.correlationId;
    const surface = raw.surface;
    if (
      typeof requestId !== 'string' ||
      requestId.trim().length === 0 ||
      Buffer.byteLength(requestId, 'utf8') > CATALOG_LIMITS.correlationIdBytesMax
    ) {
      return refuseOutcome('validation_error', { field: 'ctx' });
    }
    if (
      typeof correlationId !== 'string' ||
      correlationId.trim().length === 0 ||
      Buffer.byteLength(correlationId, 'utf8') > CATALOG_LIMITS.correlationIdBytesMax
    ) {
      return refuseOutcome('validation_error', { field: 'ctx' });
    }
    if (typeof surface !== 'string' || !SURFACES.has(surface)) {
      return refuseOutcome('validation_error', { field: 'ctx' });
    }
    return okOutcome({
      requestId,
      correlationId,
      surface: surface as OperationContext['surface'],
    });
  } catch {
    return refuseOutcome('validation_error', { field: 'ctx' });
  }
}

export function validateConfig(raw: unknown): Outcome<CatalogConfig> {
  try {
    if (!isPlainObject(raw)) {
      return refuseOutcome('validation_error', { field: 'config.retention_window_days' });
    }
    const keys = Object.keys(raw);
    if (keys.some((key) => key !== 'retentionWindowDays')) {
      return refuseOutcome('validation_error', { field: 'config.retention_window_days' });
    }
    const days = raw.retentionWindowDays;
    if (
      typeof days !== 'number' ||
      !Number.isInteger(days) ||
      days <= 0 ||
      days > MAX_RETENTION_WINDOW_DAYS ||
      !Number.isSafeInteger(days * 24 * 60 * 60 * 1000)
    ) {
      return refuseOutcome('validation_error', { field: 'config.retention_window_days' });
    }
    return okOutcome({ retentionWindowDays: days });
  } catch {
    return refuseOutcome('validation_error', { field: 'config.retention_window_days' });
  }
}

export function validateAuthorityShape(raw: unknown): Outcome<ResolvedAuthority> {
  if (!isPlainObject(raw)) return refuseOutcome('validation_error', { field: 'authority' });
  try {
    const keys = Object.keys(raw);
    for (const key of keys) {
      if (!(AUTHORITY_KEYS as readonly string[]).includes(key)) {
        return refuseOutcome('validation_error', { field: UNKNOWN_FIELD });
      }
    }
    const required = [
      'authorityRef',
      'principalId',
      'tenantId',
      'wikiId',
      'role',
      'encryptionLevel',
      'authMethod',
      'issuedAt',
      'expiresAt',
    ];
    for (const key of required) {
      if (!Object.hasOwn(raw, key)) {
        return refuseOutcome('validation_error', { field: `authority.${key}` });
      }
    }
    if (!isNonEmptyBoundedString(raw.authorityRef)) {
      return refuseOutcome('validation_error', { field: 'authority.authorityRef' });
    }
    if (!isNonEmptyBoundedString(raw.principalId)) {
      return refuseOutcome('validation_error', { field: 'authority.principalId' });
    }
    if (!isNonEmptyBoundedString(raw.tenantId)) {
      return refuseOutcome('validation_error', { field: 'authority.tenantId' });
    }
    if (!isNonEmptyBoundedString(raw.wikiId)) {
      return refuseOutcome('validation_error', { field: 'authority.wikiId' });
    }
    if (typeof raw.role !== 'string' || !ROLES.has(raw.role)) {
      return refuseOutcome('validation_error', { field: 'authority.role' });
    }
    if (typeof raw.encryptionLevel !== 'string' || !ENCRYPTION_LEVELS.has(raw.encryptionLevel)) {
      return refuseOutcome('validation_error', { field: 'authority.encryptionLevel' });
    }
    if (typeof raw.authMethod !== 'string' || !AUTH_METHODS.has(raw.authMethod)) {
      return refuseOutcome('validation_error', { field: 'authority.authMethod' });
    }
    if (!isIsoLikeString(raw.issuedAt)) {
      return refuseOutcome('validation_error', { field: 'authority.issuedAt' });
    }
    if (!isIsoLikeString(raw.expiresAt)) {
      return refuseOutcome('validation_error', { field: 'authority.expiresAt' });
    }
    if (
      raw.capabilityGrantId !== undefined &&
      !isNonEmptyBoundedString(raw.capabilityGrantId)
    ) {
      return refuseOutcome('validation_error', { field: 'authority.capabilityGrantId' });
    }
    return okOutcome({
      authorityRef: raw.authorityRef,
      principalId: raw.principalId,
      tenantId: raw.tenantId,
      wikiId: raw.wikiId,
      role: raw.role as ResolvedAuthority['role'],
      encryptionLevel: raw.encryptionLevel as ResolvedAuthority['encryptionLevel'],
      authMethod: raw.authMethod as ResolvedAuthority['authMethod'],
      ...(raw.capabilityGrantId !== undefined
        ? { capabilityGrantId: raw.capabilityGrantId as string }
        : {}),
      issuedAt: raw.issuedAt,
      expiresAt: raw.expiresAt,
    });
  } catch {
    return refuseOutcome('validation_error', { field: 'authority' });
  }
}

export function validateWikiIdValue(raw: unknown): Outcome<string> {
  if (!isSafeLogicalId(raw)) return refuseOutcome('validation_error', { field: 'wikiId' });
  return okOutcome(raw);
}

export function validateWatermarkValue(raw: unknown): Outcome<Watermark> {
  if (
    typeof raw !== 'string' ||
    raw.trim().length === 0 ||
    raw.length > 256 ||
    /[\u0000\r\n]/.test(raw)
  ) {
    return refuseOutcome('validation_error', { field: 'watermark' });
  }
  return okOutcome(raw as Watermark);
}

export function validateFeedCursorValue(raw: unknown, field = 'since'): Outcome<FeedCursor> {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > 4096 ||
    /[\u0000\r\n]/.test(raw)
  ) {
    return refuseOutcome('cursor_invalid', { field });
  }
  return okOutcome(raw as FeedCursor);
}

function cloneAndValidateJsonValue(value: unknown, field: string): Outcome<unknown> {
  const primitiveOk = (v: unknown): boolean =>
    v === null ||
    typeof v === 'string' ||
    typeof v === 'boolean' ||
    (typeof v === 'number' && Number.isFinite(v));
  if (primitiveOk(value)) return okOutcome(value);
  if (typeof value !== 'object' || value === null) {
    return refuseOutcome('validation_error', { field });
  }
  try {
    const symbols = Object.getOwnPropertySymbols(value);
    if (symbols.length > 0) return refuseOutcome('validation_error', { field });
    const seen = new WeakSet<object>();
    const targetRoot: Record<string, unknown> = {};
    if (!isPlainObject(value)) return refuseOutcome('validation_error', { field });
    seen.add(value);
    const stack: Array<{ src: Record<string, unknown> | unknown[]; dst: Record<string, unknown> | unknown[] }> = [
      { src: value, dst: targetRoot },
    ];
    while (stack.length > 0) {
      const frame = stack.pop();
      if (!frame) break;
      const { src, dst } = frame;
      if (Array.isArray(src)) {
        const dstArr = dst as unknown[];
        dstArr.length = src.length;
        for (let i = 0; i < src.length; i += 1) {
          if (!Object.hasOwn(src, i)) return refuseOutcome('validation_error', { field });
          const entry = src[i];
          if (primitiveOk(entry)) {
            dstArr[i] = entry;
            continue;
          }
          if (typeof entry !== 'object' || entry === null) {
            return refuseOutcome('validation_error', { field });
          }
          if (seen.has(entry)) return refuseOutcome('validation_error', { field });
          seen.add(entry);
          if (Array.isArray(entry)) {
            const child: unknown[] = [];
            dstArr[i] = child;
            stack.push({ src: entry, dst: child });
          } else if (isPlainObject(entry)) {
            const child: Record<string, unknown> = {};
            dstArr[i] = child;
            stack.push({ src: entry, dst: child });
          } else {
            return refuseOutcome('validation_error', { field });
          }
        }
        continue;
      }
      const dstObj = dst as Record<string, unknown>;
      for (const key of Object.keys(src)) {
        let entry: unknown;
        try {
          entry = src[key];
        } catch {
          return refuseOutcome('validation_error', { field });
        }
        if (primitiveOk(entry)) {
          dstObj[key] = entry;
          continue;
        }
        if (typeof entry !== 'object' || entry === null) {
          return refuseOutcome('validation_error', { field });
        }
        if (seen.has(entry)) return refuseOutcome('validation_error', { field });
        seen.add(entry);
        if (Array.isArray(entry)) {
          const child: unknown[] = [];
          dstObj[key] = child;
          stack.push({ src: entry, dst: child });
        } else if (isPlainObject(entry)) {
          const child: Record<string, unknown> = {};
          dstObj[key] = child;
          stack.push({ src: entry, dst: child });
        } else {
          return refuseOutcome('validation_error', { field });
        }
      }
    }
    return okOutcome(targetRoot);
  } catch {
    return refuseOutcome('validation_error', { field });
  }
}

export function validatePayloadObject(
  raw: unknown,
  field = 'payload',
): Outcome<Readonly<Record<string, unknown>>> {
  if (!isPlainObject(raw)) return refuseOutcome('validation_error', { field });
  const result = cloneAndValidateJsonValue(raw, field);
  if (!result.ok) return result;
  if (!isPlainObject(result.value)) return refuseOutcome('validation_error', { field });
  return okOutcome(result.value);
}

export function validateEmbedding(raw: unknown, field: string): Outcome<readonly number[]> {
  if (raw === undefined) return okOutcome([]);
  if (!Array.isArray(raw) || raw.length === 0) {
    return refuseOutcome('validation_error', { field });
  }
  const out: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (!Object.hasOwn(raw, i)) return refuseOutcome('validation_error', { field });
    const value = raw[i];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return refuseOutcome('validation_error', { field });
    }
    out.push(value);
  }
  return okOutcome(out);
}

function validateItemList(items: unknown): Outcome<{
  readonly items: readonly ValidatedItem[];
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
}> {
  if (!Array.isArray(items)) return refuseOutcome('validation_error', { field: 'items' });
  const known: ValidatedItem[] = [];
  let ignoredUnknown = 0;
  let docs = 0;
  let facts = 0;
  const allowedItemKeys = new Set(['kind', 'itemId', 'revision', 'payload', 'embedding']);
  for (let i = 0; i < items.length; i += 1) {
    if (!Object.hasOwn(items, i)) return refuseOutcome('validation_error', { field: 'items' });
    const rawItem = items[i];
    if (!isPlainObject(rawItem)) {
      return refuseOutcome('validation_error', { field: 'items' });
    }
    for (const key of Object.keys(rawItem)) {
      if (!allowedItemKeys.has(key)) {
        return refuseOutcome('validation_error', { field: UNKNOWN_FIELD });
      }
    }
    if (!Object.hasOwn(rawItem, 'kind') || typeof rawItem.kind !== 'string') {
      return refuseOutcome('validation_error', { field: 'kind' });
    }
    if (
      !Object.hasOwn(rawItem, 'itemId') ||
      typeof rawItem.itemId !== 'string' ||
      rawItem.itemId.trim().length === 0 ||
      rawItem.itemId.length > 512 ||
      /[\u0000\r\n]/.test(rawItem.itemId)
    ) {
      return refuseOutcome('validation_error', { field: 'itemId' });
    }
    if (
      !Object.hasOwn(rawItem, 'revision') ||
      typeof rawItem.revision !== 'string' ||
      rawItem.revision.length === 0 ||
      rawItem.revision.length > 512 ||
      /[\u0000\r\n]/.test(rawItem.revision)
    ) {
      return refuseOutcome('validation_error', { field: 'revision' });
    }
    if (!Object.hasOwn(rawItem, 'payload')) {
      return refuseOutcome('validation_error', { field: 'payload' });
    }
    const payload = validatePayloadObject(rawItem.payload, 'payload');
    if (!payload.ok) return payload;
    let embedding: readonly number[] | undefined;
    if (Object.hasOwn(rawItem, 'embedding') && rawItem.embedding !== undefined) {
      const emb = validateEmbedding(rawItem.embedding, 'items[].embedding');
      if (!emb.ok) return emb;
      embedding = emb.value;
    }
    const kind = rawItem.kind;
    if (kind === 'document' || kind === 'fact') {
      const validated: ValidatedItem = {
        kind,
        itemId: rawItem.itemId,
        revision: rawItem.revision,
        payload: payload.value,
        ...(embedding !== undefined ? { embedding } : {}),
      };
      known.push(validated);
      if (kind === 'document') docs += 1;
      else facts += 1;
    } else {
      // Unknown valid string kinds are tolerated and counted (D-05).
      ignoredUnknown += 1;
    }
  }
  return okOutcome({
    items: known,
    indexedDocuments: docs,
    indexedFacts: facts,
    ignoredUnknown,
  });
}

function buildIndexEnvelopeForSize(raw: Record<string, unknown>): unknown {
  const items = raw.items;
  let itemMeta: unknown[] | null = null;
  if (Array.isArray(items)) {
    itemMeta = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (isPlainObject(item)) {
        itemMeta.push({
          kind: typeof item.kind === 'string' ? item.kind : null,
          itemId: typeof item.itemId === 'string' ? item.itemId : null,
          revision: typeof item.revision === 'string' ? item.revision : null,
        });
      } else {
        itemMeta.push(null);
      }
    }
  }
  return {
    ctx: raw.ctx,
    authority: raw.authority,
    wikiId: raw.wikiId,
    watermark: raw.watermark,
    format: raw.format,
    formatVersion: raw.formatVersion,
    mode: raw.mode,
    items: itemMeta,
  };
}

export function validateIndexInputEnvelope(raw: unknown): Outcome<ValidatedIndexEnvelope> {
  if (!isPlainObject(raw)) return refuseOutcome('validation_error', { field: 'input' });
  try {
    const allowed = new Set([
      'ctx',
      'authority',
      'wikiId',
      'watermark',
      'format',
      'formatVersion',
      'mode',
      'items',
    ]);
    for (const key of Object.keys(raw)) {
      if (!allowed.has(key)) return refuseOutcome('validation_error', { field: UNKNOWN_FIELD });
    }
    const required = ['ctx', 'authority', 'wikiId', 'watermark', 'format', 'formatVersion', 'mode', 'items'];
    for (const key of required) {
      if (!Object.hasOwn(raw, key)) return refuseOutcome('validation_error', { field: key });
    }
    const authority = validateAuthorityShape(raw.authority);
    if (!authority.ok) return authority;
    const wikiId = validateWikiIdValue(raw.wikiId);
    if (!wikiId.ok) return wikiId;
    if (!Object.hasOwn(raw, 'watermark')) {
      return refuseOutcome('validation_error', { field: 'watermark' });
    }
    const watermark = validateWatermarkValue(raw.watermark);
    if (!watermark.ok) return watermark;
    if (raw.format !== 'provident-graph/1') {
      return refuseOutcome('validation_error', { field: 'format' });
    }
    if (raw.formatVersion !== 1) {
      return refuseOutcome('validation_error', { field: 'formatVersion' });
    }
    if (raw.mode !== 'snapshot' && raw.mode !== 'delta') {
      return refuseOutcome('validation_error', { field: 'mode' });
    }
    if (!Array.isArray(raw.items)) {
      return refuseOutcome('validation_error', { field: 'items' });
    }
    const envelopeBytes = jsonEnvelopeByteLength(buildIndexEnvelopeForSize(raw));
    if (envelopeBytes > CATALOG_LIMITS.jsonRequestBodyBytesMax) {
      return refuseOutcome('payload_too_large', { field: 'envelope' });
    }
    return okOutcome({
      authority: authority.value,
      wikiId: wikiId.value,
      watermark: watermark.value,
      format: 'provident-graph/1',
      formatVersion: 1,
      mode: raw.mode,
      rawItems: raw.items,
    });
  } catch {
    return refuseOutcome('validation_error', { field: 'input' });
  }
}

export function materializeIndexItems(
  envelope: ValidatedIndexEnvelope,
): Outcome<ValidatedIndexInput> {
  const itemList = validateItemList(envelope.rawItems);
  if (!itemList.ok) return itemList;
  return okOutcome({
    authority: envelope.authority,
    wikiId: envelope.wikiId,
    watermark: envelope.watermark,
    format: envelope.format,
    formatVersion: envelope.formatVersion,
    mode: envelope.mode,
    items: itemList.value.items,
    indexedDocuments: itemList.value.indexedDocuments,
    indexedFacts: itemList.value.indexedFacts,
    ignoredUnknown: itemList.value.ignoredUnknown,
  });
}

export function validateIndexInput(raw: unknown): Outcome<ValidatedIndexInput> {
  const envelope = validateIndexInputEnvelope(raw);
  if (!envelope.ok) return envelope;
  return materializeIndexItems(envelope.value);
}

export function validateQuerySpec(raw: unknown): Outcome<CatalogQuerySpec> {
  if (!isPlainObject(raw)) return refuseOutcome('validation_error', { field: 'query' });
  try {
    const allowed = new Set(['text', 'embedding', 'kinds', 'itemId']);
    for (const key of Object.keys(raw)) {
      if (!allowed.has(key)) {
        return refuseOutcome('validation_error', { field: UNKNOWN_FIELD });
      }
    }
    if (Object.hasOwn(raw, 'text')) {
      if (typeof raw.text !== 'string' || raw.text.trim().length === 0) {
        return refuseOutcome('validation_error', { field: 'query.text' });
      }
    }
    let embedding: readonly number[] | undefined;
    if (Object.hasOwn(raw, 'embedding') && raw.embedding !== undefined) {
      const emb = validateEmbedding(raw.embedding, 'query.embedding');
      if (!emb.ok) return emb;
      embedding = emb.value;
    }
    let kinds: readonly CatalogItemKind[] | undefined;
    if (Object.hasOwn(raw, 'kinds')) {
      if (!Array.isArray(raw.kinds) || raw.kinds.length === 0) {
        return refuseOutcome('validation_error', { field: 'query.kinds' });
      }
      const out: CatalogItemKind[] = [];
      for (let i = 0; i < raw.kinds.length; i += 1) {
        if (!Object.hasOwn(raw.kinds, i)) {
          return refuseOutcome('validation_error', { field: 'query.kinds' });
        }
        const kind = raw.kinds[i];
        if (kind !== 'document' && kind !== 'fact') {
          return refuseOutcome('validation_error', { field: 'query.kinds' });
        }
        out.push(kind);
      }
      kinds = out;
    }
    if (Object.hasOwn(raw, 'itemId')) {
      if (
        typeof raw.itemId !== 'string' ||
        raw.itemId.trim().length === 0 ||
        raw.itemId.length > 512 ||
        /[\u0000\r\n]/.test(raw.itemId)
      ) {
        return refuseOutcome('validation_error', { field: 'query.itemId' });
      }
    }
    return okOutcome({
      ...(Object.hasOwn(raw, 'text') ? { text: raw.text as string } : {}),
      ...(embedding !== undefined ? { embedding } : {}),
      ...(kinds !== undefined ? { kinds } : {}),
      ...(Object.hasOwn(raw, 'itemId') ? { itemId: raw.itemId as string } : {}),
    });
  } catch {
    return refuseOutcome('validation_error', { field: 'query' });
  }
}

export function validateLimit(raw: unknown): Outcome<number> {
  if (raw === undefined) return okOutcome(CATALOG_LIMITS.apiPageSizeDefault);
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > CATALOG_LIMITS.apiPageSizeMax
  ) {
    return refuseOutcome('validation_error', { field: 'limit' });
  }
  return okOutcome(raw);
}

function queryEnvelopeForSize(raw: Record<string, unknown>, includeVectors: unknown): unknown {
  return {
    ctx: raw.ctx,
    authority: raw.authority,
    wikiId: raw.wikiId,
    query: raw.query,
    limit: raw.limit,
    cursor: raw.cursor,
    includeVectors,
  };
}

export function validateQueryInputPrivate(raw: unknown): Outcome<ValidatedQueryInput> {
  if (!isPlainObject(raw)) return refuseOutcome('validation_error', { field: 'input' });
  try {
    const allowed = new Set(['ctx', 'authority', 'wikiId', 'query', 'limit', 'cursor']);
    for (const key of Object.keys(raw)) {
      if (!allowed.has(key)) {
        return refuseOutcome('validation_error', {
          field: key === 'includeVectors' ? 'includeVectors' : UNKNOWN_FIELD,
        });
      }
    }
    for (const key of ['ctx', 'authority', 'wikiId', 'query']) {
      if (!Object.hasOwn(raw, key)) return refuseOutcome('validation_error', { field: key });
    }
    const authority = validateAuthorityShape(raw.authority);
    if (!authority.ok) return authority;
    const wikiId = validateWikiIdValue(raw.wikiId);
    if (!wikiId.ok) return wikiId;
    const query = validateQuerySpec(raw.query);
    if (!query.ok) return query;
    const envelopeBytes = jsonEnvelopeByteLength(queryEnvelopeForSize(raw, false));
    if (envelopeBytes > CATALOG_LIMITS.jsonRequestBodyBytesMax) {
      return refuseOutcome('payload_too_large', { field: 'envelope' });
    }
    const limit = validateLimit(raw.limit);
    if (!limit.ok) return limit;
    let cursor: string | undefined;
    if (Object.hasOwn(raw, 'cursor') && raw.cursor !== undefined) {
      if (typeof raw.cursor !== 'string' || raw.cursor.length === 0) {
        return refuseOutcome('cursor_invalid', { field: 'cursor' });
      }
      cursor = raw.cursor;
    }
    return okOutcome({
      authority: authority.value,
      wikiId: wikiId.value,
      query: query.value,
      limit: limit.value,
      ...(cursor !== undefined ? { cursor } : {}),
      includeVectors: false,
    });
  } catch {
    return refuseOutcome('validation_error', { field: 'input' });
  }
}

export function validateQueryInputPublic(raw: unknown): Outcome<ValidatedQueryInput> {
  if (!isPlainObject(raw)) return refuseOutcome('validation_error', { field: 'input' });
  try {
    const allowed = new Set(['ctx', 'wikiId', 'query', 'limit', 'cursor', 'includeVectors']);
    for (const key of Object.keys(raw)) {
      if (!allowed.has(key)) return refuseOutcome('validation_error', { field: UNKNOWN_FIELD });
    }
    for (const key of ['ctx', 'wikiId', 'query']) {
      if (!Object.hasOwn(raw, key)) return refuseOutcome('validation_error', { field: key });
    }
    const wikiId = validateWikiIdValue(raw.wikiId);
    if (!wikiId.ok) return wikiId;
    const query = validateQuerySpec(raw.query);
    if (!query.ok) return query;
    let includeVectors = false;
    if (Object.hasOwn(raw, 'includeVectors') && raw.includeVectors !== undefined) {
      if (typeof raw.includeVectors !== 'boolean') {
        return refuseOutcome('validation_error', { field: 'includeVectors' });
      }
      includeVectors = raw.includeVectors;
    }
    const envelopeBytes = jsonEnvelopeByteLength(queryEnvelopeForSize(raw, includeVectors));
    if (envelopeBytes > CATALOG_LIMITS.jsonRequestBodyBytesMax) {
      return refuseOutcome('payload_too_large', { field: 'envelope' });
    }
    const limit = validateLimit(raw.limit);
    if (!limit.ok) return limit;
    let cursor: string | undefined;
    if (Object.hasOwn(raw, 'cursor') && raw.cursor !== undefined) {
      if (typeof raw.cursor !== 'string' || raw.cursor.length === 0) {
        return refuseOutcome('cursor_invalid', { field: 'cursor' });
      }
      cursor = raw.cursor;
    }
    return okOutcome({
      wikiId: wikiId.value,
      query: query.value,
      limit: limit.value,
      ...(cursor !== undefined ? { cursor } : {}),
      includeVectors,
    });
  } catch {
    return refuseOutcome('validation_error', { field: 'input' });
  }
}

export function validateQueryInput(
  input: QueryCatalogPrivateInput | QueryCatalogPublicInput,
): Outcome<ValidatedQueryInput> {
  if (input !== null && typeof input === 'object' && 'authority' in input) {
    return validateQueryInputPrivate(input);
  }
  return validateQueryInputPublic(input);
}

export function compareWatermarks(a: Watermark, b: Watermark): number {
  if (/^[0-9]+$/.test(a) && /^[0-9]+$/.test(b)) {
    const av = BigInt(a);
    const bv = BigInt(b);
    if (av < bv) return -1;
    if (av > bv) return 1;
    return 0;
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function validateMonotonicWatermark(input: {
  readonly stored: Watermark | null;
  readonly incoming: Watermark;
  readonly mode: 'snapshot' | 'delta';
}): Outcome<void> {
  if (input.mode === 'delta') {
    if (input.stored === null || input.stored !== input.incoming) {
      return refuseOutcome('validation_error', { field: 'watermark' });
    }
    return okOutcome(undefined);
  }
  if (input.stored !== null && compareWatermarks(input.incoming, input.stored) < 0) {
    return refuseOutcome('validation_error', { field: 'watermark' });
  }
  return okOutcome(undefined);
}

export function validateSinceCursor(input: {
  readonly stored: FeedCursor | null;
  readonly supplied: FeedCursor | undefined;
}): Outcome<FeedCursor | null> {
  if (input.supplied !== undefined) {
    const validated = validateFeedCursorValue(input.supplied, 'since');
    if (!validated.ok) return validated;
  }
  if (input.stored === null) {
    if (input.supplied !== undefined) {
      return refuseOutcome('cursor_invalid', { field: 'since' });
    }
    return okOutcome(null);
  }
  if (input.supplied === undefined || input.supplied !== input.stored) {
    return refuseOutcome('cursor_invalid', { field: 'since' });
  }
  return okOutcome(input.stored);
}

export function validateOptionalOpaqueRestoreRef(raw: unknown): Outcome<string | undefined> {
  if (raw === undefined) return okOutcome(undefined);
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > 512 ||
    /[\/\\\0\r\n]/.test(raw) ||
    /:\/\//.test(raw) ||
    /^[A-Za-z]:/.test(raw) ||
    raw.includes('..')
  ) {
    return refuseOutcome('validation_error', { field: 'restoreRef' });
  }
  return okOutcome(raw);
}

export function validateItemInputList(
  rawItems: unknown,
): Outcome<{
  readonly items: readonly ValidatedItem[];
  readonly indexedDocuments: number;
  readonly indexedFacts: number;
  readonly ignoredUnknown: number;
}> {
  return validateItemList(rawItems);
}

export function isCatalogItemInput(value: unknown): value is CatalogItemInput {
  return isPlainObject(value) && typeof value.kind === 'string';
}
