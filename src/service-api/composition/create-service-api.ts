import type { IdentityPort } from '../../identity-tenancy/ports/identity-port.ts';
import type { KeyCustodyPort } from '../../identity-tenancy/ports/key-custody-port.ts';
import type { GnosisExportPort } from '../../gnosis-sync/ports/gnosis-export-port.ts';
import type { BackupRepositoryPort } from '../../backup/ports/backup-repository-port.ts';
import type { CatalogPort } from '../../catalog/ports/catalog-port.ts';
import type { PublicationPort } from '../../publication/ports/publication-port.ts';
import type { DiscoveryPort } from '../../publication/ports/discovery-port.ts';
import type { InterlinkPort } from '../../interlink/ports/interlink-port.ts';
import type { CrossInstanceTransportPort } from '../../interlink/ports/cross-instance-transport-port.ts';
import type {
  DeploymentLicenceSurface,
  DeploymentProfileInput,
  ValidatedDeploymentProfile,
  ProcessSeamAudit,
  LicenceLintReport,
} from '../../deployment-licence/interface.ts';
import type {
  Clock,
  IdGenerator,
  Outcome,
  RateLimitPolicy,
  ServiceSurfacePort,
  StructuredLogSink,
} from '../ports/service-surface-port.ts';
import type { OperationContext } from '../../identity-tenancy/ports/identity-port.ts';
import type { ServiceComposition } from '../ports/composition-operations.ts';
import { LimitsAdapter, type LimitsConfig } from '../bounds/limits-adapter.ts';
import { RateLimiter } from '../transport/rate-limiter.ts';
import { RouteRegistry } from '../transport/route-registry.ts';
import { RequestPipeline } from '../transport/request-pipeline.ts';
import { HttpJsonAdapter } from '../transport/http-json-adapter.ts';
import { McpAdapter } from '../transport/mcp-adapter.ts';
import {
  PeerTransportHandler,
  validateAllowUnauthenticatedPeer,
  validatePeerAuthPartial,
} from '../transport/peer-transport.ts';
import { RefusalMapper, normalizeOutcome, refuseValue } from '../errors/refusal-mapping.ts';
import { SecurityCarveoutClassifier } from '../auth/security-carveout.ts';
import { RedactedLogEmitter, InMemoryServiceLogSink, type StructuredLogSinkLike } from '../logging/redacted-log.ts';
import { createServiceClock, createServiceIdGenerator } from '../authority/id-generator.ts';
import { AuthorizationGate } from '../auth/authorization-gate.ts';
import { BackupOrchestrator } from './backup-orchestrator.ts';
import { RestoreOrchestrator, RestoreQuarantineBarrier } from './restore-orchestrator.ts';
import { CatalogOrchestrator } from './catalog-orchestrator.ts';
import { PublicationOrchestrator } from './publication-orchestrator.ts';
import { DeletionSweepOrchestrator } from './deletion-sweep-orchestrator.ts';
import { InterlinkOrchestrator } from './interlink-orchestrator.ts';
import { SearchOrchestrator } from './search-orchestrator.ts';
import { DiscoveryOrchestrator } from './discovery-orchestrator.ts';
import { SettingsOrchestrator } from './settings-orchestrator.ts';
import { IdentityOrchestrator } from './identity-orchestrator.ts';
import { DeploymentOrchestrator } from './deployment-orchestrator.ts';
import { ServiceCompositionFacade, type OrchestratorSet } from './service-composition-facade.ts';
import { HealthService, ReadinessStore } from '../health/health-service.ts';
import { D4Parity } from '../parity/d4-parity.ts';
import { ServiceSurfaceController } from '../surface/service-surface-controller.ts';
import { validateValidatedProfileShape } from './shared.ts';
import { isServiceRefusalName } from '../errors/refusal-mapping.ts';
import type { RequestPipelineDeps } from '../transport/request-pipeline.ts';
import type { ServiceRefusalName, RefusalEnvelope } from '../ports/service-surface-port.ts';

export interface ServiceApiDependencies {
  readonly identity?: IdentityPort;
  readonly keyCustody?: KeyCustodyPort;
  readonly gnosis?: GnosisExportPort;
  readonly gnosisSync?: GnosisExportPort;
  readonly backup?: BackupRepositoryPort;
  readonly catalog?: CatalogPort;
  readonly publication?: PublicationPort;
  readonly discovery?: DiscoveryPort;
  readonly interlink?: InterlinkPort;
  readonly crossInstance?: CrossInstanceTransportPort;
  readonly crossInstanceTransport?: CrossInstanceTransportPort;
  readonly deployment?: DeploymentLicenceSurface;
  readonly deploymentLicence?: DeploymentLicenceSurface;
  readonly profile?: ValidatedDeploymentProfile | DeploymentProfileInput | null;
  readonly seamAudit?: ProcessSeamAudit | null;
  readonly profileInput?: DeploymentProfileInput;
  readonly startupProfile?: DeploymentProfileInput;
  readonly deploymentProfileInput?: DeploymentProfileInput;
  readonly startupCtx?: OperationContext;
  readonly readiness?: ReadinessStore;
  readonly clock?: Clock | { now(): string | Date };
  readonly ids?: IdGenerator;
  readonly log?: RedactedLogEmitter;
  readonly logSink?: StructuredLogSinkLike;
  readonly limits?: LimitsAdapter | LimitsConfig;
  readonly limitsConfig?: LimitsConfig;
  readonly rateLimitPolicy?: RateLimitPolicy;
  readonly production?: boolean;
  /** Optional shared-secret auth for inbound cross-instance peer routes. */
  readonly peerAuthToken?: string;
  /** Peer auth header name; defaults to `authorization` (contract/adapter default). */
  readonly peerAuthHeader?: string;
  /** Optional peer auth scheme prefix (defaults to Bearer for authorization). */
  readonly peerAuthScheme?: string;
  /**
   * Explicit opt-in to serve unauthenticated peer routes when no peer auth
   * token is configured. Defaults to false (fail closed).
   */
  readonly allowUnauthenticatedPeer?: boolean;
}

