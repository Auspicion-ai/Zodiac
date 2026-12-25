/*
 * Backup repository adapter seam (D-09 / D-28).
 *
 * The public BackupRepositoryPort never talks to storage directly. It calls a
 * BackupRepositoryEngineAdapter through this module. The production adapter
 * must embed rustic_core and speak the restic repository format so stock
 * `restic` can inspect and restore snapshots, with client-side encryption and
 * mandatory content-defined chunking (D-09), per-wiki repository key material
 * supplied by KeyCustodyPort (D-28), atomic snapshot commit under a durable
 * lease/fencing token, physical prune/repack/residue verification and
 * whole-store restore staging/activation.
 *
 * Adapter contract highlights:
 * - beginWrite() stages content-defined chunks and an encrypted manifest in
 *   hidden staging; nothing is visible to list/verify/restore until
 *   commitSnapshot() succeeds atomically. abort() discards staging.
 * - commitSnapshot() validates the caller's durable lease/fencing token
 *   (through fenceCheck and the monotonic per-repository fence), validates the
 *   explicit base precondition, checks fault.backup.repository_write, and
 *   atomically commits the restic-format snapshot document, manifest, chunk
 *   references and commit index entry. A fault/conflict/commit failure leaves
 *   no partial snapshot visible and never returns success.
 * - findSnapshot/listCommittedSnapshots/resolveRestorePlan expose only
 *   committed metadata and never require key capability issuance/redeem, so
 *   D-27 system restore authorization can resolve exact affectedWikiIds before
 *   any key operation.
 * - verifyIntegrity() validates ciphertext/chunk digests and decrypts with the
 *   supplied in-process key material; manifest semantic validation and
 *   expected-provenance comparison are performed by the caller with
 *   ProvenanceManifestCodec so exact refusal fields are preserved.
 * - restoreWholeStore() stages a decrypted whole-store target that is invisible
 *   until activateRestore() is called after the durable restore record and
 *   quarantine directive commit; discardRestore() cleans uncommitted staging.
 * - deleteSnapshotsAndRepack() physically removes snapshot references and
 *   unreferenced chunks/variants, preserves any chunk variant still referenced
 *   by a retained snapshot (including another wiki's shared chunk), verifies
 *   residue and records repack evidence.
 * - rotateRepositoryKeyGeneration() records repository key-generation rotation
 *   evidence under the lease after the D-17 retention window.
 *
 * The in-memory reference adapter below is deterministic and models the
 * contract for unit tests with fixture hooks/tamper helpers. It does NOT
 * execute stock `restic` or `rustic_core`; real stock-restic oracle execution
 * is an explicitly tracked adapter gap (see tests/backup/COVERAGE.md).
 */

import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import type {
  BackupClock,
  BackupOperationName,
  BackupRefusalName,
  CanonicalBackupFaultPoint,
  ExportProvenance,
  FaultInjector,
  OperationContext,
  Outcome,
  RepositoryId,
  RepositoryKeyMaterial,
  ResolvedAuthority,
  SnapshotId,
  SnapshotProvenanceManifest,
} from '../ports/backup-repository-port.ts';
import type { RepositoryBinding } from './repository-binding.ts';
import type { RepositoryLease, RepositoryLeaseStore } from './lease-store.ts';
import { isFencingTokenOlder, isValidFencingToken } from './lease-store.ts';
import type { ValidatedSnapshotContent } from '../snapshots/provenance-manifest.ts';
import {
  canonicalJsonStringify,
  clonePlain,
} from '../snapshots/provenance-manifest.ts';
import type { CommittedSnapshotSummary } from '../snapshots/concurrency-fence.ts';
import { okOutcome, refuseBackup } from '../errors/refusal-mapping.ts';

export type EngineCallContext = {
  readonly operation: BackupOperationName;
  readonly signal?: AbortSignal;
};

export type FenceCheck = (lease: RepositoryLease) => Promise<boolean>;

export interface RestoreTarget {
  readonly targetRef: string; // opaque staging/target reference; never a raw host path
}

export interface ResticSnapshotDocument {
  readonly time: string;
  readonly parent: string | null;
  readonly tree: string;
  readonly paths: readonly string[];
  readonly hostname: string;
  readonly username: string;
  readonly uid: number;
  readonly gid: number;
  readonly tags: readonly string[];
  readonly program_version: string;
}

export interface StagedWrite {
  readonly snapshotId: SnapshotId;
  readonly manifest: SnapshotProvenanceManifest;
  abort(): Promise<void>;
}

export interface AdapterCapabilities {
  readonly engine: 'in-memory-reference' | 'rustic-core';
  readonly referenceOnly: boolean;
  readonly productionReady: boolean;
  readonly embeddedRusticCore: boolean;
  readonly stockResticOracleVerified: boolean;
  readonly s3BackendFixtureVerified: boolean;
}

export const IN_MEMORY_REFERENCE_CAPABILITIES: AdapterCapabilities = Object.freeze({
  engine: 'in-memory-reference',
  referenceOnly: true,
  productionReady: false,
  embeddedRusticCore: false,
  stockResticOracleVerified: false,
  s3BackendFixtureVerified: false,
});

// Tracked release gates for claiming production restic compatibility.
export const BACKUP_ADAPTER_RELEASE_GATES = Object.freeze([
  'embedded-rustic-core-adapter',
  'stock-restic-inspect-restore-oracle',
  's3-compatible-backend-fixture-parity',
]);

export interface BackupRepositoryEngineAdapter {
  readonly capabilities: AdapterCapabilities;
  beginWrite(
    binding: RepositoryBinding,
    manifest: SnapshotProvenanceManifest,
    content: ValidatedSnapshotContent,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
    snapshotId: SnapshotId,
  ): Promise<Outcome<StagedWrite>>;

  commitSnapshot(
    binding: RepositoryBinding,
    staged: StagedWrite,
    lease: RepositoryLease,
    expectedPreviousSnapshotId: SnapshotId | null | undefined,
    call: EngineCallContext,
    fenceCheck?: FenceCheck,
  ): Promise<Outcome<{ readonly snapshotId: SnapshotId; readonly artifactDigest: string }>>;

  findSnapshot(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    authority: ResolvedAuthority,
    call: EngineCallContext,
  ): Promise<Outcome<CommittedSnapshotSummary>>;

  readSnapshot(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
  ): Promise<Outcome<{ readonly manifest: unknown; readonly content: ValidatedSnapshotContent }>>;

  listCommittedSnapshots(
    binding: RepositoryBinding,
    wikiId: string,
    call: EngineCallContext,
  ): Promise<Outcome<readonly CommittedSnapshotSummary[]>>;

  enumerateSnapshotsForWiki(
    binding: RepositoryBinding,
    wikiId: string,
    call: EngineCallContext,
  ): Promise<Outcome<readonly CommittedSnapshotSummary[]>>;

  resolveRestorePlan(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    authority: ResolvedAuthority,
    call: EngineCallContext,
  ): Promise<
    Outcome<{
      readonly affectedWikiIds: readonly string[];
      readonly manifest: unknown;
      readonly documentManifest: unknown;
    }>
  >;

  verifyIntegrity(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
  ): Promise<
    Outcome<{
      readonly manifest: unknown;
      readonly documentManifest: unknown;
      readonly artifactDigest: string;
      readonly manifestChunkMatches: boolean;
    }>
  >;

  restoreWholeStore(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    target: RestoreTarget,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
  ): Promise<
    Outcome<{
      readonly restoredAt: string;
      readonly affectedWikiIds: readonly string[];
      readonly manifest: unknown;
      readonly documentManifest: unknown;
      readonly manifestChunkMatches: boolean;
    }>
  >;

  discardRestore(binding: RepositoryBinding, targetRef: string): Promise<void>;

  activateRestore(
    binding: RepositoryBinding,
    targetRef: string,
    restoreId: string,
    call: EngineCallContext,
  ): Promise<Outcome<true>>;

  isRestoreActivated(binding: RepositoryBinding, targetRef: string): Promise<boolean>;

  preflightSweep(
    binding: RepositoryBinding,
    lease: RepositoryLease,
    call: EngineCallContext,
    fenceCheck?: FenceCheck,
  ): Promise<Outcome<true>>;

  deleteSnapshotsAndRotateKeyGeneration(
    binding: RepositoryBinding,
    snapshotIds: readonly SnapshotId[],
    lease: RepositoryLease,
    expectedLatestSnapshotId: SnapshotId | null | undefined,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
    fenceCheck?: FenceCheck,
  ): Promise<
    Outcome<{
      readonly deletedSnapshotIds: readonly SnapshotId[];
      readonly remainingSnapshotCount: number;
      readonly repacked: true;
      readonly residueVerified: true;
      readonly keyGenerationRotated: boolean;
    }>
  >;

