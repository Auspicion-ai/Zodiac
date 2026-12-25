import type {
  BackupBackendPosture,
  DeploymentMode,
  DeploymentRefusalName,
  DiscoveryGatingPosture,
  EncryptionLevelCapabilityPosture,
  InstanceRevisitPolicy,
  LicenceEvidenceSource,
  ModuleGraphInspection,
  NoticeSourceOfferEvidence,
  Outcome,
  P1Feature,
  ParityManifestEntry,
  ProcessLaunchInspection,
  RegionPolicy,
  RepositoryKeyHierarchyPosture,
  RestorePostureDeclaration,
  SafeLogicalId,
  SafeLogicalRef,
  SafeRegion,
  ValidatedDeploymentProfile,
  ValidateDeploymentProfileInput,
} from '../interface.ts';
import { isPlainObject } from '../../shared/validation.ts';
import {
  JSON_REQUEST_BODY_BYTES_MAX,
  MAX_EVIDENCE_ITEMS,
  REQUEST_TIMEOUT_MS,
  createOperationDeadline,
  serializeByteLength,
} from '../bounds/limits.ts';
import { stableDigest } from '../bounds/digest.ts';
import { cloneAndDeepFreeze, deepFreeze } from '../bounds/freeze.ts';
import {
  guardedRead,
  isSafeField,
  isSafeLogicalId,
  isSafeLogicalRef,
  isSafeRegion,
  ok,
  refuse,
  safeFieldName,
  safeObjectSnapshot,
} from '../errors/refusal-mapping.ts';
import { InstanceRevisitPolicyProvider } from './instance-revisit.ts';
import { EncryptionPostureProvider } from './encryption-posture.ts';
import { KeyHierarchyPostureProvider } from './key-hierarchy.ts';
import { ParityManifestEvaluator } from './parity-manifest.ts';
import { RestorePostureValidator } from './restore-posture.ts';
import { SourceOfferValidator } from './source-offer.ts';
import { runEvidenceCall } from '../evidence/licence-evidence-source.ts';
import {
  emitRefusalLog,
  emitSuccessLog,
  validateOperationContext,
  type LogSink,
} from '../logging/redaction.ts';

export interface DeploymentProfileValidatorDeps {
  readonly evidence: LicenceEvidenceSource;
  readonly parity: ParityManifestEvaluator;
  readonly restore: RestorePostureValidator;
  readonly sourceOffer: SourceOfferValidator;
  readonly encryptionPosture: EncryptionPostureProvider;
  readonly keyHierarchy: KeyHierarchyPostureProvider;
  readonly instanceRevisit: InstanceRevisitPolicyProvider;
  readonly logSink?: LogSink;
  readonly timeoutMs?: number;
}

const issuedProfiles = new WeakSet<object>();

const PROFILE_KEYS = [
  'profileId',
  'mode',
  'licence',
  'noticeRef',
  'sourceOfferRef',
  'gnosisProcess',
  'backupBackend',
  'regionPolicy',
  'restorePosture',
  'discoveryPosture',
  'parity',
] as const;

const REQUIRED_PROFILE_KEYS = [
  'profileId',
  'mode',
  'licence',
  'gnosisProcess',
  'backupBackend',
  'regionPolicy',
  'restorePosture',
  'discoveryPosture',
  'parity',
] as const;

const BACKUP_BACKENDS: readonly BackupBackendPosture[] = ['garage', 'seaweedfs', 'managed_s3'];
const P1_FEATURES: readonly P1Feature[] = [
  'backup',
  'remote_search',
  'cross_wiki_interlinking',
  'publication',
  'discovery',
];

function isBoundedDigest(value: unknown): value is string {
  return isSafeLogicalId(value, 128);
}

function importedModuleIdsBounds(value: unknown): 'ok' | 'too_large' {
  const ids = guardedRead(value, 'importedModuleIds');
  if (!Array.isArray(ids)) return 'ok';
  if (ids.length > MAX_EVIDENCE_ITEMS) return 'too_large';
  const bytes = serializeByteLength(ids);
  if (bytes !== undefined && bytes > JSON_REQUEST_BODY_BYTES_MAX) return 'too_large';
  return 'ok';
}

