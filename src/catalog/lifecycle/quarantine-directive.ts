import type { RestoreQuarantineDirective } from '../ports/catalog-port.ts';
import type { StoredClosure, StoredQuarantine } from '../storage/tenant-db.ts';

export function buildDirectiveQuarantineState(input: {
  readonly directive: RestoreQuarantineDirective;
  readonly now: string;
  readonly existing?: StoredQuarantine | null;
}): StoredQuarantine {
  if (
    input.existing &&
    input.existing.state === 'quarantined' &&
    input.existing.directiveId === input.directive.directiveId
  ) {
    return input.existing;
  }
  return {
    state: 'quarantined',
    directiveId: input.directive.directiveId,
    restoreId: input.directive.restoreId,
    since: input.now,
    ...(input.directive.sourceWatermark !== undefined
      ? { sourceWatermark: input.directive.sourceWatermark }
      : {}),
    ...(input.directive.restoreRef !== undefined
      ? { restoreRef: input.directive.restoreRef }
      : {}),
  };
}

export function buildDirectiveClosure(input: {
  readonly directive: RestoreQuarantineDirective;
  readonly now: string;
}): StoredClosure {
  return {
    closed: true,
    reason: 'quarantined',
    reference: input.directive.directiveId,
    updatedAt: input.now,
  };
}

export function directiveRestoreReference(directive: RestoreQuarantineDirective): string {
  return `restore:${directive.restoreId}`;
}
