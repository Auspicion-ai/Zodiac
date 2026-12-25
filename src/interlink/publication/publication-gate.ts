import type { OperationContext, ResolvedAuthority } from '../../identity-tenancy/ports/identity-port.ts';
import type {
  FeedBaseline,
  PublicationGateDecision,
  PublicationGatePath,
  PublicPublicationGatePath,
  PublishedChangeBatch,
} from '../../publication/ports/publication-port.ts';
import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { InterlinkRefusalName, Outcome, PublishedCursor } from '../ports/interlink-port.ts';
import { callDependency } from '../errors/operation-support.ts';
import { refuse, sanitizeDependencyRefusal } from '../errors/refusal-mapping.ts';

export const PUBLIC_PUBLICATION_GATE_PATHS: readonly PublicPublicationGatePath[] = [
  'searchability',
  'reference',
  'citation',
  'vector_egress',
];

export function isPublicPublicationGatePath(value: unknown): value is PublicPublicationGatePath {
  return (
    value === 'searchability' ||
    value === 'reference' ||
    value === 'citation' ||
    value === 'vector_egress'
  );
}

function normalizeGateOutcome(
  outcome: Outcome<PublicationGateDecision>,
): Outcome<PublicationGateDecision> {
  if (outcome.ok) return outcome;
  return refuse(sanitizeDependencyRefusal(outcome.refusal), {
    ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
  });
}

export async function checkAuthorityPublicationGate(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  authority: ResolvedAuthority,
  wikiId: string,
  path: PublicationGatePath,
): Promise<Outcome<PublicationGateDecision>> {
  const outcome = await callDependency(runtime, operation, () =>
    runtime.publication.checkPublicationGate({ ctx, authority, wikiId, path }),
  );
  return normalizeGateOutcome(outcome);
}

export type SourceGateCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: 'closed';
      readonly subject: string;
    }
  | {
      readonly ok: false;
      readonly kind: 'refusal';
      readonly refusal: InterlinkRefusalName;
      readonly field?: string;
      readonly subject: string;
    };

export async function checkSourceEncryptionGate(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  authority: ResolvedAuthority,
  wikiId: string,
  encryptionSubject: string,
  refusalSubject: string = encryptionSubject,
): Promise<SourceGateCheck> {
  const gate = await checkAuthorityPublicationGate(
    runtime,
    operation,
    ctx,
    authority,
    wikiId,
    'reference',
  );
  if (!gate.ok) {
    const refusal = sanitizeDependencyRefusal(gate.refusal);
    if (refusal === 'not_published' || refusal === 'wiki_not_found') {
      return { ok: false, kind: 'closed', subject: refusalSubject };
    }
    if (refusal === 'encryption_lift_required') {
      return {
        ok: false,
        kind: 'refusal',
        refusal: 'encryption_lift_required',
        subject: encryptionSubject,
      };
    }
    return {
      ok: false,
      kind: 'refusal',
      refusal,
      ...(typeof gate.field === 'string' ? { field: gate.field } : {}),
      subject: refusalSubject,
    };
  }
  return { ok: true };
}

export async function checkTargetPublicationGate(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  targetWikiId: string,
  path: PublicPublicationGatePath,
  remote: boolean,
): Promise<Outcome<PublicationGateDecision>> {
  if (!isPublicPublicationGatePath(path)) {
    return refuse('validation_error', { field: 'path' });
  }
  const outcome = await callDependency(runtime, operation, () =>
    remote
      ? runtime.transport.checkPublicGate({ ctx, targetWikiId, path })
      : runtime.publication.checkPublicPublicationGate({ ctx, wikiId: targetWikiId, path }),
  );
  return normalizeGateOutcome(outcome);
}

export async function pullPublicationChanges(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  authority: ResolvedAuthority,
  wikiId: string,
  since: PublishedCursor | null,
  limit: number,
): Promise<Outcome<PublishedChangeBatch>> {
  const outcome = await callDependency(runtime, operation, () =>
    runtime.publication.pullPublishedChanges({
      ctx,
      authority,
      wikiId,
      ...(since !== null ? { since } : {}),
      limit,
    }),
  );
  if (!outcome.ok) {
    return refuse(sanitizeDependencyRefusal(outcome.refusal), {
      ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
    });
  }
  return outcome;
}

export async function resyncPublicationFeed(
  runtime: InterlinkRuntime,
  operation: string,
  ctx: OperationContext,
  authority: ResolvedAuthority,
  wikiId: string,
): Promise<Outcome<FeedBaseline>> {
  const outcome = await callDependency(runtime, operation, () =>
    runtime.publication.resyncPublishedFeed({ ctx, authority, wikiId }),
  );
  if (!outcome.ok) {
    return refuse(sanitizeDependencyRefusal(outcome.refusal), {
      ...(typeof outcome.field === 'string' ? { field: outcome.field } : {}),
    });
  }
  return outcome;
}
