import type {
  AuditProcessSeamInput,
  DeploymentRefusalName,
  LicenceEvidenceSource,
  ModuleGraphInspection,
  Outcome,
  ProcessLaunchInspection,
  ProcessSeamAudit,
} from '../interface.ts';
import { isPlainObject } from '../../shared/validation.ts';
import {
  REQUEST_TIMEOUT_MS,
  createOperationDeadline,
} from '../bounds/limits.ts';
import {
  isSafeField,
  isSafeLogicalId,
  ok,
  refuse,
  safeFieldName,
  safeObjectSnapshot,
} from '../errors/refusal-mapping.ts';
import { runEvidenceCall } from '../evidence/licence-evidence-source.ts';
import { isValidatedDeploymentProfile } from '../profile/deployment-profile.ts';
import {
  emitRefusalLog,
  validateOperationContext,
  type LogSink,
} from '../logging/redaction.ts';

export interface ProcessSeamAuditDeps {
  readonly evidence: LicenceEvidenceSource;
  readonly logSink?: LogSink;
  readonly timeoutMs?: number;
}

function isBoundedDigest(value: unknown): value is string {
  return isSafeLogicalId(value, 128);
}

function validModuleGraph(value: unknown): value is ModuleGraphInspection {
  if (!isPlainObject(value)) return false;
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

function validProcessLaunch(value: unknown): value is ProcessLaunchInspection {
  if (!isPlainObject(value)) return false;
  if (value.__brand !== 'ProcessLaunchInspection') return false;
  if (typeof value.engine !== 'string') return false;
  for (const key of ['separateProcess', 'unmodified', 'linkedImport', 'wireContractOnly']) {
    if (typeof value[key] !== 'boolean') return false;
  }
  if (!Array.isArray(value.importedModuleIds)) return false;
  if (!value.importedModuleIds.every((id) => isSafeLogicalId(id, 64))) return false;
  return isBoundedDigest(value.launchDigest);
}

export class ProcessSeamAuditor {
  readonly #deps: ProcessSeamAuditDeps;

  constructor(deps: ProcessSeamAuditDeps) {
    this.#deps = deps;
  }

  async audit(input: AuditProcessSeamInput): Promise<Outcome<ProcessSeamAudit>> {
    const logSink = this.#deps.logSink;
    const rawInput: unknown = input;
    const inputRecord = safeObjectSnapshot(rawInput);
    const rawCtx = inputRecord?.ctx;
    const ctxResult = validateOperationContext(rawCtx, { requireInternal: true });
    const fail = (
      refusal: DeploymentRefusalName,
      field: string | undefined,
      stage: 'shape' | 'launch' | 'moduleGraph' | 'processInspection',
      subject?: string,
    ): Outcome<ProcessSeamAudit> => {
      const safeField = field !== undefined && isSafeField(field) ? field : undefined;
      const safeSubj = subject !== undefined && isSafeLogicalId(subject, 64) ? subject : undefined;
      emitRefusalLog(logSink, rawCtx, {
        event: 'process_seam_rejected',
        operation: 'auditProcessSeam',
        refusal,
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
        detail: { stage },
      });
      return refuse<ProcessSeamAudit>(refusal, {
        ...(safeField !== undefined ? { field: safeField } : {}),
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
      });
    };

    if (!ctxResult.ok) {
      if (ctxResult.reason === 'surface') {
        emitRefusalLog(logSink, rawCtx, {
          event: 'operator_surface_rejected',
          operation: 'auditProcessSeam',
          refusal: 'forbidden',
          field: 'ctx.surface',
          detail: { stage: 'surface' },
        });
        return refuse<ProcessSeamAudit>('forbidden', { field: 'ctx.surface' });
      }
      return fail('validation_error', ctxResult.field, 'shape');
    }
    const ctx = ctxResult.ctx;
    if (!inputRecord) return fail('validation_error', 'ctx', 'shape');
    const allowedKeys = ['ctx', 'profile'];
    const extraKey = Object.keys(inputRecord).find((key) => !allowedKeys.includes(key));
    if (extraKey !== undefined) {
      return fail('validation_error', isSafeField(extraKey) ? extraKey : 'ctx', 'shape');
    }
    for (const key of allowedKeys) {
      if (!Object.hasOwn(inputRecord, key)) return fail('validation_error', key, 'shape');
    }
    if (!isValidatedDeploymentProfile(inputRecord.profile)) {
      return fail('validation_error', 'profile', 'shape');
    }
    const profile = inputRecord.profile;

    const deadline = createOperationDeadline(this.#deps.timeoutMs ?? REQUEST_TIMEOUT_MS);
    const evidenceCall = <T>(call: () => Promise<Outcome<T>>): Promise<Outcome<T>> =>
      runEvidenceCall(call, deadline.remaining());
    const moduleGraphResult = await evidenceCall(() =>
      this.#deps.evidence.inspectModuleGraph(ctx),
    );
    if (!moduleGraphResult.ok) {
      return fail(
        moduleGraphResult.refusal,
        safeFieldName(moduleGraphResult.field) ?? 'evidence',
        'shape',
      );
    }
    const moduleGraphSnapshot = safeObjectSnapshot(moduleGraphResult.value);
    if (moduleGraphSnapshot === undefined || !validModuleGraph(moduleGraphSnapshot)) {
      return fail('validation_error', 'evidence', 'shape');
    }
    const moduleGraph = moduleGraphSnapshot;
    const processLaunchResult = await evidenceCall(() =>
      this.#deps.evidence.inspectProcessLaunch(ctx),
    );
    if (!processLaunchResult.ok) {
      return fail(
        processLaunchResult.refusal,
        safeFieldName(processLaunchResult.field) ?? 'evidence',
        'shape',
      );
    }
    const processLaunchSnapshot = safeObjectSnapshot(processLaunchResult.value);
    if (processLaunchSnapshot === undefined || !validProcessLaunch(processLaunchSnapshot)) {
      return fail('validation_error', 'evidence', 'shape');
    }
    const processLaunch = processLaunchSnapshot;

    if (moduleGraph.enginePackage !== 'gnosis') {
      return fail('licence_boundary_violation', 'launch.engine', 'moduleGraph', 'gnosis');
    }
    if (moduleGraph.linkedImport !== false) {
      return fail('licence_boundary_violation', 'launch.linkedImport', 'moduleGraph', 'gnosis');
    }
    if (moduleGraph.importedModuleIds.length > 0) {
      return fail(
        'licence_boundary_violation',
        'launch.importedModuleIds',
        'moduleGraph',
        'gnosis',
      );
    }
    if (processLaunch.engine !== 'gnosis') {
      return fail(
        'licence_boundary_violation',
        'launch.engine',
        'processInspection',
        'gnosis',
      );
    }
    if (processLaunch.linkedImport !== false) {
      return fail(
        'licence_boundary_violation',
        'launch.linkedImport',
        'processInspection',
        'gnosis',
      );
    }
    if (processLaunch.importedModuleIds.length > 0) {
      return fail(
        'licence_boundary_violation',
        'launch.importedModuleIds',
        'processInspection',
        'gnosis',
      );
    }
    if (processLaunch.separateProcess !== true) {
      return fail(
        'licence_boundary_violation',
        'launch.separateProcess',
        'processInspection',
        'gnosis',
      );
    }
    if (processLaunch.unmodified !== true) {
      return fail(
        'licence_boundary_violation',
        'launch.unmodified',
        'processInspection',
        'gnosis',
      );
    }
    if (processLaunch.wireContractOnly !== true) {
      return fail(
        'licence_boundary_violation',
        'launch.wireContractOnly',
        'processInspection',
        'gnosis',
      );
    }
    if (
      moduleGraph.graphDigest !== profile.gnosisProcess.moduleGraphDigest ||
      processLaunch.launchDigest !== profile.gnosisProcess.processLaunchDigest
    ) {
      return fail('licence_boundary_violation', 'launch', 'launch', 'gnosis');
    }
    const audit: ProcessSeamAudit = {
      engine: 'gnosis',
      seam: 'separate_unmodified_process',
      linkedImport: false,
      wireContractOnly: true,
      moduleGraphDigest: moduleGraph.graphDigest,
      processLaunchDigest: processLaunch.launchDigest,
    };
    return ok(audit);
  }
}
