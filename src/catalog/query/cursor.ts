import { createHash } from 'node:crypto';
import type {
  CatalogCursor,
  CatalogQuerySpec,
  CatalogTier,
  Outcome,
} from '../ports/catalog-port.ts';
import { okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';

export interface CursorBinding {
  readonly wikiId: string;
  readonly tier: CatalogTier;
  readonly queryFingerprint: string;
  readonly position: string;
}

export interface CatalogCursorCodec {
  encode(binding: CursorBinding): CatalogCursor;
  decode(cursor: string): Outcome<CursorBinding>;
}

const CURSOR_PREFIX = 'cat1.';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class DefaultCatalogCursorCodec implements CatalogCursorCodec {
  encode(binding: CursorBinding): CatalogCursor {
    const payload = {
      v: 1,
      w: binding.wikiId,
      t: binding.tier,
      q: binding.queryFingerprint,
      p: binding.position,
    };
    const token = `${CURSOR_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
    return token as CatalogCursor;
  }

  decode(cursor: string): Outcome<CursorBinding> {
    if (
      typeof cursor !== 'string' ||
      cursor.length === 0 ||
      !cursor.startsWith(CURSOR_PREFIX) ||
      cursor.length > 8192
    ) {
      return refuseOutcome('cursor_invalid', { field: 'cursor' });
    }
    try {
      const raw = Buffer.from(cursor.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainRecord(parsed)) return refuseOutcome('cursor_invalid', { field: 'cursor' });
      if (parsed.v !== 1) return refuseOutcome('cursor_invalid', { field: 'cursor' });
      if (typeof parsed.w !== 'string' || parsed.w.length === 0) {
        return refuseOutcome('cursor_invalid', { field: 'cursor' });
      }
      if (parsed.t !== 'private' && parsed.t !== 'public') {
        return refuseOutcome('cursor_invalid', { field: 'cursor' });
      }
      if (typeof parsed.q !== 'string' || parsed.q.length === 0) {
        return refuseOutcome('cursor_invalid', { field: 'cursor' });
      }
      if (
        typeof parsed.p !== 'string' ||
        parsed.p.length === 0 ||
        !/^[0-9]+$/.test(parsed.p)
      ) {
        return refuseOutcome('cursor_invalid', { field: 'cursor' });
      }
      const positionNumber = Number.parseInt(parsed.p, 10);
      if (!Number.isSafeInteger(positionNumber) || positionNumber < 0) {
        return refuseOutcome('cursor_invalid', { field: 'cursor' });
      }
      return okOutcome({
        wikiId: parsed.w,
        tier: parsed.t,
        queryFingerprint: parsed.q,
        position: parsed.p,
      });
    } catch {
      return refuseOutcome('cursor_invalid', { field: 'cursor' });
    }
  }
}

export function fingerprintQuery(spec: CatalogQuerySpec): string {
  const normalized = {
    ...(spec.text !== undefined ? { text: spec.text } : {}),
    ...(spec.embedding !== undefined ? { embedding: [...spec.embedding] } : {}),
    ...(spec.kinds !== undefined ? { kinds: [...spec.kinds].sort() } : {}),
    ...(spec.itemId !== undefined ? { itemId: spec.itemId } : {}),
  };
  return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex');
}

export function decodeAndBindCursor(input: {
  readonly codec: CatalogCursorCodec;
  readonly cursor: string | undefined;
  readonly wikiId: string;
  readonly tier: CatalogTier;
  readonly queryFingerprint: string;
}): Outcome<{ readonly offset: number; readonly binding: CursorBinding } | null> {
  if (input.cursor === undefined) return okOutcome(null);
  if (typeof input.cursor !== 'string' || input.cursor.length === 0) {
    return refuseOutcome('cursor_invalid', { field: 'cursor' });
  }
  const decoded = input.codec.decode(input.cursor);
  if (!decoded.ok) return refuseOutcome('cursor_invalid', { field: 'cursor' });
  const binding = decoded.value;
  if (
    binding.wikiId !== input.wikiId ||
    binding.tier !== input.tier ||
    binding.queryFingerprint !== input.queryFingerprint
  ) {
    return refuseOutcome('cursor_invalid', { field: 'cursor' });
  }
  const offset = Number.parseInt(binding.position, 10);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return refuseOutcome('cursor_invalid', { field: 'cursor' });
  }
  return okOutcome({ offset, binding });
}