  deleteSnapshotsAndRepack(
    binding: RepositoryBinding,
    snapshotIds: readonly SnapshotId[],
    lease: RepositoryLease,
    expectedLatestSnapshotId: SnapshotId | null | undefined,
    keyMaterial: RepositoryKeyMaterial | undefined,
    call: EngineCallContext,
    fenceCheck?: FenceCheck,
  ): Promise<
    Outcome<{
      readonly deletedSnapshotIds: readonly SnapshotId[];
      readonly remainingSnapshotCount: number;
      readonly repacked: true;
      readonly residueVerified: true;
    }>
  >;

  rotateRepositoryKeyGeneration(
    binding: RepositoryBinding,
    lease: RepositoryLease,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
    fenceCheck?: FenceCheck,
  ): Promise<Outcome<true>>;
}

// Compatibility alias matching the L3 planned seam name.
export type ResticRepository = BackupRepositoryEngineAdapter;

export interface ResticRepositoryFactory {
  readonly capabilities: AdapterCapabilities;
  open(
    binding: RepositoryBinding,
    clock: BackupClock,
    faults: FaultInjector,
  ): ResticRepository;
}

// ---------------------------------------------------------------------------
// Deterministic in-memory reference adapter
// ---------------------------------------------------------------------------

const MIN_CHUNK = 64;
const MAX_CHUNK = 512;
const CHUNK_AVG_MASK = 0xff;
const MANIFEST_TAG_PREFIX = 'zodiac-manifest-v1:';

export interface StoredChunkVariant {
  readonly ciphertext: string;
  readonly digest: string;
}

export interface StoredChunkRecord {
  readonly chunkId: string;
  readonly plaintextSize: number;
  readonly variants: Map<string, StoredChunkVariant>;
}

export interface StoredSnapshotChunkRef {
  readonly chunkId: string;
  readonly fingerprint: string;
}

export interface RepositorySnapshotStored {
  readonly snapshotId: SnapshotId;
  readonly repositoryId: RepositoryId;
  readonly wikiId: string;
  readonly tenantId: string;
  readonly affectedWikiIds: readonly string[];
  readonly manifest: SnapshotProvenanceManifest;
  readonly documentManifest: SnapshotProvenanceManifest;
  readonly resticDocument: ResticSnapshotDocument;
  readonly createdAt: string;
  readonly order: number;
  readonly artifactDigest: string;
  readonly chunkRefs: readonly StoredSnapshotChunkRef[];
  readonly contentChunkIds: readonly string[];
  readonly manifestChunkId: string;
}

interface RepositoryState {
  readonly repositoryId: RepositoryId;
  snapshots: Map<SnapshotId, RepositorySnapshotStored>;
  chunks: Map<string, StoredChunkRecord>;
  orderCounter: number;
  keyGeneration: number;
  repackCount: number;
  lastCommittedFence: string | null;
  commitCount: number;
  sweepEvidence: Map<string, { readonly keyGeneration: number }>;
}

interface StagedRestoreEntry {
  readonly binding: RepositoryBinding;
  readonly snapshotId: SnapshotId;
  readonly manifest: SnapshotProvenanceManifest;
  readonly content: ValidatedSnapshotContent;
  readonly restoredAt: string;
  activated: boolean;
  restoreId: string | null;
}

