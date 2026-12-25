import type {
  ServiceComposition,
  ComposeBackupSnapshotInput,
  ComposeListSnapshotsInput,
  ComposeVerifySnapshotInput,
  ComposePruneSnapshotsInput,
  ComposeRestoreStoreInput,
  ComposeGetRestoreStatusInput,
  ComposeReconcileRestoreInput,
  ComposeQuarantineWikiInput,
  ComposeRebuildCatalogInput,
  ComposeSyncCatalogInput,
  ComposeGetCatalogStateInput,
  ComposeQueryPrivateInput,
  ComposeQueryPublicInput,
  ComposeExportSnapshotInput,
  ComposeReadSettingsInput,
  ComposeReplaceSettingInput,
  ComposeRetireSettingInput,
  ComposeGetPublicationStateInput,
  ComposeTransitionPublicationInput,
  ComposeReprojectPublishedInput,
  ComposeCheckPublicationGateInput,
  ComposePublicFactSheetInput,
  ComposeGateCitationInput,
  ComposePullPublishedChangesInput,
  ComposeResyncPublishedFeedInput,
  ComposePullNotificationBatchesInput,
  ComposeCheckPublicPublicationGateInput,
  ComposeRequestDeletionInput,
  ComposeRunDeletionSweepInput,
  ComposeFinalizeWikiDeletionInput,
  ComposeRecordTombstonePropagationInput,
  ComposeGetDeletionSweepStatusInput,
  ComposeCoordinateTenantDeletionInput,
  ComposeInterlinkRevalidationInput,
  ComposeInterlinkCommand,
  ComposeCapabilityResolveInput,
  ComposeCrossInstanceCatalogPageInput,
  ComposeCrossInstanceChangesInput,
  ComposeCrossInstancePublicGateInput,
  ComposeFetchTargetAuthorityInput,
  ComposeIssueCrossTenantCapabilityBindingInput,
  ComposeVerifyCrossTenantCapabilityBindingInput,
  ComposeRevokeCrossTenantCapabilityBindingInput,
  ComposeAdvertiseWikiInput,
  ComposeWithdrawWikiInput,
  ComposeGetDiscoveryRecordInput,
  ComposeRecoverEscrowKeyInput,
  ComposeProvisionTenantWikiInput,
  ComposeDeploymentChecksInput,
  ComposeLiftWikiEncryptionInput,
  ComposeIssueRepositoryKeyCapabilityInput,
  CreateLiveLinkInput,
  CreateCopyInput,
  ContinueCopyInput,
  ResolveReferenceInput,
  PullLiveUpdateInput,
  ResyncLiveLinkInput,
  RevokeLiveLinkInput,
  IssueCapabilityLinkGrantInput,
  RevokeCapabilityLinkGrantInput,
  ListReferencesInput,
  ListCapabilityLinkGrantsInput,
  Outcome,
  ServiceOperationId,
  IdentityPort,
  KeyCustodyPort,
  PreAuthCommand,
  SessionCommand,
  AuthorityCommand,
  SnapshotWriteOutcome,
  SnapshotPage,
  SnapshotVerification,
  PruneResult,
  RestoreOrchestrationResult,
  RestoreStatusView,
  ReconciliationOrchestrationResult,
  CatalogIndexState,
  CatalogChangeSyncResult,
  CatalogStateView,
  CatalogQueryResult,
  CatalogQuarantineState,
  ExportPullResult,
  WikiSettingsView,
  SettingsRecord,
  RetiredSetting,
  PublicationRecord,
  PublicationGateDecision,
  PublicFactSheet,
  CitationGateDecision,
  PublishedChangeBatch,
  FeedBaseline,
  NotificationBatchPage,
  DeletionOrchestrationResult,
  DeletionSweepStatus,
  TenantDeletionCoordination,
  TenantDeletionCoordinationResult,
  TenantProvisioningObservation,
  ComposeVerifyTenantProvisioningInput,
  RevalidateReferencesResult,
  ReferenceRecord,
  ResolvedCapabilityLink,
  PullLiveUpdateResult,
  CapabilityLinkIssued,
  CapabilityLinkBinding,
  ListReferencesResult,
  ListCapabilityLinkGrantsResult,
  CrossInstanceCatalogPage,
  CrossInstanceChangePage,
  ResolvedAuthority,
  CrossTenantCapabilityBindingIssued,
  CrossTenantCapabilityBindingResolved,
  CrossTenantCapabilityBindingRecord,
  DiscoveryAdvertisementRecord,
  EscrowRelease,
  TenantWikiRecord,
  WikiEncryptionLift,
  ScopedRepositoryKeyCapability,
  DeploymentChecksResult,
  AccountRecord,
  AuthenticatedSession,
  OidcLinkRecord,
  DeviceEnrollment,
  DeviceRecord,
  SecondFactorRecord,
  TenantRecord,
  AclRow,
  AclLookup,
  AclRemoval,
  CapabilityGrantIssued,
  CapabilityGrantRecord,
  KeyRecord,
} from '../ports/composition-operations.ts';
import type {
  Clock,
  ExternalOperationContext,
  IdGenerator,
  RequestIds,
  ServiceRefusalName,
} from '../ports/service-surface-port.ts';
import type { LimitsAdapter } from '../bounds/limits-adapter.ts';
import { LimitsAdapter as LimitsAdapterClass } from '../bounds/limits-adapter.ts';
import type { RedactedLogEmitter } from '../logging/redacted-log.ts';
import { RedactedLogEmitter as RedactedLogEmitterClass, InMemoryServiceLogSink } from '../logging/redacted-log.ts';
import { createServiceClock, createServiceIdGenerator } from '../authority/id-generator.ts';
import { OperationDeadline, runWithDeadline } from './deadline.ts';
import { isPlainObject } from '../../shared/validation.ts';
import { normalizeOutcome, refuseValue } from '../errors/refusal-mapping.ts';
import type { BackupOrchestrator } from './backup-orchestrator.ts';
import type { RestoreOrchestrator } from './restore-orchestrator.ts';
import type { CatalogOrchestrator } from './catalog-orchestrator.ts';
import type { PublicationOrchestrator } from './publication-orchestrator.ts';
import type { DeletionSweepOrchestrator } from './deletion-sweep-orchestrator.ts';
import type { InterlinkOrchestrator } from './interlink-orchestrator.ts';
import type { SearchOrchestrator } from './search-orchestrator.ts';
import type { DiscoveryOrchestrator } from './discovery-orchestrator.ts';
import type { SettingsOrchestrator } from './settings-orchestrator.ts';
import type { IdentityOrchestrator } from './identity-orchestrator.ts';
import type { DeploymentOrchestrator } from './deployment-orchestrator.ts';

