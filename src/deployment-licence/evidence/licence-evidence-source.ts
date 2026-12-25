import type {
  DependencyManifestRecord,
  LicenceEvidenceSource,
  ModuleGraphInspection,
  NoticeSourceOfferEvidence,
  OperationContext,
  Outcome,
  ProcessLaunchInspection,
  SafeLogicalId,
} from '../interface.ts';
import { isOutcome, ok, refuse } from '../errors/refusal-mapping.ts';
import { withTimeout } from '../bounds/limits.ts';
import { deepFreeze } from '../bounds/freeze.ts';
import {
  enumerateDependencyManifestsFromFilesystem,
  inspectModuleGraphFromFilesystem,
  inspectProcessLaunchFromFilesystem,
  resolveFilesystemProcessEvidenceOptions,
  verifyNoticeAndSourceOfferFromFilesystem,
  type FilesystemProcessEvidenceSourceOptions,
} from './filesystem-evidence-io.ts';

export type EvidenceSourceKind = 'reference_test' | 'filesystem_process';

export interface EvidenceSourceMetadata {
  readonly evidenceKind?: EvidenceSourceKind;
  isFaultActive?(faultPoint: string): boolean;
}

export interface LicenceEvidenceEnumerators extends EvidenceSourceMetadata {
  enumerateDependencyManifests(
    ctx: OperationContext,
  ): Promise<Outcome<readonly DependencyManifestRecord[]>>;
  inspectModuleGraph(ctx: OperationContext): Promise<Outcome<ModuleGraphInspection>>;
  inspectProcessLaunch(ctx: OperationContext): Promise<Outcome<ProcessLaunchInspection>>;
  verifyNoticeAndSourceOffer(
    ctx: OperationContext,
    input: { readonly noticeRef?: string; readonly sourceOfferRef?: string },
  ): Promise<Outcome<NoticeSourceOfferEvidence>>;
}

async function safeEnumeratorCall<T>(
  call: () => Promise<Outcome<T>>,
): Promise<Outcome<T>> {
  try {
    const result = await call();
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      return refuse<T>('internal_error', { field: 'evidence' });
    }
    return result;
  } catch {
    return refuse<T>('internal_error', { field: 'evidence' });
  }
}

export async function runEvidenceCall<T>(
  call: () => Promise<Outcome<T>>,
  timeoutMs: number,
): Promise<Outcome<T>> {
  const failClosed = (): Outcome<T> => refuse<T>('internal_error', { field: 'evidence' });
  if (timeoutMs <= 0) return failClosed();
  try {
    const result = await withTimeout(
      Promise.resolve().then(call),
      timeoutMs,
      failClosed,
    );
    if (!isOutcome(result)) {
      return failClosed();
    }
    return result as Outcome<T>;
  } catch {
    return failClosed();
  }
}

/**
 * Composition-root seam over injected enumerators. Enumerators are wired by
 * build/operator tooling (or deterministic fixtures in tests) and are never
 * populated from operation input. Reference/test adapters are marked so the
 * production composition guard can refuse them.
 */
export class InjectedLicenceEvidenceSource implements LicenceEvidenceSource, EvidenceSourceMetadata {
  readonly evidenceKind: EvidenceSourceKind;
  readonly #enumerators: LicenceEvidenceEnumerators;

  constructor(
    enumerators: LicenceEvidenceEnumerators,
    evidenceKind: EvidenceSourceKind = enumerators.evidenceKind ?? 'reference_test',
  ) {
    this.#enumerators = enumerators;
    this.evidenceKind = evidenceKind;
  }

  isFaultActive(faultPoint: string): boolean {
    if (typeof this.#enumerators.isFaultActive === 'function') {
      try {
        return this.#enumerators.isFaultActive(faultPoint) === true;
      } catch {
        return true;
      }
    }
    return false;
  }