function moduleGraphInspectionCountExceeded(value: unknown): boolean {
  const count = guardedRead(value, 'inspectedModuleCount');
  return typeof count === 'number' && Number.isFinite(count) && count > MAX_EVIDENCE_ITEMS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  try {
    return isPlainObject(value);
  } catch {
    return false;
  }
}

function extractSafeProfileId(profile: unknown): SafeLogicalId | undefined {
  try {
    if (!isRecord(profile)) return undefined;
    const id = profile.profileId;
    return isSafeLogicalId(id, 64) ? id : undefined;
  } catch {
    return undefined;
  }
}

function validateEncryptionPostureShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (!hasExactKeys(value, ['client_no_escrow', 'client_escrow_wrapped', 'public'])) {
    return false;
  }
  type Expected = Readonly<Record<string, boolean>>;
  const expected: Readonly<Record<string, Expected>> = {
    client_no_escrow: {
      backupRestore: true,
      clientOwnsVectorIndexing: true,
      privateIndexing: false,
      externalIndexing: false,
      publicationAllowed: false,
      referencesAllowed: false,
      citationAllowed: false,
      discoveryAllowed: false,
      vectorEgressAllowed: false,
      requiresEncryptionLiftForPublication: true,
    },
    client_escrow_wrapped: {
      backupRestore: true,
      clientOwnsVectorIndexing: true,
      privateIndexing: false,
      externalIndexing: false,
      publicationAllowed: false,
      referencesAllowed: false,
      citationAllowed: false,
      discoveryAllowed: false,
      vectorEgressAllowed: false,
      requiresEncryptionLiftForPublication: true,
    },
    public: {
      backupRestore: true,
      clientOwnsVectorIndexing: false,
      privateIndexing: true,
      externalIndexing: true,
      publicationAllowed: true,
      referencesAllowed: true,
      citationAllowed: true,
      discoveryAllowed: true,
      vectorEgressAllowed: true,
      requiresEncryptionLiftForPublication: false,
    },
  };
  for (const [level, rules] of Object.entries(expected)) {
    const entry = value[level];
    if (!isRecord(entry)) return false;
    if (!hasExactKeys(entry, Object.keys(rules))) return false;
    for (const [key, expectedValue] of Object.entries(rules)) {
      if (entry[key] !== expectedValue) return false;
    }
  }
  return true;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  if (keys.length !== expected.length) return false;
  return keys.every((key) => expected.includes(key));
}

function validateKeyHierarchyShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    value.hierarchy === 'per_wiki_repository_key_hierarchy' &&
    value.masterKey === 'deployment_repository_master' &&
    value.perWikiDataKey === 'per_wiki_data_key' &&
    value.clientLevels === 'client_owned' &&
    value.escrowWrappedRelease === 'owner_second_factor' &&
    value.publicLevel === 'public_managed_explicit' &&
    value.backupMaterialAccess === 'scoped_key_custody_capability' &&
    value.rawKeysNeverLogged === true
  );
}

function validateInstanceRevisitShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    value.currentShape === 'one_database_per_tenant_shared_cluster' &&
    value.revisitTrigger === 'tenant_requires_own_region_and_own_blast_radius' &&
    value.revisitOwner === 'deployment-licence' &&
    value.instanceProvisionedInP1 === false
  );
}

function validateRegionPolicyShape(value: unknown): value is RegionPolicy {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !['defaultRegion', 'allowedRegions', 'policyDigest'].includes(key))) {
    return false;
  }
  if (!Object.hasOwn(value, 'allowedRegions') || !Object.hasOwn(value, 'policyDigest')) {
    return false;
  }
  if (!Array.isArray(value.allowedRegions) || value.allowedRegions.length === 0) return false;
  const allowed: string[] = [];
  for (const region of value.allowedRegions) {
    if (!isSafeRegion(region)) return false;
    if (allowed.includes(region)) return false;
    allowed.push(region);
  }
  if (value.defaultRegion !== undefined) {
    if (!isSafeRegion(value.defaultRegion)) return false;
    if (!allowed.includes(value.defaultRegion)) return false;
  }
  if (!isBoundedDigest(value.policyDigest)) return false;
  const expectedDigest = stableDigest({
    defaultRegion: value.defaultRegion ?? null,
    allowedRegions: [...allowed].sort(),
  });
  return value.policyDigest === expectedDigest;
}

