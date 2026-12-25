import type {
  EscrowRelease,
  KeyCustodyPort,
  KeyRecord,
  OperationContext,
  Outcome,
  ResolvedAuthority,
  SecondFactorProof,
} from '../interface.ts';
import { REQUEST_TIMEOUT_MS, type OperationDeadline } from '../bounds/limits.ts';
import { callPortOutcome } from '../authority/authority-gate.ts';

export class KeyCustodyGate {
  readonly #keyCustody: KeyCustodyPort;
  readonly #timeoutMs: number;

  constructor(keyCustody: KeyCustodyPort, timeoutMs: number = REQUEST_TIMEOUT_MS) {
    this.#keyCustody = keyCustody;
    this.#timeoutMs = timeoutMs;
  }

  getKeyRecord(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    deadline?: OperationDeadline,
  ): Promise<Outcome<KeyRecord>> {
    return callPortOutcome(
      () => this.#keyCustody.getKeyRecord({ ctx, authority }),
      this.#timeoutMs,
      'key',
      deadline,
    );
  }

  releaseEscrowKey(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    secondFactor?: SecondFactorProof,
    deadline?: OperationDeadline,
  ): Promise<Outcome<EscrowRelease>> {
    return callPortOutcome(
      () =>
        this.#keyCustody.releaseEscrowKey({
          ctx,
          authority,
          ...(secondFactor !== undefined ? { secondFactor } : {}),
        }),
      this.#timeoutMs,
      'key',
      deadline,
    );
  }
}
