import type {
  OperationContext,
  Outcome,
  RestorePostureDeclaration,
  SafeLogicalId,
} from '../interface.ts';
import { isPlainObject } from '../../shared/validation.ts';
import { ok, refuse } from '../errors/refusal-mapping.ts';

function hasOnlyPostureKeys(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(obj).every((key) => keys.includes(key));
}

export class RestorePostureValidator {
  validate(
    _ctx: OperationContext,
    posture: RestorePostureDeclaration | undefined,
    subject?: SafeLogicalId,
  ): Outcome<RestorePostureDeclaration> {
    const base = subject !== undefined ? { subject } : {};
    if (!isPlainObject(posture)) {
      return refuse<RestorePostureDeclaration>('validation_error', {
        field: 'restorePosture',
        ...base,
      });
    }
    const raw = posture as unknown as Record<string, unknown>;
    if (!hasOnlyPostureKeys(raw, ['scope', 'quarantineOnRestore', 'missingAclReads'])) {
      const extra = Object.keys(raw).find(
        (key) => !['scope', 'quarantineOnRestore', 'missingAclReads'].includes(key),
      );
      return refuse<RestorePostureDeclaration>('validation_error', {
        field: extra !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(extra) ? `restorePosture.${extra}` : 'restorePosture',
        ...base,
      });
    }
    if (raw.scope !== 'whole_store_only') {
      return refuse<RestorePostureDeclaration>('validation_error', {
        field: 'restorePosture.scope',
        ...base,
      });
    }
    if (raw.quarantineOnRestore !== true) {
      return refuse<RestorePostureDeclaration>('validation_error', {
        field: 'restorePosture.quarantineOnRestore',
        ...base,
      });
    }
    if (raw.missingAclReads !== 'private') {
      return refuse<RestorePostureDeclaration>('validation_error', {
        field: 'restorePosture.missingAclReads',
        ...base,
      });
    }
    return ok({
      scope: 'whole_store_only',
      quarantineOnRestore: true,
      missingAclReads: 'private',
    });
  }
}