function validateParityManifestShape(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== P1_FEATURES.length) return false;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) return false;
    if (!hasExactKeys(entry, ['feature', 'managed', 'selfInstantiated'])) return false;
    if (typeof entry.feature !== 'string' || !(P1_FEATURES as readonly string[]).includes(entry.feature)) {
      return false;
    }
    if (seen.has(entry.feature)) return false;
    seen.add(entry.feature);
    if (entry.managed !== 'available' || entry.selfInstantiated !== 'available') return false;
  }
  return seen.size === P1_FEATURES.length;
}

export function isValidatedDeploymentProfile(value: unknown): value is ValidatedDeploymentProfile {
  try {
    if (!isRecord(value)) return false;
    if (!issuedProfiles.has(value)) return false;
    if (value.__brand !== 'ValidatedDeploymentProfile') return false;
    if (!isSafeLogicalId(value.profileId, 64)) return false;
    if (value.mode !== 'managed' && value.mode !== 'self_instantiated') return false;
    if (value.licence !== 'AGPL-3.0-only') return false;
    if (!(BACKUP_BACKENDS as readonly unknown[]).includes(value.backupBackend)) return false;
    if (!validateRegionPolicyShape(value.regionPolicy)) return false;
    if (!validateParityManifestShape(value.parityManifest)) return false;
    if (!isRecord(value.restorePosture)) return false;
    if (!hasExactKeys(value.restorePosture, ['scope', 'quarantineOnRestore', 'missingAclReads'])) {
      return false;
    }
    if (
      value.restorePosture.scope !== 'whole_store_only' ||
      value.restorePosture.quarantineOnRestore !== true ||
      value.restorePosture.missingAclReads !== 'private'
    ) {
      return false;
    }
    if (!isRecord(value.discoveryPosture)) return false;
    if (
      !hasExactKeys(value.discoveryPosture, [
        'consultPublicationFlag',
        'withdrawOnDeletion',
        'localOptOutSupported',
      ])
    ) {
      return false;
    }
    if (
      value.discoveryPosture.consultPublicationFlag !== true ||
      value.discoveryPosture.withdrawOnDeletion !== true ||
      value.discoveryPosture.localOptOutSupported !== true
    ) {
      return false;
    }
    if (!validateInstanceRevisitShape(value.instanceRevisitPolicy)) return false;
    if (!validateEncryptionPostureShape(value.encryptionCapability)) return false;
    if (!validateKeyHierarchyShape(value.repositoryKeyHierarchy)) return false;
    if (!isRecord(value.notice) || !hasExactKeys(value.notice, ['present', 'evidenceDigest'])) {
      return false;
    }
    if (value.notice.present !== true) return false;
    if (!isBoundedDigest(value.notice.evidenceDigest)) return false;
    if (!isRecord(value.sourceOffer) || value.sourceOffer.present !== true) return false;
    if (!isBoundedDigest(value.sourceOffer.evidenceDigest)) return false;
    if (value.sourceOffer.ref !== undefined) {
      if (!isSafeLogicalRef(value.sourceOffer.ref)) return false;
      if (!hasExactKeys(value.sourceOffer, ['present', 'evidenceDigest', 'ref'])) return false;
    } else if (!hasExactKeys(value.sourceOffer, ['present', 'evidenceDigest'])) {
      return false;
    }
    if (!isRecord(value.gnosisProcess)) return false;
    if (
      !hasExactKeys(value.gnosisProcess, [
        'posture',
        'linkedImport',
        'wireContractOnly',
        'moduleGraphDigest',
        'processLaunchDigest',
      ])
    ) {
      return false;
    }
    if (
      value.gnosisProcess.posture !== 'separate_unmodified_process' ||
      value.gnosisProcess.linkedImport !== false ||
      value.gnosisProcess.wireContractOnly !== true ||
      !isBoundedDigest(value.gnosisProcess.moduleGraphDigest) ||
      !isBoundedDigest(value.gnosisProcess.processLaunchDigest)
    ) {
      return false;
    }
    return isBoundedDigest(value.evidenceDigest);
  } catch {
    return false;
  }
}

