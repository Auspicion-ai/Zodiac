import type { OperationContext, ResolvedAuthority } from '../../identity-tenancy/ports/identity-port.ts';
import type { DeletionSweepStatus } from '../../publication/ports/publication-port.ts';
import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { Outcome } from '../ports/interlink-port.ts';
import { callDependency } from '../errors/operation-support.ts';
import { refuse, sanitizeDependencyRefusal } from '../errors/refusal-mapping.ts';

export async function readDeletionSweepStatus(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  authority: ResolvedAuthority,
  wikiId: string,
): Promise<Outcome<DeletionSweepStatus>> {
  const outcome = await callDependency(runtime, operation, () =>
    runtime.publication.getDeletionSweepStatus({ ctx, authority, wikiId }),
  );
  if (!outcome.ok) {
    return refuse(sanitizeDependencyRefusal(outcome.refusal), {
      ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
      ...(typeof outcome.subject === 'string' ? { subject: outcome.subject } : {}),
    });
  }
  return outcome;
}

export async function recordTombstonePropagationStatus(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  authority: ResolvedAuthority,
  input: {
    readonly wikiId: string;
    readonly propagation: 'propagated' | 'recorded_lazy';
    readonly auditRef?: string;
  },
): Promise<Outcome<DeletionSweepStatus>> {
  const outcome = await callDependency(runtime, operation, () =>
    runtime.publication.recordTombstonePropagation({
      ctx,
      authority,
      wikiId: input.wikiId,
      propagation: input.propagation,
      ...(input.auditRef !== undefined ? { auditRef: input.auditRef } : {}),
    }),
  );
  if (!outcome.ok) {
    return refuse(sanitizeDependencyRefusal(outcome.refusal), {
      ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
      ...(typeof outcome.subject === 'string' ? { subject: outcome.subject } : {}),
    });
  }
  return outcome;
}