export interface ServiceApi {
  readonly serviceSurface: ServiceSurfacePort;
  readonly composition: ServiceComposition;
  readonly httpAdapter: HttpJsonAdapter;
  readonly mcpAdapter: McpAdapter;
  readonly peerTransport: PeerTransportHandler;
  readonly pipeline: RequestPipeline;
  readonly routes: RouteRegistry;
  readonly orchestrators: OrchestratorSet;
  readonly health: HealthService;
  readonly parity: D4Parity;
  readonly limits: LimitsAdapter;
  readonly log: RedactedLogEmitter;
  readonly barrier: RestoreQuarantineBarrier;
  readonly readiness: ReadinessStore;
  readonly refusalMapper: RefusalMapper;
}

export class ServiceApiStartupError extends Error {
  readonly refusal: string;
  readonly field?: string;
  readonly subject?: string;

  constructor(refusal: string, options: { readonly field?: string; readonly subject?: string; readonly message?: string } = {}) {
    super(options.message ?? `service-api startup refused: ${refusal}`);
    this.name = 'ServiceApiStartupError';
    this.refusal = refusal;
    if (options.field !== undefined) this.field = options.field;
    if (options.subject !== undefined) this.subject = options.subject;
  }
}

function safeGet<T extends object>(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) return undefined;
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function adapterLooksLikeFixture(port: unknown): string | undefined {
  if ((typeof port !== 'object' && typeof port !== 'function') || port === null) return undefined;
  const fixtureFlag = safeGet(port as object, '__fixture');
  if (fixtureFlag === true) return 'fixture flag';
  if (safeGet(port as object, 'isFixture') === true) return 'isFixture';
  if (safeGet(port as object, 'fixture') === true) return 'fixture';
  if (safeGet(port as object, 'isProductionAdapter') === false) return 'isProductionAdapter=false';
  if (safeGet(port as object, 'productionReady') === false) return 'productionReady=false';
  const kindValues = [
    safeGet(port as object, 'adapterKind'),
    safeGet(port as object, 'kind'),
    safeGet(port as object, 'storageKind'),
  ];
  for (const kind of kindValues) {
    if (typeof kind === 'string') {
      if (/(fixture|in[-_ ]?memory|reference|fake|mock|test|simulator)/i.test(kind)) {
        return `adapterKind=${kind}`;
      }
    }
  }
  try {
    const ctorName = (port as { constructor?: { name?: unknown } }).constructor?.name;
    if (
      typeof ctorName === 'string' &&
      /(InMemory|Fixture|Reference|Fake|Mock|Test|Stub)/i.test(ctorName)
    ) {
      return `constructor=${ctorName}`;
    }
  } catch {
    // ignore hostile constructor getter
  }
  return undefined;
}

function resolveDeps(deps: ServiceApiDependencies): {
  identity: IdentityPort;
  keyCustody: KeyCustodyPort;
  gnosis: GnosisExportPort;
  backup: BackupRepositoryPort;
  catalog: CatalogPort;
  publication: PublicationPort;
  discovery: DiscoveryPort;
  interlink: InterlinkPort;
  crossInstance: CrossInstanceTransportPort;
  deployment: DeploymentLicenceSurface;
} {
  const identity = deps.identity;
  const keyCustody = deps.keyCustody;
  const gnosis = deps.gnosis ?? deps.gnosisSync;
  const backup = deps.backup;
  const catalog = deps.catalog;
  const publication = deps.publication;
  const discovery = deps.discovery;
  const interlink = deps.interlink;
  const crossInstance = deps.crossInstance ?? deps.crossInstanceTransport;
  const deployment = deps.deployment ?? deps.deploymentLicence;
  const required: Array<[string, unknown]> = [
    ['identity', identity],
    ['keyCustody', keyCustody],
    ['gnosis', gnosis],
    ['backup', backup],
    ['catalog', catalog],
    ['publication', publication],
    ['discovery', discovery],
    ['interlink', interlink],
    ['crossInstance', crossInstance],
    ['deployment', deployment],
  ];
  for (const [name, value] of required) {
    if (value === undefined || value === null) {
      throw new ServiceApiStartupError('validation_error', {
        field: name,
        message: `missing dependency adapter: ${name}`,
      });
    }
  }
  return {
    identity: identity as IdentityPort,
    keyCustody: keyCustody as KeyCustodyPort,
    gnosis: gnosis as GnosisExportPort,
    backup: backup as BackupRepositoryPort,
    catalog: catalog as CatalogPort,
    publication: publication as PublicationPort,
    discovery: discovery as DiscoveryPort,
    interlink: interlink as InterlinkPort,
    crossInstance: crossInstance as CrossInstanceTransportPort,
    deployment: deployment as DeploymentLicenceSurface,
  };
}

