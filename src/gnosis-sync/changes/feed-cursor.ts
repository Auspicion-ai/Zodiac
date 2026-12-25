import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FeedCursor, Outcome } from '../ports/gnosis-export-port.ts';

export interface DecodedFeedCursor {
  readonly token: FeedCursor;
  readonly tenantId: string;
  readonly wikiId: string;
  readonly upstreamCursor: string;
}

export const MIN_CURSOR_SIGNING_KEY_BYTES = 32;
const PREFIX = 'synfc2.';
const MAC_CONTEXT = 'zodiac.feed-cursor.v1\0';
const MAX_TOKEN_BYTES = 8192;
const MAX_UPSTREAM_CURSOR_BYTES = 2048;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Authenticated opaque feed-cursor codec.
 *
 * Signing-key rotation semantics: tokens are verified against the single
 * deployment signing key only (no multi-key acceptance window). Rotating the
 * key makes all outstanding cursors fail `cursor_invalid`, so callers must
 * discard incremental state and resynchronise from a full export.
 */
export class FeedCursorCodec {
  readonly #key: Buffer;

  constructor(key: string) {
    if (
      typeof key !== 'string' ||
      key.trim().length === 0 ||
      Buffer.byteLength(key, 'utf8') < MIN_CURSOR_SIGNING_KEY_BYTES
    ) {
      throw new Error(
        `cursor signing key must be at least ${MIN_CURSOR_SIGNING_KEY_BYTES} bytes`,
      );
    }
    this.#key = Buffer.from(key, 'utf8');
  }

  #mac(payloadB64: string): string {
    return createHmac('sha256', this.#key)
      .update(`${MAC_CONTEXT}${payloadB64}`)
      .digest('base64url');
  }

  encode(input: {
    tenantId: string;
    wikiId: string;
    upstreamCursor: string;
  }): FeedCursor {
    if (
      input.tenantId.length === 0 ||
      input.wikiId.length === 0 ||
      Buffer.byteLength(input.upstreamCursor, 'utf8') > MAX_UPSTREAM_CURSOR_BYTES ||
      /[\0\r\n]/.test(input.upstreamCursor)
    ) {
      throw new Error('invalid feed cursor binding input');
    }
    const payload = JSON.stringify([input.tenantId, input.wikiId, input.upstreamCursor]);
    const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
    const mac = this.#mac(payloadB64);
    return `${PREFIX}${payloadB64}.${mac}` as FeedCursor;
  }

  decode(
    value: unknown,
    input: { readonly tenantId: string; readonly wikiId: string },
  ): Outcome<DecodedFeedCursor> {
    if (typeof value !== 'string' || value.length === 0) {
      return { ok: false, refusal: 'cursor_invalid' };
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_TOKEN_BYTES) {
      return { ok: false, refusal: 'cursor_invalid' };
    }
    if (!value.startsWith(PREFIX)) {
      return { ok: false, refusal: 'cursor_invalid' };
    }
    const suffix = value.slice(PREFIX.length);
    const parts = suffix.split('.');
    if (parts.length !== 2) {
      return { ok: false, refusal: 'cursor_invalid' };
    }
    const payloadB64 = parts[0] ?? '';
    const macB64 = parts[1] ?? '';
    if (
      payloadB64.length === 0 ||
      macB64.length === 0 ||
      !BASE64URL_PATTERN.test(payloadB64) ||
      !BASE64URL_PATTERN.test(macB64)
    ) {
      return { ok: false, refusal: 'cursor_invalid' };
    }
    const expectedMac = this.#mac(payloadB64);
    const providedBuf = Buffer.from(macB64, 'base64url');
    const expectedBuf = Buffer.from(expectedMac, 'base64url');
    if (
      providedBuf.length !== expectedBuf.length ||
      !timingSafeEqual(providedBuf, expectedBuf)
    ) {
      return { ok: false, refusal: 'cursor_invalid' };
    }
    let decoded: unknown;
    try {
      const text = Buffer.from(payloadB64, 'base64url').toString('utf8');
      decoded = JSON.parse(text) as unknown;
    } catch {
      return { ok: false, refusal: 'cursor_invalid' };
    }
    if (!Array.isArray(decoded) || decoded.length !== 3) {
      return { ok: false, refusal: 'cursor_invalid' };
    }
    const tenantId = decoded[0];
    const wikiId = decoded[1];
    const upstreamCursor = decoded[2];
    if (
      typeof tenantId !== 'string' ||
      typeof wikiId !== 'string' ||
      typeof upstreamCursor !== 'string'
    ) {
      return { ok: false, refusal: 'cursor_invalid' };
    }
    if (tenantId !== input.tenantId || wikiId !== input.wikiId) {
      return { ok: false, refusal: 'cursor_invalid' };
    }
    if (
      Buffer.byteLength(upstreamCursor, 'utf8') > MAX_UPSTREAM_CURSOR_BYTES ||
      /[\0\r\n]/.test(upstreamCursor)
    ) {
      return { ok: false, refusal: 'cursor_invalid' };
    }
    return {
      ok: true,
      value: {
        token: value as FeedCursor,
        tenantId,
        wikiId,
        upstreamCursor,
      },
    };
  }
}

export function compareUpstreamCursors(a: string, b: string): number {
  if (a === b) return 0;
  const matchA = /^(.*?)(\d+)$/.exec(a);
  const matchB = /^(.*?)(\d+)$/.exec(b);
  if (matchA !== null && matchB !== null) {
    const prefixA = matchA[1] ?? '';
    const prefixB = matchB[1] ?? '';
    const digitsA = matchA[2] ?? '';
    const digitsB = matchB[2] ?? '';
    if (prefixA === prefixB && digitsA.length > 0 && digitsB.length > 0) {
      const numberA = BigInt(digitsA);
      const numberB = BigInt(digitsB);
      if (numberA < numberB) return -1;
      if (numberA > numberB) return 1;
      return 0;
    }
  }
  return a < b ? -1 : 1;
}
