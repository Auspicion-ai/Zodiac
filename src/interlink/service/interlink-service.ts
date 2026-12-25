import type { InterlinkRuntime } from '../bounds/interlink-runtime.ts';
import type { Outcome, InterlinkPort } from '../ports/interlink-port.ts';
import type {
  CapabilityLinkBindingView,
  CapabilityLinkIssued,
  CreateCopyInput,
  CreateLiveLinkInput,
  ContinueCopyInput,
  IssueCapabilityLinkGrantInput,
  ListCapabilityLinkGrantsInput,
  ListCapabilityLinkGrantsResult,
  ListReferencesInput,
  ListReferencesResult,
  PullLiveUpdateInput,
  PullLiveUpdateResult,
  ReferenceRecord,
  ResolveCapabilityLinkInput,
  ResolveReferenceInput,
  ResolvedCapabilityLink,
  RevalidateReferencesInput,
  RevalidateReferencesResult,
  RevokeCapabilityLinkGrantInput,
  RevokeLiveLinkInput,
  ResyncLiveLinkInput,
} from '../ports/interlink-port.ts';
import {
  extractSafeLogIds,
  OperationReporter,
} from '../logging/redacted-events.ts';
import {
  safeGet,
  safePlainObject,
} from '../errors/input-validation.ts';
import {
  parseContinueCopyInput,
  parseCreateCopyInput,
  parseCreateLiveLinkInput,
  parseIssueCapabilityLinkGrantInput,
  parseListCapabilityLinkGrantsInput,
  parseListReferencesInput,
  parsePullLiveUpdateInput,
  parseResolveCapabilityLinkInput,
  parseResolveReferenceInput,
  parseRevalidateReferencesInput,
  parseRevokeCapabilityLinkGrantInput,
  parseRevokeLiveLinkInput,
  parseResyncLiveLinkInput,
} from '../errors/operation-inputs.ts';
import { refuse } from '../errors/refusal-mapping.ts';
import { nowMs, runWithOperationDeadline } from '../errors/operation-support.ts';
import { CrossTenantBindingAdapterImpl } from '../capabilities/cross-tenant-binding-adapter.ts';
import { CapabilityVerifyService } from '../capabilities/verify-service.ts';
import { CapabilityBindingService } from '../capabilities/binding-service.ts';
import { LiveLinkService } from '../references/live-link-service.ts';
import { CopyService } from '../references/copy-service.ts';
import { RevalidateService } from '../references/revalidate-service.ts';
import { LiveUpdatePullService } from '../links/live-update-pull.ts';
import { ListService } from '../audit/list-service.ts';

export class InterlinkService implements InterlinkPort {
  readonly #runtime: InterlinkRuntime;
  readonly #verify: CapabilityVerifyService;
  readonly #binding: CapabilityBindingService;
  readonly #liveLink: LiveLinkService;
  readonly #copy: CopyService;
  readonly #revalidate: RevalidateService;
  readonly #pull: LiveUpdatePullService;
  readonly #list: ListService;

  constructor(runtime: InterlinkRuntime) {
    this.#runtime = runtime;
    const crossTenant = new CrossTenantBindingAdapterImpl(runtime.identity);
    this.#verify = new CapabilityVerifyService(runtime, crossTenant);
    this.#binding = new CapabilityBindingService(runtime, crossTenant);
    this.#liveLink = new LiveLinkService(runtime, this.#verify);
    this.#copy = new CopyService(runtime, this.#verify);
    this.#revalidate = new RevalidateService(runtime);
    this.#pull = new LiveUpdatePullService(runtime, this.#verify);
    this.#list = new ListService(runtime);
  }

