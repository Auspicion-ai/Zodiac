import type { Clock, IdSource, TokenSource } from '../../shared/clock.ts';
import type { PlainObject } from '../../shared/validation.ts';
import { hashPassword, sha256Hex } from '../crypto.ts';
import {
  OperationGuard,
  PROOF_MAX_BYTES,
  refuse,
  readEnum,
  readString,
  SECOND_FACTOR_METHODS,
  type OperationSpec,
} from '../guards.ts';
import type { ComponentLogger } from '../logging/redacted-events.ts';
import { assertOperationActive } from '../operation-scope.ts';
import type {
  OperationContext,
  Outcome,
  SecondFactorMethod,
  SecondFactorProof,
  SecondFactorRecord,
} from '../ports/identity-port.ts';
import type {
  InMemoryControlPlaneStore,
  StoredSecondFactor,
} from '../storage/control-plane.ts';
import type { AccountService } from './accounts.ts';

export interface SecondFactorEnrollmentVerificationInput {
  readonly accountId: string;
  readonly secondFactorId: string;
  readonly method: SecondFactorMethod;
  readonly proof: string;
  readonly now: Date;
}

export type SecondFactorEnrollmentVerificationResult =
  | { readonly ok: true; readonly verifierMaterial: string }
  | { readonly ok: false };

export interface SecondFactorProofVerificationInput {
  readonly accountId: string;
  readonly secondFactorId: string;
  readonly method: SecondFactorMethod;
  readonly proof: string;
  readonly now: Date;
  readonly verifierMaterial: string;
}

export interface SecondFactorVerifier {
  verifyEnrollment(
    input: SecondFactorEnrollmentVerificationInput,
  ): SecondFactorEnrollmentVerificationResult | boolean | Promise<SecondFactorEnrollmentVerificationResult | boolean>;
  verifyProof(input: SecondFactorProofVerificationInput): boolean | Promise<boolean>;
}

export class FailClosedSecondFactorVerifier implements SecondFactorVerifier {
  verifyEnrollment(): SecondFactorEnrollmentVerificationResult {
    return { ok: false };
  }

  verifyProof(): boolean {
    return false;
  }
}

function toPublicSecondFactor(factor: StoredSecondFactor): SecondFactorRecord {
  const { secondFactorId, accountId, method, state, createdAt, revokedAt } = factor;
  return {
    secondFactorId,
    accountId,
    method,
    state,
    createdAt,
    ...(revokedAt !== undefined ? { revokedAt } : {}),
  };
}

function idsOf(ctx: OperationContext): { requestId: string; correlationId: string } {
  return { requestId: ctx.requestId, correlationId: ctx.correlationId };
}

type EnrollParsed = { sessionRef: string; method: SecondFactorMethod; proof: string };
type RevokeParsed = { sessionRef: string; secondFactorId: string };

export class SecondFactorService {
  readonly #store: InMemoryControlPlaneStore;
  readonly #accounts: AccountService;
  readonly #guard: OperationGuard;
  readonly #logger: ComponentLogger;
  readonly #clock: Clock;
  readonly #idSource: IdSource;
  readonly #tokenSource: TokenSource;
  readonly #verifier: SecondFactorVerifier;

  constructor(deps: {
    store: InMemoryControlPlaneStore;
    accounts: AccountService;
    guard: OperationGuard;
    logger: ComponentLogger;
    clock: Clock;
    idSource: IdSource;
    tokenSource: TokenSource;
    verifier?: SecondFactorVerifier;
  }) {
    this.#store = deps.store;
    this.#accounts = deps.accounts;
    this.#guard = deps.guard;
    this.#logger = deps.logger;
    this.#clock = deps.clock;
    this.#idSource = deps.idSource;
    this.#tokenSource = deps.tokenSource;
    this.#verifier = deps.verifier ?? new FailClosedSecondFactorVerifier();
  }