interface StagedInternal {
  readonly stagedId: string;
  readonly binding: RepositoryBinding;
  readonly snapshotId: SnapshotId;
  readonly manifest: SnapshotProvenanceManifest;
  readonly documentManifest: SnapshotProvenanceManifest;
  readonly content: ValidatedSnapshotContent;
  readonly chunks: Map<string, { readonly plaintextSize: number; readonly variant: StoredChunkVariant }>;
  readonly chunkRefs: readonly StoredSnapshotChunkRef[];
  readonly contentChunkIds: readonly string[];
  readonly manifestChunkId: string;
  readonly artifactDigest: string;
  readonly resticDocument: ResticSnapshotDocument;
  readonly fingerprint: string;
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function keyFingerprint(keyMaterial: string): string {
  // Derived one-way identifier for in-memory variant selection. Raw key
  // material is never stored in repository metadata or logs.
  return sha256Hex(`zodiac-backup-key-fingerprint:${keyMaterial}`);
}

function encryptChunkBytes(
  plaintext: Buffer,
  keyMaterial: string,
  chunkId: string,
): StoredChunkVariant {
  const key = createHash('sha256')
    .update(`zodiac-backup-chunk-key:${keyMaterial}`)
    .digest();
  const nonce = createHash('sha256')
    .update(`zodiac-backup-chunk-nonce:${chunkId}`)
    .digest()
    .subarray(0, 12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const ciphertext = Buffer.concat([nonce, tag, encrypted]).toString('base64');
  return { ciphertext, digest: sha256Hex(ciphertext) };
}

function decryptChunkBytes(ciphertext: string, keyMaterial: string): Buffer {
  const raw = Buffer.from(ciphertext, 'base64');
  if (raw.length < 28) throw new Error('invalid ciphertext');
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const data = raw.subarray(28);
  const key = createHash('sha256')
    .update(`zodiac-backup-chunk-key:${keyMaterial}`)
    .digest();
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

// Mandatory content-defined chunking (D-09). No fixed-chunk mode is exposed.
export function contentDefinedChunk(buffer: Buffer): Buffer[] {
  if (buffer.length === 0) return [buffer];
  const chunks: Buffer[] = [];
  let start = 0;
  let hash = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i] ?? 0;
    hash = (Math.imul(hash, 33) + byte + 1) >>> 0;
    const length = i - start + 1;
    if (length >= MIN_CHUNK && ((hash & CHUNK_AVG_MASK) === 0 || length >= MAX_CHUNK)) {
      chunks.push(buffer.subarray(start, i + 1));
      start = i + 1;
      hash = 0;
    }
  }
  if (start < buffer.length) chunks.push(buffer.subarray(start));
  return chunks;
}

export function chunkIdFor(plaintext: Buffer): string {
  return `chunk-${sha256Hex(plaintext)}`;
}

export function encodeManifestTag(manifest: SnapshotProvenanceManifest): string {
  return `${MANIFEST_TAG_PREFIX}${Buffer.from(canonicalJsonStringify(manifest), 'utf8').toString('base64url')}`;
}

export function decodeManifestTag(document: unknown): unknown {
  if (!isResticDocumentShape(document)) return undefined;
  const tag = document.tags.find((t) => t.startsWith(MANIFEST_TAG_PREFIX));
  if (tag === undefined) return undefined;
  try {
    const encoded = tag.slice(MANIFEST_TAG_PREFIX.length);
    const json = Buffer.from(encoded, 'base64url').toString('utf8');
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

export function isResticDocumentShape(value: unknown): value is ResticSnapshotDocument {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const doc = value as Record<string, unknown>;
  return (
    typeof doc['time'] === 'string' &&
    (doc['parent'] === null || typeof doc['parent'] === 'string') &&
    typeof doc['tree'] === 'string' &&
    Array.isArray(doc['paths']) &&
    doc['paths'].every((p) => typeof p === 'string') &&
    typeof doc['hostname'] === 'string' &&
    typeof doc['username'] === 'string' &&
    typeof doc['uid'] === 'number' &&
    typeof doc['gid'] === 'number' &&
    Array.isArray(doc['tags']) &&
    doc['tags'].every((t) => typeof t === 'string') &&
    typeof doc['program_version'] === 'string'
  );
}

function buildResticDocument(
  manifest: SnapshotProvenanceManifest,
  treeId: string,
): ResticSnapshotDocument {
  return {
    time: manifest.createdAt,
    parent: manifest.previousSnapshotId ?? null,
    tree: treeId,
    paths: [`/wikis/${manifest.wikiId}`],
    hostname: 'zodiac-backup',
    username: 'zodiac',
    uid: 0,
    gid: 0,
    tags: ['zodiac-backup', encodeManifestTag(manifest)],
    program_version: 'zodiac-backup-reference-adapter/1',
  };
}

function computeArtifactDigest(
  chunkRefs: readonly StoredSnapshotChunkRef[],
  contentChunkIds: readonly string[],
  manifestChunkId: string,
  chunks: ReadonlyMap<string, StoredChunkRecord>,
): string {
  const unique = [...new Set(chunkRefs.map((r) => r.chunkId))].sort();
  const digestInput = unique.map((chunkId) => {
    const ref = chunkRefs.find((r) => r.chunkId === chunkId);
    const record = chunks.get(chunkId);
    const variant = record && ref ? record.variants.get(ref.fingerprint) : undefined;
    return {
      chunkId,
      digest: variant?.digest ?? 'missing',
    };
  });
  return sha256Hex(
    canonicalJsonStringify({
      format: 'restic',
      chunking: 'content-defined',
      encryption: 'client-side',
      contentChunkIds,
      manifestChunkId,
      chunks: digestInput,
    }),
  );
}

function snapshotMatchesBinding(
  snapshot: RepositorySnapshotStored,
  binding: { readonly repositoryId: RepositoryId; readonly wikiId: string; readonly tenantId: string },
): boolean {
  return (
    snapshot.repositoryId === binding.repositoryId &&
    snapshot.wikiId === binding.wikiId &&
    snapshot.tenantId === binding.tenantId
  );
}

function toCommittedSummary(snapshot: RepositorySnapshotStored): CommittedSnapshotSummary {
  return {
    snapshotId: snapshot.snapshotId,
    repositoryId: snapshot.repositoryId,
    wikiId: snapshot.wikiId,
    tenantId: snapshot.tenantId,
    affectedWikiIds: [...snapshot.affectedWikiIds],
    createdAt: snapshot.createdAt,
    manifestVersion: 1,
    manifest: clonePlain(snapshot.manifest),
  };
}

export class InMemoryRepositoryBackdrop {
  readonly #repos = new Map<string, RepositoryState>();
  readonly #hooks = new Map<string, () => Promise<void> | void>();
  readonly #stagedRestores = new Map<string, StagedRestoreEntry>();
  readonly #preflightRotationFailures = new Set<string>();
  readonly #sweepMutationFailures = new Set<string>();
  #activationFailures = 0;

  stateFor(repositoryId: string): RepositoryState {
    const existing = this.#repos.get(repositoryId);
    if (existing) return existing;
    const state: RepositoryState = {
      repositoryId: repositoryId as RepositoryId,
      snapshots: new Map(),
      chunks: new Map(),
      orderCounter: 0,
      keyGeneration: 1,
      repackCount: 0,
      lastCommittedFence: null,
      commitCount: 0,
      sweepEvidence: new Map(),
    };
    this.#repos.set(repositoryId, state);
    return state;
  }

  setHook(name: string, hook: (() => Promise<void> | void) | null): void {
    if (hook === null) this.#hooks.delete(name);
    else this.#hooks.set(name, hook);
  }

  async runHook(name: string): Promise<void> {
    const hook = this.#hooks.get(name);
    if (hook) await hook();
  }

  failNextRotation(repositoryId: string): void {
    this.#preflightRotationFailures.add(repositoryId);
  }

  failNextSweepMutation(repositoryId: string): void {
    this.#sweepMutationFailures.add(repositoryId);
  }

  failNextActivation(): void {
    this.#activationFailures += 1;
  }

  clearFailureHooks(): void {
    this.#preflightRotationFailures.clear();
    this.#sweepMutationFailures.clear();
    this.#activationFailures = 0;
  }

  consumePreflightRotationFailure(repositoryId: string): boolean {
    if (!this.#preflightRotationFailures.has(repositoryId)) return false;
    this.#preflightRotationFailures.delete(repositoryId);
    return true;
  }

  consumeSweepMutationFailure(repositoryId: string): boolean {
    if (!this.#sweepMutationFailures.has(repositoryId)) return false;
    this.#sweepMutationFailures.delete(repositoryId);
    return true;
  }

  consumeActivationFailure(): boolean {
    if (this.#activationFailures <= 0) return false;
    this.#activationFailures -= 1;
    return true;
  }

  snapshotIds(repositoryId: string): readonly SnapshotId[] {
    const state = this.#repos.get(repositoryId);
    if (!state) return [];
    return [...state.snapshots.values()]
      .sort((a, b) => a.order - b.order)
      .map((s) => s.snapshotId);
  }

  snapshotSummary(repositoryId: string, snapshotId: SnapshotId): unknown {
    const snapshot = this.#repos.get(repositoryId)?.snapshots.get(snapshotId);
    if (!snapshot) return undefined;
    return clonePlain({
      snapshotId: snapshot.snapshotId,
      repositoryId: snapshot.repositoryId,
      wikiId: snapshot.wikiId,
      tenantId: snapshot.tenantId,
      affectedWikiIds: snapshot.affectedWikiIds,
      manifest: snapshot.manifest,
      documentManifest: snapshot.documentManifest,
      resticDocument: snapshot.resticDocument,
      artifactDigest: snapshot.artifactDigest,
      chunkRefs: snapshot.chunkRefs,
    });
  }

  chunkIds(repositoryId: string): readonly string[] {
    const state = this.#repos.get(repositoryId);
    if (!state) return [];
    return [...state.chunks.keys()].sort();
  }

  chunkExists(repositoryId: string, chunkId: string): boolean {
    return this.#repos.get(repositoryId)?.chunks.has(chunkId) ?? false;
  }

  chunkVariantFingerprints(repositoryId: string, chunkId: string): readonly string[] {
    const chunk = this.#repos.get(repositoryId)?.chunks.get(chunkId);
    if (!chunk) return [];
    return [...chunk.variants.keys()].sort();
  }

  chunkCount(repositoryId: string): number {
    return this.#repos.get(repositoryId)?.chunks.size ?? 0;
  }

  keyGeneration(repositoryId: string): number {
    return this.#repos.get(repositoryId)?.keyGeneration ?? 0;
  }

  repackCount(repositoryId: string): number {
    return this.#repos.get(repositoryId)?.repackCount ?? 0;
  }

  commitCount(repositoryId: string): number {
    return this.#repos.get(repositoryId)?.commitCount ?? 0;
  }

  lastCommittedFence(repositoryId: string): string | null {
    return this.#repos.get(repositoryId)?.lastCommittedFence ?? null;
  }

  serializedMetadata(repositoryId: string): string {
    const state = this.#repos.get(repositoryId);
    if (!state) return '{}';
    const snapshots = [...state.snapshots.values()].map((s) => ({
      snapshotId: s.snapshotId,
      wikiId: s.wikiId,
      tenantId: s.tenantId,
      affectedWikiIds: s.affectedWikiIds,
      manifest: s.manifest,
      documentManifest: s.documentManifest,
      resticDocument: s.resticDocument,
      artifactDigest: s.artifactDigest,
      chunkRefs: s.chunkRefs,
      contentChunkIds: s.contentChunkIds,
      manifestChunkId: s.manifestChunkId,
    }));
    const chunks = [...state.chunks.values()].map((c) => ({
      chunkId: c.chunkId,
      plaintextSize: c.plaintextSize,
      variants: [...c.variants.entries()].map(([fp, v]) => ({
        fingerprint: fp,
        ciphertext: v.ciphertext,
        digest: v.digest,
      })),
    }));
    return canonicalJsonStringify({
      repositoryId: state.repositoryId,
      keyGeneration: state.keyGeneration,
      repackCount: state.repackCount,
      snapshots,
      chunks,
    });
  }

  tamperChunk(repositoryId: string, snapshotId: SnapshotId): boolean {
    const state = this.#repos.get(repositoryId);
    const snapshot = state?.snapshots.get(snapshotId);
    if (!state || !snapshot || snapshot.chunkRefs.length === 0) return false;
    const ref = snapshot.chunkRefs[0];
    if (!ref) return false;
    const chunk = state.chunks.get(ref.chunkId);
    const variant = chunk?.variants.get(ref.fingerprint);
    if (!chunk || !variant) return false;
    const raw = Buffer.from(variant.ciphertext, 'base64');
    if (raw.length === 0) return false;
    raw[raw.length - 1] = (raw[raw.length - 1] ?? 0) ^ 0xff;
    const ciphertext = raw.toString('base64');
    const variants = new Map(chunk.variants);
    variants.set(ref.fingerprint, { ciphertext, digest: variant.digest });
    state.chunks.set(ref.chunkId, {
      chunkId: chunk.chunkId,
      plaintextSize: chunk.plaintextSize,
      variants,
    });
    return true;
  }

  tamperManifest(
    repositoryId: string,
    snapshotId: SnapshotId,
    mutator: (manifest: Record<string, unknown>) => void,
  ): boolean {
    const state = this.#repos.get(repositoryId);
    const snapshot = state?.snapshots.get(snapshotId);
    if (!state || !snapshot) return false;
    const mutable = clonePlain(snapshot.manifest) as unknown as Record<string, unknown>;
    mutator(mutable);
    const manifest = mutable as unknown as SnapshotProvenanceManifest;
    state.snapshots.set(snapshotId, { ...snapshot, manifest });
    return true;
  }

  tamperDocumentManifest(
    repositoryId: string,
    snapshotId: SnapshotId,
    mutator: (manifest: Record<string, unknown>) => void,
  ): boolean {
    const state = this.#repos.get(repositoryId);
    const snapshot = state?.snapshots.get(snapshotId);
    if (!state || !snapshot) return false;
    const mutable = clonePlain(snapshot.documentManifest) as unknown as Record<string, unknown>;
    mutator(mutable);
    const documentManifest = mutable as unknown as SnapshotProvenanceManifest;
    state.snapshots.set(snapshotId, {
      ...snapshot,
      documentManifest,
      resticDocument: buildResticDocument(documentManifest, snapshot.resticDocument.tree),
    });
    return true;
  }

  tamperResticDocument(
    repositoryId: string,
    snapshotId: SnapshotId,
    mutator: (document: Record<string, unknown>) => void,
  ): boolean {
    const state = this.#repos.get(repositoryId);
    const snapshot = state?.snapshots.get(snapshotId);
    if (!state || !snapshot) return false;
    const mutable = clonePlain(snapshot.resticDocument) as unknown as Record<string, unknown>;
    mutator(mutable);
    state.snapshots.set(snapshotId, {
      ...snapshot,
      resticDocument: mutable as unknown as ResticSnapshotDocument,
    });
    return true;
  }

  swapSnapshotContent(repositoryId: string, targetId: SnapshotId, sourceId: SnapshotId): boolean {
    const state = this.#repos.get(repositoryId);
    const target = state?.snapshots.get(targetId);
    const source = state?.snapshots.get(sourceId);
    if (!state || !target || !source) return false;
    state.snapshots.set(targetId, {
      ...target,
      chunkRefs: source.chunkRefs,
      contentChunkIds: source.contentChunkIds,
      manifestChunkId: source.manifestChunkId,
      artifactDigest: source.artifactDigest,
    });
    return true;
  }

  // Test fixture hook for store-level restore manifests (D-27 multi-wiki
  // affectedWikiIds). Updates committed metadata consistently.
  tamperAffectedWikiIds(
    repositoryId: string,
    snapshotId: SnapshotId,
    affectedWikiIds: readonly string[],
    keyMaterial?: string,
  ): boolean {
    const state = this.#repos.get(repositoryId);
    const snapshot = state?.snapshots.get(snapshotId);
    if (!state || !snapshot) return false;
    const manifest = { ...clonePlain(snapshot.manifest), affectedWikiIds: [...affectedWikiIds] };
    const documentManifest = {
      ...clonePlain(snapshot.documentManifest),
      affectedWikiIds: [...affectedWikiIds],
    };
    if (keyMaterial === undefined) {
      state.snapshots.set(snapshotId, {
        ...snapshot,
        affectedWikiIds: [...affectedWikiIds],
        manifest,
        documentManifest,
        resticDocument: buildResticDocument(documentManifest, snapshot.resticDocument.tree),
      });
      return true;
    }
    const oldManifestChunkId = snapshot.manifestChunkId;
    const oldRef = snapshot.chunkRefs.find((r) => r.chunkId === oldManifestChunkId);
    if (!oldRef) return false;
    const manifestBytes = Buffer.from(canonicalJsonStringify(manifest), 'utf8');
    const newManifestChunkId = chunkIdFor(manifestBytes);
    const variant = encryptChunkBytes(manifestBytes, keyMaterial, newManifestChunkId);
    const newChunkRefs = snapshot.chunkRefs.map((ref) =>
      ref.chunkId === oldManifestChunkId
        ? { chunkId: newManifestChunkId, fingerprint: oldRef.fingerprint }
        : ref,
    );
    const newTree = `tree-${sha256Hex(
      canonicalJsonStringify({
        contentChunkIds: snapshot.contentChunkIds,
        manifestChunkId: newManifestChunkId,
      }),
    )}`;
    const resticDocument = buildResticDocument(documentManifest, newTree);
    const newChunks = new Map(state.chunks);
    newChunks.set(newManifestChunkId, {
      chunkId: newManifestChunkId,
      plaintextSize: manifestBytes.length,
      variants: new Map([[oldRef.fingerprint, variant]]),
    });
    const oldStillReferenced = [...state.snapshots.values()].some(
      (s) =>
        s.snapshotId !== snapshotId &&
        s.chunkRefs.some((r) => r.chunkId === oldManifestChunkId),
    );
    if (!oldStillReferenced) newChunks.delete(oldManifestChunkId);
    const artifactDigest = computeArtifactDigest(
      newChunkRefs,
      snapshot.contentChunkIds,
      newManifestChunkId,
      newChunks,
    );
    state.chunks = newChunks;
    state.snapshots.set(snapshotId, {
      ...snapshot,
      affectedWikiIds: [...affectedWikiIds],
      manifest,
      documentManifest,
      resticDocument,
      manifestChunkId: newManifestChunkId,
      chunkRefs: newChunkRefs,
      artifactDigest,
    });
    return true;
  }

  isRestoreVisible(targetRef: string): boolean {
    const entry = this.#stagedRestores.get(targetRef);
    return entry !== undefined && entry.activated && entry.restoreId !== null;
  }

  restoreStagingCount(): number {
    return this.#stagedRestores.size;
  }

  stagedRestoreRefs(): readonly string[] {
    return [...this.#stagedRestores.keys()];
  }

  activeRestoreStage(targetRef: string): { readonly activated: boolean; readonly restoreId: string | null } | undefined {
    const entry = this.#stagedRestores.get(targetRef);
    if (!entry) return undefined;
    return { activated: entry.activated, restoreId: entry.restoreId };
  }

  stageRestore(targetRef: string, entry: StagedRestoreEntry): void {
    this.#stagedRestores.set(targetRef, entry);
  }

  getStagedRestore(targetRef: string): StagedRestoreEntry | undefined {
    return this.#stagedRestores.get(targetRef);
  }

  deleteStagedRestore(targetRef: string): void {
    this.#stagedRestores.delete(targetRef);
  }
}

export class InMemoryResticRepository implements BackupRepositoryEngineAdapter {
  readonly #backdrop: InMemoryRepositoryBackdrop;
  readonly #binding: RepositoryBinding;
  readonly #clock: BackupClock;
  readonly #faults: FaultInjector;
  readonly #staged = new Map<string, StagedInternal>();
  readonly #stagedHandles = new WeakMap<StagedWrite, string>();
  readonly #faultCallIndices = new Map<CanonicalBackupFaultPoint, number>();
  #stagedCounter = 0;
  readonly capabilities: AdapterCapabilities = IN_MEMORY_REFERENCE_CAPABILITIES;

  constructor(
    backdrop: InMemoryRepositoryBackdrop,
    binding: RepositoryBinding,
    clock: BackupClock,
    faults: FaultInjector,
  ) {
    this.#backdrop = backdrop;
    this.#binding = binding;
    this.#clock = clock;
    this.#faults = faults;
  }

  get backdrop(): InMemoryRepositoryBackdrop {
    return this.#backdrop;
  }

  #checkFault(point: CanonicalBackupFaultPoint, call: EngineCallContext): boolean {
    const previous = this.#faultCallIndices.get(point) ?? 0;
    const callIndex = previous + 1;
    this.#faultCallIndices.set(point, callIndex);
    return this.#faults.shouldFail(point, { operation: call.operation, callIndex });
  }

  // Late-resolving mutations after an operation deadline/abort must not apply:
  // every mutating adapter method rechecks the operation signal immediately
  // before its atomic state transition and fails closed with no mutation.
  #operationAborted(call: EngineCallContext): boolean {
    return call.signal?.aborted === true;
  }

  async beginWrite(
    binding: RepositoryBinding,
    manifest: SnapshotProvenanceManifest,
    content: ValidatedSnapshotContent,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
    snapshotId: SnapshotId,
  ): Promise<Outcome<StagedWrite>> {
    if (this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }
    if (!keyMaterial || typeof keyMaterial.keyMaterial !== 'string' || keyMaterial.keyMaterial.length === 0) {
      return refuseBackup('key_unavailable', { field: 'key' });
    }
    const key = keyMaterial.keyMaterial;
    const fingerprint = keyFingerprint(key);

    const contentBytes = Buffer.from(
      canonicalJsonStringify({ items: content.items }),
      'utf8',
    );
    const contentChunks = contentDefinedChunk(contentBytes);
    const contentChunkIds: string[] = [];
    const chunks = new Map<
      string,
      { readonly plaintextSize: number; readonly variant: StoredChunkVariant }
    >();
    const addChunk = (bytes: Buffer): string => {
      const id = chunkIdFor(bytes);
      if (!chunks.has(id)) {
        const variant = encryptChunkBytes(bytes, key, id);
        chunks.set(id, { plaintextSize: bytes.length, variant });
      }
      return id;
    };
    for (const chunk of contentChunks) {
      contentChunkIds.push(addChunk(chunk));
    }
    const manifestBytes = Buffer.from(canonicalJsonStringify(manifest), 'utf8');
    const manifestChunkId = addChunk(manifestBytes);
    const uniqueChunkIds = [...new Set([...contentChunkIds, manifestChunkId])];
    const chunkRefs: StoredSnapshotChunkRef[] = uniqueChunkIds.map((chunkId) => ({
      chunkId,
      fingerprint,
    }));
    const stagedDigestChunks = new Map<string, StoredChunkRecord>();
    for (const [chunkId, entry] of chunks) {
      stagedDigestChunks.set(chunkId, {
        chunkId,
        plaintextSize: entry.plaintextSize,
        variants: new Map([[fingerprint, entry.variant]]),
      });
    }
    const artifactDigest = computeArtifactDigest(
      chunkRefs,
      contentChunkIds,
      manifestChunkId,
      stagedDigestChunks,
    );
    const resticDocument = buildResticDocument(
      manifest,
      `tree-${sha256Hex(canonicalJsonStringify({ contentChunkIds, manifestChunkId }))}`,
    );

    // Simulate a repository write fault after chunks are staged; staging is
    // discarded and never becomes visible.
    if (this.#checkFault('fault.backup.repository_write', call)) {
      return refuseBackup('upstream_unavailable');
    }
    if (this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }

    this.#stagedCounter += 1;
    const stagedId = `staged-${String(this.#stagedCounter)}`;
    const internal: StagedInternal = {
      stagedId,
      binding,
      snapshotId,
      manifest: clonePlain(manifest),
      documentManifest: clonePlain(manifest),
      content: clonePlain(content),
      chunks,
      chunkRefs,
      contentChunkIds,
      manifestChunkId,
      artifactDigest,
      resticDocument,
      fingerprint,
    };
    this.#staged.set(stagedId, internal);
    const handle: StagedWrite = {
      snapshotId,
      manifest: clonePlain(manifest),
      abort: async () => {
        this.#staged.delete(stagedId);
      },
    };
    this.#stagedHandles.set(handle, stagedId);
    return okOutcome(handle);
  }

  async commitSnapshot(
    binding: RepositoryBinding,
    staged: StagedWrite,
    lease: RepositoryLease,
    expectedPreviousSnapshotId: SnapshotId | null | undefined,
    call: EngineCallContext,
    fenceCheck?: FenceCheck,
  ): Promise<Outcome<{ readonly snapshotId: SnapshotId; readonly artifactDigest: string }>> {
    const stagedId = this.#stagedHandles.get(staged);
    const internal = stagedId !== undefined ? this.#staged.get(stagedId) : undefined;
    if (stagedId === undefined || internal === undefined) {
      return refuseBackup('upstream_unavailable');
    }
    const discard = (): void => {
      this.#staged.delete(stagedId);
    };
    if (!isValidFencingToken(lease.fencingToken) || this.#operationAborted(call)) {
      discard();
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }
    if (internal.binding.repositoryId !== binding.repositoryId) {
      discard();
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }
    await this.#backdrop.runHook('beforeWriteCommit');
    if (this.#operationAborted(call)) {
      discard();
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }
    if (this.#checkFault('fault.backup.repository_write', call)) {
      discard();
      return refuseBackup('upstream_unavailable');
    }
    if (lease.repositoryId !== binding.repositoryId) {
      discard();
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }
    const nowMs = Date.parse(this.#clock.now());
    const leaseMs = Date.parse(lease.expiresAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(leaseMs) || leaseMs <= nowMs) {
      discard();
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }
    if (fenceCheck) {
      const current = await fenceCheck(lease);
      if (!current || this.#operationAborted(call)) {
        discard();
        return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
      }
    }
    if (this.#operationAborted(call)) {
      discard();
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    if (repo.lastCommittedFence !== null && isFencingTokenOlder(lease.fencingToken, repo.lastCommittedFence)) {
      discard();
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }
    const committed = this.#listFor(binding).map(toCommittedSummary);
    const latest = committed.length > 0 ? committed[committed.length - 1]?.snapshotId ?? null : null;
    if (expectedPreviousSnapshotId === null) {
      if (latest !== null) {
        discard();
        return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
      }
    } else if (expectedPreviousSnapshotId !== undefined && expectedPreviousSnapshotId !== latest) {
      discard();
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }
    if (repo.snapshots.has(internal.snapshotId)) {
      discard();
      return refuseBackup('snapshot_conflict', { field: 'expectedPreviousSnapshotId' });
    }

    // Atomic commit: merge hidden staged chunks and add committed index entry.
    for (const [chunkId, stagedChunk] of internal.chunks) {
      let record = repo.chunks.get(chunkId);
      if (!record) {
        record = {
          chunkId,
          plaintextSize: stagedChunk.plaintextSize,
          variants: new Map(),
        };
        repo.chunks.set(chunkId, record);
      }
      if (!record.variants.has(internal.fingerprint)) {
        record.variants.set(internal.fingerprint, stagedChunk.variant);
      }
    }
    const affectedWikiIds =
      internal.manifest.affectedWikiIds !== undefined
        ? [...internal.manifest.affectedWikiIds]
        : [internal.manifest.wikiId];
    repo.orderCounter += 1;
    repo.commitCount += 1;
    repo.lastCommittedFence = lease.fencingToken;
    repo.snapshots.set(internal.snapshotId, {
      snapshotId: internal.snapshotId,
      repositoryId: binding.repositoryId,
      wikiId: internal.manifest.wikiId,
      tenantId: internal.manifest.tenantId,
      affectedWikiIds,
      manifest: clonePlain(internal.manifest),
      documentManifest: clonePlain(internal.documentManifest),
      resticDocument: clonePlain(internal.resticDocument),
      createdAt: internal.manifest.createdAt,
      order: repo.orderCounter,
      artifactDigest: internal.artifactDigest,
      chunkRefs: [...internal.chunkRefs],
      contentChunkIds: [...internal.contentChunkIds],
      manifestChunkId: internal.manifestChunkId,
    });
    discard();
    return okOutcome({
      snapshotId: internal.snapshotId,
      artifactDigest: internal.artifactDigest,
    });
  }

  #listFor(binding: RepositoryBinding): RepositorySnapshotStored[] {
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    return [...repo.snapshots.values()]
      .filter((s) => snapshotMatchesBinding(s, binding))
      .sort((a, b) => a.order - b.order);
  }

  async findSnapshot(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    authority: ResolvedAuthority,
    call: EngineCallContext,
  ): Promise<Outcome<CommittedSnapshotSummary>> {
    if (this.#checkFault('fault.backup.repository_read', call)) {
      return refuseBackup('upstream_unavailable');
    }
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    const snapshot = repo.snapshots.get(snapshotId);
    if (
      !snapshot ||
      snapshot.repositoryId !== binding.repositoryId ||
      snapshot.wikiId !== authority.wikiId ||
      snapshot.tenantId !== authority.tenantId
    ) {
      return refuseBackup('snapshot_not_found', { field: 'snapshotId' });
    }
    return okOutcome(toCommittedSummary(snapshot));
  }

  async listCommittedSnapshots(
    binding: RepositoryBinding,
    wikiId: string,
    call: EngineCallContext,
  ): Promise<Outcome<readonly CommittedSnapshotSummary[]>> {
    if (this.#checkFault('fault.backup.repository_read', call)) {
      return refuseBackup('upstream_unavailable');
    }
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    const items = [...repo.snapshots.values()]
      .filter(
        (s) =>
          s.repositoryId === binding.repositoryId &&
          s.wikiId === wikiId &&
          s.tenantId === binding.tenantId,
      )
      .sort((a, b) => a.order - b.order)
      .map(toCommittedSummary);
    return okOutcome(items);
  }

  async enumerateSnapshotsForWiki(
    binding: RepositoryBinding,
    wikiId: string,
    call: EngineCallContext,
  ): Promise<Outcome<readonly CommittedSnapshotSummary[]>> {
    return this.listCommittedSnapshots(binding, wikiId, call);
  }

  #verifyChunksWithoutKey(repo: RepositoryState, snapshot: RepositorySnapshotStored): boolean {
    if (!isResticDocumentShape(snapshot.resticDocument)) return false;
    const expectedTree = `tree-${sha256Hex(
      canonicalJsonStringify({
        contentChunkIds: snapshot.contentChunkIds,
        manifestChunkId: snapshot.manifestChunkId,
      }),
    )}`;
    if (snapshot.resticDocument.tree !== expectedTree) return false;
    const refsById = new Map(snapshot.chunkRefs.map((r) => [r.chunkId, r]));
    if (!refsById.has(snapshot.manifestChunkId)) return false;
    for (const ref of snapshot.chunkRefs) {
      const chunk = repo.chunks.get(ref.chunkId);
      const variant = chunk?.variants.get(ref.fingerprint);
      if (!chunk || !variant) return false;
      if (sha256Hex(variant.ciphertext) !== variant.digest) return false;
    }
    for (const chunkId of snapshot.contentChunkIds) {
      if (!refsById.has(chunkId)) return false;
    }
    const recomputed = computeArtifactDigest(
      snapshot.chunkRefs,
      snapshot.contentChunkIds,
      snapshot.manifestChunkId,
      repo.chunks,
    );
    return recomputed === snapshot.artifactDigest;
  }

  #decryptSnapshot(
    repo: RepositoryState,
    snapshot: RepositorySnapshotStored,
    keyMaterial: RepositoryKeyMaterial,
  ): Outcome<{ readonly content: ValidatedSnapshotContent; readonly manifestChunkMatches: boolean }> {
    if (!keyMaterial || typeof keyMaterial.keyMaterial !== 'string' || keyMaterial.keyMaterial.length === 0) {
      return refuseBackup('key_unavailable', { field: 'key' });
    }
    if (!this.#verifyChunksWithoutKey(repo, snapshot)) {
      return refuseBackup('snapshot_integrity_failed', { field: 'snapshotId' });
    }
    const key = keyMaterial.keyMaterial;
    let manifestChunkPlaintext: Buffer | undefined;
    for (const ref of snapshot.chunkRefs) {
      const chunk = repo.chunks.get(ref.chunkId);
      const variant = chunk?.variants.get(ref.fingerprint);
      if (!chunk || !variant) {
        return refuseBackup('snapshot_integrity_failed', { field: 'snapshotId' });
      }
      try {
        const plaintext = decryptChunkBytes(variant.ciphertext, key);
        if (chunkIdFor(plaintext) !== ref.chunkId) {
          return refuseBackup('snapshot_integrity_failed', { field: 'snapshotId' });
        }
        if (ref.chunkId === snapshot.manifestChunkId) {
          manifestChunkPlaintext = plaintext;
        }
      } catch {
        return refuseBackup('snapshot_integrity_failed', { field: 'snapshotId' });
      }
    }
    const contentBuffers: Buffer[] = [];
    for (const chunkId of snapshot.contentChunkIds) {
      const ref = snapshot.chunkRefs.find((r) => r.chunkId === chunkId);
      const chunk = repo.chunks.get(chunkId);
      const variant = ref ? chunk?.variants.get(ref.fingerprint) : undefined;
      if (!variant) return refuseBackup('snapshot_integrity_failed', { field: 'snapshotId' });
      try {
        contentBuffers.push(decryptChunkBytes(variant.ciphertext, key));
      } catch {
        return refuseBackup('snapshot_integrity_failed', { field: 'snapshotId' });
      }
    }
    try {
      const parsed = JSON.parse(Buffer.concat(contentBuffers).toString('utf8')) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return refuseBackup('snapshot_integrity_failed', { field: 'snapshotId' });
      }
      const items = (parsed as Record<string, unknown>)['items'];
      if (!Array.isArray(items)) {
        return refuseBackup('snapshot_integrity_failed', { field: 'snapshotId' });
      }
      const provenance = clonePlain(snapshot.manifest.provenance) as ExportProvenance;
      let manifestChunkMatches = false;
      try {
        if (manifestChunkPlaintext !== undefined) {
          const parsedManifest = JSON.parse(manifestChunkPlaintext.toString('utf8')) as unknown;
          manifestChunkMatches =
            canonicalJsonStringify(parsedManifest) === canonicalJsonStringify(snapshot.manifest);
        }
      } catch {
        manifestChunkMatches = false;
      }
      return okOutcome({
        content: {
          provenance,
          items: items as unknown as ValidatedSnapshotContent['items'],
          counts: clonePlain(provenance.counts),
        },
        manifestChunkMatches,
      });
    } catch {
      return refuseBackup('snapshot_integrity_failed', { field: 'snapshotId' });
    }
  }

  async readSnapshot(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
  ): Promise<Outcome<{ readonly manifest: unknown; readonly content: ValidatedSnapshotContent }>> {
    if (this.#checkFault('fault.backup.repository_read', call)) {
      return refuseBackup('upstream_unavailable');
    }
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    const snapshot = repo.snapshots.get(snapshotId);
    if (!snapshot || !snapshotMatchesBinding(snapshot, binding)) {
      return refuseBackup('snapshot_not_found', { field: 'snapshotId' });
    }
    const decrypted = this.#decryptSnapshot(repo, snapshot, keyMaterial);
    if (!decrypted.ok) return decrypted;
    return okOutcome({
      manifest: clonePlain(snapshot.manifest),
      content: decrypted.value.content,
    });
  }

  async resolveRestorePlan(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    authority: ResolvedAuthority,
    call: EngineCallContext,
  ): Promise<
    Outcome<{
      readonly affectedWikiIds: readonly string[];
      readonly manifest: unknown;
      readonly documentManifest: unknown;
    }>
  > {
    if (this.#checkFault('fault.backup.repository_read', call)) {
      return refuseBackup('upstream_unavailable');
    }
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    const snapshot = repo.snapshots.get(snapshotId);
    if (
      !snapshot ||
      snapshot.repositoryId !== binding.repositoryId ||
      snapshot.wikiId !== authority.wikiId ||
      snapshot.tenantId !== authority.tenantId
    ) {
      return refuseBackup('snapshot_not_found', { field: 'snapshotId' });
    }
    if (!this.#verifyChunksWithoutKey(repo, snapshot)) {
      return refuseBackup('snapshot_integrity_failed', { field: 'snapshotId' });
    }
    const documentManifest = decodeManifestTag(snapshot.resticDocument);
    return okOutcome({
      affectedWikiIds: [...snapshot.affectedWikiIds],
      manifest: clonePlain(snapshot.manifest),
      documentManifest: documentManifest === undefined ? undefined : clonePlain(documentManifest),
    });
  }

  async verifyIntegrity(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
  ): Promise<
    Outcome<{
      readonly manifest: unknown;
      readonly documentManifest: unknown;
      readonly artifactDigest: string;
      readonly manifestChunkMatches: boolean;
    }>
  > {
    if (this.#checkFault('fault.backup.repository_read', call)) {
      return refuseBackup('upstream_unavailable');
    }
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    const snapshot = repo.snapshots.get(snapshotId);
    if (!snapshot || !snapshotMatchesBinding(snapshot, binding)) {
      return refuseBackup('snapshot_not_found', { field: 'snapshotId' });
    }
    const decrypted = this.#decryptSnapshot(repo, snapshot, keyMaterial);
    if (!decrypted.ok) return decrypted;
    const documentManifest = decodeManifestTag(snapshot.resticDocument);
    return okOutcome({
      manifest: clonePlain(snapshot.manifest),
      documentManifest: documentManifest === undefined ? undefined : clonePlain(documentManifest),
      artifactDigest: snapshot.artifactDigest,
      manifestChunkMatches: decrypted.value.manifestChunkMatches,
    });
  }

  async restoreWholeStore(
    binding: RepositoryBinding,
    snapshotId: SnapshotId,
    target: RestoreTarget,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
  ): Promise<
    Outcome<{
      readonly restoredAt: string;
      readonly affectedWikiIds: readonly string[];
      readonly manifest: unknown;
      readonly documentManifest: unknown;
      readonly manifestChunkMatches: boolean;
    }>
  > {
    if (this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'snapshotId' });
    }
    if (this.#checkFault('fault.backup.repository_read', call)) {
      return refuseBackup('upstream_unavailable');
    }
    if (typeof target?.targetRef !== 'string' || target.targetRef.length === 0) {
      return refuseBackup('validation_error', { field: 'targetRef' });
    }
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    const snapshot = repo.snapshots.get(snapshotId);
    if (!snapshot || !snapshotMatchesBinding(snapshot, binding)) {
      return refuseBackup('snapshot_not_found', { field: 'snapshotId' });
    }
    const decrypted = this.#decryptSnapshot(repo, snapshot, keyMaterial);
    if (!decrypted.ok) return decrypted;
    const documentManifest = decodeManifestTag(snapshot.resticDocument);
    const restoredAt = this.#clock.now();
    const entry: StagedRestoreEntry = {
      binding,
      snapshotId,
      manifest: clonePlain(snapshot.manifest),
      content: decrypted.value.content,
      restoredAt,
      activated: false,
      restoreId: null,
    };
    this.#backdrop.stageRestore(target.targetRef, entry);
    if (this.#checkFault('fault.backup.restore', call)) {
      this.#backdrop.deleteStagedRestore(target.targetRef);
      return refuseBackup('upstream_unavailable');
    }
    await this.#backdrop.runHook('afterRestoreStage');
    if (this.#operationAborted(call)) {
      this.#backdrop.deleteStagedRestore(target.targetRef);
      return refuseBackup('snapshot_conflict', { field: 'snapshotId' });
    }
    return okOutcome({
      restoredAt,
      affectedWikiIds: [...snapshot.affectedWikiIds],
      manifest: clonePlain(snapshot.manifest),
      documentManifest: documentManifest === undefined ? undefined : clonePlain(documentManifest),
      manifestChunkMatches: decrypted.value.manifestChunkMatches,
    });
  }

  async discardRestore(binding: RepositoryBinding, targetRef: string): Promise<void> {
    const entry = this.#backdrop.getStagedRestore(targetRef);
    if (!entry) return;
    if (entry.binding.repositoryId !== binding.repositoryId) return;
    if (entry.activated) return;
    this.#backdrop.deleteStagedRestore(targetRef);
  }

  async activateRestore(
    binding: RepositoryBinding,
    targetRef: string,
    restoreId: string,
    call: EngineCallContext,
  ): Promise<Outcome<true>> {
    if (this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'snapshotId' });
    }
    const entry = this.#backdrop.getStagedRestore(targetRef);
    if (!entry || entry.binding.repositoryId !== binding.repositoryId) {
      return refuseBackup('upstream_unavailable');
    }
    if (entry.activated) {
      return entry.restoreId === restoreId
        ? okOutcome(true)
        : refuseBackup('snapshot_conflict', { field: 'snapshotId' });
    }
    if (this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'snapshotId' });
    }
    if (this.#backdrop.consumeActivationFailure()) {
      return refuseBackup('upstream_unavailable');
    }
    entry.activated = true;
    entry.restoreId = restoreId;
    return okOutcome(true);
  }

  async isRestoreActivated(binding: RepositoryBinding, targetRef: string): Promise<boolean> {
    const entry = this.#backdrop.getStagedRestore(targetRef);
    return (
      entry !== undefined &&
      entry.binding.repositoryId === binding.repositoryId &&
      entry.activated &&
      entry.restoreId !== null
    );
  }

  async preflightSweep(
    binding: RepositoryBinding,
    lease: RepositoryLease,
    call: EngineCallContext,
    fenceCheck?: FenceCheck,
  ): Promise<Outcome<true>> {
    if (!isValidFencingToken(lease.fencingToken) || this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    if (this.#checkFault('fault.backup.repository_write', call)) {
      return refuseBackup('upstream_unavailable');
    }
    if (lease.repositoryId !== binding.repositoryId) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    const nowMs = Date.parse(this.#clock.now());
    const leaseMs = Date.parse(lease.expiresAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(leaseMs) || leaseMs <= nowMs) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    if (fenceCheck) {
      const current = await fenceCheck(lease);
      if (!current) {
        return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
      }
    }
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    if (
      repo.lastCommittedFence !== null &&
      isFencingTokenOlder(lease.fencingToken, repo.lastCommittedFence)
    ) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    if (this.#backdrop.consumePreflightRotationFailure(binding.repositoryId)) {
      return refuseBackup('upstream_unavailable');
    }
    return okOutcome(true);
  }

  async deleteSnapshotsAndRepack(
    binding: RepositoryBinding,
    snapshotIds: readonly SnapshotId[],
    lease: RepositoryLease,
    expectedLatestSnapshotId: SnapshotId | null | undefined,
    _keyMaterial: RepositoryKeyMaterial | undefined,
    call: EngineCallContext,
    fenceCheck?: FenceCheck,
  ): Promise<
    Outcome<{
      readonly deletedSnapshotIds: readonly SnapshotId[];
      readonly remainingSnapshotCount: number;
      readonly repacked: true;
      readonly residueVerified: true;
    }>
  > {
    if (!isValidFencingToken(lease.fencingToken) || this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    if (this.#checkFault('fault.backup.repository_write', call)) {
      return refuseBackup('upstream_unavailable');
    }
    if (lease.repositoryId !== binding.repositoryId) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    const nowMs = Date.parse(this.#clock.now());
    const leaseMs = Date.parse(lease.expiresAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(leaseMs) || leaseMs <= nowMs) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    if (fenceCheck) {
      const current = await fenceCheck(lease);
      if (!current) {
        return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
      }
    }
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    if (repo.lastCommittedFence !== null && isFencingTokenOlder(lease.fencingToken, repo.lastCommittedFence)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    const committed = this.#listFor(binding);
    const latest =
      committed.length > 0 ? committed[committed.length - 1]?.snapshotId ?? null : null;
    if (expectedLatestSnapshotId === null) {
      if (latest !== null) {
        return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
      }
    } else if (
      expectedLatestSnapshotId !== undefined &&
      expectedLatestSnapshotId !== latest
    ) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    for (const id of snapshotIds) {
      const snapshot = repo.snapshots.get(id);
      if (!snapshot || !snapshotMatchesBinding(snapshot, binding)) {
        return refuseBackup('snapshot_not_found', { field: 'snapshotIds' });
      }
    }
    const deletedSet = new Set<SnapshotId>(snapshotIds);
    const remaining = new Map<SnapshotId, RepositorySnapshotStored>();
    for (const [id, snapshot] of repo.snapshots) {
      if (!deletedSet.has(id)) remaining.set(id, snapshot);
    }
    // Compute needed chunk variants from retained snapshots before mutation.
    const needed = new Map<string, Set<string>>();
    for (const snapshot of remaining.values()) {
      for (const ref of snapshot.chunkRefs) {
        let set = needed.get(ref.chunkId);
        if (!set) {
          set = new Set();
          needed.set(ref.chunkId, set);
        }
        set.add(ref.fingerprint);
        const chunk = repo.chunks.get(ref.chunkId);
        if (!chunk || !chunk.variants.has(ref.fingerprint)) {
          return refuseBackup('snapshot_integrity_failed', { field: 'snapshotIds' });
        }
      }
    }
    const repacked: Map<string, StoredChunkRecord> = new Map();
    for (const [chunkId, fingerprints] of needed) {
      const existing = repo.chunks.get(chunkId);
      if (!existing) return refuseBackup('internal_error');
      const variants = new Map<string, StoredChunkVariant>();
      for (const fp of fingerprints) {
        const variant = existing.variants.get(fp);
        if (!variant) return refuseBackup('internal_error');
        variants.set(fp, variant);
      }
      if (variants.size === 0) return refuseBackup('internal_error');
      repacked.set(chunkId, {
        chunkId,
        plaintextSize: existing.plaintextSize,
        variants,
      });
    }
    // Residue check before applying: no deleted snapshot references remain and
    // no chunk/variant is kept without a retained reference.
    for (const id of deletedSet) {
      if (remaining.has(id)) return refuseBackup('internal_error');
    }
    for (const [chunkId, record] of repacked) {
      const fps = needed.get(chunkId);
      if (!fps || fps.size === 0) return refuseBackup('internal_error');
      for (const fp of record.variants.keys()) {
        if (!fps.has(fp)) return refuseBackup('internal_error');
      }
    }

    if (this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    repo.snapshots = remaining;
    repo.chunks = repacked;
    repo.repackCount += 1;
    repo.lastCommittedFence = lease.fencingToken;
    let remainingForWiki = 0;
    for (const snapshot of repo.snapshots.values()) {
      if (
        snapshot.repositoryId === binding.repositoryId &&
        snapshot.wikiId === binding.wikiId &&
        snapshot.tenantId === binding.tenantId
      ) {
        remainingForWiki += 1;
      }
    }
    return okOutcome({
      deletedSnapshotIds: [...snapshotIds],
      remainingSnapshotCount: remainingForWiki,
      repacked: true as const,
      residueVerified: true as const,
    });
  }

  async deleteSnapshotsAndRotateKeyGeneration(
    binding: RepositoryBinding,
    snapshotIds: readonly SnapshotId[],
    lease: RepositoryLease,
    expectedLatestSnapshotId: SnapshotId | null | undefined,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
    fenceCheck?: FenceCheck,
  ): Promise<
    Outcome<{
      readonly deletedSnapshotIds: readonly SnapshotId[];
      readonly remainingSnapshotCount: number;
      readonly repacked: true;
      readonly residueVerified: true;
      readonly keyGenerationRotated: boolean;
    }>
  > {
    if (!isValidFencingToken(lease.fencingToken) || this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    if (this.#checkFault('fault.backup.repository_write', call)) {
      return refuseBackup('upstream_unavailable');
    }
    if (
      !keyMaterial ||
      typeof keyMaterial.keyMaterial !== 'string' ||
      keyMaterial.keyMaterial.length === 0
    ) {
      return refuseBackup('key_unavailable', { field: 'key' });
    }
    if (lease.repositoryId !== binding.repositoryId) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    const nowMs = Date.parse(this.#clock.now());
    const leaseMs = Date.parse(lease.expiresAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(leaseMs) || leaseMs <= nowMs) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    if (fenceCheck) {
      const current = await fenceCheck(lease);
      if (!current || this.#operationAborted(call)) {
        return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
      }
    }
    if (this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    if (
      repo.lastCommittedFence !== null &&
      isFencingTokenOlder(lease.fencingToken, repo.lastCommittedFence)
    ) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    const evidenceKey = `${binding.tenantId}\u0000${binding.wikiId}`;
    let remainingForWiki = 0;
    for (const snapshot of repo.snapshots.values()) {
      if (snapshotMatchesBinding(snapshot, binding)) remainingForWiki += 1;
    }
    // Idempotent retry/zero-generation skip: if there are no wiki snapshots to
    // purge, do not repack or rotate key generation again. If prior sweep
    // evidence exists, report rotation evidence without advancing counters.
    if (snapshotIds.length === 0) {
      const alreadySwept = repo.sweepEvidence.has(evidenceKey);
      return okOutcome({
        deletedSnapshotIds: [],
        remainingSnapshotCount: remainingForWiki,
        repacked: true as const,
        residueVerified: true as const,
        keyGenerationRotated: alreadySwept,
      });
    }
    const committed = this.#listFor(binding);
    const latest =
      committed.length > 0 ? committed[committed.length - 1]?.snapshotId ?? null : null;
    if (expectedLatestSnapshotId === null) {
      if (latest !== null) {
        return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
      }
    } else if (
      expectedLatestSnapshotId !== undefined &&
      expectedLatestSnapshotId !== latest
    ) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    for (const id of snapshotIds) {
      const snapshot = repo.snapshots.get(id);
      if (!snapshot || !snapshotMatchesBinding(snapshot, binding)) {
        return refuseBackup('snapshot_not_found', { field: 'snapshotIds' });
      }
    }
    const deletedSet = new Set<SnapshotId>(snapshotIds);
    const remaining = new Map<SnapshotId, RepositorySnapshotStored>();
    for (const [id, snapshot] of repo.snapshots) {
      if (!deletedSet.has(id)) remaining.set(id, snapshot);
    }
    const needed = new Map<string, Set<string>>();
    for (const snapshot of remaining.values()) {
      for (const ref of snapshot.chunkRefs) {
        let set = needed.get(ref.chunkId);
        if (!set) {
          set = new Set();
          needed.set(ref.chunkId, set);
        }
        set.add(ref.fingerprint);
        const chunk = repo.chunks.get(ref.chunkId);
        if (!chunk || !chunk.variants.has(ref.fingerprint)) {
          return refuseBackup('snapshot_integrity_failed', { field: 'snapshotIds' });
        }
      }
    }
    const repacked: Map<string, StoredChunkRecord> = new Map();
    for (const [chunkId, fingerprints] of needed) {
      const existing = repo.chunks.get(chunkId);
      if (!existing) return refuseBackup('internal_error');
      const variants = new Map<string, StoredChunkVariant>();
      for (const fp of fingerprints) {
        const variant = existing.variants.get(fp);
        if (!variant) return refuseBackup('internal_error');
        variants.set(fp, variant);
      }
      if (variants.size === 0) return refuseBackup('internal_error');
      repacked.set(chunkId, {
        chunkId,
        plaintextSize: existing.plaintextSize,
        variants,
      });
    }
    for (const id of deletedSet) {
      if (remaining.has(id)) return refuseBackup('internal_error');
    }
    for (const [chunkId, record] of repacked) {
      const fps = needed.get(chunkId);
      if (!fps || fps.size === 0) return refuseBackup('internal_error');
      for (const fp of record.variants.keys()) {
        if (!fps.has(fp)) return refuseBackup('internal_error');
      }
    }
    if (this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    if (this.#backdrop.consumeSweepMutationFailure(binding.repositoryId)) {
      return refuseBackup('upstream_unavailable');
    }
    if (this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    // Atomic apply: delete + physical repack + key-generation rotation evidence
    // commit together, so a failure above leaves repository state untouched.
    repo.snapshots = remaining;
    repo.chunks = repacked;
    repo.repackCount += 1;
    repo.keyGeneration += 1;
    repo.lastCommittedFence = lease.fencingToken;
    repo.sweepEvidence.set(evidenceKey, { keyGeneration: repo.keyGeneration });
    remainingForWiki = 0;
    for (const snapshot of repo.snapshots.values()) {
      if (snapshotMatchesBinding(snapshot, binding)) remainingForWiki += 1;
    }
    return okOutcome({
      deletedSnapshotIds: [...snapshotIds],
      remainingSnapshotCount: remainingForWiki,
      repacked: true as const,
      residueVerified: true as const,
      keyGenerationRotated: true,
    });
  }

  async rotateRepositoryKeyGeneration(
    binding: RepositoryBinding,
    lease: RepositoryLease,
    keyMaterial: RepositoryKeyMaterial,
    call: EngineCallContext,
    fenceCheck?: FenceCheck,
  ): Promise<Outcome<true>> {
    if (!isValidFencingToken(lease.fencingToken) || this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    if (this.#checkFault('fault.backup.repository_write', call)) {
      return refuseBackup('upstream_unavailable');
    }
    if (!keyMaterial || typeof keyMaterial.keyMaterial !== 'string' || keyMaterial.keyMaterial.length === 0) {
      return refuseBackup('key_unavailable', { field: 'key' });
    }
    if (lease.repositoryId !== binding.repositoryId) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    const nowMs = Date.parse(this.#clock.now());
    const leaseMs = Date.parse(lease.expiresAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(leaseMs) || leaseMs <= nowMs) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    if (fenceCheck) {
      const current = await fenceCheck(lease);
      if (!current || this.#operationAborted(call)) {
        return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
      }
    }
    if (this.#operationAborted(call)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    const repo = this.#backdrop.stateFor(binding.repositoryId);
    if (repo.lastCommittedFence !== null && isFencingTokenOlder(lease.fencingToken, repo.lastCommittedFence)) {
      return refuseBackup('snapshot_conflict', { field: 'expectedLatestSnapshotId' });
    }
    repo.keyGeneration += 1;
    repo.lastCommittedFence = lease.fencingToken;
    return okOutcome(true);
  }
}

export class InMemoryResticRepositoryFactory implements ResticRepositoryFactory {
  readonly #backdrop: InMemoryRepositoryBackdrop;
  readonly capabilities: AdapterCapabilities = IN_MEMORY_REFERENCE_CAPABILITIES;

  constructor(backdrop: InMemoryRepositoryBackdrop = new InMemoryRepositoryBackdrop()) {
    this.#backdrop = backdrop;
  }

  get backdrop(): InMemoryRepositoryBackdrop {
    return this.#backdrop;
  }

  open(
    binding: RepositoryBinding,
    clock: BackupClock,
    faults: FaultInjector,
  ): ResticRepository {
    return new InMemoryResticRepository(this.#backdrop, binding, clock, faults);
  }
}

export type RepositoryOperation = BackupOperationName;

export type RepositoryRefusal = BackupRefusalName;

export type LeaseStoreLike = Pick<RepositoryLeaseStore, 'isCurrent'>;