export interface OrchestratorSet {
  readonly backup: BackupOrchestrator;
  readonly restore: RestoreOrchestrator;
  readonly catalog: CatalogOrchestrator;
  readonly publication: PublicationOrchestrator;
  readonly deletion: DeletionSweepOrchestrator;
  readonly interlink: InterlinkOrchestrator;
  readonly search: SearchOrchestrator;
  readonly discovery: DiscoveryOrchestrator;
  readonly settings: SettingsOrchestrator;
  readonly identity: IdentityOrchestrator;
  readonly deployment: DeploymentOrchestrator;
}

export interface FacadeDeps {
  readonly limits?: LimitsAdapter;
  readonly log?: RedactedLogEmitter;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
}

function extractIds(input: unknown, ids: IdGenerator): RequestIds {
  try {
    if (isPlainObject(input) && isPlainObject(input.ctx)) {
      const ctx = input.ctx as Record<string, unknown>;
      if (
        typeof ctx.requestId === 'string' &&
        ctx.requestId.length > 0 &&
        typeof ctx.correlationId === 'string' &&
        ctx.correlationId.length > 0
      ) {
        return { requestId: ctx.requestId, correlationId: ctx.correlationId };
      }
    }
  } catch {
    // ignore hostile input; generate ids
  }
  return { requestId: ids.requestId(), correlationId: ids.correlationId() };
}

const READ_ONLY_OPERATIONS = new Set<ServiceOperationId>([
  'composeListSnapshots',
  'composeVerifySnapshot',
  'composeGetRestoreStatus',
  'composeGetCatalogState',
  'composeQueryPrivate',
  'composeQueryPublic',
  'composeExportSnapshot',
  'composeReadSettings',
  'composeGetPublicationState',
  'composeCheckPublicationGate',
  'composePublicFactSheet',
  'composeGateCitation',
  'composePullPublishedChanges',
  'composePullNotificationBatches',
  'composeCheckPublicPublicationGate',
  'composeGetDeletionSweepStatus',
  'composeCrossInstanceCatalogPage',
  'composeCrossInstanceChanges',
  'composeCrossInstancePublicGate',
  'composeGetDiscoveryRecord',
  'composeDeploymentChecks',
  'composeVerifyTenantProvisioning',
  'composeResolveCapabilityLink',
  'composeVerifyCrossTenantCapabilityBinding',
  'composeListReferences',
  'composeListCapabilityLinkGrants',
  'composeGetTenantRecord',
  'composeGetAclRow',
  'composeGetKeyRecord',
]);