export function validateServiceApiConfig(deps: ServiceApiDependencies): Outcome<{ readonly limits: LimitsAdapter; readonly policy: RateLimitPolicy }> {
  const limits =
    deps.limits instanceof LimitsAdapter
      ? deps.limits
      : new LimitsAdapter((deps.limits as LimitsConfig | undefined) ?? deps.limitsConfig ?? {});
  const configCheck = limits.validateConfig();
  if (!configCheck.ok) return configCheck as Outcome<{ limits: LimitsAdapter; policy: RateLimitPolicy }>;
  const policy: RateLimitPolicy = deps.rateLimitPolicy ?? {
    requestsPerMinute: limits.rateLimitRequestsPerMinute(),
  };
  const clock = normalizeClock(deps.clock ?? createServiceClock());
  const ids = deps.ids ?? createServiceIdGenerator();
  const limiter = new RateLimiter(limits, policy, clock, ids);
  const policyCheck = limiter.validatePolicy();
  if (!policyCheck.ok) return policyCheck as Outcome<{ limits: LimitsAdapter; policy: RateLimitPolicy }>;
  return { ok: true, value: { limits, policy } };
}

function normalizeClock(clock: Clock | { now(): string | Date }): Clock {
  return {
    now(): string {
      try {
        const value = clock.now() as unknown;
        if (value instanceof Date) return value.toISOString();
        if (typeof value === 'string' && value.length > 0) return value;
      } catch {
        // fallthrough
      }
      return new Date().toISOString();
    },
  };
}

function makeLog(deps: ServiceApiDependencies, limits: LimitsAdapter, sink?: StructuredLogSinkLike): RedactedLogEmitter {
  if (deps.log) return deps.log;
  const actualSink = sink ?? deps.logSink ?? new InMemoryServiceLogSink();
  return new RedactedLogEmitter(actualSink, limits);
}