  #context(raw: unknown): unknown {
    try {
      const obj = safePlainObject(raw);
      return obj ? safeGet(obj, 'ctx') : undefined;
    } catch {
      return undefined;
    }
  }

  async #run<T>(
    operation: string,
    raw: unknown,
    fn: (reporter: OperationReporter) => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    const ids = extractSafeLogIds(
      this.#context(raw),
      this.#runtime.limits.correlationIdBytesMax(),
    );
    const reporter = new OperationReporter(this.#runtime.logger, operation, ids);
    try {
      return await runWithOperationDeadline(this.#runtime, operation, () => fn(reporter));
    } catch {
      if (!reporter.logged) reporter.refusal('internal_error');
      return refuse('internal_error');
    }
  }

  createLiveLink(input: CreateLiveLinkInput): Promise<Outcome<ReferenceRecord>> {
    return this.#run('createLiveLink', input, async (reporter) => {
      const parsed = parseCreateLiveLinkInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#liveLink.createLiveLink(parsed.value, reporter);
    });
  }

  createCopy(input: CreateCopyInput): Promise<Outcome<ReferenceRecord>> {
    return this.#run('createCopy', input, async (reporter) => {
      const parsed = parseCreateCopyInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#copy.createCopy(parsed.value, reporter);
    });
  }

  continueCopy(input: ContinueCopyInput): Promise<Outcome<ReferenceRecord>> {
    return this.#run('continueCopy', input, async (reporter) => {
      const parsed = parseContinueCopyInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#copy.continueCopy(parsed.value, reporter);
    });
  }

  resolveReference(input: ResolveReferenceInput): Promise<Outcome<ReferenceRecord>> {
    return this.#run('resolveReference', input, async (reporter) => {
      const parsed = parseResolveReferenceInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#liveLink.resolveReference(parsed.value, reporter);
    });
  }

  resolveCapabilityLink(
    input: ResolveCapabilityLinkInput,
  ): Promise<Outcome<ResolvedCapabilityLink>> {
    return this.#run('resolveCapabilityLink', input, async (reporter) => {
      const parsed = parseResolveCapabilityLinkInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#verify.resolveCapabilityLink(parsed.value, reporter);
    });
  }

  pullLiveUpdate(input: PullLiveUpdateInput): Promise<Outcome<PullLiveUpdateResult>> {
    return this.#run('pullLiveUpdate', input, async (reporter) => {
      const parsed = parsePullLiveUpdateInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#pull.pullLiveUpdate(parsed.value, reporter);
    });
  }

  resyncLiveLink(input: ResyncLiveLinkInput): Promise<Outcome<ReferenceRecord>> {
    return this.#run('resyncLiveLink', input, async (reporter) => {
      const parsed = parseResyncLiveLinkInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#liveLink.resyncLiveLink(parsed.value, reporter);
    });
  }

  revokeLiveLink(input: RevokeLiveLinkInput): Promise<Outcome<ReferenceRecord>> {
    return this.#run('revokeLiveLink', input, async (reporter) => {
      const parsed = parseRevokeLiveLinkInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#liveLink.revokeLiveLink(parsed.value, reporter);
    });
  }

  revalidateReferences(
    input: RevalidateReferencesInput,
  ): Promise<Outcome<RevalidateReferencesResult>> {
    return this.#run('revalidateReferences', input, async (reporter) => {
      const parsed = parseRevalidateReferencesInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#revalidate.revalidateReferences(parsed.value, reporter);
    });
  }

  issueCapabilityLinkGrant(
    input: IssueCapabilityLinkGrantInput,
  ): Promise<Outcome<CapabilityLinkIssued>> {
    return this.#run('issueCapabilityLinkGrant', input, async (reporter) => {
      const parsed = parseIssueCapabilityLinkGrantInput(
        input,
        this.#runtime.limits,
        nowMs(this.#runtime),
      );
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#binding.issueCapabilityLinkGrant(parsed.value, reporter);
    });
  }

  revokeCapabilityLinkGrant(
    input: RevokeCapabilityLinkGrantInput,
  ): Promise<Outcome<CapabilityLinkBindingView>> {
    return this.#run('revokeCapabilityLinkGrant', input, async (reporter) => {
      const parsed = parseRevokeCapabilityLinkGrantInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#binding.revokeCapabilityLinkGrant(parsed.value, reporter);
    });
  }

  listReferences(input: ListReferencesInput): Promise<Outcome<ListReferencesResult>> {
    return this.#run('listReferences', input, async (reporter) => {
      const parsed = parseListReferencesInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#list.listReferences(parsed.value, reporter);
    });
  }

  listCapabilityLinkGrants(
    input: ListCapabilityLinkGrantsInput,
  ): Promise<Outcome<ListCapabilityLinkGrantsResult>> {
    return this.#run('listCapabilityLinkGrants', input, async (reporter) => {
      const parsed = parseListCapabilityLinkGrantsInput(input, this.#runtime.limits);
      if (!parsed.ok) {
        reporter.refusal(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
        return refuse(parsed.refusal, {
          ...(parsed.field !== undefined ? { field: parsed.field } : {}),
        });
      }
      return this.#list.listCapabilityLinkGrants(parsed.value, reporter);
    });
  }
}
