import type {
  OperationContext,
  Outcome,
  RepositoryId,
  ResolvedAuthority,
} from '../ports/backup-repository-port.ts';
import { okOutcome, refuseBackup } from '../errors/refusal-mapping.ts';

export interface RepositoryBinding {
  readonly repositoryId: RepositoryId;
  readonly tenantId: string;
  readonly wikiId: string;
  readonly format: 'restic';
  readonly encryption: 'client-side';
  readonly chunking: 'content-defined';
}

export interface BindingOperationOptions {
  readonly signal?: AbortSignal;
}

export interface RepositoryBindingResolver {
  resolve(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    repositoryId?: RepositoryId,
    options?: BindingOperationOptions,
  ): Promise<Outcome<RepositoryBinding>>;
  listBoundRepositories(
    ctx: OperationContext,
    authority: ResolvedAuthority,
    options?: BindingOperationOptions,
  ): Promise<Outcome<readonly RepositoryBinding[]>>;
}

export interface RepositoryBindingConfig {
  readonly repositoryId: string;
  readonly tenantId: string;
  readonly wikiId: string;
  readonly primary?: boolean;
}

export class InMemoryRepositoryBindingResolver implements RepositoryBindingResolver {
  readonly #bindings: RepositoryBindingConfig[] = [];

  constructor(configs: readonly RepositoryBindingConfig[] = []) {
    for (const config of configs) {
      this.bind(config);
    }
  }

  bind(config: RepositoryBindingConfig): void {
    this.#bindings.push({ ...config });
  }

  async resolve(
    _ctx: OperationContext,
    authority: ResolvedAuthority,
    repositoryId?: RepositoryId,
    options: BindingOperationOptions = {},
  ): Promise<Outcome<RepositoryBinding>> {
    if (options.signal?.aborted === true) {
      return refuseBackup('upstream_unavailable');
    }
    const candidates = this.#forWiki(authority);
    if (candidates.length === 0) {
      return refuseBackup('validation_error', { field: 'repositoryId' });
    }
    if (repositoryId !== undefined) {
      const found = candidates.find((b) => b.repositoryId === repositoryId);
      if (!found) return refuseBackup('validation_error', { field: 'repositoryId' });
      return okOutcome(found);
    }
    const primary = candidates.filter((b) => this.#isPrimary(b));
    if (primary.length === 1 && primary[0] !== undefined) return okOutcome(primary[0]);
    if (candidates.length === 1 && candidates[0] !== undefined) return okOutcome(candidates[0]);
    return refuseBackup('validation_error', { field: 'repositoryId' });
  }

  async listBoundRepositories(
    _ctx: OperationContext,
    authority: ResolvedAuthority,
    options: BindingOperationOptions = {},
  ): Promise<Outcome<readonly RepositoryBinding[]>> {
    if (options.signal?.aborted === true) {
      return refuseBackup('upstream_unavailable');
    }
    return okOutcome(this.#forWiki(authority));
  }

  #forWiki(authority: ResolvedAuthority): readonly RepositoryBinding[] {
    const matched = this.#bindings.filter(
      (b) => b.tenantId === authority.tenantId && b.wikiId === authority.wikiId,
    );
    matched.sort((a, b) => (a.repositoryId < b.repositoryId ? -1 : a.repositoryId > b.repositoryId ? 1 : 0));
    const seen = new Set<string>();
    const out: RepositoryBinding[] = [];
    for (const b of matched) {
      if (seen.has(b.repositoryId)) continue;
      seen.add(b.repositoryId);
      out.push({
        repositoryId: b.repositoryId as RepositoryId,
        tenantId: b.tenantId,
        wikiId: b.wikiId,
        format: 'restic',
        encryption: 'client-side',
        chunking: 'content-defined',
      });
    }
    return out;
  }

  #isPrimary(binding: RepositoryBinding): boolean {
    const config = this.#bindings.find(
      (b) =>
        b.repositoryId === binding.repositoryId &&
        b.tenantId === binding.tenantId &&
        b.wikiId === binding.wikiId,
    );
    return config?.primary === true;
  }
}