  enumerateDependencyManifests(
    ctx: OperationContext,
  ): Promise<Outcome<readonly DependencyManifestRecord[]>> {
    return safeEnumeratorCall(() => this.#enumerators.enumerateDependencyManifests(ctx));
  }

  inspectModuleGraph(ctx: OperationContext): Promise<Outcome<ModuleGraphInspection>> {
    return safeEnumeratorCall(() => this.#enumerators.inspectModuleGraph(ctx));
  }

  inspectProcessLaunch(ctx: OperationContext): Promise<Outcome<ProcessLaunchInspection>> {
    return safeEnumeratorCall(() => this.#enumerators.inspectProcessLaunch(ctx));
  }

  verifyNoticeAndSourceOffer(
    ctx: OperationContext,
    input: { readonly noticeRef?: string; readonly sourceOfferRef?: string },
  ): Promise<Outcome<NoticeSourceOfferEvidence>> {
    return safeEnumeratorCall(() => this.#enumerators.verifyNoticeAndSourceOffer(ctx, input));
  }
}

export interface FixtureEvidenceConfig {
  readonly manifests?: readonly unknown[];
  readonly manifestsOutcome?: Outcome<readonly DependencyManifestRecord[]>;
  readonly moduleGraph?: Readonly<Record<string, unknown>>;
  readonly moduleGraphOutcome?: Outcome<ModuleGraphInspection>;
  readonly processLaunch?: Readonly<Record<string, unknown>>;
  readonly processLaunchOutcome?: Outcome<ProcessLaunchInspection>;
  readonly notice?: Readonly<Record<string, unknown>>;
  readonly noticeOutcome?: Outcome<NoticeSourceOfferEvidence>;
  readonly faults?: readonly string[];
}

export const DEFAULT_FIXTURE_MANIFESTS: readonly DependencyManifestRecord[] = deepFreeze([
  {
    dependencyId: 'alpha' as SafeLogicalId,
    version: '1.0.0',
    licenceId: 'Apache-2.0',
    licenceClass: 'open',
    manifestId: 'manifest-a' as SafeLogicalId,
  },
  {
    dependencyId: 'beta' as SafeLogicalId,
    version: '2.3.0',
    licenceId: 'MIT',
    licenceClass: 'open',
    manifestId: 'manifest-b' as SafeLogicalId,
  },
]);

export const DEFAULT_OPEN_MODULE_GRAPH: ModuleGraphInspection = deepFreeze({
  __brand: 'ModuleGraphInspection',
  enginePackage: 'gnosis',
  linkedImport: false,
  importedModuleIds: [],
  inspectedModuleCount: 2,
  graphDigest: 'g-open-01',
});

export const DEFAULT_OPEN_PROCESS_LAUNCH: ProcessLaunchInspection = deepFreeze({
  __brand: 'ProcessLaunchInspection',
  engine: 'gnosis',
  separateProcess: true,
  unmodified: true,
  linkedImport: false,
  importedModuleIds: [],
  wireContractOnly: true,
  launchDigest: 'p-open-01',
});

/**
 * Deterministic in-memory evidence source for unit tests. It is deliberately
 * marked `reference_test` so production composition can refuse it.
 */
export class FixtureLicenceEvidenceSource implements LicenceEvidenceSource, EvidenceSourceMetadata {
  readonly evidenceKind = 'reference_test' as const;
  readonly calls = {
    enumerateDependencyManifests: 0,
    inspectModuleGraph: 0,
    inspectProcessLaunch: 0,
    verifyNoticeAndSourceOffer: 0,
  };
  readonly #config: FixtureEvidenceConfig;
  readonly #faults: ReadonlySet<string>;

  constructor(config: FixtureEvidenceConfig = {}) {
    this.#config = config;
    this.#faults = new Set(config.faults ?? []);
  }

  isFaultActive(faultPoint: string): boolean {
    return this.#faults.has(faultPoint);
  }

  async enumerateDependencyManifests(
    _ctx: OperationContext,
  ): Promise<Outcome<readonly DependencyManifestRecord[]>> {
    this.calls.enumerateDependencyManifests += 1;
    if (this.#config.manifestsOutcome !== undefined) return this.#config.manifestsOutcome;
    if (this.#config.manifests !== undefined) {
      return ok([...(this.#config.manifests as unknown as readonly DependencyManifestRecord[])]);
    }
    return ok([...DEFAULT_FIXTURE_MANIFESTS]);
  }

  async inspectModuleGraph(_ctx: OperationContext): Promise<Outcome<ModuleGraphInspection>> {
    this.calls.inspectModuleGraph += 1;
    if (this.#config.moduleGraphOutcome !== undefined) return this.#config.moduleGraphOutcome;
    const value = {
      ...DEFAULT_OPEN_MODULE_GRAPH,
      ...(this.#config.moduleGraph ?? {}),
    } as unknown as ModuleGraphInspection;
    return ok(value);
  }

  async inspectProcessLaunch(_ctx: OperationContext): Promise<Outcome<ProcessLaunchInspection>> {
    this.calls.inspectProcessLaunch += 1;
    if (this.#config.processLaunchOutcome !== undefined) return this.#config.processLaunchOutcome;
    const value = {
      ...DEFAULT_OPEN_PROCESS_LAUNCH,
      ...(this.#config.processLaunch ?? {}),
    } as unknown as ProcessLaunchInspection;
    return ok(value);
  }

  async verifyNoticeAndSourceOffer(
    _ctx: OperationContext,
    input: { readonly noticeRef?: string; readonly sourceOfferRef?: string },
  ): Promise<Outcome<NoticeSourceOfferEvidence>> {
    this.calls.verifyNoticeAndSourceOffer += 1;
    if (this.#config.noticeOutcome !== undefined) return this.#config.noticeOutcome;
    const base: Record<string, unknown> = {
      __brand: 'NoticeSourceOfferEvidence',
      licence: 'AGPL-3.0-only',
      noticePresent: true,
      noticeEvidenceDigest: 'notice-open-01',
      sourceOfferPresent: true,
      ...(input.sourceOfferRef !== undefined ? { sourceOfferRef: input.sourceOfferRef } : {}),
      sourceOfferEvidenceDigest: 'offer-open-01',
      evidenceDigest: 'n-open-01',
    };
    if (this.#config.notice !== undefined) {
      for (const [key, value] of Object.entries(this.#config.notice)) {
        if (value === undefined) {
          delete base[key];
        } else {
          base[key] = value;
        }
      }
    }
    return ok(base as unknown as NoticeSourceOfferEvidence);
  }
}

export function createFixtureEvidenceSource(
  config: FixtureEvidenceConfig = {},
): FixtureLicenceEvidenceSource {
  return new FixtureLicenceEvidenceSource(config);
}

// Only adapters sealed by this module's internal registration are accepted in
// production composition. Caller-declared metadata such as `evidenceKind` is
// never trusted; fixture, injected, proxied, cloned and subclassed sources fail
// closed.
const sealedProductionAdapters = new WeakSet<object>();

function sealProductionAdapter(instance: object): void {
  sealedProductionAdapters.add(instance);
}

function safeProductionCall<T>(call: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  return Promise.resolve()
    .then(call)
    .then((result) => (isOutcome(result) ? (result as Outcome<T>) : refuse<T>('internal_error', { field: 'evidence' })))
    .catch(() => refuse<T>('internal_error', { field: 'evidence' }));
}

/**
 * Sealed production evidence adapter. It independently reads real dependency
 * manifests/lockfiles/installed metadata, source imports, `/proc` process
 * launch facts and LICENSE/NOTICE/source-offer files under configured roots.
 * Operation input never supplies census or launch claims.
 */
export class FilesystemProcessLicenceEvidenceSource
  implements LicenceEvidenceSource, EvidenceSourceMetadata
{
  readonly evidenceKind = 'filesystem_process' as const;
  readonly #options: ReturnType<typeof resolveFilesystemProcessEvidenceOptions>;

  constructor(options: FilesystemProcessEvidenceSourceOptions = {}) {
    const resolved = resolveFilesystemProcessEvidenceOptions(options);
    this.#options = resolved;
    if (new.target === FilesystemProcessLicenceEvidenceSource) {
      sealProductionAdapter(this);
      Object.freeze(this);
    }
  }

  isFaultActive(_faultPoint: string): boolean {
    return false;
  }

  enumerateDependencyManifests(
    _ctx: OperationContext,
  ): Promise<Outcome<readonly DependencyManifestRecord[]>> {
    return safeProductionCall(() =>
      enumerateDependencyManifestsFromFilesystem(this.#options),
    );
  }

  inspectModuleGraph(ctx: OperationContext): Promise<Outcome<ModuleGraphInspection>> {
    void ctx;
    return safeProductionCall(() => inspectModuleGraphFromFilesystem(this.#options));
  }

  inspectProcessLaunch(ctx: OperationContext): Promise<Outcome<ProcessLaunchInspection>> {
    void ctx;
    return safeProductionCall(() => inspectProcessLaunchFromFilesystem(this.#options));
  }

  verifyNoticeAndSourceOffer(
    ctx: OperationContext,
    input: { readonly noticeRef?: string; readonly sourceOfferRef?: string },
  ): Promise<Outcome<NoticeSourceOfferEvidence>> {
    void ctx;
    return safeProductionCall(() =>
      verifyNoticeAndSourceOfferFromFilesystem(this.#options, input),
    );
  }
}

Object.freeze(FilesystemProcessLicenceEvidenceSource.prototype);

export function createFilesystemProcessLicenceEvidenceSource(
  options: FilesystemProcessEvidenceSourceOptions = {},
): FilesystemProcessLicenceEvidenceSource {
  return new FilesystemProcessLicenceEvidenceSource(options);
}

export type { FilesystemProcessEvidenceSourceOptions };

/**
 * Production composition guard: reference/test evidence adapters, caller
 * labelled adapters and forged objects must not be wired into a production
 * surface. Only instances sealed by the production adapter class above are
 * accepted.
 */
export function assertProductionEvidenceSource(source: LicenceEvidenceSource): Outcome<void> {
  if (
    source !== null &&
    (typeof source === 'object' || typeof source === 'function') &&
    sealedProductionAdapters.has(source)
  ) {
    return ok(undefined);
  }
  return refuse<void>('internal_error', { field: 'evidence' });
}