  async enrollSecondFactor(raw: unknown): Promise<Outcome<SecondFactorRecord>> {
    const spec: OperationSpec<PlainObject, EnrollParsed> = {
      allowedKeys: ['ctx', 'sessionRef', 'method', 'proof'],
      requiredKeys: ['ctx', 'sessionRef', 'method', 'proof'],
      validate: (input) => {
        const sessionRef = readString(input, 'sessionRef', { safeId: true, maxBytes: 256 }) as string;
        const method = readEnum<SecondFactorMethod>(input, 'method', SECOND_FACTOR_METHODS) as SecondFactorMethod;
        const proof = readString(input, 'proof', { maxBytes: PROOF_MAX_BYTES }) as string;
        return { sessionRef, method, proof };
      },
    };
    return this.#guard.run('enrollSecondFactor', raw, spec, async (ctx, input) => {
      const now = this.#clock.now();
      const session = await this.#accounts.getActiveSession(input.sessionRef, now);
      if (!session) refuse('unauthenticated', { subject: 'session' });
      assertOperationActive();
      const secondFactorId = this.#idSource.next('factor');
      let enrolled: SecondFactorEnrollmentVerificationResult | boolean;
      try {
        enrolled = await this.#verifier.verifyEnrollment({
          accountId: session.accountId,
          secondFactorId,
          method: input.method,
          proof: input.proof,
          now,
        });
      } catch {
        enrolled = { ok: false };
      }
      assertOperationActive();
      const enrollmentSucceeded =
        typeof enrolled === 'boolean' ? enrolled : enrolled.ok;
      const verifierMaterial =
        typeof enrolled === 'boolean' ? '' : enrolled.ok ? enrolled.verifierMaterial : '';
      if (!enrollmentSucceeded) {
        refuse('validation_error', {
          field: 'proof',
          detail: { reason: 'proof_verification_failed' },
        });
      }
      const verifier =
        input.method === 'recovery_code'
          ? await hashPassword(input.proof, this.#tokenSource)
          : verifierMaterial;
      assertOperationActive();
      const factor: StoredSecondFactor = {
        secondFactorId,
        accountId: session.accountId,
        method: input.method,
        verifier,
        state: 'active',
        createdAt: now.toISOString(),
      };
      this.#store.putSecondFactor(factor);
      this.#logger.audit({
        operation: 'enrollSecondFactor',
        ids: idsOf(ctx),
        subject: secondFactorId,
        detail: { method: input.method, state: 'active' },
      });
      return toPublicSecondFactor(factor);
    });
  }

  async revokeSecondFactor(raw: unknown): Promise<Outcome<SecondFactorRecord>> {
    const spec: OperationSpec<PlainObject, RevokeParsed> = {
      allowedKeys: ['ctx', 'sessionRef', 'secondFactorId'],
      requiredKeys: ['ctx', 'sessionRef', 'secondFactorId'],
      validate: (input) => ({
        sessionRef: readString(input, 'sessionRef', { safeId: true, maxBytes: 256 }) as string,
        secondFactorId: readString(input, 'secondFactorId', { safeId: true, maxBytes: 256 }) as string,
      }),
    };
    return this.#guard.run('revokeSecondFactor', raw, spec, async (ctx, input) => {
      const session = await this.#accounts.getActiveSession(input.sessionRef, this.#clock.now());
      if (!session) refuse('unauthenticated', { subject: 'session' });
      const factor = this.#store.getSecondFactor(input.secondFactorId);
      if (!factor) refuse('validation_error', { field: 'secondFactorId' });
      if (factor.accountId !== session.accountId) {
        refuse('forbidden', { subject: input.secondFactorId });
      }
      if (factor.state === 'revoked') {
        this.#logger.audit({
          operation: 'revokeSecondFactor',
          ids: idsOf(ctx),
          subject: factor.secondFactorId,
          detail: { state: 'revoked', idempotent: true },
        });
        return toPublicSecondFactor(factor);
      }
      const updated: StoredSecondFactor = {
        ...factor,
        state: 'revoked',
        revokedAt: this.#clock.now().toISOString(),
      };
      this.#store.putSecondFactor(updated);
      this.#logger.audit({
        operation: 'revokeSecondFactor',
        ids: idsOf(ctx),
        subject: factor.secondFactorId,
        detail: { state: 'revoked' },
      });
      return toPublicSecondFactor(updated);
    });
  }

  async verifyOwnerSecondFactor(
    accountId: string,
    proof: SecondFactorProof | undefined,
    now: Date,
  ): Promise<{
    readonly secondFactorId: string;
    readonly accountId: string;
    readonly method: SecondFactorMethod;
    readonly proofDigest: string;
  }> {
    if (!proof || typeof proof.proof !== 'string' || proof.proof.length === 0) {
      refuse('escrow_factor_required', { field: 'secondFactor' });
    }
    const factors = this.#store.listSecondFactorsByAccount(accountId);
    const proofDigest = sha256Hex(
      `used-proof:${accountId}:${proof.method}:${proof.proof}`,
    );
    for (const factor of factors) {
      if (factor.state !== 'active') continue;
      if (factor.method !== proof.method) continue;
      assertOperationActive();
      let verified: boolean;
      try {
        if (typeof this.#verifier.verifyProof !== 'function') {
          verified = false;
        } else {
          verified = await this.#verifier.verifyProof({
            accountId,
            secondFactorId: factor.secondFactorId,
            method: factor.method,
            proof: proof.proof,
            now,
            verifierMaterial: factor.verifier,
          });
        }
      } catch {
        verified = false;
      }
      assertOperationActive();
      if (!verified) continue;
      if (this.#store.isSecondFactorProofUsed(accountId, proof.method, proofDigest, now)) {
        refuse('escrow_factor_required', {
          field: 'secondFactor',
          detail: { reason: 'proof_replayed' },
        });
      }
      return {
        secondFactorId: factor.secondFactorId,
        accountId,
        method: proof.method,
        proofDigest,
      };
    }
    refuse('escrow_factor_required', { field: 'secondFactor' });
  }

  consumeProof(result: {
    readonly secondFactorId: string;
    readonly accountId: string;
    readonly method: SecondFactorMethod;
    readonly proofDigest: string;
  }): void {
    assertOperationActive();
    if (
      !this.#store.consumeSecondFactorProof(
        result.accountId,
        result.method,
        result.proofDigest,
        this.#clock.now(),
      )
    ) {
      refuse('escrow_factor_required', {
        field: 'secondFactor',
        detail: { reason: 'proof_replayed' },
      });
    }
  }
}
