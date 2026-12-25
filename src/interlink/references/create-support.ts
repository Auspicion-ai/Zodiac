import type { OperationContext, ResolvedAuthority } from '../../identity-tenancy/ports/identity-port.ts';
import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { OperationReporter } from '../logging/redacted-events.ts';
import type {
  InterlinkRefusalName,
  Outcome,
  TargetEndAccess,
} from '../ports/interlink-port.ts';
import { sanitizeDependencyRefusal } from '../errors/refusal-mapping.ts';
import { refusedBy } from '../errors/operation-support.ts';
import { authorizeSourceAction } from '../authority/access-gate.ts';
import {
  checkAuthorityPublicationGate,
  checkTargetPublicationGate,
} from '../publication/publication-gate.ts';
import { checkDurableEnd, checkDurableEndForTarget } from '../publication/durable-tombstone.ts';
import { isRemoteTarget } from './reference-checks.ts';
import type { CapabilityVerifyService } from '../capabilities/verify-service.ts';

export interface CreateCheckInput {
  readonly ctx: OperationContext;
  readonly authority: ResolvedAuthority;
  readonly sourceWikiId: string;
  readonly targetWikiId: string;
  readonly targetTenantId?: string;
  readonly targetAccess?: TargetEndAccess;
}

function mapGateRefusal(
  refusal: InterlinkRefusalName,
  field: string | undefined,
  subject: string,
): { readonly refusal: InterlinkRefusalName; readonly field?: string; readonly subject: string } {
  const sanitized = sanitizeDependencyRefusal(refusal);
  if (sanitized === 'wiki_not_found' || sanitized === 'not_published') {
    return { refusal: 'not_published', subject };
  }
  if (sanitized === 'encryption_lift_required') {
    return { refusal: 'encryption_lift_required', subject };
  }
  if (sanitized === 'upstream_unavailable') {
    return { refusal: 'upstream_unavailable', subject };
  }
  return {
    refusal: sanitized,
    subject,
    ...(field !== undefined ? { field } : {}),
  };
}

export async function runCreatePrechecks(
  runtime: InterlinkRuntime,
  reporter: OperationReporter,
  verifyService: CapabilityVerifyService,
  input: CreateCheckInput,
): Promise<Outcome<{ readonly remote: boolean }>> {
  if (input.authority.wikiId !== input.sourceWikiId) {
    return refusedBy(reporter, 'wiki_not_found', { subject: 'sourceWikiId' });
  }
  if (input.targetAccess?.mode === 'capability') {
    return refusedBy(reporter, 'validation_error', { field: 'targetAccess' });
  }
  const auth = await authorizeSourceAction(
    runtime,
    reporter.operation,
    input.ctx,
    input.authority,
    'wiki.write',
    input.sourceWikiId,
    'sourceWikiId',
  );
  if (!auth.ok) {
    return refusedBy(reporter, auth.refusal, {
      subject: auth.subject,
      ...(auth.field !== undefined ? { field: auth.field } : {}),
    });
  }

  if (input.targetAccess?.mode === 'authority') {
    const targetAuthority = input.targetAccess.authority;
    if (targetAuthority.wikiId !== input.targetWikiId) {
      return refusedBy(reporter, 'wiki_not_found', { subject: 'targetWikiId' });
    }
    if (
      input.targetTenantId !== undefined &&
      targetAuthority.tenantId !== input.targetTenantId
    ) {
      return refusedBy(reporter, 'wiki_not_found', { subject: 'targetWikiId' });
    }
    if (targetAuthority.encryptionLevel !== 'public') {
      return refusedBy(reporter, 'encryption_lift_required', { subject: 'targetWikiId' });
    }
  }

  const remote = isRemoteTarget(input.targetTenantId, input.authority.tenantId);

  const sourceGate = await checkAuthorityPublicationGate(
    runtime,
    reporter.operation,
    input.ctx,
    input.authority,
    input.sourceWikiId,
    'reference',
  );
  if (!sourceGate.ok) {
    const mapped = mapGateRefusal(
      sourceGate.refusal,
      typeof sourceGate.field === 'string' ? sourceGate.field : undefined,
      'sourceWikiId',
    );
    return refusedBy(reporter, mapped.refusal, {
      subject: mapped.subject,
      ...(mapped.field !== undefined ? { field: mapped.field } : {}),
    });
  }

  const targetGate = await checkTargetPublicationGate(
    runtime,
    reporter.operation,
    input.ctx,
    input.targetWikiId,
    'reference',
    remote,
  );
  if (!targetGate.ok) {
    const mapped = mapGateRefusal(
      targetGate.refusal,
      typeof targetGate.field === 'string' ? targetGate.field : undefined,
      'targetWikiId',
    );
    return refusedBy(reporter, mapped.refusal, {
      subject: mapped.subject,
      ...(mapped.field !== undefined ? { field: mapped.field } : {}),
    });
  }

  const sourceTombstone = await checkDurableEnd(
    runtime,
    reporter.operation,
    input.ctx,
    input.sourceWikiId,
  );
  if (!sourceTombstone.ok) {
    if (sourceTombstone.refusal === 'not_published') {
      return refusedBy(reporter, 'not_published', { subject: 'sourceWikiId' });
    }
    return refusedBy(reporter, sourceTombstone.refusal, {
      subject: 'sourceWikiId',
      ...(sourceTombstone.field !== undefined ? { field: sourceTombstone.field } : {}),
    });
  }

  const targetTombstone = await checkDurableEndForTarget(
    runtime,
    reporter.operation,
    input.ctx,
    input.targetWikiId,
    remote,
    input.targetTenantId,
  );
  if (!targetTombstone.ok) {
    if (targetTombstone.refusal === 'not_published') {
      return refusedBy(reporter, 'not_published', { subject: 'targetWikiId' });
    }
    if (targetTombstone.refusal === 'encryption_lift_required') {
      return refusedBy(reporter, 'encryption_lift_required', { subject: 'targetWikiId' });
    }
    return refusedBy(reporter, targetTombstone.refusal, {
      subject: 'targetWikiId',
      ...(targetTombstone.field !== undefined ? { field: targetTombstone.field } : {}),
    });
  }

  return { ok: true, value: { remote } };
}