export class ServiceCompositionFacade implements ServiceComposition {
  readonly orchestrators: OrchestratorSet;
  readonly limits: LimitsAdapter;
  readonly log: RedactedLogEmitter;
  readonly clock: Clock;
  readonly ids: IdGenerator;

  constructor(orchestrators: OrchestratorSet, deps: FacadeDeps = {}) {
    this.orchestrators = orchestrators;
    const anyOrch = orchestrators as unknown as {
      readonly backup?: { readonly log?: RedactedLogEmitter; readonly limits?: LimitsAdapter };
      readonly publication?: { readonly log?: RedactedLogEmitter; readonly limits?: LimitsAdapter };
      readonly restore?: { readonly clock?: Clock };
    };
    this.limits =
      deps.limits ?? anyOrch.backup?.limits ?? anyOrch.publication?.limits ?? new LimitsAdapterClass();
    this.log =
      deps.log ??
      anyOrch.backup?.log ??
      anyOrch.publication?.log ??
      new RedactedLogEmitterClass(new InMemoryServiceLogSink(), this.limits);
    this.clock = deps.clock ?? anyOrch.restore?.clock ?? createServiceClock();
    this.ids = deps.ids ?? createServiceIdGenerator();
  }

  async #invoke<T>(
    operation: ServiceOperationId,
    input: unknown,
    fn: () => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    const ids = extractIds(input, this.ids);
    const timeoutMs = this.limits.requestTimeoutMs();
    const deadline = new OperationDeadline(timeoutMs);
    try {
      const promise = runWithDeadline(deadline, () => fn());
      const raw = await this.#withTimeout(promise, timeoutMs, deadline);
      if (raw === TIMEOUT) {
        deadline.abort();
        if (READ_ONLY_OPERATIONS.has(operation)) {
          const refusal = refuseValue<T>('upstream_unavailable');
          this.#logRefusal(operation, ids, refusal);
          return refusal;
        }
        this.log.event({
          level: 'warn',
          event: 'request.timed_out',
          operation,
          refusal: 'upstream_unavailable',
          ids,
          detail: { partial: true },
        });
        return {
          ok: true,
          value: {
            status: 'ambiguous',
            ambiguous: true,
            timedOut: true,
            recoveryRequired: true,
            complete: false,
            partial: true,
            refusal: 'upstream_unavailable',
          } as T,
        };
      }
      const outcome = normalizeOutcome<T>(raw);
      if (!outcome.ok) this.#logRefusal(operation, ids, outcome);
      return outcome;
    } catch {
      if (deadline.expired()) {
        deadline.abort();
        if (READ_ONLY_OPERATIONS.has(operation)) {
          const refusal = refuseValue<T>('upstream_unavailable');
          this.#logRefusal(operation, ids, refusal);
          return refusal;
        }
        this.log.event({
          level: 'warn',
          event: 'request.timed_out',
          operation,
          refusal: 'upstream_unavailable',
          ids,
          detail: { partial: true },
        });
        return {
          ok: true,
          value: {
            status: 'ambiguous',
            ambiguous: true,
            timedOut: true,
            recoveryRequired: true,
            complete: false,
            partial: true,
            refusal: 'upstream_unavailable',
          } as T,
        };
      }
      const refusal = refuseValue<T>('internal_error');
      this.#logRefusal(operation, ids, refusal);
      return refusal;
    }
  }

  async #withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    deadline: OperationDeadline,
  ): Promise<T | typeof TIMEOUT> {
    const safePromise = promise.catch(() => {
      throw new Error('upstream_failure');
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<typeof TIMEOUT>((resolve) => {
      timer = setTimeout(() => {
        deadline.abort();
        resolve(TIMEOUT);
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref();
      }
    });
    try {
      return await Promise.race([safePromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  #isAdditive(input: unknown): boolean {
    try {
      return isPlainObject(input) && input.posture === 'additive';
    } catch {
      return false;
    }
  }

  #logRefusal(operation: ServiceOperationId, ids: RequestIds, outcome: Outcome<unknown>): void {
    if (outcome.ok) return;
    const refusal: ServiceRefusalName = outcome.refusal;
    const detail =
      refusal === 'rate_limited' ? ({ httpStatus: 429 } as const) : undefined;
    this.log.refusal({
      level: refusal === 'internal_error' ? 'error' : 'warn',
      event:
        refusal === 'internal_error'
          ? 'request.internal_error'
          : refusal === 'rate_limited'
            ? 'request.rate_limited'
            : 'request.refused',
      operation,
      refusal,
      ids,
      ...(outcome.field !== undefined ? { field: outcome.field } : {}),
      ...(outcome.subject !== undefined ? { subject: outcome.subject } : {}),
      ...(detail !== undefined ? { detail } : {}),
    });
  }

  composeBackupSnapshot(input: ComposeBackupSnapshotInput): Promise<Outcome<SnapshotWriteOutcome>> {
    return this.#invoke('composeBackupSnapshot', input, () => this.orchestrators.backup.writeSnapshot(input));
  }
  composeListSnapshots(input: ComposeListSnapshotsInput): Promise<Outcome<SnapshotPage>> {
    return this.#invoke('composeListSnapshots', input, () => this.orchestrators.backup.listSnapshots(input));
  }
  composeVerifySnapshot(input: ComposeVerifySnapshotInput): Promise<Outcome<SnapshotVerification>> {
    return this.#invoke('composeVerifySnapshot', input, () => this.orchestrators.backup.verifySnapshot(input));
  }
  composePruneSnapshots(input: ComposePruneSnapshotsInput): Promise<Outcome<PruneResult>> {
    return this.#invoke('composePruneSnapshots', input, () => this.orchestrators.backup.pruneSnapshots(input));
  }
  composeRestoreStore(input: ComposeRestoreStoreInput): Promise<Outcome<RestoreOrchestrationResult>> {
    return this.#invoke('composeRestoreStore', input, () => this.orchestrators.restore.restoreStore(input));
  }
  composeGetRestoreStatus(input: ComposeGetRestoreStatusInput): Promise<Outcome<RestoreStatusView>> {
    return this.#invoke('composeGetRestoreStatus', input, () => this.orchestrators.restore.getRestoreStatus(input));
  }
  composeReconcileRestore(input: ComposeReconcileRestoreInput): Promise<Outcome<ReconciliationOrchestrationResult>> {
    return this.#invoke('composeReconcileRestore', input, () => this.orchestrators.restore.reconcileRestore(input));
  }
  composeQuarantineWiki(input: ComposeQuarantineWikiInput): Promise<Outcome<CatalogQuarantineState>> {
    return this.#invoke('composeQuarantineWiki', input, () => this.orchestrators.restore.quarantineWiki(input));
  }
  composeRebuildCatalog(input: ComposeRebuildCatalogInput): Promise<Outcome<CatalogIndexState>> {
    return this.#invoke('composeRebuildCatalog', input, () => this.orchestrators.catalog.rebuild(input));
  }
  composeSyncCatalog(input: ComposeSyncCatalogInput): Promise<Outcome<CatalogChangeSyncResult>> {
    return this.#invoke('composeSyncCatalog', input, () => this.orchestrators.catalog.sync(input));
  }
  composeGetCatalogState(input: ComposeGetCatalogStateInput): Promise<Outcome<CatalogStateView>> {
    return this.#invoke('composeGetCatalogState', input, () => this.orchestrators.catalog.getState(input));
  }
  composeQueryPrivate(input: ComposeQueryPrivateInput): Promise<Outcome<CatalogQueryResult>> {
    return this.#invoke('composeQueryPrivate', input, () => this.orchestrators.catalog.queryPrivate(input));
  }
  composeQueryPublic(input: ComposeQueryPublicInput): Promise<Outcome<CatalogQueryResult>> {
    return this.#invoke('composeQueryPublic', input, () => this.orchestrators.search.queryPublic(input));
  }
  composeExportSnapshot(input: ComposeExportSnapshotInput): Promise<Outcome<ExportPullResult>> {
    return this.#invoke('composeExportSnapshot', input, () => this.orchestrators.catalog.exportSnapshot(input));
  }
  composeReadSettings(input: ComposeReadSettingsInput): Promise<Outcome<WikiSettingsView>> {
    return this.#invoke('composeReadSettings', input, () => this.orchestrators.settings.read(input));
  }
  composeReplaceSetting(input: ComposeReplaceSettingInput): Promise<Outcome<SettingsRecord>> {
    return this.#invoke('composeReplaceSetting', input, () => this.orchestrators.settings.replace(input));
  }
  composeRetireSetting(input: ComposeRetireSettingInput): Promise<Outcome<RetiredSetting>> {
    return this.#invoke('composeRetireSetting', input, () => this.orchestrators.settings.retire(input));
  }
  composeGetPublicationState(input: ComposeGetPublicationStateInput): Promise<Outcome<PublicationRecord>> {
    return this.#invoke('composeGetPublicationState', input, () => this.orchestrators.publication.getState(input));
  }
  composeTransitionPublication(input: ComposeTransitionPublicationInput): Promise<Outcome<PublicationRecord>> {
    return this.#invoke('composeTransitionPublication', input, () => this.orchestrators.publication.transition(input));
  }
  composeReprojectPublished(input: ComposeReprojectPublishedInput): Promise<Outcome<PublicationRecord>> {
    return this.#invoke('composeReprojectPublished', input, () => this.orchestrators.publication.reproject(input));
  }
  composeCheckPublicationGate(input: ComposeCheckPublicationGateInput): Promise<Outcome<PublicationGateDecision>> {
    return this.#invoke('composeCheckPublicationGate', input, () => this.orchestrators.publication.checkGate(input));
  }
  composePublicFactSheet(input: ComposePublicFactSheetInput): Promise<Outcome<PublicFactSheet>> {
    return this.#invoke('composePublicFactSheet', input, () => this.orchestrators.publication.getPublicFactSheet(input));
  }
  composeGateCitation(input: ComposeGateCitationInput): Promise<Outcome<CitationGateDecision>> {
    return this.#invoke('composeGateCitation', input, () => this.orchestrators.publication.gateCitation(input));
  }
  composePullPublishedChanges(input: ComposePullPublishedChangesInput): Promise<Outcome<PublishedChangeBatch>> {
    return this.#invoke('composePullPublishedChanges', input, () => this.orchestrators.publication.pullChanges(input));
  }
  composeResyncPublishedFeed(input: ComposeResyncPublishedFeedInput): Promise<Outcome<FeedBaseline>> {
    return this.#invoke('composeResyncPublishedFeed', input, () => this.orchestrators.publication.resyncFeed(input));
  }
  composePullNotificationBatches(input: ComposePullNotificationBatchesInput): Promise<Outcome<NotificationBatchPage>> {
    return this.#invoke('composePullNotificationBatches', input, () => this.orchestrators.publication.pullNotifications(input));
  }
  composeCheckPublicPublicationGate(input: ComposeCheckPublicPublicationGateInput): Promise<Outcome<PublicationGateDecision>> {
    return this.#invoke('composeCheckPublicPublicationGate', input, () => this.orchestrators.publication.checkPublicGate(input));
  }
  composeRequestDeletion(input: ComposeRequestDeletionInput): Promise<Outcome<DeletionOrchestrationResult>> {
    return this.#invoke('composeRequestDeletion', input, () => this.orchestrators.deletion.requestDeletion(input));
  }
  composeRunDeletionSweep(input: ComposeRunDeletionSweepInput): Promise<Outcome<DeletionOrchestrationResult>> {
    return this.#invoke('composeRunDeletionSweep', input, () => this.orchestrators.deletion.runSweep(input));
  }
  composeFinalizeWikiDeletion(input: ComposeFinalizeWikiDeletionInput): Promise<Outcome<DeletionSweepStatus>> {
    return this.#invoke('composeFinalizeWikiDeletion', input, () => this.orchestrators.deletion.finalize(input));
  }
  composeRecordTombstonePropagation(input: ComposeRecordTombstonePropagationInput): Promise<Outcome<DeletionSweepStatus>> {
    return this.#invoke('composeRecordTombstonePropagation', input, () => this.orchestrators.deletion.recordTombstonePropagation(input));
  }
  composeGetDeletionSweepStatus(input: ComposeGetDeletionSweepStatusInput): Promise<Outcome<DeletionSweepStatus>> {
    return this.#invoke('composeGetDeletionSweepStatus', input, () => this.orchestrators.deletion.getStatus(input));
  }
  composeCoordinateTenantDeletion(input: ComposeCoordinateTenantDeletionInput): Promise<Outcome<TenantDeletionCoordinationResult>> {
    return this.#invoke('composeCoordinateTenantDeletion', input, () => this.orchestrators.deletion.coordinateTenantDeletion(input));
  }
  composeInterlinkRevalidation(input: ComposeInterlinkRevalidationInput): Promise<Outcome<RevalidateReferencesResult>> {
    return this.#invoke('composeInterlinkRevalidation', input, () => this.orchestrators.interlink.revalidate(input));
  }
  composeCreateLiveLink(input: ComposeInterlinkCommand<CreateLiveLinkInput>): Promise<Outcome<ReferenceRecord>> {
    return this.#invoke('composeCreateLiveLink', input, () => this.orchestrators.interlink.createLiveLink(input));
  }
  composeCreateCopy(input: ComposeInterlinkCommand<CreateCopyInput>): Promise<Outcome<ReferenceRecord>> {
    return this.#invoke('composeCreateCopy', input, () => this.orchestrators.interlink.createCopy(input));
  }
  composeContinueCopy(input: ComposeInterlinkCommand<ContinueCopyInput>): Promise<Outcome<ReferenceRecord>> {
    return this.#invoke('composeContinueCopy', input, () => this.orchestrators.interlink.continueCopy(input));
  }
  composeResolveReference(input: ComposeInterlinkCommand<ResolveReferenceInput>): Promise<Outcome<ReferenceRecord>> {
    return this.#invoke('composeResolveReference', input, () => this.orchestrators.interlink.resolveReference(input));
  }
  composeResolveCapabilityLink(input: ComposeCapabilityResolveInput): Promise<Outcome<ResolvedCapabilityLink>> {
    return this.#invoke('composeResolveCapabilityLink', input, () => this.orchestrators.interlink.resolveCapabilityLink(input));
  }
  composePullLiveUpdate(input: ComposeInterlinkCommand<PullLiveUpdateInput>): Promise<Outcome<PullLiveUpdateResult>> {
    return this.#invoke('composePullLiveUpdate', input, () => this.orchestrators.interlink.pullLiveUpdate(input));
  }
  composeResyncLiveLink(input: ComposeInterlinkCommand<ResyncLiveLinkInput>): Promise<Outcome<ReferenceRecord>> {
    return this.#invoke('composeResyncLiveLink', input, () => this.orchestrators.interlink.resyncLiveLink(input));
  }
  composeRevokeLiveLink(input: ComposeInterlinkCommand<RevokeLiveLinkInput>): Promise<Outcome<ReferenceRecord>> {
    return this.#invoke('composeRevokeLiveLink', input, () => this.orchestrators.interlink.revokeLiveLink(input));
  }
  composeIssueCapabilityLinkGrant(input: ComposeInterlinkCommand<IssueCapabilityLinkGrantInput>): Promise<Outcome<CapabilityLinkIssued>> {
    return this.#invoke('composeIssueCapabilityLinkGrant', input, () => this.orchestrators.interlink.issueCapabilityLinkGrant(input));
  }
  composeRevokeCapabilityLinkGrant(input: ComposeInterlinkCommand<RevokeCapabilityLinkGrantInput>): Promise<Outcome<CapabilityLinkBinding>> {
    return this.#invoke('composeRevokeCapabilityLinkGrant', input, () => this.orchestrators.interlink.revokeCapabilityLinkGrant(input));
  }
  composeListReferences(input: ComposeInterlinkCommand<ListReferencesInput>): Promise<Outcome<ListReferencesResult>> {
    return this.#invoke('composeListReferences', input, () => this.orchestrators.interlink.listReferences(input));
  }
  composeListCapabilityLinkGrants(input: ComposeInterlinkCommand<ListCapabilityLinkGrantsInput>): Promise<Outcome<ListCapabilityLinkGrantsResult>> {
    return this.#invoke('composeListCapabilityLinkGrants', input, () => this.orchestrators.interlink.listCapabilityLinkGrants(input));
  }
  composeCrossInstanceCatalogPage(input: ComposeCrossInstanceCatalogPageInput): Promise<Outcome<CrossInstanceCatalogPage>> {
    return this.#invoke('composeCrossInstanceCatalogPage', input, () => this.orchestrators.interlink.crossInstanceCatalogPage(input));
  }
  composeCrossInstanceChanges(input: ComposeCrossInstanceChangesInput): Promise<Outcome<CrossInstanceChangePage>> {
    return this.#invoke('composeCrossInstanceChanges', input, () => this.orchestrators.interlink.crossInstanceChanges(input));
  }
  composeCrossInstancePublicGate(input: ComposeCrossInstancePublicGateInput): Promise<Outcome<PublicationGateDecision>> {
    return this.#invoke('composeCrossInstancePublicGate', input, () => this.orchestrators.interlink.crossInstancePublicGate(input));
  }
  composeFetchTargetAuthority(input: ComposeFetchTargetAuthorityInput): Promise<Outcome<ResolvedAuthority>> {
    return this.#invoke('composeFetchTargetAuthority', input, () => this.orchestrators.interlink.fetchTargetAuthority(input));
  }
  composeIssueCrossTenantCapabilityBinding(input: ComposeIssueCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingIssued>> {
    return this.#invoke('composeIssueCrossTenantCapabilityBinding', input, () => this.orchestrators.identity.issueCrossTenantCapabilityBinding(input));
  }
  composeVerifyCrossTenantCapabilityBinding(input: ComposeVerifyCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingResolved>> {
    return this.#invoke('composeVerifyCrossTenantCapabilityBinding', input, () => this.orchestrators.identity.verifyCrossTenantCapabilityBinding(input));
  }
  composeRevokeCrossTenantCapabilityBinding(input: ComposeRevokeCrossTenantCapabilityBindingInput): Promise<Outcome<CrossTenantCapabilityBindingRecord>> {
    return this.#invoke('composeRevokeCrossTenantCapabilityBinding', input, () => this.orchestrators.identity.revokeCrossTenantCapabilityBinding(input));
  }
  composeAdvertiseWiki(input: ComposeAdvertiseWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>> {
    return this.#invoke('composeAdvertiseWiki', input, () => this.orchestrators.discovery.advertise(input));
  }
  composeWithdrawWiki(input: ComposeWithdrawWikiInput): Promise<Outcome<DiscoveryAdvertisementRecord>> {
    return this.#invoke('composeWithdrawWiki', input, () => this.orchestrators.discovery.withdraw(input));
  }
  composeGetDiscoveryRecord(input: ComposeGetDiscoveryRecordInput): Promise<Outcome<DiscoveryAdvertisementRecord>> {
    return this.#invoke('composeGetDiscoveryRecord', input, () => this.orchestrators.discovery.getRecord(input));
  }
  composeRecoverEscrowKey(input: ComposeRecoverEscrowKeyInput): Promise<Outcome<EscrowRelease>> {
    return this.#invoke('composeRecoverEscrowKey', input, () => this.orchestrators.identity.recoverEscrowKey(input));
  }
  composeProvisionTenantWiki(input: ComposeProvisionTenantWikiInput): Promise<Outcome<TenantWikiRecord>> {
    return this.#invoke('composeProvisionTenantWiki', input, () => this.orchestrators.identity.provisionTenantWiki(input));
  }
  composeLiftWikiEncryption(input: ComposeLiftWikiEncryptionInput): Promise<Outcome<WikiEncryptionLift>> {
    return this.#invoke('composeLiftWikiEncryption', input, () => this.orchestrators.identity.liftWikiEncryption(input));
  }
  composeIssueRepositoryKeyCapability(input: ComposeIssueRepositoryKeyCapabilityInput): Promise<Outcome<ScopedRepositoryKeyCapability>> {
    return this.#invoke('composeIssueRepositoryKeyCapability', input, () => this.orchestrators.identity.issueRepositoryKeyCapability(input));
  }
  composeDeploymentChecks(input: ComposeDeploymentChecksInput): Promise<Outcome<DeploymentChecksResult>> {
    return this.#invoke('composeDeploymentChecks', input, () => this.orchestrators.deployment.composeDeploymentChecks(input));
  }
  composeVerifyTenantProvisioning(input: ComposeVerifyTenantProvisioningInput): Promise<Outcome<TenantProvisioningObservation>> {
    return this.#invoke('composeVerifyTenantProvisioning', input, () => this.orchestrators.identity.verifyTenantProvisioning(input));
  }
  composeCreateLocalAccount(input: {
    readonly ctx: ExternalOperationContext;
    readonly command: PreAuthCommand<IdentityPort['createLocalAccount']>;
  }): Promise<Outcome<AccountRecord>> {
    return this.#invoke('composeCreateLocalAccount', input, () => this.orchestrators.identity.createLocalAccount(input));
  }
  composeAuthenticateLocalAccount(input: {
    readonly ctx: ExternalOperationContext;
    readonly command: PreAuthCommand<IdentityPort['authenticateLocalAccount']>;
  }): Promise<Outcome<AuthenticatedSession>> {
    return this.#invoke('composeAuthenticateLocalAccount', input, () => this.orchestrators.identity.authenticateLocalAccount(input));
  }
  composeAuthenticateOidcCallback(input: {
    readonly ctx: ExternalOperationContext;
    readonly command: PreAuthCommand<IdentityPort['authenticateOidcCallback']>;
  }): Promise<Outcome<AuthenticatedSession>> {
    return this.#invoke('composeAuthenticateOidcCallback', input, () => this.orchestrators.identity.authenticateOidcCallback(input));
  }
  composeLinkOidcSubject(input: {
    readonly ctx: ExternalOperationContext;
    readonly sessionAuth: import('../ports/service-surface-port.ts').SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['linkOidcSubject']>;
  }): Promise<Outcome<OidcLinkRecord>> {
    return this.#invoke('composeLinkOidcSubject', input, () => this.orchestrators.identity.linkOidcSubject(input));
  }
  composeEnrollDevice(input: {
    readonly ctx: ExternalOperationContext;
    readonly sessionAuth: import('../ports/service-surface-port.ts').SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['enrollDevice']>;
  }): Promise<Outcome<DeviceEnrollment>> {
    return this.#invoke('composeEnrollDevice', input, () => this.orchestrators.identity.enrollDevice(input));
  }
  composeRevokeDevice(input: {
    readonly ctx: ExternalOperationContext;
    readonly sessionAuth: import('../ports/service-surface-port.ts').SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['revokeDevice']>;
  }): Promise<Outcome<DeviceRecord>> {
    return this.#invoke('composeRevokeDevice', input, () => this.orchestrators.identity.revokeDevice(input));
  }
  composeEnrollSecondFactor(input: {
    readonly ctx: ExternalOperationContext;
    readonly sessionAuth: import('../ports/service-surface-port.ts').SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['enrollSecondFactor']>;
  }): Promise<Outcome<SecondFactorRecord>> {
    return this.#invoke('composeEnrollSecondFactor', input, () => this.orchestrators.identity.enrollSecondFactor(input));
  }
  composeRevokeSecondFactor(input: {
    readonly ctx: ExternalOperationContext;
    readonly sessionAuth: import('../ports/service-surface-port.ts').SessionAuthContext;
    readonly command: SessionCommand<IdentityPort['revokeSecondFactor']>;
  }): Promise<Outcome<SecondFactorRecord>> {
    return this.#invoke('composeRevokeSecondFactor', input, () => this.orchestrators.identity.revokeSecondFactor(input));
  }
  composeGetTenantRecord(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['getTenantRecord']>;
  }): Promise<Outcome<TenantRecord>> {
    return this.#invoke('composeGetTenantRecord', input, () => this.orchestrators.identity.getTenantRecord(input));
  }
  composeSetWikiAclRow(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['setWikiAclRow']>;
  }): Promise<Outcome<AclRow>> {
    return this.#invoke('composeSetWikiAclRow', input, () => this.orchestrators.identity.setWikiAclRow(input));
  }
  composeRevokeWikiAclRow(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['revokeWikiAclRow']>;
  }): Promise<Outcome<AclRemoval>> {
    return this.#invoke('composeRevokeWikiAclRow', input, () => this.orchestrators.identity.revokeWikiAclRow(input));
  }
  composeGetAclRow(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['getAclRow']>;
  }): Promise<Outcome<AclLookup>> {
    return this.#invoke('composeGetAclRow', input, () => this.orchestrators.identity.getAclRow(input));
  }
  composeIssueCapabilityGrant(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['issueCapabilityGrant']>;
  }): Promise<Outcome<CapabilityGrantIssued>> {
    return this.#invoke('composeIssueCapabilityGrant', input, () => this.orchestrators.identity.issueCapabilityGrant(input));
  }
  composeRevokeCapabilityGrant(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<IdentityPort['revokeCapabilityGrant']>;
  }): Promise<Outcome<CapabilityGrantRecord>> {
    return this.#invoke('composeRevokeCapabilityGrant', input, () => this.orchestrators.identity.revokeCapabilityGrant(input));
  }
  composeGetKeyRecord(input: {
    readonly ctx: ExternalOperationContext;
    readonly auth: import('../ports/service-surface-port.ts').AuthContext;
    readonly command: AuthorityCommand<KeyCustodyPort['getKeyRecord']>;
  }): Promise<Outcome<KeyRecord>> {
    return this.#invoke('composeGetKeyRecord', input, () => this.orchestrators.identity.getKeyRecord(input));
  }
}

const TIMEOUT = Symbol('timeout');
