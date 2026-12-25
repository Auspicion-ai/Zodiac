import type {
  DeploymentRefusalName,
  DependencyManifestRecord,
  LicenceEvidenceSource,
  LicenceLintReport,
  ModuleGraphInspection,
  NoticeSourceOfferEvidence,
  Outcome,
  ProcessLaunchInspection,
  RunLicenceLintInput,
  SafeLogicalId,
} from '../interface.ts';
import { isPlainObject } from '../../shared/validation.ts';
import {
  JSON_REQUEST_BODY_BYTES_MAX,
  MAX_EVIDENCE_ITEMS,
  REQUEST_TIMEOUT_MS,
  createOperationDeadline,
  serializeByteLength,
  utf8ByteLength,
} from '../bounds/limits.ts';
import { stableDigest } from '../bounds/digest.ts';
import {
  guardedRead,
  isSafeField,
  isSafeLogicalId,
  isSafeLogicalRef,
  ok,
  refuse,
  safeFieldName,
  safeObjectSnapshot,
} from '../errors/refusal-mapping.ts';
import {
  runEvidenceCall,
  type EvidenceSourceMetadata,
} from '../evidence/licence-evidence-source.ts';
import {
  emitRefusalLog,
  emitSuccessLog,
  validateOperationContext,
  type LogSink,
} from '../logging/redaction.ts';

export interface LicenceLintDeps {
  readonly evidence: LicenceEvidenceSource;
  readonly logSink?: LogSink;
  readonly timeoutMs?: number;
  readonly isFaultActive?: (faultPoint: string) => boolean;
}

export interface LicenceBuildGateResult {
  readonly exitCode: 0 | 2;
  readonly report?: LicenceLintReport;
  readonly refusal?: DeploymentRefusalName;
}

function isSafeVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (utf8ByteLength(value) > 64) return false;
  if (/[\/\\%\s\0-\x1f\x7f]/.test(value) || value.includes('..')) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value);
}

function isSafeLicenceExpression(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (utf8ByteLength(value) > 128) return false;
  if (/[\/\\%\0-\x1f\x7f]/.test(value) || value.includes('..')) return false;
  return /^[A-Za-z0-9][A-Za-z0-9.+\-() ]*$/.test(value);
}

function isBoundedDigest(value: unknown): value is string {
  return isSafeLogicalId(value, 128);
}

function importedModuleIdsTooLarge(value: unknown): boolean {
  const ids = guardedRead(value, 'importedModuleIds');
  if (!Array.isArray(ids)) return false;
  if (ids.length > MAX_EVIDENCE_ITEMS) return true;
  const bytes = serializeByteLength(ids);
  return bytes !== undefined && bytes > JSON_REQUEST_BODY_BYTES_MAX;
}

function inspectionCountTooLarge(value: unknown): boolean {
  const count = guardedRead(value, 'inspectedModuleCount');
  return typeof count === 'number' && Number.isFinite(count) && count > MAX_EVIDENCE_ITEMS;
}

function validateModuleGraphShape(
  value: unknown,
): Outcome<ModuleGraphInspection> {
  if (!isPlainObject(value)) {
    return refuse<ModuleGraphInspection>('validation_error', { field: 'evidence' });
  }
  if (value.__brand !== 'ModuleGraphInspection') {
    return refuse<ModuleGraphInspection>('validation_error', { field: 'evidence' });
  }
  if (typeof value.enginePackage !== 'string') {
    return refuse<ModuleGraphInspection>('validation_error', { field: 'evidence.enginePackage' });
  }
  if (typeof value.linkedImport !== 'boolean') {
    return refuse<ModuleGraphInspection>('validation_error', { field: 'evidence.linkedImport' });
  }
  if (!Array.isArray(value.importedModuleIds)) {
    return refuse<ModuleGraphInspection>('validation_error', {
      field: 'evidence.importedModuleIds',
    });
  }
  for (let i = 0; i < value.importedModuleIds.length; i += 1) {
    if (!isSafeLogicalId(value.importedModuleIds[i], 64)) {
      return refuse<ModuleGraphInspection>('validation_error', {
        field: `evidence.importedModuleIds[${i}]`,
      });
    }
  }
  if (
    typeof value.inspectedModuleCount !== 'number' ||
    !Number.isInteger(value.inspectedModuleCount) ||
    value.inspectedModuleCount < 0
  ) {
    return refuse<ModuleGraphInspection>('validation_error', {
      field: 'evidence.inspectedModuleCount',
    });
  }
  if (!isBoundedDigest(value.graphDigest)) {
    return refuse<ModuleGraphInspection>('validation_error', { field: 'evidence.graphDigest' });
  }
  return ok(value as unknown as ModuleGraphInspection);
}

