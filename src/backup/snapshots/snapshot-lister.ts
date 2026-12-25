import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  OperationContext,
  RepositoryId,
  ResolvedAuthority,
  SnapshotCursor,
  SnapshotPage,
  SnapshotSummary,
} from '../ports/backup-repository-port.ts';
import type { ResolvedBackupDependencies } from '../service/deps.ts';
import type { RepositoryBinding } from '../repository/repository-binding.ts';
import type { OperationResult } from '../errors/refusal-mapping.ts';
import {
  refusalFromOutcome,
  refusalResult,
  successResult,
} from '../errors/refusal-mapping.ts';
import { DefaultProvenanceManifestCodec } from './provenance-manifest.ts';
import type { OperationDeadline } from '../bounds/timeout.ts';
import { deadlineAbortReason } from '../bounds/timeout.ts';

export class SnapshotCursorCodec {
  readonly #key: string;

  constructor(key: string) {
    this.#key = key;
  }

  #sign(payload: string): string {
    return createHmac('sha256', this.#key).update(payload).digest('base64url');
  }

  encode(binding: RepositoryBinding, position: number): SnapshotCursor {
    const payload = Buffer.from(
      JSON.stringify({
        v: 1,
        r: binding.repositoryId,
        w: binding.wikiId,
        p: position,
      }),
      'utf8',
    ).toString('base64url');
    const token = `${payload}.${this.#sign(payload)}`;
    return token as SnapshotCursor;
  }

  decode(
    cursor: string,
    binding: RepositoryBinding,
  ): { readonly position: number } | null {
    if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 4096) return null;
    const parts = cursor.split('.');
    if (parts.length !== 2) return null;
    const payload = parts[0];
    const signature = parts[1];
    if (payload === undefined || signature === undefined || payload.length === 0 || signature.length === 0) {
      return null;
    }
    const expected = this.#sign(payload);
    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }
    try {
      const decoded = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as unknown;
      if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
        return null;
      }
      const obj = decoded as Record<string, unknown>;
      if (obj['v'] !== 1) return null;
      if (obj['r'] !== binding.repositoryId) return null;
      if (obj['w'] !== binding.wikiId) return null;
      const position = obj['p'];
      if (typeof position !== 'number' || !Number.isInteger(position) || position < 0) {
        return null;
      }
      return { position };
    } catch {
      return null;
    }
  }
}

export class SnapshotLister {
  readonly #deps: ResolvedBackupDependencies;
  readonly #codec = new DefaultProvenanceManifestCodec();
  readonly #cursorCodec: SnapshotCursorCodec;

  constructor(deps: ResolvedBackupDependencies) {
    this.#deps = deps;
    this.#cursorCodec = new SnapshotCursorCodec(deps.cursorSigningKey);
  }

  async listSnapshots(input: {
    readonly ctx: OperationContext;
    readonly authority: ResolvedAuthority;
    readonly wikiId: string;
    readonly binding: RepositoryBinding;
    readonly cursor?: SnapshotCursor;
    readonly limit: number;
    readonly deadline: OperationDeadline;
  }): Promise<OperationResult<SnapshotPage>> {
    const deps = this.#deps;
    const operation = 'listSnapshots';
    const baseDetail = {
      wikiId: input.wikiId,
      tenantId: input.authority.tenantId,
      repositoryId: input.binding.repositoryId,
      limit: input.limit,
    };
    if (input.deadline.signal.aborted) {
      return refusalResult(operation, 'upstream_unavailable', {
        detail: { ...baseDetail, reason: deadlineAbortReason(input.deadline) },
      });
    }
    let position = 0;
    if (input.cursor !== undefined) {
      const decoded = this.#cursorCodec.decode(input.cursor, input.binding);
      if (decoded === null) {
        return refusalResult(operation, 'cursor_invalid', {
          field: 'cursor',
          detail: { ...baseDetail },
        });
      }
      position = decoded.position;
    }
    const adapter = deps.repositoryFactory.open(input.binding, deps.clock, deps.faults);
    const call = { operation, signal: input.deadline.signal } as const;
    const listedRace = await input.deadline.race(
      adapter.listCommittedSnapshots(input.binding, input.wikiId, call),
    );
    if (listedRace.status === 'timeout') {
      return refusalResult(operation, 'upstream_unavailable', {
        detail: { ...baseDetail, reason: deadlineAbortReason(input.deadline) },
      });
    }
    if (listedRace.status === 'error') throw listedRace.error;
    const listed = listedRace.value;
    if (!listed.ok) {
      return refusalFromOutcome(operation, listed, { ...baseDetail });
    }
    const sorted = [...listed.value].sort((a, b) => {
      if (a.createdAt < b.createdAt) return -1;
      if (a.createdAt > b.createdAt) return 1;
      if (a.snapshotId < b.snapshotId) return -1;
      if (a.snapshotId > b.snapshotId) return 1;
      return 0;
    });
    const items: SnapshotSummary[] = [];
    const slice = sorted.slice(position, position + input.limit);
    for (const summary of slice) {
      const validated = this.#codec.validateStoredManifest(
        summary.manifest,
        input.binding,
        input.wikiId,
      );
      if (!validated.ok) {
        return refusalFromOutcome(operation, validated, { ...baseDetail });
      }
      const manifest = validated.value;
      items.push({
        snapshotId: summary.snapshotId,
        repositoryId: summary.repositoryId,
        wikiId: summary.wikiId,
        watermark: manifest.provenance.watermark,
        format: 'provident-graph/1',
        formatVersion: 1,
        createdAt: summary.createdAt,
        counts: {
          documents: manifest.provenance.counts.documents,
          facts: manifest.provenance.counts.facts,
          ignoredUnknown: manifest.provenance.counts.ignoredUnknown,
        },
      });
    }
    const nextPosition = position + items.length;
    const nextCursor =
      items.length > 0 && nextPosition < sorted.length
        ? this.#cursorCodec.encode(input.binding, nextPosition)
        : null;
    return successResult(
      operation,
      'backup.snapshot.listed',
      { items, nextCursor: nextCursor ?? null },
      {
        ...baseDetail,
        itemCount: items.length,
        hasNextCursor: nextCursor !== null,
      },
    );
  }
}

export function cursorRepositoryId(binding: RepositoryBinding): RepositoryId {
  return binding.repositoryId;
}
