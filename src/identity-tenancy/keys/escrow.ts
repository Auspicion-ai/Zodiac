import type { Clock } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import {
  OperationGuard,
  refuse,
  validateAuthority,
  validateSecondFactorProof,
  type FaultInjector,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import type {
  OperationContext,
  Outcome,
  ResolvedAuthority,
  SecondFactorProof,
} from '../ports/identity-port.ts';
import type { EscrowRelease } from '../ports/key-custody-port.ts';
import type { InMemoryControlPlaneStore } from '../storage/control-plane.ts';
import type { Authorizer } from '../authority/authorizer.ts';
import type { SecondFactorService } from '../auth/second-factor.ts';

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

type ReleaseParsed = { authority: ResolvedAuthority; secondFactor?: SecondFactorProof };

export class EscrowService {
  readonly #store: InMemoryControlPlaneStore;
  readonly #authorizer: Authorizer;
  readonly #secondFactors: SecondFactorService;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #faults: FaultInjector;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    authorizer: Authorizer;
    secondFactors: SecondFactorService;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    faults: FaultInjector;
  }) {
    this.#store = deps.store;
    this.#authorizer = deps.authorizer;
    this.#secondFactors = deps.secondFactors;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#faults = deps.faults;
  }

  async releaseEscrowKey(raw: unknown): Promise<Outcome<EscrowRelease>> {
    const spec: OperationSpec<PlainObject, ReleaseParsed> = {
      allowedKeys: ['ctx', 'authority', 'secondFactor'],
      requiredKeys: ['ctx', 'authority'],
      validate: (input) => {
        const authority = validateAuthority(input, 'authority');
        const secondFactor = validateSecondFactorProof(input, 'secondFactor', false);
        return {
          authority,
          ...(secondFactor !== undefined ? { secondFactor } : {}),
        };
      },
    };
    return this.#guard.run('releaseEscrowKey', raw, spec, async (ctx, input) => {
      const effective = await this.#authorizer.requireOwner(input.authority, 'key.recover', {
        allowDeletedWiki: true,
      });
      const key = this.#store.getKeyRecord(effective.stored.wikiId);
      if (!key) {
        refuse('key_unavailable', { subject: effective.stored.wikiId });
      }
      if (key.state !== 'active' || key.level !== 'client_escrow_wrapped' || !key.escrowPresent) {
        refuse('key_unavailable', { subject: key.keyId, detail: { wikiId: key.wikiId, state: key.state, level: key.level } });
      }
      const blob = this.#store.getEscrowBlob(key.keyId);
      if (blob === undefined || blob.length === 0) {
        refuse('key_unavailable', { subject: key.keyId, detail: { reason: 'missing_escrow_blob' } });
      }
      const now = this.#clock.now();
      const proofResult = await this.#secondFactors.verifyOwnerSecondFactor(
        effective.stored.accountId,
        input.secondFactor,
        now,
      );
      if (this.#faults.shouldFail('fault.identity.key_unwrap', 'releaseEscrowKey')) {
        refuse('key_unavailable', { detail: { faultPoint: 'fault.identity.key_unwrap' } });
      }
      this.#secondFactors.consumeProof(proofResult);
      this.#logger.audit({
        operation: 'releaseEscrowKey',
        ids: idsOf(ctx),
        subject: key.keyId,
        detail: { wikiId: key.wikiId, level: key.level, released: true },
      });
      return {
        keyId: key.keyId,
        wikiId: key.wikiId,
        level: 'client_escrow_wrapped',
        wrappedKey: blob,
        releasedAt: now.toISOString(),
      };
    });
  }
}