function validateNoticeEvidenceShape(value: unknown): value is NoticeSourceOfferEvidence {
  if (!isRecord(value)) return false;
  if (value.__brand !== 'NoticeSourceOfferEvidence') return false;
  if (typeof value.licence !== 'string') return false;
  if (typeof value.noticePresent !== 'boolean') return false;
  if (typeof value.sourceOfferPresent !== 'boolean') return false;
  if (!isBoundedDigest(value.evidenceDigest)) return false;
  if (value.noticeEvidenceDigest !== undefined && !isBoundedDigest(value.noticeEvidenceDigest)) {
    return false;
  }
  if (
    value.sourceOfferEvidenceDigest !== undefined &&
    !isBoundedDigest(value.sourceOfferEvidenceDigest)
  ) {
    return false;
  }
  if (value.sourceOfferRef !== undefined && !isSafeLogicalRef(value.sourceOfferRef)) return false;
  return true;
}

function validateModuleGraphShape(value: unknown): value is ModuleGraphInspection {
  if (!isRecord(value)) return false;
  if (value.__brand !== 'ModuleGraphInspection') return false;
  if (typeof value.enginePackage !== 'string') return false;
  if (typeof value.linkedImport !== 'boolean') return false;
  if (!Array.isArray(value.importedModuleIds)) return false;
  if (!value.importedModuleIds.every((id) => isSafeLogicalId(id, 64))) return false;
  if (
    typeof value.inspectedModuleCount !== 'number' ||
    !Number.isInteger(value.inspectedModuleCount) ||
    value.inspectedModuleCount < 0
  ) {
    return false;
  }
  return isBoundedDigest(value.graphDigest);
}

function validateProcessLaunchShape(value: unknown): value is ProcessLaunchInspection {
  if (!isRecord(value)) return false;
  if (value.__brand !== 'ProcessLaunchInspection') return false;
  if (typeof value.engine !== 'string') return false;
  for (const key of ['separateProcess', 'unmodified', 'linkedImport', 'wireContractOnly']) {
    if (typeof value[key] !== 'boolean') return false;
  }
  if (!Array.isArray(value.importedModuleIds)) return false;
  if (!value.importedModuleIds.every((id) => isSafeLogicalId(id, 64))) return false;
  return isBoundedDigest(value.launchDigest);
}

export class DeploymentProfileValidator {
  readonly #deps: DeploymentProfileValidatorDeps;

  constructor(deps: DeploymentProfileValidatorDeps) {
    this.#deps = deps;
  }

