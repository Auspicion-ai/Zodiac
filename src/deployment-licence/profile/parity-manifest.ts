import type {
  OperationContext,
  Outcome,
  P1Feature,
  ParityManifestEntry,
  SafeLogicalId,
} from '../interface.ts';
import { isPlainObject } from '../../shared/validation.ts';
import { isSafeLogicalId, ok, refuse } from '../errors/refusal-mapping.ts';

const P1_FEATURES: readonly P1Feature[] = [
  'backup',
  'remote_search',
  'cross_wiki_interlinking',
  'publication',
  'discovery',
];

function isP1Feature(value: unknown): value is P1Feature {
  return typeof value === 'string' && (P1_FEATURES as readonly string[]).includes(value);
}

export class ParityManifestEvaluator {
  static readonly REQUIRED_FEATURES: readonly P1Feature[] = P1_FEATURES;

  evaluate(
    _ctx: OperationContext,
    parity: readonly ParityManifestEntry[] | undefined,
    subject?: SafeLogicalId,
  ): Outcome<readonly ParityManifestEntry[]> {
    const base = subject !== undefined ? { subject } : {};
    if (!Array.isArray(parity)) {
      return refuse<readonly ParityManifestEntry[]>('validation_error', {
        field: 'parity',
        ...base,
      });
    }
    const seen = new Set<P1Feature>();
    const entries: ParityManifestEntry[] = [];
    for (let i = 0; i < parity.length; i += 1) {
      const entry = parity[i] as unknown;
      if (!isPlainObject(entry)) {
        return refuse<readonly ParityManifestEntry[]>('validation_error', {
          field: `parity[${i}]`,
          ...base,
        });
      }
      const raw = entry as Record<string, unknown>;
      const allowedKeys = ['feature', 'managed', 'selfInstantiated'];
      const extra = Object.keys(raw).find((key) => !allowedKeys.includes(key));
      if (extra !== undefined) {
        return refuse<readonly ParityManifestEntry[]>('validation_error', {
          field: /^[A-Za-z_][A-Za-z0-9_]*$/.test(extra)
            ? `parity[${i}].${extra}`
            : `parity[${i}]`,
          ...base,
        });
      }
      const rawFeature = raw.feature;
      const featureSubject: string | undefined =
        typeof rawFeature === 'string' && isSafeLogicalId(rawFeature, 64)
          ? rawFeature
          : undefined;
      if (!isP1Feature(rawFeature)) {
        return refuse<readonly ParityManifestEntry[]>('validation_error', {
          field: `parity[${i}].feature`,
          ...(featureSubject !== undefined ? { subject: featureSubject } : {}),
        });
      }
      if (seen.has(rawFeature)) {
        return refuse<readonly ParityManifestEntry[]>('validation_error', {
          field: `parity[${i}]`,
          subject: rawFeature,
        });
      }
      seen.add(rawFeature);
      if (raw.managed !== 'available') {
        return refuse<readonly ParityManifestEntry[]>('validation_error', {
          field: `parity[${i}].managed`,
          subject: rawFeature,
        });
      }
      if (raw.selfInstantiated !== 'available') {
        return refuse<readonly ParityManifestEntry[]>('validation_error', {
          field: `parity[${i}].selfInstantiated`,
          subject: rawFeature,
        });
      }
      entries.push({
        feature: rawFeature,
        managed: 'available',
        selfInstantiated: 'available',
      });
    }
    const missing = P1_FEATURES.find((feature) => !seen.has(feature));
    if (missing !== undefined) {
      return refuse<readonly ParityManifestEntry[]>('validation_error', {
        field: 'parity',
        subject: missing,
      });
    }
    const byFeature = new Map(entries.map((entry) => [entry.feature, entry]));
    return ok(
      P1_FEATURES.map((feature) => byFeature.get(feature) as ParityManifestEntry),
    );
  }
}

export { P1_FEATURES };