function buildServiceApi(deps: ServiceApiDependencies): ServiceApi {
  const ids = deps.ids ?? createServiceIdGenerator();
  const baseLimits = deps.limits instanceof LimitsAdapter
    ? deps.limits
    : new LimitsAdapter((deps.limits as LimitsConfig | undefined) ?? deps.limitsConfig ?? {});
  const sink = deps.log?.sink ?? deps.logSink ?? new InMemoryServiceLogSink();
  const log = deps.log ?? new RedactedLogEmitter(sink, baseLimits);
  const startupIds = { requestId: ids.requestId(), correlationId: ids.correlationId() };

  const config = validateServiceApiConfig(deps);
  if (!config.ok) {
    const subject = config.subject ?? 'configuration';
    log.refusal({
      level: 'warn',
      event: 'request.refused',
      operation: 'startup.compose',
      refusal: 'validation_error',
      ids: startupIds,
      subject,
    });
    throw new ServiceApiStartupError('validation_error', { subject });
  }
  const { limits, policy } = config.value;

  const peerAuthCheck = validatePeerAuthPartial({
    ...(deps.peerAuthToken !== undefined ? { token: deps.peerAuthToken } : {}),
    ...(deps.peerAuthHeader !== undefined ? { header: deps.peerAuthHeader } : {}),
    ...(deps.peerAuthScheme !== undefined ? { scheme: deps.peerAuthScheme } : {}),
  });
  if (!peerAuthCheck.ok) {
    log.refusal({
      level: 'warn',
      event: 'request.refused',
      operation: 'startup.compose',
      refusal: 'validation_error',
      ids: startupIds,
      field: peerAuthCheck.field,
    });
    throw new ServiceApiStartupError('validation_error', { field: peerAuthCheck.field });
  }
  const peerAuthConfig = peerAuthCheck.value;
  const allowUnauthenticatedCheck = validateAllowUnauthenticatedPeer(
    deps.allowUnauthenticatedPeer,
  );
  if (!allowUnauthenticatedCheck.ok) {
    log.refusal({
      level: 'warn',
      event: 'request.refused',
      operation: 'startup.compose',
      refusal: 'validation_error',
      ids: startupIds,
      field: allowUnauthenticatedCheck.field,
    });
    throw new ServiceApiStartupError('validation_error', {
      field: allowUnauthenticatedCheck.field,
    });
  }
  const allowUnauthenticatedPeer = allowUnauthenticatedCheck.value;

  let resolved: ReturnType<typeof resolveDeps>;
  try {
    resolved = resolveDeps(deps);
  } catch (err) {
    if (err instanceof ServiceApiStartupError) {
      log.refusal({
        level: 'warn',
        event: 'request.refused',
        operation: 'startup.compose',
        refusal: 'validation_error',
        ids: startupIds,
        ...(err.field !== undefined ? { field: err.field } : {}),
        ...(err.subject !== undefined ? { subject: err.subject } : {}),
      });
    }
    throw err;
  }

  if (deps.production === true) {
    const ports: Array<[string, unknown]> = [
      ['identity', resolved.identity],
      ['keyCustody', resolved.keyCustody],
      ['gnosis', resolved.gnosis],
      ['backup', resolved.backup],
      ['catalog', resolved.catalog],
      ['publication', resolved.publication],
      ['discovery', resolved.discovery],
      ['interlink', resolved.interlink],
      ['crossInstance', resolved.crossInstance],
      ['deployment', resolved.deployment],
    ];
    for (const [name, port] of ports) {
      const reason = adapterLooksLikeFixture(port);
      if (reason !== undefined) {
        log.refusal({
          level: 'warn',
          event: 'request.refused',
          operation: 'startup.compose',
          refusal: 'validation_error',
          ids: startupIds,
          subject: 'configuration.production',
        });
        throw new ServiceApiStartupError('validation_error', {
          subject: 'configuration.production',
          message: `production composition rejected non-production adapter ${name}: ${reason}`,
        });
      }
    }
  }

  const clock = normalizeClock(deps.clock ?? createServiceClock());
  const rateLimiter = new RateLimiter(limits, policy, clock, ids);
  const refusalMapper = new RefusalMapper();
  const carveout = new SecurityCarveoutClassifier();
  const authz = new AuthorizationGate(resolved.identity);
  const barrier = new RestoreQuarantineBarrier();
  const readiness = deps.readiness ?? new ReadinessStore();
  const peerTransport = new PeerTransportHandler({
    identity: resolved.identity,
    publication: resolved.publication,
    catalog: resolved.catalog,
    limits,
    log,
    refusalMapper,
    ids,
    ...(Object.keys(peerAuthConfig).length > 0 ? { peerAuth: peerAuthConfig } : {}),
    allowUnauthenticatedPeer,
  });

  const orchestrators: OrchestratorSet = {
    backup: new BackupOrchestrator(resolved.backup, authz, log, limits),
    restore: new RestoreOrchestrator(
      resolved.backup,
      resolved.catalog,
      resolved.publication,
      resolved.identity,
      authz,
      barrier,
      log,
      clock,
    ),
    catalog: new CatalogOrchestrator(resolved.catalog, resolved.gnosis, authz, limits, barrier),
    publication: new PublicationOrchestrator(resolved.publication, authz, log, limits),
    deletion: new DeletionSweepOrchestrator(
      resolved.publication,
      resolved.interlink,
      resolved.deployment,
      authz,
      log,
      limits,
    ),
    interlink: new InterlinkOrchestrator(
      resolved.interlink,
      resolved.crossInstance,
      authz,
      log,
      resolved.identity,
      limits,
    ),
    search: new SearchOrchestrator(resolved.publication, resolved.catalog, authz, barrier, log, limits),
    discovery: new DiscoveryOrchestrator(resolved.discovery, authz, log),
    settings: new SettingsOrchestrator(resolved.gnosis, authz, limits),
    identity: new IdentityOrchestrator(
      resolved.identity,
      resolved.keyCustody,
      resolved.deployment,
      authz,
      log,
      limits,
    ),
    deployment: new DeploymentOrchestrator(resolved.deployment, log),
  };

  const composition = new ServiceCompositionFacade(orchestrators, { limits, log, clock, ids });
  const health = new HealthService(null, null, readiness, clock);
  let parityRef: D4Parity | undefined;
  const surfaceHandlers = {
    getHealth: async (ctx: import('../ports/service-surface-port.ts').ExternalOperationContext) => health.health(ctx),
    getReadiness: async (ctx: import('../ports/service-surface-port.ts').ExternalOperationContext) => health.readiness(ctx),
    getParitySurface: async (ctx: import('../ports/service-surface-port.ts').ExternalOperationContext) =>
      parityRef ? parityRef.report(ctx) : refuseValue('internal_error'),
  };
  const routeDeps: {
    composition: typeof composition;
    profile?: ValidatedDeploymentProfile;
    surfaceHandlers: typeof surfaceHandlers;
  } = {
    composition,
    profile: undefined,
    surfaceHandlers,
  };
  const routes = new RouteRegistry(routeDeps);
  const parity = new D4Parity(null, routes);
  parityRef = parity;
  const pipelineDeps: RequestPipelineDeps = {
    identity: resolved.identity,
    keyCustody: resolved.keyCustody,
    gnosis: resolved.gnosis,
    backup: resolved.backup,
    catalog: resolved.catalog,
    publication: resolved.publication,
    discovery: resolved.discovery,
    interlink: resolved.interlink,
    crossInstance: resolved.crossInstance,
    deployment: resolved.deployment,
    composition,
    clock,
    ids,
    log,
    limits,
    rateLimiter,
    routeRegistry: routes,
    parity,
    surfaceHandlers,
  };
  const pipeline = new RequestPipeline(pipelineDeps);
  const serviceSurface = new ServiceSurfaceController(pipeline, health, parity, log);
  const httpAdapter = new HttpJsonAdapter(pipeline, routes, refusalMapper, log, limits, clock, ids);
  const mcpAdapter = new McpAdapter(pipeline, routes, carveout, refusalMapper, log, limits, clock, ids);

  const failStartup = (
    refusal: string,
    details: { readonly field?: string; readonly subject?: string } = {},
  ): never => {
    const safeRefusal = [
      'validation_error',
      'licence_boundary_violation',
      'internal_error',
    ].includes(refusal)
      ? refusal
      : 'internal_error';
    log.refusal({
      level: safeRefusal === 'internal_error' ? 'error' : 'warn',
      event: safeRefusal === 'internal_error' ? 'request.internal_error' : 'request.refused',
      operation: 'startup.compose',
      refusal: safeRefusal as never,
      ids: startupIds,
      ...(details.field !== undefined ? { field: details.field } : {}),
      ...(details.subject !== undefined ? { subject: details.subject } : {}),
    });
    throw new ServiceApiStartupError(safeRefusal, details);
  };
  const profileInputFromValidated = (validated: ValidatedDeploymentProfile): DeploymentProfileInput => ({
    profileId: validated.profileId as unknown as string,
    mode: validated.mode,
    licence: validated.licence,
    ...(validated.sourceOffer.ref !== undefined
      ? { sourceOfferRef: validated.sourceOffer.ref as unknown as string }
      : {}),
    gnosisProcess: {
      posture: validated.gnosisProcess.posture,
      wireContractOnly: validated.gnosisProcess.wireContractOnly,
    },
    backupBackend: validated.backupBackend,
    regionPolicy: {
      ...(validated.regionPolicy.defaultRegion !== undefined
        ? { defaultRegion: validated.regionPolicy.defaultRegion as unknown as string }
        : {}),
      allowedRegions: validated.regionPolicy.allowedRegions.map((r) => r as unknown as string),
    },
    restorePosture: validated.restorePosture,
    discoveryPosture: validated.discoveryPosture,
    parity: validated.parityManifest,
  });
  const startupPromise: Promise<void> = (async () => {
    const rawProfile: unknown =
      deps.profileInput ?? deps.startupProfile ?? deps.deploymentProfileInput ?? deps.profile;
    if (rawProfile === undefined || rawProfile === null || !isPlainObjectLike(rawProfile)) {
      failStartup('validation_error', { field: 'profile' });
    }
    let validationInput: DeploymentProfileInput;
    let forgedBrand = false;
    if ((rawProfile as Record<string, unknown>).__brand === 'ValidatedDeploymentProfile') {
      const shape = validateValidatedProfileShape(rawProfile);
      if (shape.ok) {
        validationInput = profileInputFromValidated(shape.value);
      } else {
        forgedBrand = true;
        validationInput = rawProfile as unknown as DeploymentProfileInput;
      }
    } else {
      validationInput = rawProfile as unknown as DeploymentProfileInput;
    }
    const ctx: OperationContext =
      deps.startupCtx ??
      ({
        requestId: startupIds.requestId,
        correlationId: startupIds.correlationId,
        surface: 'internal',
      } as OperationContext);
    try {
      const validated = normalizeOutcome<ValidatedDeploymentProfile>(
        await resolved.deployment.validateDeploymentProfile({ ctx, profile: validationInput }),
      );
      if (!validated.ok) {
        failStartup(validated.refusal, {
          ...(validated.field !== undefined ? { field: validated.field } : {}),
          ...(validated.subject !== undefined ? { subject: validated.subject } : {}),
        });
      }
      if (!validated.ok) throw new ServiceApiStartupError('validation_error');
      if (forgedBrand) failStartup('validation_error', { field: 'profile' });
      const returnedShape = validateValidatedProfileShape(validated.value);
      if (!returnedShape.ok) failStartup('validation_error', { field: 'profile' });
      if (!returnedShape.ok) throw new ServiceApiStartupError('validation_error', { field: 'profile' });
      const seam = normalizeOutcome<ProcessSeamAudit>(
        await resolved.deployment.auditProcessSeam({ ctx, profile: returnedShape.value }),
      );
      if (!seam.ok) {
        failStartup(seam.refusal, {
          ...(seam.field !== undefined ? { field: seam.field } : {}),
          ...(seam.subject !== undefined ? { subject: seam.subject } : {}),
        });
      }
      if (!seam.ok) throw new ServiceApiStartupError('validation_error');
      const seamValue = seam.value;
      if (
        !isPlainObjectLike(seamValue) ||
        (seamValue as Record<string, unknown>).seam !== 'separate_unmodified_process' ||
        (seamValue as Record<string, unknown>).linkedImport !== false ||
        (seamValue as Record<string, unknown>).wireContractOnly !== true
      ) {
        failStartup('validation_error', { field: 'seamAudit' });
      }
      const lint = normalizeOutcome<LicenceLintReport>(
        await resolved.deployment.runLicenceLint({ ctx }),
      );
      if (!lint.ok) {
        failStartup(lint.refusal, {
          ...(lint.field !== undefined ? { field: lint.field } : {}),
          ...(lint.subject !== undefined ? { subject: lint.subject } : {}),
        });
      }
      if (!lint.ok) throw new ServiceApiStartupError('validation_error');
      (health as unknown as { profile: ValidatedDeploymentProfile | null }).profile = returnedShape.value;
      (health as unknown as { seamAudit: ProcessSeamAudit | null }).seamAudit = seamValue;
      (parity as unknown as { profile: ValidatedDeploymentProfile | null }).profile = returnedShape.value;
      (pipelineDeps as unknown as { profile?: ValidatedDeploymentProfile }).profile = returnedShape.value;
      routeDeps.profile = returnedShape.value;
      readiness.set('deployment-licence', 'ready');
    } catch (err) {
      if (err instanceof ServiceApiStartupError) throw err;
      log.refusal({
        level: 'error',
        event: 'request.internal_error',
        operation: 'startup.compose',
        refusal: 'internal_error',
        ids: startupIds,
      });
      throw new ServiceApiStartupError('internal_error');
    }
  })();
  type StartupState = 'pending' | 'ready' | 'failed';
  let startupState: StartupState = 'pending';
  let startupFailure: ServiceApiStartupError | undefined;
  startupPromise.catch(() => {});
  const startupGate = startupPromise.then(
    () => {
      startupState = 'ready';
    },
    (err: unknown) => {
      startupState = 'failed';
      startupFailure = err instanceof ServiceApiStartupError ? err : new ServiceApiStartupError('internal_error');
      throw err;
    },
  );
  startupGate.catch(() => {});

  const startupErrorInfo = (err: unknown): { refusal: ServiceRefusalName; field?: string; subject?: string } => {
    if (err instanceof ServiceApiStartupError) {
      const refusal: ServiceRefusalName = isServiceRefusalName(err.refusal) ? err.refusal : 'internal_error';
      return {
        refusal,
        ...(err.field !== undefined ? { field: err.field } : {}),
        ...(err.subject !== undefined ? { subject: err.subject } : {}),
      };
    }
    return { refusal: 'internal_error' };
  };
  const pendingOrFailedStartupInfo = (): { refusal: ServiceRefusalName; field?: string; subject?: string } => {
    if (startupState === 'failed' && startupFailure !== undefined) {
      return startupErrorInfo(startupFailure);
    }
    return { refusal: 'upstream_unavailable' };
  };
  const syncStartupRefusal = <T>(): Outcome<T> => {
    const info = pendingOrFailedStartupInfo();
    return refuseValue<T>(info.refusal, {
      ...(info.field !== undefined ? { field: info.field } : {}),
      ...(info.subject !== undefined ? { subject: info.subject } : {}),
    });
  };
  const assertStartupReady = (): void => {
    if (startupState === 'ready') return;
    if (startupState === 'failed' && startupFailure !== undefined) throw startupFailure;
    throw new ServiceApiStartupError('upstream_unavailable', { message: 'service-api startup validation has not completed' });
  };
  const refusalEnvelope = (
    err: unknown,
    envelopeIds: { requestId: string; correlationId: string },
  ): RefusalEnvelope => {
    const info = startupErrorInfo(err);
    return {
      ok: false,
      refusal: info.refusal,
      httpStatus: refusalMapper.httpStatus(info.refusal),
      ...(info.field !== undefined ? { field: info.field } : {}),
      ...(info.subject !== undefined ? { subject: info.subject } : {}),
      correlationId: envelopeIds.correlationId,
      requestId: envelopeIds.requestId,
    };
  };
  {
    const originalPeerHandle = peerTransport.handle.bind(peerTransport);
    Object.defineProperty(peerTransport, 'handle', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: async (
        raw: unknown,
        authOverride?: unknown,
        allowUnauthenticatedOverride?: unknown,
      ) => {
        try {
          await startupGate;
        } catch (err) {
          const info = startupErrorInfo(err);
          const envelopeIds = { requestId: ids.requestId(), correlationId: ids.correlationId() };
          return {
            status: refusalMapper.httpStatus(info.refusal),
            envelope: {
              ok: false as const,
              refusal: info.refusal,
              ...(info.field !== undefined ? { field: info.field } : {}),
              ...(info.subject !== undefined ? { subject: info.subject } : {}),
            },
            correlationId: envelopeIds.correlationId,
          };
        }
        return originalPeerHandle(
          raw as never,
          authOverride as never,
          allowUnauthenticatedOverride as never,
        );
      },
    });
  }
  const idsFromCtx = (ctx: unknown): { requestId: string; correlationId: string } => {
    try {
      if (isPlainObjectLike(ctx)) {
        const c = ctx as Record<string, unknown>;
        if (
          typeof c.requestId === 'string' &&
          c.requestId.length > 0 &&
          typeof c.correlationId === 'string' &&
          c.correlationId.length > 0
        ) {
          return { requestId: c.requestId, correlationId: c.correlationId };
        }
      }
    } catch {
      // ignore
    }
    return { requestId: ids.requestId(), correlationId: ids.correlationId() };
  };

  // Gate service surface methods until startup validation completes.
  const surfaceTarget = serviceSurface as unknown as Record<string, (arg: unknown) => Promise<unknown>>;
  for (const method of ['handleRequest', 'getHealth', 'getReadiness', 'getParitySurface']) {
    const original = surfaceTarget[method]!.bind(serviceSurface);
    Object.defineProperty(serviceSurface, method, {
      configurable: true,
      writable: true,
      enumerable: false,
      value: async (arg: unknown) => {
        try {
          await startupGate;
        } catch (err) {
          const ctx =
            method === 'handleRequest'
              ? (arg as { request?: { ctx?: unknown } } | undefined)?.request?.ctx
              : (arg as { ctx?: unknown } | undefined)?.ctx;
          return refusalEnvelope(err, idsFromCtx(ctx));
        }
        return original(arg);
      },
    });
  }
  // Gate composition methods until startup validation completes.
  const compositionTarget = composition as unknown as Record<string, (arg: unknown) => Promise<unknown>>;
  for (const name of Object.getOwnPropertyNames(ServiceCompositionFacade.prototype)) {
    if (!name.startsWith('compose')) continue;
    const original = compositionTarget[name]!.bind(composition);
    Object.defineProperty(composition, name, {
      configurable: true,
      writable: true,
      enumerable: false,
      value: async (arg: unknown) => {
        try {
          await startupGate;
        } catch (err) {
          const info = startupErrorInfo(err);
          return refuseValue(info.refusal, {
            ...(info.field !== undefined ? { field: info.field } : {}),
            ...(info.subject !== undefined ? { subject: info.subject } : {}),
          });
        }
        return original(arg);
      },
    });
  }
  // Gate adapters and pipeline until startup validation completes.
  const wrapHandle = (target: { handle: (raw: unknown) => Promise<unknown> }): void => {
    const original = target.handle.bind(target);
    Object.defineProperty(target, 'handle', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: async (raw: unknown) => {
        try {
          await startupGate;
        } catch (err) {
          return refusalEnvelope(err, { requestId: ids.requestId(), correlationId: ids.correlationId() });
        }
        return original(raw);
      },
    });
  };
  wrapHandle(httpAdapter as unknown as { handle: (raw: unknown) => Promise<unknown> });
  wrapHandle(mcpAdapter as unknown as { handle: (raw: unknown) => Promise<unknown> });
  const originalPipelineHandle = pipeline.handleRequest.bind(pipeline);
  Object.defineProperty(pipeline, 'handleRequest', {
    configurable: true,
    writable: true,
    enumerable: false,
    value: async (arg: unknown) => {
      try {
        await startupGate;
      } catch (err) {
        const ctx = (arg as { request?: { ctx?: unknown } } | undefined)?.request?.ctx;
        return refusalEnvelope(err, idsFromCtx(ctx));
      }
      return originalPipelineHandle(arg as never);
    },
  });

  // Gate every exposed orchestrator method on startup completion so raw
  // orchestrator access cannot bypass profile/seam/licence validation or use
  // a failed-startup object.
  const orchestratorMethods = (orchestrator: object): string[] => {
    const names = new Set<string>();
    let proto: object | null = Object.getPrototypeOf(orchestrator);
    while (proto && proto !== Object.prototype) {
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === 'constructor' || name.startsWith('#')) continue;
        const desc = Object.getOwnPropertyDescriptor(proto, name);
        if (desc && typeof desc.value === 'function') names.add(name);
      }
      proto = Object.getPrototypeOf(proto);
    }
    return [...names];
  };
  for (const orchestrator of Object.values(orchestrators) as unknown as object[]) {
    const target = orchestrator as Record<string, (...args: unknown[]) => unknown>;
    for (const name of orchestratorMethods(orchestrator)) {
      const original = target[name]!.bind(orchestrator);
      Object.defineProperty(orchestrator, name, {
        configurable: true,
        writable: true,
        enumerable: false,
        value: async (...args: unknown[]) => {
          try {
            await startupGate;
          } catch (err) {
            const info = startupErrorInfo(err);
            return refuseValue(info.refusal, {
              ...(info.field !== undefined ? { field: info.field } : {}),
              ...(info.subject !== undefined ? { subject: info.subject } : {}),
            });
          }
          return original(...args);
        },
      });
    }
  }

  // Expose only gated public orchestrator methods, not raw port/authz/log
  // internals, so callers cannot reach sibling ports around the startup gate
  // or the composition boundary.
  const exposeOrchestrator = (orchestrator: object): object => {
    const exposed: Record<string, unknown> = {};
    const target = orchestrator as Record<string, unknown>;
    for (const name of orchestratorMethods(orchestrator)) {
      exposed[name] = target[name];
    }
    return exposed;
  };
  const exposedOrchestrators = Object.fromEntries(
    Object.entries(orchestrators as unknown as Record<string, object>).map(([name, orchestrator]) => [
      name,
      exposeOrchestrator(orchestrator),
    ]),
  ) as unknown as OrchestratorSet;

  // Gate health and parity sync entries; failed/incomplete startup yields a
  // refusal outcome (or throws for non-Outcome inspection methods).
  for (const method of ['health', 'readiness'] as const) {
    const healthTarget = health as unknown as Record<string, (ctx: unknown) => Outcome<unknown>>;
    const original = healthTarget[method]!.bind(health);
    Object.defineProperty(health, method, {
      configurable: true,
      writable: true,
      enumerable: false,
      value: (ctx: unknown) => {
        if (startupState !== 'ready') return syncStartupRefusal();
        return original(ctx);
      },
    });
  }
  {
    const parityTarget = parity as unknown as Record<string, (...args: unknown[]) => unknown>;
    const originalReport = parityTarget.report!.bind(parity);
    Object.defineProperty(parity, 'report', {
      configurable: true,
      writable: true,
      enumerable: false,
      value: (ctx: unknown) => {
        if (startupState !== 'ready') return syncStartupRefusal();
        return originalReport(ctx);
      },
    });
    for (const method of ['entries', 'isSecurityCarveOut'] as const) {
      const original = parityTarget[method]!.bind(parity);
      Object.defineProperty(parity, method, {
        configurable: true,
        writable: true,
        enumerable: false,
        value: (...args: unknown[]) => {
          assertStartupReady();
          return original(...args);
        },
      });
    }
  }
  {
    const routeTarget = routes as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const method of ['resolveOperation', 'resolveHttp', 'resolveMethod', 'resolveMcpTool'] as const) {
      const original = routeTarget[method]!.bind(routes);
      Object.defineProperty(routes, method, {
        configurable: true,
        writable: true,
        enumerable: false,
        value: (...args: unknown[]) => {
          if (startupState !== 'ready') return syncStartupRefusal();
          return original(...args);
        },
      });
    }
    for (const method of ['entries', 'definitions', 'isSecurityConfiguration'] as const) {
      const original = routeTarget[method]!.bind(routes);
      Object.defineProperty(routes, method, {
        configurable: true,
        writable: true,
        enumerable: false,
        value: (...args: unknown[]) => {
          assertStartupReady();
          return original(...args);
        },
      });
    }
  }
  const gatedReadiness = {
    set: (...args: Parameters<ReadinessStore['set']>): void => {
      assertStartupReady();
      readiness.set(...args);
    },
    get: (...args: Parameters<ReadinessStore['get']>): ReturnType<ReadinessStore['get']> => {
      assertStartupReady();
      return readiness.get(...args);
    },
    snapshot: (...args: Parameters<ReadinessStore['snapshot']>): ReturnType<ReadinessStore['snapshot']> => {
      assertStartupReady();
      return readiness.snapshot(...args);
    },
  } as unknown as ReadinessStore;
  (health as unknown as { readinessStore: ReadinessStore }).readinessStore = gatedReadiness;

  const api: ServiceApi = {
    serviceSurface,
    composition,
    httpAdapter,
    mcpAdapter,
    peerTransport,
    pipeline,
    routes,
    orchestrators: exposedOrchestrators,
    health,
    parity,
    limits,
    log,
    barrier,
    readiness: gatedReadiness,
    refusalMapper,
  };
  Object.defineProperty(api, 'then', {
    configurable: true,
    enumerable: false,
    value: (
      resolve: ((value: ServiceApi) => unknown) | null | undefined,
      reject: ((reason: unknown) => unknown) | null | undefined,
    ) => {
      return startupPromise.then(
        () => {
          const copy = { ...api } as ServiceApi;
          return resolve ? resolve(copy) : copy;
        },
        (err: unknown) => (reject ? reject(err) : Promise.reject(err)),
      );
    },
  });
  Object.defineProperty(api, 'catch', {
    configurable: true,
    enumerable: false,
    value: (onRejected: (reason: unknown) => unknown) => startupPromise.catch(onRejected),
  });
  Object.defineProperty(api, 'finally', {
    configurable: true,
    enumerable: false,
    value: (onFinally: () => void) => startupPromise.finally(onFinally),
  });
  return api;
}

function effectiveProfileInput(deps: ServiceApiDependencies): DeploymentProfileInput | undefined {
  return deps.profileInput ?? deps.startupProfile ?? deps.deploymentProfileInput;
}

function isPlainObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createServiceApi(
  deps: ServiceApiDependencies & { readonly profileInput: DeploymentProfileInput },
): Promise<ServiceApi>;
export function createServiceApi(deps: ServiceApiDependencies): ServiceApi;
export function createServiceApi(deps: ServiceApiDependencies): ServiceApi | Promise<ServiceApi> {
  if (effectiveProfileInput(deps) !== undefined) {
    return createServiceApiAsync(deps);
  }
  return buildServiceApi(deps);
}

export async function createServiceApiAsync(deps: ServiceApiDependencies): Promise<ServiceApi> {
  const api = buildServiceApi(deps);
  return (await (api as unknown as PromiseLike<ServiceApi>)) as ServiceApi;
}