  async validate(input: ValidateDeploymentProfileInput): Promise<Outcome<ValidatedDeploymentProfile>> {
    const logSink = this.#deps.logSink;
    const rawInputRecord = safeObjectSnapshot(input);
    const rawCtx = rawInputRecord?.ctx;
    const rawProfileCandidate = rawInputRecord?.profile;
    const initialSubject = extractSafeProfileId(rawProfileCandidate);
    const ctxResult = validateOperationContext(rawCtx, { requireInternal: true });
    const fail = (
      refusal: DeploymentRefusalName,
      field: string,
      stage:
        | 'shape'
        | 'licence'
        | 'notice'
        | 'sourceOffer'
        | 'process'
        | 'parity'
        | 'backend'
        | 'region'
        | 'restore'
        | 'discovery'
        | 'surface',
      subject?: string,
    ): Outcome<ValidatedDeploymentProfile> => {
      emitRefusalLog(logSink, rawCtx, {
        event: stage === 'surface' ? 'operator_surface_rejected' : 'deployment_profile_rejected',
        operation: 'validateDeploymentProfile',
        refusal,
        field,
        ...(subject !== undefined ? { subject } : {}),
        detail: { stage: stage === 'surface' ? 'surface' : stage },
      });
      return refuse<ValidatedDeploymentProfile>(refusal, {
        field,
        ...(subject !== undefined ? { subject } : {}),
      });
    };

    if (!ctxResult.ok) {
      if (ctxResult.reason === 'surface') {
        return fail('forbidden', 'ctx.surface', 'surface');
      }
      return fail('validation_error', ctxResult.field, 'shape');
    }
    const ctx = ctxResult.ctx;
    if (!rawInputRecord) {
      return fail('validation_error', 'ctx', 'shape');
    }
    const inputExtra = Object.keys(rawInputRecord).find(
      (key) => key !== 'ctx' && key !== 'profile',
    );
    if (inputExtra !== undefined) {
      return fail(
        'validation_error',
        isSafeField(inputExtra) ? inputExtra : 'profile',
        'shape',
        initialSubject,
      );
    }
    if (!Object.hasOwn(rawInputRecord, 'profile')) {
      return fail('validation_error', 'profile', 'shape');
    }
    const raw = safeObjectSnapshot(rawProfileCandidate);
    if (raw === undefined) {
      return fail('validation_error', 'profile', 'shape');
    }

    const missingKey = REQUIRED_PROFILE_KEYS.find((key) => !Object.hasOwn(raw, key));
    if (missingKey !== undefined) {
      return fail('validation_error', missingKey, 'shape', initialSubject);
    }
    const extraKey = Object.keys(raw).find(
      (key) => !(PROFILE_KEYS as readonly string[]).includes(key),
    );
    if (extraKey !== undefined) {
      return fail(
        'validation_error',
        isSafeField(extraKey) ? extraKey : 'profile',
        'shape',
        initialSubject,
      );
    }
    if (!isSafeLogicalId(raw.profileId, 64)) {
      return fail('validation_error', 'profileId', 'shape');
    }
    const profileId = raw.profileId;
    const subject = profileId;

    if (raw.noticeRef !== undefined && !isSafeLogicalRef(raw.noticeRef)) {
      return fail('validation_error', 'noticeRef', 'notice', subject);
    }
    const sourceOfferRefResult = this.#deps.sourceOffer.validateRef(
      ctx,
      raw.sourceOfferRef as string | undefined,
      profileId,
    );
    if (!sourceOfferRefResult.ok) {
      return fail(
        'validation_error',
        sourceOfferRefResult.field ?? 'sourceOfferRef',
        'sourceOffer',
        subject,
      );
    }
    const declaredSourceOfferRef: SafeLogicalRef | undefined = sourceOfferRefResult.value;

    if (raw.mode !== 'managed' && raw.mode !== 'self_instantiated') {
      return fail('validation_error', 'mode', 'shape', subject);
    }
    const mode: DeploymentMode = raw.mode;
    if (typeof raw.licence !== 'string') {
      return fail('validation_error', 'licence', 'shape', subject);
    }
    if (raw.licence !== 'AGPL-3.0-only') {
      return fail('licence_boundary_violation', 'licence', 'licence', subject);
    }

    if (!isRecord(raw.gnosisProcess)) {
      return fail('validation_error', 'gnosisProcess', 'shape', subject);
    }
    const gnosisRaw = raw.gnosisProcess;
    const gnosisExtra = Object.keys(gnosisRaw).find(
      (key) => key !== 'posture' && key !== 'wireContractOnly',
    );
    if (gnosisExtra !== undefined) {
      return fail(
        'validation_error',
        isSafeField(gnosisExtra) ? `gnosisProcess.${gnosisExtra}` : 'gnosisProcess',
        'shape',
        subject,
      );
    }
    if (
      !Object.hasOwn(gnosisRaw, 'posture') ||
      !Object.hasOwn(gnosisRaw, 'wireContractOnly')
    ) {
      return fail('validation_error', 'gnosisProcess', 'shape', subject);
    }
    if (
      gnosisRaw.posture !== 'separate_unmodified_process' ||
      gnosisRaw.wireContractOnly !== true
    ) {
      return fail('licence_boundary_violation', 'gnosisProcess', 'process', 'gnosis');
    }

