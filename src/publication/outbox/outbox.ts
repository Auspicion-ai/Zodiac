import type { ChangeBatchResult } from '../ports/publication-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import { isWellFormedCursor } from './cursor-bindings.ts';

export interface ChangeBatchValidation {
  readonly ok: true;
}

export interface ChangeBatchValidationFailure {
  readonly ok: false;
  readonly refusal: 'upstream_unavailable' | 'payload_too_large';
  readonly field: 'gnosis';
}

function isValidShape(batch: unknown, wikiId: string): batch is ChangeBatchResult {
  if (batch === null || typeof batch !== 'object' || Array.isArray(batch)) return false;
  const obj = batch as Record<string, unknown>;
  if (obj.wikiId !== wikiId) return false;
  if (!isWellFormedCursor(obj.nextCursor)) return false;
  if (!Array.isArray(obj.events)) return false;
  for (const event of obj.events) {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) return false;
    const e = event as Record<string, unknown>;
    if (!isWellFormedCursor(e.cursor)) return false;
    if (typeof e.kind !== 'string' || e.kind.length === 0 || Buffer.byteLength(e.kind, 'utf8') > 128) {
      return false;
    }
    if (e.revision !== undefined && (typeof e.revision !== 'string' || Buffer.byteLength(e.revision, 'utf8') > 256)) {
      return false;
    }
  }
  if (typeof obj.hasMore !== 'boolean') return false;
  return true;
}

export function validateChangeBatch(
  batch: unknown,
  wikiId: string,
  limits: LimitsAdapter,
): ChangeBatchValidation | ChangeBatchValidationFailure {
  try {
    if (!isValidShape(batch, wikiId)) {
      return { ok: false, refusal: 'upstream_unavailable', field: 'gnosis' };
    }
    if (batch.events.length > limits.gnosisChangeBatchEventsMax()) {
      return { ok: false, refusal: 'payload_too_large', field: 'gnosis' };
    }
    let serialized: string | undefined;
    try {
      const json = JSON.stringify(batch);
      if (typeof json === 'string') serialized = json;
    } catch {
      return { ok: false, refusal: 'upstream_unavailable', field: 'gnosis' };
    }
    if (serialized === undefined) {
      return { ok: false, refusal: 'upstream_unavailable', field: 'gnosis' };
    }
    if (Buffer.byteLength(serialized, 'utf8') > limits.gnosisChangeBatchBytesMax()) {
      return { ok: false, refusal: 'payload_too_large', field: 'gnosis' };
    }
    return { ok: true };
  } catch {
    return { ok: false, refusal: 'upstream_unavailable', field: 'gnosis' };
  }
}
