import type {
  OperationContext,
  Outcome,
  PublicationRefusalName,
  ResolvedAuthority,
} from '../ports/publication-port.ts';
import type { RateLimiter } from '../bounds/rate-limiter.ts';
import { refuseOutcome } from '../errors/refusal-mapping.ts';

export async function enforceRateLimit(input: {
  readonly rateLimiter: RateLimiter;
  readonly operation: string;
  readonly wikiId?: string;
  readonly ctx: OperationContext;
  readonly principalId?: string;
}): Promise<Outcome<void>> {
  try {
    const result = await input.rateLimiter.check({
      operation: input.operation,
      ...(input.wikiId !== undefined ? { wikiId: input.wikiId } : {}),
      correlationId: input.ctx.correlationId,
      ...(input.principalId !== undefined ? { principalId: input.principalId } : {}),
    });
    if (!result.ok) {
      return refuseOutcome('rate_limited', { field: 'rateLimit' });
    }
    return { ok: true, value: undefined };
  } catch {
    return refuseOutcome('rate_limited', { field: 'rateLimit' });
  }
}

export interface AuthorityRefusalInfo {
  readonly refusal: PublicationRefusalName;
  readonly field?: string;
  readonly subject?: string;
}

export function normalizeAuthorityRefusal(
  result: Outcome<unknown>,
  fallbackField: string,
  fallbackSubject: string,
): AuthorityRefusalInfo {
  if (result.ok) return { refusal: 'internal_error' };
  return {
    refusal: result.refusal,
    field: result.field ?? fallbackField,
    subject: result.subject ?? fallbackSubject,
  };
}

export type { ResolvedAuthority };