    const parityResult = this.#deps.parity.evaluate(
      ctx,
      raw.parity as unknown as readonly ParityManifestEntry[] | undefined,
      subject,
    );
    if (!parityResult.ok) {
      return fail(
        'validation_error',
        parityResult.field ?? 'parity',
        'parity',
        parityResult.subject ?? subject,
      );
    }
    const parityManifest = parityResult.value;

    if (!(BACKUP_BACKENDS as readonly unknown[]).includes(raw.backupBackend)) {
      return fail('validation_error', 'backupBackend', 'backend', subject);
    }
    const backupBackend = raw.backupBackend as BackupBackendPosture;

    if (!isRecord(raw.regionPolicy)) {
      return fail('validation_error', 'regionPolicy', 'region');
    }
    const regionRaw = raw.regionPolicy;
    const regionExtra = Object.keys(regionRaw).find(
      (key) => key !== 'defaultRegion' && key !== 'allowedRegions',
    );
    if (regionExtra !== undefined) {
      return fail(
        'validation_error',
        isSafeField(regionExtra) ? `regionPolicy.${regionExtra}` : 'regionPolicy',
        'region',
      );
    }
    if (!Array.isArray(regionRaw.allowedRegions) || regionRaw.allowedRegions.length === 0) {
      return fail('validation_error', 'regionPolicy.allowedRegions', 'region');
    }
    const allowedRegions: SafeRegion[] = [];
    for (const region of regionRaw.allowedRegions) {
      if (!isSafeRegion(region)) {
        return fail('validation_error', 'regionPolicy.allowedRegions', 'region');
      }
      if (allowedRegions.includes(region)) {
        return fail('validation_error', 'regionPolicy.allowedRegions', 'region');
      }
      allowedRegions.push(region);
    }
    let defaultRegion: SafeRegion | undefined;
    if (regionRaw.defaultRegion !== undefined) {
      if (!isSafeRegion(regionRaw.defaultRegion)) {
        return fail('validation_error', 'regionPolicy.defaultRegion', 'region');
      }
      if (!allowedRegions.includes(regionRaw.defaultRegion)) {
        return fail('validation_error', 'regionPolicy.defaultRegion', 'region');
      }
      defaultRegion = regionRaw.defaultRegion;
    }
    const regionPolicyDigest = stableDigest({
      defaultRegion: defaultRegion ?? null,
      allowedRegions: [...allowedRegions].sort(),
    });
    const regionPolicy: RegionPolicy = {
      ...(defaultRegion !== undefined ? { defaultRegion } : {}),
      allowedRegions,
      policyDigest: regionPolicyDigest,
    };

    const restoreResult = this.#deps.restore.validate(
      ctx,
      raw.restorePosture as RestorePostureDeclaration | undefined,
      subject,
    );
    if (!restoreResult.ok) {
      return fail(
        'validation_error',
        restoreResult.field ?? 'restorePosture',
        'restore',
        subject,
      );
    }
    const restorePosture = restoreResult.value;

    if (!isRecord(raw.discoveryPosture)) {
      return fail('validation_error', 'discoveryPosture', 'discovery', subject);
    }
    const discoveryRaw = raw.discoveryPosture;
    const discoveryAllowed = [
      'consultPublicationFlag',
      'withdrawOnDeletion',
      'localOptOutSupported',
    ];
    const discoveryExtra = Object.keys(discoveryRaw).find(
      (key) => !discoveryAllowed.includes(key),
    );
    if (discoveryExtra !== undefined) {
      return fail(
        'validation_error',
        isSafeField(discoveryExtra) ? `discoveryPosture.${discoveryExtra}` : 'discoveryPosture',
        'discovery',
        subject,
      );
    }
    for (const key of discoveryAllowed) {
      if (discoveryRaw[key] !== true) {
        return fail(
          'validation_error',
          `discoveryPosture.${key}`,
          'discovery',
          subject,
        );
      }
    }
    const discoveryPosture: DiscoveryGatingPosture = {
      consultPublicationFlag: true,
      withdrawOnDeletion: true,
      localOptOutSupported: true,
    };

    const deadline = createOperationDeadline(this.#deps.timeoutMs ?? REQUEST_TIMEOUT_MS);
    const evidenceCall = <T>(call: () => Promise<Outcome<T>>): Promise<Outcome<T>> =>
      runEvidenceCall(call, deadline.remaining());
    const noticeResult = await evidenceCall(() =>
      this.#deps.evidence.verifyNoticeAndSourceOffer(ctx, {
        ...(raw.noticeRef !== undefined ? { noticeRef: raw.noticeRef as string } : {}),
        ...(declaredSourceOfferRef !== undefined
          ? { sourceOfferRef: declaredSourceOfferRef }
          : {}),
      }),
    );
    if (!noticeResult.ok) {
      const field = safeFieldName(noticeResult.field) ?? 'evidence';
      return fail(noticeResult.refusal, field, 'notice', subject);
    }
    const noticeEvidenceRaw: unknown = noticeResult.value;
    const noticeBytes = serializeByteLength(noticeEvidenceRaw);
    if (noticeBytes === undefined) {
      return fail('validation_error', 'evidence', 'notice');
    }
    if (noticeBytes > JSON_REQUEST_BODY_BYTES_MAX) {
      return fail('payload_too_large', 'evidence', 'notice');
    }
    const noticeEvidence = safeObjectSnapshot(noticeEvidenceRaw);
    if (noticeEvidence === undefined || !validateNoticeEvidenceShape(noticeEvidence)) {
      return fail('validation_error', 'evidence', 'notice');
    }
    if (noticeEvidence.licence !== 'AGPL-3.0-only') {
      return fail('licence_boundary_violation', 'licence', 'licence', subject);
    }
    if (noticeEvidence.noticePresent !== true) {
      return fail('licence_boundary_violation', 'notice', 'notice', subject);
    }
    if (noticeEvidence.sourceOfferPresent !== true) {
      return fail('licence_boundary_violation', 'sourceOffer', 'sourceOffer', subject);
    }
    if (
      declaredSourceOfferRef !== undefined &&
      noticeEvidence.sourceOfferRef !== declaredSourceOfferRef
    ) {
      return fail('licence_boundary_violation', 'sourceOfferRef', 'sourceOffer', subject);
    }
    const retainedNoticeDigest =
      noticeEvidence.noticeEvidenceDigest ?? noticeEvidence.evidenceDigest;
    const retainedSourceOfferDigest =
      noticeEvidence.sourceOfferEvidenceDigest ?? noticeEvidence.evidenceDigest;
    const retainedSourceOfferRef =
      declaredSourceOfferRef ??
      (noticeEvidence.sourceOfferRef !== undefined ? noticeEvidence.sourceOfferRef : undefined);

    const moduleGraphResult = await evidenceCall(() => this.#deps.evidence.inspectModuleGraph(ctx));
    if (!moduleGraphResult.ok) {
      const field = safeFieldName(moduleGraphResult.field) ?? 'evidence';
      return fail(moduleGraphResult.refusal, field, 'process', subject);
    }
    const moduleGraphRaw: unknown = moduleGraphResult.value;
    const moduleGraphSnapshot = safeObjectSnapshot(moduleGraphRaw);
    if (moduleGraphSnapshot === undefined) {
      const bytes = serializeByteLength(moduleGraphRaw);
      if (bytes !== undefined && bytes > JSON_REQUEST_BODY_BYTES_MAX) {
        return fail('payload_too_large', 'evidence', 'process');
      }
      return fail('validation_error', 'evidence', 'process');
    }
    if (importedModuleIdsBounds(moduleGraphSnapshot) !== 'ok') {
      return fail('payload_too_large', 'evidence.importedModuleIds', 'process');
    }
    if (moduleGraphInspectionCountExceeded(moduleGraphSnapshot)) {
      return fail('payload_too_large', 'evidence.inspectedModuleCount', 'process');
    }
    const moduleGraphBytes = serializeByteLength(moduleGraphRaw);
    if (moduleGraphBytes === undefined) {
      return fail('validation_error', 'evidence', 'process');
    }
    if (moduleGraphBytes > JSON_REQUEST_BODY_BYTES_MAX) {
      return fail('payload_too_large', 'evidence', 'process');
    }
    if (!validateModuleGraphShape(moduleGraphSnapshot)) {
      return fail('validation_error', 'evidence', 'process');
    }
    const moduleGraph = moduleGraphSnapshot;

    const processLaunchResult = await evidenceCall(() =>
      this.#deps.evidence.inspectProcessLaunch(ctx),
    );
    if (!processLaunchResult.ok) {
      const field = safeFieldName(processLaunchResult.field) ?? 'evidence';
      return fail(processLaunchResult.refusal, field, 'process', subject);
    }
    const processLaunchRaw: unknown = processLaunchResult.value;
    const processLaunchSnapshot = safeObjectSnapshot(processLaunchRaw);
    if (processLaunchSnapshot === undefined) {
      const bytes = serializeByteLength(processLaunchRaw);
      if (bytes !== undefined && bytes > JSON_REQUEST_BODY_BYTES_MAX) {
        return fail('payload_too_large', 'evidence', 'process');
      }
      return fail('validation_error', 'evidence', 'process');
    }
    if (importedModuleIdsBounds(processLaunchSnapshot) !== 'ok') {
      return fail('payload_too_large', 'evidence.importedModuleIds', 'process');
    }
    const processLaunchBytes = serializeByteLength(processLaunchRaw);
    if (processLaunchBytes === undefined) {
      return fail('validation_error', 'evidence', 'process');
    }
    if (processLaunchBytes > JSON_REQUEST_BODY_BYTES_MAX) {
      return fail('payload_too_large', 'evidence', 'process');
    }
    if (!validateProcessLaunchShape(processLaunchSnapshot)) {
      return fail('validation_error', 'evidence', 'process');
    }
    const processLaunch = processLaunchSnapshot;

    if (moduleGraph.enginePackage !== 'gnosis') {
      return fail('licence_boundary_violation', 'gnosisProcess', 'process', 'gnosis');
    }
    if (moduleGraph.linkedImport !== false || moduleGraph.importedModuleIds.length > 0) {
      return fail(
        'licence_boundary_violation',
        'gnosisProcess.linkedImport',
        'process',
        'gnosis',
      );
    }
    if (processLaunch.engine !== 'gnosis') {
      return fail('licence_boundary_violation', 'gnosisProcess', 'process', 'gnosis');
    }
    if (processLaunch.linkedImport !== false || processLaunch.importedModuleIds.length > 0) {
      return fail(
        'licence_boundary_violation',
        'gnosisProcess.linkedImport',
        'process',
        'gnosis',
      );
    }
    if (processLaunch.separateProcess !== true) {
      return fail('licence_boundary_violation', 'gnosisProcess', 'process', 'gnosis');
    }
    if (processLaunch.unmodified !== true) {
      return fail('licence_boundary_violation', 'gnosisProcess', 'process', 'gnosis');
    }
    if (processLaunch.wireContractOnly !== true) {
      return fail('licence_boundary_violation', 'gnosisProcess', 'process', 'gnosis');
    }

    const instanceRevisitPolicy: InstanceRevisitPolicy = this.#deps.instanceRevisit.accepted();
    const encryptionCapability: EncryptionLevelCapabilityPosture =
      this.#deps.encryptionPosture.accepted();
    const repositoryKeyHierarchy: RepositoryKeyHierarchyPosture =
      this.#deps.keyHierarchy.accepted();

    const validated: ValidatedDeploymentProfile = {
      __brand: 'ValidatedDeploymentProfile',
      profileId,
      mode,
      licence: 'AGPL-3.0-only',
      backupBackend,
      regionPolicy,
      parityManifest,
      restorePosture,
      discoveryPosture,
      instanceRevisitPolicy,
      encryptionCapability,
      repositoryKeyHierarchy,
      notice: { present: true, evidenceDigest: retainedNoticeDigest },
      sourceOffer: {
        present: true,
        ...(retainedSourceOfferRef !== undefined ? { ref: retainedSourceOfferRef } : {}),
        evidenceDigest: retainedSourceOfferDigest,
      },
      gnosisProcess: {
        posture: 'separate_unmodified_process',
        linkedImport: false,
        wireContractOnly: true,
        moduleGraphDigest: moduleGraph.graphDigest,
        processLaunchDigest: processLaunch.launchDigest,
      },
      evidenceDigest: '',
    };
    const evidenceDigest = stableDigest({
      profileId,
      mode,
      licence: 'AGPL-3.0-only',
      backupBackend,
      regionPolicy: { ...regionPolicy },
      parityManifest,
      restorePosture,
      discoveryPosture,
      notice: validated.notice,
      sourceOffer: validated.sourceOffer,
      gnosisProcess: validated.gnosisProcess,
    });
    const finalProfile: ValidatedDeploymentProfile = cloneAndDeepFreeze({
      ...validated,
      evidenceDigest,
    });
    issuedProfiles.add(finalProfile);
    emitSuccessLog(logSink, ctx, {
      event: 'deployment_profile_validated',
      operation: 'validateDeploymentProfile',
      detail: { stage: 'profile', parity: 'verified' },
    });
    return ok(finalProfile);
  }
}