function validateProcessLaunchShape(
  value: unknown,
): Outcome<ProcessLaunchInspection> {
  if (!isPlainObject(value)) {
    return refuse<ProcessLaunchInspection>('validation_error', { field: 'evidence' });
  }
  if (value.__brand !== 'ProcessLaunchInspection') {
    return refuse<ProcessLaunchInspection>('validation_error', { field: 'evidence' });
  }
  if (typeof value.engine !== 'string') {
    return refuse<ProcessLaunchInspection>('validation_error', { field: 'evidence.engine' });
  }
  for (const key of ['separateProcess', 'unmodified', 'linkedImport', 'wireContractOnly']) {
    if (typeof value[key] !== 'boolean') {
      return refuse<ProcessLaunchInspection>('validation_error', {
        field: `evidence.${key}`,
      });
    }
  }
  if (!Array.isArray(value.importedModuleIds)) {
    return refuse<ProcessLaunchInspection>('validation_error', {
      field: 'evidence.importedModuleIds',
    });
  }
  for (let i = 0; i < value.importedModuleIds.length; i += 1) {
    if (!isSafeLogicalId(value.importedModuleIds[i], 64)) {
      return refuse<ProcessLaunchInspection>('validation_error', {
        field: `evidence.importedModuleIds[${i}]`,
      });
    }
  }
  if (!isBoundedDigest(value.launchDigest)) {
    return refuse<ProcessLaunchInspection>('validation_error', { field: 'evidence.launchDigest' });
  }
  return ok(value as unknown as ProcessLaunchInspection);
}

function validateNoticeEvidenceShape(
  value: unknown,
): Outcome<NoticeSourceOfferEvidence> {
  if (!isPlainObject(value) || value.__brand !== 'NoticeSourceOfferEvidence') {
    return refuse<NoticeSourceOfferEvidence>('validation_error', { field: 'evidence' });
  }
  if (typeof value.licence !== 'string') {
    return refuse<NoticeSourceOfferEvidence>('validation_error', {
      field: 'evidence.licence',
    });
  }
  if (typeof value.noticePresent !== 'boolean') {
    return refuse<NoticeSourceOfferEvidence>('validation_error', {
      field: 'evidence.noticePresent',
    });
  }
  if (typeof value.sourceOfferPresent !== 'boolean') {
    return refuse<NoticeSourceOfferEvidence>('validation_error', {
      field: 'evidence.sourceOfferPresent',
    });
  }
  if (!isBoundedDigest(value.evidenceDigest)) {
    return refuse<NoticeSourceOfferEvidence>('validation_error', {
      field: 'evidence.evidenceDigest',
    });
  }
  if (value.noticeEvidenceDigest !== undefined && !isBoundedDigest(value.noticeEvidenceDigest)) {
    return refuse<NoticeSourceOfferEvidence>('validation_error', {
      field: 'evidence.noticeEvidenceDigest',
    });
  }
  if (
    value.sourceOfferEvidenceDigest !== undefined &&
    !isBoundedDigest(value.sourceOfferEvidenceDigest)
  ) {
    return refuse<NoticeSourceOfferEvidence>('validation_error', {
      field: 'evidence.sourceOfferEvidenceDigest',
    });
  }
  if (value.sourceOfferRef !== undefined && !isSafeLogicalRef(value.sourceOfferRef)) {
    return refuse<NoticeSourceOfferEvidence>('validation_error', {
      field: 'evidence.sourceOfferRef',
    });
  }
  return ok(value as unknown as NoticeSourceOfferEvidence);
}

export class LicenceLint {
  readonly #deps: LicenceLintDeps;

  constructor(deps: LicenceLintDeps) {
    this.#deps = deps;
  }

