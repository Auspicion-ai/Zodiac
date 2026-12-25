import type {
  OperationContext,
  Outcome,
  SafeLogicalId,
  SafeLogicalRef,
} from '../interface.ts';
import { isSafeLogicalRef, ok, refuse } from '../errors/refusal-mapping.ts';

export class SourceOfferValidator {
  validateRef(
    _ctx: OperationContext,
    ref: string | undefined,
    validatedProfileId?: SafeLogicalId,
  ): Outcome<SafeLogicalRef | undefined> {
    if (ref === undefined) return ok(undefined);
    if (!isSafeLogicalRef(ref)) {
      return refuse<SafeLogicalRef | undefined>('validation_error', {
        field: 'sourceOfferRef',
        ...(validatedProfileId !== undefined ? { subject: validatedProfileId } : {}),
      });
    }
    return ok(ref);
  }
}
