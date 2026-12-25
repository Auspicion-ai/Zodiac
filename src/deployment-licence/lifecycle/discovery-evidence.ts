import type {
  AuditDiscoveryEvidenceInput,
  DiscoveryEvidenceVerdict,
  Outcome,
} from '../interface.ts';
import {
  isSafeField,
  isSafeLogicalId,
  isSafeLogicalRef,
  ok,
  refuse,
  safeObjectSnapshot,
} from '../errors/refusal-mapping.ts';
import { isValidatedDeploymentProfile } from '../profile/deployment-profile.ts';
import {
  emitRefusalLog,
  validateOperationContext,
  type LogSink,
} from '../logging/redaction.ts';

export class DiscoveryEvidenceAuditor {
  readonly #logSink: LogSink | undefined;

  constructor(logSink?: LogSink) {
    this.#logSink = logSink;
  }

  async audit(input: AuditDiscoveryEvidenceInput): Promise<Outcome<DiscoveryEvidenceVerdict>> {
    const rawInput: unknown = input;
    const inputRecord = safeObjectSnapshot(rawInput);
    const rawCtx = inputRecord?.ctx;
    const ctxResult = validateOperationContext(rawCtx, { requireInternal: false });
    const fail = (
      field: string,
      stage:
        | 'shape'
        | 'advertisement'
        | 'withdrawal'
        | 'flagConsultation'
        | 'localOptOut',
      subject?: string,
    ): Outcome<DiscoveryEvidenceVerdict> => {
      const safeField = isSafeField(field) ? field : 'evidence';
      const safeSubj = subject !== undefined && isSafeLogicalId(subject, 64) ? subject : undefined;
      emitRefusalLog(this.#logSink, rawCtx, {
        event: 'discovery_evidence_rejected',
        operation: 'auditDiscoveryEvidence',
        refusal: 'validation_error',
        field: safeField,
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
        detail: { stage },
      });
      return refuse<DiscoveryEvidenceVerdict>('validation_error', {
        field: safeField,
        ...(safeSubj !== undefined ? { subject: safeSubj } : {}),
      });
    };

    if (!ctxResult.ok) return fail(ctxResult.field, 'shape');
    if (!inputRecord) return fail('ctx', 'shape');
    const allowedKeys = ['ctx', 'profile', 'evidence'];
    const extraInputKey = Object.keys(inputRecord).find((key) => !allowedKeys.includes(key));
    if (extraInputKey !== undefined) {
      return fail(isSafeField(extraInputKey) ? extraInputKey : 'ctx', 'shape');
    }
    for (const key of allowedKeys) {
      if (!Object.hasOwn(inputRecord, key)) return fail(key, 'shape');
    }
    if (!isValidatedDeploymentProfile(inputRecord.profile)) {
      return fail('profile', 'shape');
    }
    const evidenceRaw = inputRecord.evidence;
    const evidence = safeObjectSnapshot(evidenceRaw);
    if (evidence === undefined) return fail('evidence', 'shape');
    const evidenceKeys = [
      'wikiId',
      'publicationState',
      'advertised',
      'publicationFlagConsulted',
      'localOptOut',
      'withdrawn',
      'evidenceRef',
    ];
    const extraEvidenceKey = Object.keys(evidence).find((key) => !evidenceKeys.includes(key));
    if (extraEvidenceKey !== undefined) {
      return fail(
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(extraEvidenceKey)
          ? `evidence.${extraEvidenceKey}`
          : 'evidence',
        'shape',
      );
    }
    for (const key of evidenceKeys) {
      if (!Object.hasOwn(evidence, key)) return fail(`evidence.${key}`, 'shape');
    }
    if (!isSafeLogicalId(evidence.wikiId, 64)) {
      return fail('evidence.wikiId', 'shape');
    }
    const wikiId = evidence.wikiId;
    if (!isSafeLogicalRef(evidence.evidenceRef)) {
      return fail('evidence.evidenceRef', 'shape', wikiId);
    }
    if (
      evidence.publicationState !== 'published' &&
      evidence.publicationState !== 'private' &&
      evidence.publicationState !== 'deleted'
    ) {
      return fail('evidence.publicationState', 'shape', wikiId);
    }
    const flagKeys = [
      'advertised',
      'publicationFlagConsulted',
      'localOptOut',
      'withdrawn',
    ] as const;
    for (const key of flagKeys) {
      if (typeof evidence[key] !== 'boolean') {
        return fail(`evidence.${key}`, 'shape', wikiId);
      }
    }
    const advertised = evidence.advertised as boolean;
    const publicationFlagConsulted = evidence.publicationFlagConsulted as boolean;
    const localOptOut = evidence.localOptOut as boolean;
    const withdrawn = evidence.withdrawn as boolean;
    const publicationState = evidence.publicationState;

    if (
      (publicationState === 'private' || publicationState === 'deleted') &&
      advertised
    ) {
      return fail('evidence.advertised', 'advertisement', wikiId);
    }
    if (publicationState === 'deleted' && !withdrawn) {
      return fail('evidence.withdrawn', 'withdrawal', wikiId);
    }
    if (advertised && !publicationFlagConsulted) {
      return fail('evidence.publicationFlagConsulted', 'flagConsultation', wikiId);
    }
    if (advertised && localOptOut) {
      return fail('evidence.localOptOut', 'localOptOut', wikiId);
    }
    return ok({
      wikiId,
      gating: 'publication_flag',
      advertised,
      withdrawalRecorded: withdrawn,
    });
  }
}