  #faultActive(): boolean {
    const point = 'fault.deployment.licence_lint';
    if (this.#deps.isFaultActive !== undefined) {
      try {
        if (this.#deps.isFaultActive(point)) return true;
      } catch {
        return true;
      }
    }
    const metadata = this.#deps.evidence as LicenceEvidenceSource & EvidenceSourceMetadata;
    if (typeof metadata.isFaultActive === 'function') {
      try {
        if (metadata.isFaultActive(point)) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  async run(input: RunLicenceLintInput): Promise<Outcome<LicenceLintReport>> {
    const logSink = this.#deps.logSink;
    const rawInput: unknown = input;
    const inputRecord = safeObjectSnapshot(rawInput);
    const rawCtx = inputRecord?.ctx;
    const ctxResult = validateOperationContext(rawCtx, { requireInternal: true });

    const fail = (
      refusal: DeploymentRefusalName,
      field: string | undefined,
      stage:
        | 'census'
        | 'productLicence'
        | 'dependencies'
        | 'engine'
        | 'notice'
        | 'sourceOffer'
        | 'lint',
      options: {
        readonly subject?: string;
        readonly dependencyId?: SafeLogicalId;
        readonly licenceClass?: 'open' | 'non_open';
      } = {},
    ): Outcome<LicenceLintReport> => {
      const safeField = field !== undefined && isSafeField(field) ? field : undefined;
      const safeSubj =
        options.subject !== undefined && isSafeLogicalId(options.subject, 64)
          ? options.subject
          : undefined;
      const detail: Record<string, string | number> = { stage };
      if (options.dependencyId !== undefined) detail.dependencyId = options.dependencyId;
      if (options.licenceClass !== undefined) detail.licenceClass = options.licenceClass;
      emitRefusalLog(logSink, rawCtx, {
        event: 'licence_lint_failed',
        operation: 'runLicenceLint',
        refusal,
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
        detail,
      });
      return refuse<LicenceLintReport>(refusal, {
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
      });
    };

    if (!ctxResult.ok) {
      if (ctxResult.reason === 'surface') {
        emitRefusalLog(logSink, rawCtx, {
          event: 'operator_surface_rejected',
          operation: 'runLicenceLint',
          refusal: 'forbidden',
          field: 'ctx.surface',
          detail: { stage: 'surface' },
        });
        return refuse<LicenceLintReport>('forbidden', { field: 'ctx.surface' });
      }
      return fail('validation_error', ctxResult.field, 'census');
    }
    const ctx = ctxResult.ctx;
    if (!inputRecord) {
      return fail('validation_error', 'ctx', 'census');
    }
    const extraKey = Object.keys(inputRecord).find((key) => key !== 'ctx');
    if (extraKey !== undefined) {
      return fail(
        'validation_error',
        isSafeField(extraKey) ? extraKey : 'ctx',
        'census',
      );
    }
    if (!Object.hasOwn(inputRecord, 'ctx')) {
      return fail('validation_error', 'ctx', 'census');
    }

    if (this.#faultActive()) {
      return fail('internal_error', undefined, 'lint');
    }

    const deadline = createOperationDeadline(this.#deps.timeoutMs ?? REQUEST_TIMEOUT_MS);
    const evidenceCall = <T>(call: () => Promise<Outcome<T>>): Promise<Outcome<T>> =>
      runEvidenceCall(call, deadline.remaining());
    const manifestsResult = await evidenceCall(() =>
      this.#deps.evidence.enumerateDependencyManifests(ctx),
    );
    if (!manifestsResult.ok) {
      return fail(
        manifestsResult.refusal,
        safeFieldName(manifestsResult.field) ?? 'evidence',
        'census',
      );
    }
    const rawManifests: unknown = manifestsResult.value;
    if (!Array.isArray(rawManifests)) {
      const bytes = serializeByteLength(rawManifests);
      if (bytes !== undefined && bytes > JSON_REQUEST_BODY_BYTES_MAX) {
        return fail('payload_too_large', 'evidence', 'census');
      }
      return fail('validation_error', 'evidence', 'census');
    }
    if (rawManifests.length > MAX_EVIDENCE_ITEMS) {
      return fail('payload_too_large', 'evidence', 'census');
    }
    const manifestsBytes = serializeByteLength(rawManifests);
    if (manifestsBytes === undefined) {
      return fail('validation_error', 'evidence', 'census');
    }
    if (manifestsBytes > JSON_REQUEST_BODY_BYTES_MAX) {
      return fail('payload_too_large', 'evidence', 'census');
    }
    const moduleGraphResult = await evidenceCall(() => this.#deps.evidence.inspectModuleGraph(ctx));
    if (!moduleGraphResult.ok) {
      return fail(
        moduleGraphResult.refusal,
        safeFieldName(moduleGraphResult.field) ?? 'evidence',
        'census',
      );
    }
    const processLaunchResult = await evidenceCall(() =>
      this.#deps.evidence.inspectProcessLaunch(ctx),
    );
    if (!processLaunchResult.ok) {
      return fail(
        processLaunchResult.refusal,
        safeFieldName(processLaunchResult.field) ?? 'evidence',
        'census',
      );
    }
    const noticeResult = await evidenceCall(() =>
      this.#deps.evidence.verifyNoticeAndSourceOffer(ctx, {}),
    );
    if (!noticeResult.ok) {
      return fail(
        noticeResult.refusal,
        safeFieldName(noticeResult.field) ?? 'evidence',
        'census',
      );
    }
    const dependencyKeys = ['dependencyId', 'version', 'licenceId', 'licenceClass', 'manifestId'];
    const seenDeps = new Set<string>();
    const dependencies: DependencyManifestRecord[] = [];
    for (let i = 0; i < rawManifests.length; i += 1) {
      const raw: unknown = rawManifests[i];
      if (!isPlainObject(raw)) {
        return fail('validation_error', `dependencies[${i}]`, 'census');
      }
      const extra = Object.keys(raw).find((key) => !dependencyKeys.includes(key));
      if (extra !== undefined) {
        return fail(
          'validation_error',
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(extra)
            ? `dependencies[${i}].${extra}`
            : `dependencies[${i}]`,
          'census',
        );
      }
      if (!isSafeLogicalId(raw.dependencyId, 64)) {
        return fail('validation_error', `dependencies[${i}].dependencyId`, 'census');
      }
      const dependencyId = raw.dependencyId;
      if (!isSafeVersion(raw.version)) {
        return fail('validation_error', `dependencies[${i}].version`, 'census', {
          subject: dependencyId,
        });
      }
      const version = raw.version;
      if (!isSafeLicenceExpression(raw.licenceId)) {
        return fail('validation_error', `dependencies[${i}].licenceId`, 'census', {
          subject: dependencyId,
        });
      }
      const licenceId = raw.licenceId;
      if (raw.licenceClass !== 'open' && raw.licenceClass !== 'non_open') {
        return fail('validation_error', `dependencies[${i}].licenceClass`, 'census', {
          subject: dependencyId,
        });
      }
      const licenceClass = raw.licenceClass;
      if (!isSafeLogicalId(raw.manifestId, 64)) {
        return fail('validation_error', `dependencies[${i}].manifestId`, 'census', {
          subject: dependencyId,
        });
      }
      const manifestId = raw.manifestId;
      const key = `${dependencyId}\0${version}`;
      if (seenDeps.has(key)) {
        return fail('validation_error', `dependencies[${i}]`, 'census', {
          subject: dependencyId,
        });
      }
      seenDeps.add(key);
      dependencies.push({
        dependencyId,
        version,
        licenceId,
        licenceClass,
        manifestId,
      });
    }
    dependencies.sort((a, b) => {
      if (a.dependencyId !== b.dependencyId) {
        return a.dependencyId < b.dependencyId ? -1 : 1;
      }
      if (a.version !== b.version) return a.version < b.version ? -1 : 1;
      return 0;
    });

    const moduleGraphRaw: unknown = moduleGraphResult.value;
    const moduleGraphSnapshot = safeObjectSnapshot(moduleGraphRaw);
    if (moduleGraphSnapshot === undefined) {
      const bytes = serializeByteLength(moduleGraphRaw);
      if (bytes !== undefined && bytes > JSON_REQUEST_BODY_BYTES_MAX) {
        return fail('payload_too_large', 'evidence', 'census');
      }
      return fail('validation_error', 'evidence', 'census');
    }
    if (importedModuleIdsTooLarge(moduleGraphSnapshot)) {
      return fail('payload_too_large', 'evidence.importedModuleIds', 'census');
    }
    if (inspectionCountTooLarge(moduleGraphSnapshot)) {
      return fail('payload_too_large', 'evidence.inspectedModuleCount', 'census');
    }
    const moduleGraphBytes = serializeByteLength(moduleGraphRaw);
    if (moduleGraphBytes === undefined) {
      return fail('validation_error', 'evidence', 'census');
    }
    if (moduleGraphBytes > JSON_REQUEST_BODY_BYTES_MAX) {
      return fail('payload_too_large', 'evidence', 'census');
    }
    const moduleGraphCheck = validateModuleGraphShape(moduleGraphSnapshot);
    if (!moduleGraphCheck.ok) {
      return fail(
        moduleGraphCheck.refusal,
        moduleGraphCheck.field,
        'census',
        moduleGraphCheck.subject !== undefined ? { subject: moduleGraphCheck.subject } : {},
      );
    }
    const moduleGraph = moduleGraphCheck.value;

    const processLaunchRaw: unknown = processLaunchResult.value;
    const processLaunchSnapshot = safeObjectSnapshot(processLaunchRaw);
    if (processLaunchSnapshot === undefined) {
      const bytes = serializeByteLength(processLaunchRaw);
      if (bytes !== undefined && bytes > JSON_REQUEST_BODY_BYTES_MAX) {
        return fail('payload_too_large', 'evidence', 'census');
      }
      return fail('validation_error', 'evidence', 'census');
    }
    if (importedModuleIdsTooLarge(processLaunchSnapshot)) {
      return fail('payload_too_large', 'evidence.importedModuleIds', 'census');
    }
    const processLaunchBytes = serializeByteLength(processLaunchRaw);
    if (processLaunchBytes === undefined) {
      return fail('validation_error', 'evidence', 'census');
    }
    if (processLaunchBytes > JSON_REQUEST_BODY_BYTES_MAX) {
      return fail('payload_too_large', 'evidence', 'census');
    }
    const processLaunchCheck = validateProcessLaunchShape(processLaunchSnapshot);
    if (!processLaunchCheck.ok) {
      return fail(
        processLaunchCheck.refusal,
        processLaunchCheck.field,
        'census',
        processLaunchCheck.subject !== undefined ? { subject: processLaunchCheck.subject } : {},
      );
    }
    const processLaunch = processLaunchCheck.value;

    const noticeRaw: unknown = noticeResult.value;
    const noticeBytes = serializeByteLength(noticeRaw);
    if (noticeBytes === undefined) {
      return fail('validation_error', 'evidence', 'notice');
    }
    if (noticeBytes > JSON_REQUEST_BODY_BYTES_MAX) {
      return fail('payload_too_large', 'evidence', 'notice');
    }
    const noticeSnapshot = safeObjectSnapshot(noticeRaw);
    if (noticeSnapshot === undefined) {
      return fail('validation_error', 'evidence', 'notice');
    }
    const noticeCheck = validateNoticeEvidenceShape(noticeSnapshot);
    if (!noticeCheck.ok) {
      return fail(noticeCheck.refusal, noticeCheck.field, 'notice');
    }
    const notice = noticeCheck.value;

    const censusDigest = stableDigest({
      schemaVersion: 1,
      productLicence: notice.licence,
      dependencies: dependencies.map((dep) => ({
        dependencyId: dep.dependencyId,
        version: dep.version,
        licenceId: dep.licenceId,
        licenceClass: dep.licenceClass,
        manifestId: dep.manifestId,
      })),
      moduleGraph: {
        enginePackage: moduleGraph.enginePackage,
        linkedImport: moduleGraph.linkedImport,
        importedModuleIds: [...moduleGraph.importedModuleIds].sort(),
        inspectedModuleCount: moduleGraph.inspectedModuleCount,
        graphDigest: moduleGraph.graphDigest,
      },
      processLaunch: {
        engine: processLaunch.engine,
        separateProcess: processLaunch.separateProcess,
        unmodified: processLaunch.unmodified,
        linkedImport: processLaunch.linkedImport,
        importedModuleIds: [...processLaunch.importedModuleIds].sort(),
        wireContractOnly: processLaunch.wireContractOnly,
        launchDigest: processLaunch.launchDigest,
      },
      noticeAndSourceOffer: {
        licence: notice.licence,
        noticePresent: notice.noticePresent,
        noticeEvidenceDigest: notice.noticeEvidenceDigest ?? null,
        sourceOfferPresent: notice.sourceOfferPresent,
        sourceOfferRef: notice.sourceOfferRef ?? null,
        sourceOfferEvidenceDigest: notice.sourceOfferEvidenceDigest ?? null,
        evidenceDigest: notice.evidenceDigest,
      },
    });

    if (notice.licence !== 'AGPL-3.0-only') {
      return fail('licence_boundary_violation', 'licence', 'productLicence');
    }
    for (let i = 0; i < dependencies.length; i += 1) {
      const dep = dependencies[i] as DependencyManifestRecord;
      if (dep.licenceClass !== 'open') {
        return fail(
          'licence_boundary_violation',
          `dependencies[${i}].licenceClass`,
          'dependencies',
          {
            subject: dep.dependencyId,
            dependencyId: dep.dependencyId,
            licenceClass: dep.licenceClass,
          },
        );
      }
    }
    if (moduleGraph.enginePackage !== 'gnosis') {
      return fail('licence_boundary_violation', 'engine.engine', 'engine', {
        subject: 'gnosis',
      });
    }
    if (moduleGraph.linkedImport !== false) {
      return fail('licence_boundary_violation', 'engine.linkedImport', 'engine', {
        subject: 'gnosis',
      });
    }
    if (moduleGraph.importedModuleIds.length > 0) {
      return fail('licence_boundary_violation', 'engine.importedModuleIds', 'engine', {
        subject: 'gnosis',
      });
    }
    if (processLaunch.engine !== 'gnosis') {
      return fail('licence_boundary_violation', 'engine.engine', 'engine', {
        subject: 'gnosis',
      });
    }
    if (processLaunch.linkedImport !== false) {
      return fail('licence_boundary_violation', 'engine.linkedImport', 'engine', {
        subject: 'gnosis',
      });
    }
    if (processLaunch.importedModuleIds.length > 0) {
      return fail('licence_boundary_violation', 'engine.importedModuleIds', 'engine', {
        subject: 'gnosis',
      });
    }
    if (processLaunch.separateProcess !== true) {
      return fail('licence_boundary_violation', 'engine.separateProcess', 'engine', {
        subject: 'gnosis',
      });
    }
    if (processLaunch.unmodified !== true) {
      return fail('licence_boundary_violation', 'engine.unmodified', 'engine', {
        subject: 'gnosis',
      });
    }
    if (processLaunch.wireContractOnly !== true) {
      return fail('licence_boundary_violation', 'engine.wireContractOnly', 'engine', {
        subject: 'gnosis',
      });
    }
    if (notice.noticePresent !== true) {
      return fail('licence_boundary_violation', 'notice', 'notice');
    }
    if (notice.sourceOfferPresent !== true) {
      return fail('licence_boundary_violation', 'sourceOffer', 'sourceOffer');
    }

    const report: LicenceLintReport = {
      deterministic: true,
      status: 'passed',
      censusDigest,
      checkedDependencies: dependencies.length,
      engineSeam: 'separate_unmodified_process',
      noticePresent: true,
      sourceOfferPresent: true,
      moduleGraphDigest: moduleGraph.graphDigest,
      processLaunchDigest: processLaunch.launchDigest,
    };
    emitSuccessLog(logSink, ctx, {
      event: 'licence_lint_passed',
      operation: 'runLicenceLint',
      detail: { stage: 'lint', checkedDependencies: dependencies.length },
    });
    return ok(report);
  }
}

export class LicenceBuildGate {
  readonly #lint: LicenceLint;

  constructor(lint: LicenceLint) {
    this.#lint = lint;
  }

  async run(input: RunLicenceLintInput): Promise<LicenceBuildGateResult> {
    try {
      const result = await this.#lint.run(input);
      if (result.ok && result.value.status === 'passed') {
        return { exitCode: 0, report: result.value };
      }
      if (!result.ok) {
        return { exitCode: 2, refusal: result.refusal };
      }
      return { exitCode: 2, refusal: 'internal_error' };
    } catch {
      return { exitCode: 2, refusal: 'internal_error' };
    }
  }
}

export { JSON_REQUEST_BODY_BYTES_MAX };
