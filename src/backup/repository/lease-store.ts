import type {
  BackupRefusalName,
  Outcome,
  RepositoryId,
} from '../ports/backup-repository-port.ts';
import { okOutcome, refuseBackup } from '../errors/refusal-mapping.ts';

export interface RepositoryLease {
  readonly repositoryId: RepositoryId;
  readonly holderId: string;
  readonly fencingToken: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
}

export interface RepositoryLeaseStore {
  acquire(input: {
    readonly repositoryId: RepositoryId;
    readonly operation: string;
    readonly holderId: string;
    readonly ttlSeconds: number;
    readonly now: string;
    // Same-holder reacquire is only granted with the explicit current fencing
    // token (lease id); otherwise it is a conflict like any other holder.
    readonly resumeFencingToken?: string;
    readonly signal?: AbortSignal;
  }): Promise<Outcome<RepositoryLease>>;
  renew(
    lease: RepositoryLease,
    now: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Outcome<RepositoryLease>>;
  release(
    lease: RepositoryLease,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Outcome<true>>;
  isCurrent(
    lease: RepositoryLease,
    now?: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Outcome<boolean>>;
}

export interface LeaseRecord {
  readonly repositoryId: RepositoryId;
  readonly holderId: string;
  readonly fencingToken: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly operation: string;
}

interface RepositoryLeaseSlot {
  active: LeaseRecord | null;
  tokenCounter: number;
}

// Durable backing store shared by independent lease-store instances (simulating
// separate worker processes). Process memory is not the source of truth.
export class InMemoryLeaseBacking {
  readonly #slots = new Map<string, RepositoryLeaseSlot>();

  #slot(repositoryId: RepositoryId): RepositoryLeaseSlot {
    let slot = this.#slots.get(repositoryId);
    if (!slot) {
      slot = { active: null, tokenCounter: 0 };
      this.#slots.set(repositoryId, slot);
    }
    return slot;
  }

  nextToken(repositoryId: RepositoryId): string {
    const slot = this.#slot(repositoryId);
    slot.tokenCounter += 1;
    return `fence-${String(slot.tokenCounter).padStart(6, '0')}`;
  }

  setTokenCounterForTests(repositoryId: RepositoryId, counter: number): void {
    if (!Number.isInteger(counter) || counter < 0) throw new Error('invalid token counter');
    this.#slot(repositoryId).tokenCounter = counter;
  }

  getActive(repositoryId: RepositoryId): LeaseRecord | null {
    return this.#slot(repositoryId).active;
  }

  setActive(repositoryId: RepositoryId, record: LeaseRecord | null): void {
    this.#slot(repositoryId).active = record;
  }

  snapshot(repositoryId: RepositoryId): { readonly tokenCounter: number; readonly active: LeaseRecord | null } {
    const slot = this.#slot(repositoryId);
    return { tokenCounter: slot.tokenCounter, active: slot.active ? { ...slot.active } : null };
  }
}

export class InMemoryRepositoryLeaseStore implements RepositoryLeaseStore {
  readonly #backing: InMemoryLeaseBacking;

  constructor(backing: InMemoryLeaseBacking = new InMemoryLeaseBacking()) {
    this.#backing = backing;
  }

  get backing(): InMemoryLeaseBacking {
    return this.#backing;
  }

  async acquire(input: {
    readonly repositoryId: RepositoryId;
    readonly operation: string;
    readonly holderId: string;
    readonly ttlSeconds: number;
    readonly now: string;
    readonly resumeFencingToken?: string;
    readonly signal?: AbortSignal;
  }): Promise<Outcome<RepositoryLease>> {
    if (input.signal?.aborted === true) return refuseBackup('upstream_unavailable');
    if (
      input.resumeFencingToken !== undefined &&
      !isValidFencingToken(input.resumeFencingToken)
    ) {
      return refuseBackup('snapshot_conflict');
    }
    const ttlSeconds = input.ttlSeconds;
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      return refuseBackup('internal_error');
    }
    const nowMs = Date.parse(input.now);
    if (!Number.isFinite(nowMs)) return refuseBackup('internal_error');
    const active = this.#backing.getActive(input.repositoryId);
    if (active !== null) {
      const activeMs = Date.parse(active.expiresAt);
      if (Number.isFinite(activeMs) && activeMs > nowMs) {
        if (
          input.resumeFencingToken !== undefined &&
          active.holderId === input.holderId &&
          active.fencingToken === input.resumeFencingToken
        ) {
          return okOutcome(leaseFromRecord(active));
        }
        return refuseBackup('snapshot_conflict');
      }
    }
    // Expired lease takeover or fresh acquire gets a strictly greater token.
    const token = this.#backing.nextToken(input.repositoryId);
    const record: LeaseRecord = {
      repositoryId: input.repositoryId,
      holderId: input.holderId,
      fencingToken: token,
      acquiredAt: input.now,
      expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
      operation: input.operation,
    };
    this.#backing.setActive(input.repositoryId, record);
    return okOutcome(leaseFromRecord(record));
  }

  async renew(
    lease: RepositoryLease,
    now: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Outcome<RepositoryLease>> {
    if (options.signal?.aborted === true) return refuseBackup('upstream_unavailable');
    if (!isValidFencingToken(lease.fencingToken)) {
      return refuseBackup('snapshot_conflict');
    }
    const active = this.#backing.getActive(lease.repositoryId);
    if (!matchesLease(active, lease)) {
      return refuseBackup('snapshot_conflict');
    }
    const nowMs = Date.parse(now);
    const activeMs = Date.parse(active.expiresAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(activeMs) || activeMs <= nowMs) {
      return refuseBackup('snapshot_conflict');
    }
    const renewed: LeaseRecord = {
      ...active,
      expiresAt: new Date(nowMs + (activeMs - Date.parse(active.acquiredAt))).toISOString(),
    };
    this.#backing.setActive(lease.repositoryId, renewed);
    return okOutcome(leaseFromRecord(renewed));
  }

  async release(
    lease: RepositoryLease,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Outcome<true>> {
    if (options.signal?.aborted === true) return refuseBackup('upstream_unavailable');
    if (!isValidFencingToken(lease.fencingToken)) {
      return refuseBackup('snapshot_conflict');
    }
    const active = this.#backing.getActive(lease.repositoryId);
    if (!matchesLease(active, lease)) {
      return refuseBackup('snapshot_conflict');
    }
    this.#backing.setActive(lease.repositoryId, null);
    return okOutcome(true);
  }

  async isCurrent(
    lease: RepositoryLease,
    now?: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Outcome<boolean>> {
    if (options.signal?.aborted === true) return okOutcome(false);
    if (!isValidFencingToken(lease.fencingToken)) return okOutcome(false);
    const active = this.#backing.getActive(lease.repositoryId);
    if (!matchesLease(active, lease)) return okOutcome(false);
    if (now !== undefined) {
      const nowMs = Date.parse(now);
      const expiresMs = Date.parse(active.expiresAt);
      if (!Number.isFinite(nowMs) || !Number.isFinite(expiresMs) || expiresMs <= nowMs) {
        return okOutcome(false);
      }
    }
    return okOutcome(true);
  }
}

function leaseFromRecord(record: LeaseRecord): RepositoryLease {
  return {
    repositoryId: record.repositoryId,
    holderId: record.holderId,
    fencingToken: record.fencingToken,
    acquiredAt: record.acquiredAt,
    expiresAt: record.expiresAt,
  };
}

function matchesLease(
  active: LeaseRecord | null,
  lease: RepositoryLease,
): active is LeaseRecord {
  return (
    active !== null &&
    active.repositoryId === lease.repositoryId &&
    active.holderId === lease.holderId &&
    active.fencingToken === lease.fencingToken
  );
}

export const FENCING_TOKEN_PATTERN = /^fence-(\d+)$/;

export interface FencingTokenParse {
  readonly valid: boolean;
  readonly sequence: number;
}

export function parseFencingToken(token: string): FencingTokenParse {
  if (typeof token !== 'string') return { valid: false, sequence: Number.NaN };
  const match = FENCING_TOKEN_PATTERN.exec(token);
  if (!match || match[1] === undefined) return { valid: false, sequence: Number.NaN };
  const sequence = Number(match[1]);
  if (!Number.isFinite(sequence) || sequence < 1) {
    return { valid: false, sequence: Number.NaN };
  }
  return { valid: true, sequence };
}

export function isValidFencingToken(token: string): boolean {
  return parseFencingToken(token).valid;
}

export function parseFencingTokenSequence(token: string): number {
  return parseFencingToken(token).sequence;
}

export function isFencingTokenOlder(candidate: string, committed: string): boolean {
  const candidateParsed = parseFencingToken(candidate);
  const committedParsed = parseFencingToken(committed);
  // Non-numeric/opaque tokens are not comparable and are rejected fail-closed.
  if (!candidateParsed.valid || !committedParsed.valid) return true;
  return candidateParsed.sequence < committedParsed.sequence;
}

export function mapLeaseConflictField(operation: string): string {
  if (operation === 'writeSnapshot') return 'expectedPreviousSnapshotId';
  if (operation === 'pruneSnapshots') return 'expectedLatestSnapshotId';
  return 'snapshotId';
}

export function mapLeaseRefusal(
  operation: string,
  refusal: BackupRefusalName,
): { readonly refusal: BackupRefusalName; readonly field?: string } {
  if (refusal === 'snapshot_conflict') {
    return { refusal, field: mapLeaseConflictField(operation) };
  }
  return { refusal };
}
