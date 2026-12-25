import type { Outcome } from '../ports/interlink-port.ts';
import { refuse } from '../errors/refusal-mapping.ts';

export interface CapabilityTokenLimits {
  readonly capabilityTokenBytesMax: () => number;
}

export function validateCapabilityToken(
  token: unknown,
  limits: CapabilityTokenLimits,
): Outcome<string> {
  if (typeof token !== 'string') return refuse('validation_error', { field: 'capabilityToken' });
  // Align with service-api: tokens are opaque non-whitespace/control strings;
  // internal whitespace is never valid capability material.
  if (token.length === 0 || /[\s\u0000-\u001f\u007f]/.test(token)) {
    return refuse('capability_invalid', { field: 'capabilityToken' });
  }
  if (Buffer.byteLength(token, 'utf8') > limits.capabilityTokenBytesMax()) {
    return refuse('capability_invalid', { field: 'capabilityToken' });
  }
  return { ok: true, value: token };
}
