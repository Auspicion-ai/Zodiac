import type {
  FeedCursor,
  GnosisExportPort,
  OperationContext,
  Outcome,
  ResolvedAuthority,
} from '../ports/catalog-port.ts';
import type { ChangeBatchResult } from '../ports/catalog-port.ts';
import { normalizeDependencyRefusal, okOutcome, refuseOutcome } from '../errors/refusal-mapping.ts';

export async function pullChangeBatch(input: {
  readonly gnosisExport: GnosisExportPort;
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly wikiId: string;
  readonly since: FeedCursor | null;
}): Promise<Outcome<ChangeBatchResult>> {
  const result = await input.gnosisExport.pullChangeBatch({
    ctx: input.ctx,
    authority: input.authority,
    wikiId: input.wikiId,
    ...(input.since !== null ? { since: input.since } : {}),
  });
  if (!result.ok) {
    const refusal = normalizeDependencyRefusal(result.refusal);
    const field =
      result.field ?? (refusal === 'cursor_invalid' ? 'since' : undefined);
    return refuseOutcome(refusal, {
      ...(field !== undefined ? { field } : {}),
      ...(result.subject !== undefined ? { subject: result.subject } : {}),
    });
  }
  const batch = result.value;
  if (
    !batch ||
    typeof batch !== 'object' ||
    batch.wikiId !== input.wikiId ||
    typeof batch.nextCursor !== 'string' ||
    batch.nextCursor.length === 0 ||
    batch.nextCursor.length > 4096 ||
    /[\u0000\r\n]/.test(batch.nextCursor) ||
    typeof batch.hasMore !== 'boolean' ||
    !Array.isArray(batch.events)
  ) {
    return refuseOutcome('upstream_unavailable');
  }
  return okOutcome(batch);
}
