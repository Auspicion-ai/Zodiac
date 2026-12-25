export * from './ports/service-surface-port.ts';
export * from './ports/composition-operations.ts';

export { LimitsAdapter, type LimitsConfig, type LimitsOverrides } from './bounds/limits-adapter.ts';
export { RateLimiter } from './transport/rate-limiter.ts';
export { RequestBounds, checkDepthAndSurface, isCompositionOperation } from './transport/request-bounds.ts';
export { RouteRegistry, type RouteBinding, type CompositionHandler, type RouteRegistryDeps } from './transport/route-registry.ts';
export { HttpJsonAdapter } from './transport/http-json-adapter.ts';
export { McpAdapter } from './transport/mcp-adapter.ts';
export {
  PeerTransportHandler,
  validatePeerAuthPartial,
  validateAllowUnauthenticatedPeer,
  PEER_CONTRACT_VERSION,
  PEER_CONTRACT_VERSION_HEADER,
  PEER_AUTH_DEFAULT_HEADER,
  type PeerAuthConfig,
  type PeerAuthPartialInput,
  type PeerAuthValidation,
  type PeerEnvelope,
  type PeerRefusalEnvelope,
  type PeerRawRequest,
  type PeerHandleResult,
  type PeerTransportDeps,
} from './transport/peer-transport.ts';
export {
  createServiceHttpServer,
  startServiceHttpServer,
  type ServiceTlsOptions,
  type ServiceHttpServerOptions,
  type ServiceHttpServerHandle,
  type ServiceHttpServerController,
} from './transport/node-http-server.ts';
export {
  createMcpStdioServer,
  startMcpStdioServer,
  type McpStdioServerOptions,
  type McpStdioServerHandle,
} from './transport/mcp-stdio-server.ts';
export { RequestPipeline, type RequestPipelineDeps } from './transport/request-pipeline.ts';
export { RefusalMapper, normalizeOutcome, refuseValue, okValue, refusalHttpStatus, isServiceRefusalName } from './errors/refusal-mapping.ts';
export {
  RedactedLogEmitter,
  InMemoryServiceLogSink,
  createMemoryLogSink,
  SAFE_DETAIL_KEYS,
  type LogLevel,
  type RedactedDetail,
  type RedactedDetailValue,
  type StructuredLogSinkLike,
} from './logging/redacted-log.ts';
export { RequestAuthenticator } from './auth/request-auth.ts';
export { AuthorizationGate } from './auth/authorization-gate.ts';
export { SecurityCarveoutClassifier, type SecurityClassification } from './auth/security-carveout.ts';
export {
  principalFromAuthority,
  sessionAuthContext,
  isValidAuthContext,
  isValidSessionAuthContext,
} from './auth/session-context.ts';
export {
  createServiceClock,
  createServiceIdGenerator,
  rateLimitKeyForRequest,
} from './authority/id-generator.ts';

export { BackupOrchestrator } from './composition/backup-orchestrator.ts';
export {
  RestoreOrchestrator,
  RestoreQuarantineBarrier,
  RestoreDirectiveMapper,
} from './composition/restore-orchestrator.ts';
export { CatalogOrchestrator, validateCatalogQuerySpec } from './composition/catalog-orchestrator.ts';
export { PublicationOrchestrator } from './composition/publication-orchestrator.ts';
export { DeletionSweepOrchestrator } from './composition/deletion-sweep-orchestrator.ts';
export { InterlinkOrchestrator } from './composition/interlink-orchestrator.ts';
export { SearchOrchestrator } from './composition/search-orchestrator.ts';
export { DiscoveryOrchestrator } from './composition/discovery-orchestrator.ts';
export { SettingsOrchestrator } from './composition/settings-orchestrator.ts';
export { IdentityOrchestrator } from './composition/identity-orchestrator.ts';
export { DeploymentOrchestrator } from './composition/deployment-orchestrator.ts';
export {
  ServiceCompositionFacade,
  type OrchestratorSet,
  type FacadeDeps,
} from './composition/service-composition-facade.ts';
export {
  createServiceApi,
  createServiceApiAsync,
  validateServiceApiConfig,
  ServiceApiStartupError,
  type ServiceApiDependencies,
  type ServiceApi,
} from './composition/create-service-api.ts';

export { HealthService, ReadinessStore, SERVICE_DEPENDENCY_NAMES } from './health/health-service.ts';
export { AuthoritySupplier, type FreshAuthorityRequirement } from './composition/authority-supplier.ts';
export { D4Parity } from './parity/d4-parity.ts';
export { ServiceSurfaceController } from './surface/service-surface-controller.ts';
