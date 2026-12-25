import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  FixtureLicenceEvidenceSource,
  FilesystemProcessLicenceEvidenceSource,
  InjectedLicenceEvidenceSource,
  assertProductionEvidenceSource,
  createFilesystemProcessLicenceEvidenceSource,
  createProductionDeploymentLicenceSurface,
  isSafeLogicalId,
  isSafeLogicalRef,
  type FilesystemProcessEvidenceSourceOptions,
  type ProcessLaunchInspection,
} from '../../src/deployment-licence/index.ts';
import {
  assertNoLeak,
  assertRefusal,
  makeCtx,
  profileInput,
} from './helpers.ts';

const AGPL_LICENSE = readFileSync(
  new URL('../../LICENSE', import.meta.url),
  'utf8',
);
const DEFAULT_ENGINE_EXE = '/opt/gnosis/bin/gnosis';
const DEFAULT_SERVICE_EXE = '/usr/bin/node';

function makeTempDir(t: test.TestContext, prefix = 'dep-evidence-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function writeFile(filePath: string, content: string | Buffer): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
}

interface ManifestFixtureOptions {
  readonly declared?: Record<string, string>;
  readonly lockPackages?: Record<string, unknown>;
  readonly lockFile?: unknown;
  readonly installed?: Record<string, { readonly version: string; readonly license?: string }>;
  readonly skipInstalled?: boolean;
}

function createManifestRoot(
  t: test.TestContext,
  options: ManifestFixtureOptions = {},
): string {
  const root = makeTempDir(t, 'dep-evidence-manifest-');
  const declared = options.declared ?? { alpha: '1.0.0' };
  const lockPackages = options.lockPackages ?? {
    'node_modules/alpha': { version: '1.0.0', license: 'MIT' },
  };
  const installed = options.installed ?? {
    alpha: { version: '1.0.0', license: 'MIT' },
  };
  writeJson(path.join(root, 'package.json'), {
    name: 'fixture-root',
    version: '0.1.0',
    license: 'AGPL-3.0-only',
    dependencies: declared,
  });
  writeJson(
    path.join(root, 'package-lock.json'),
    options.lockFile ?? {
      name: 'fixture-root',
      version: '0.1.0',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'fixture-root', version: '0.1.0', license: 'AGPL-3.0-only' },
        ...lockPackages,
      },
    },
  );
  mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  if (options.skipInstalled !== true) {
    for (const [name, metadata] of Object.entries(installed)) {
      const packageDir = path.join(root, 'node_modules', ...name.split('/'));
      mkdirSync(packageDir, { recursive: true });
      writeJson(path.join(packageDir, 'package.json'), {
        name,
        version: metadata.version,
        ...(metadata.license !== undefined ? { license: metadata.license } : {}),
      });
    }
  }
  return root;
}

interface ProcFixtureOptions {
  readonly servicePid?: string;
  readonly enginePid?: string;
  readonly serviceCmdline?: readonly string[];
  readonly engineCmdline?: readonly string[];
  readonly serviceExe?: string;
  readonly engineExe?: string;
  readonly serviceMaps?: string;
  readonly engineMaps?: string;
  readonly serviceFds?: readonly string[];
  readonly engineFds?: readonly string[];
  readonly serviceEnv?: Readonly<Record<string, string>>;
  readonly engineEnv?: Readonly<Record<string, string>>;
  readonly includeService?: boolean;
  readonly includeEngine?: boolean;
  readonly extraProcesses?: readonly {
    readonly pid: string;
    readonly cmdline: readonly string[];
    readonly exe: string;
    readonly maps?: string;
    readonly fds?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  }[];
}

function envBuffer(env: Readonly<Record<string, string>> | undefined): Buffer {
  if (env === undefined) return Buffer.from('', 'utf8');
  const entries = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  return entries.length === 0 ? Buffer.from('', 'utf8') : Buffer.from(`${entries.join('\0')}\0`, 'utf8');
}

function createProcRoot(t: test.TestContext, options: ProcFixtureOptions = {}): string {
  const procRoot = makeTempDir(t, 'dep-evidence-proc-');
  const servicePid = options.servicePid ?? '100';
  const enginePid = options.enginePid ?? '200';
  const addProcess = (
    pid: string,
    cmdline: readonly string[],
    exeTarget: string,
    maps: string,
    fds: readonly string[],
    env: Readonly<Record<string, string>> | undefined,
  ): void => {
    const pidDir = path.join(procRoot, pid);
    mkdirSync(path.join(pidDir, 'fd'), { recursive: true });
    writeFile(path.join(pidDir, 'cmdline'), `${cmdline.join('\0')}\0`);
    symlinkSync(exeTarget, path.join(pidDir, 'exe'));
    writeFile(path.join(pidDir, 'maps'), maps);
    writeFile(path.join(pidDir, 'environ'), envBuffer(env));
    for (let i = 0; i < fds.length; i += 1) {
      symlinkSync(fds[i]!, path.join(pidDir, 'fd', String(i + 3)));
    }
  };
  if (options.includeService !== false) {
    addProcess(
      servicePid,
      options.serviceCmdline ?? ['node', '/app/src/service-api/server.js'],
      options.serviceExe ?? DEFAULT_SERVICE_EXE,
      options.serviceMaps ?? '00400000-00401000 r-xp 00000000 00:00 0 /usr/lib/node\n',
      options.serviceFds ?? [],
      options.serviceEnv,
    );
  }
  if (options.includeEngine !== false) {
    addProcess(
      enginePid,
      options.engineCmdline ?? ['gnosis', '--serve'],
      options.engineExe ?? DEFAULT_ENGINE_EXE,
      options.engineMaps ?? '00400000-00401000 r-xp 00000000 00:00 0 /opt/gnosis/bin/gnosis\n',
      options.engineFds ?? [],
      options.engineEnv,
    );
  }
  for (const extra of options.extraProcesses ?? []) {
    addProcess(
      extra.pid,
      extra.cmdline,
      extra.exe,
      extra.maps ?? '',
      extra.fds ?? [],
      extra.env,
    );
  }
  return procRoot;
}

function processAdapter(
  procRoot: string,
  extra: Omit<
    FilesystemProcessEvidenceSourceOptions,
    'procRoot' | 'engineExecutablePath'
  > = {},
): FilesystemProcessLicenceEvidenceSource {
  return new FilesystemProcessLicenceEvidenceSource({
    procRoot,
    engineExecutablePath: DEFAULT_ENGINE_EXE,
    ...extra,
  });
}

function createNoticeRoot(t: test.TestContext): string {
  const root = makeTempDir(t, 'dep-evidence-notice-');
  writeFile(path.join(root, 'LICENSE'), AGPL_LICENSE);
  writeFile(
    path.join(root, 'NOTICE'),
    'Zodiac\nCopyright (C) 2026 Zodiac contributors\nLicensed under AGPL-3.0-only.\n',
  );
  writeFile(
    path.join(root, 'SOURCE_OFFER'),
    'Written source offer: corresponding source is available from the distribution point.\n',
  );
  return root;
}

function createCompleteRoot(t: test.TestContext): string {
  const root = createManifestRoot(t);
  writeFile(path.join(root, 'LICENSE'), AGPL_LICENSE);
  writeFile(
    path.join(root, 'NOTICE'),
    'Zodiac NOTICE\nCopyright (C) 2026 Zodiac contributors\nAGPL-3.0-only\n',
  );
  writeFile(
    path.join(root, 'SOURCE_OFFER'),
    'Corresponding source offer for Zodiac: source is available from the distribution point.\n',
  );
  writeFile(path.join(root, 'src', 'main.ts'), 'export const component = "deployment-licence";\n');
  const procRoot = createProcRoot(t);
  return root;
}

function createProductionSurface(root: string, procRoot: string) {
  const adapter = createFilesystemProcessLicenceEvidenceSource({
    rootDir: root,
    procRoot,
    engineExecutablePath: DEFAULT_ENGINE_EXE,
  });
  assert.equal(assertProductionEvidenceSource(adapter).ok, true);
  const surface = createProductionDeploymentLicenceSurface({
    identity: {} as never,
    keyCustody: {} as never,
    evidence: adapter,
    verifyPublicationDeletionGate: () => false,
    logSink: () => {},
  });
  assert.equal(surface.ok, true);
  return { adapter, surface: surface.ok ? surface.value : undefined };
}

test('production adapter is sealed and accepts real filesystem facts', async (t) => {
  const root = createManifestRoot(t, {
    declared: {
      alpha: '1.0.0',
      '@scope/pkg': '2.0.0',
      'missing-license': '3.0.0',
      proprietary: '4.0.0',
    },
    lockPackages: {
      'node_modules/alpha': { version: '1.0.0', license: 'MIT' },
      'node_modules/@scope/pkg': { version: '2.0.0', license: 'Apache-2.0' },
      'node_modules/missing-license': { version: '3.0.0' },
      'node_modules/proprietary': { version: '4.0.0', license: 'Proprietary-1.0' },
    },
    installed: {
      alpha: { version: '1.0.0', license: 'MIT' },
      '@scope/pkg': { version: '2.0.0', license: 'Apache-2.0' },
      'missing-license': { version: '3.0.0' },
      proprietary: { version: '4.0.0', license: 'Proprietary-1.0' },
    },
  });
  const adapter = new FilesystemProcessLicenceEvidenceSource({ rootDir: root });
  assert.equal(assertProductionEvidenceSource(adapter).ok, true);
  assert.equal(adapter.evidenceKind, 'filesystem_process');
  const first = await adapter.enumerateDependencyManifests(makeCtx('prod-deps'));
  const second = await adapter.enumerateDependencyManifests(makeCtx('prod-deps-2'));
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.deepEqual(first, second);
  if (!first.ok) return;
  assert.equal(first.value.length, 4);
  const byId = new Map<string, (typeof first.value)[number]>(
    first.value.map((record) => [String(record.dependencyId), record]),
  );
  const alpha = byId.get('alpha');
  assert.equal(alpha?.dependencyId, 'alpha');
  assert.equal(alpha?.version, '1.0.0');
  assert.equal(alpha?.licenceId, 'MIT');
  assert.equal(alpha?.licenceClass, 'open');
  assert.match(alpha?.manifestId ?? '', /^manifest-installed-[a-f0-9]{12}$/);
  assert.equal(byId.get('scope.pkg')?.licenceClass, 'open');
  assert.equal(byId.get('scope.pkg')?.licenceId, 'Apache-2.0');
  assert.equal(byId.get('missing-license')?.licenceClass, 'non_open');
  assert.equal(byId.get('missing-license')?.licenceId, 'NOASSERTION');
  assert.equal(byId.get('proprietary')?.licenceClass, 'non_open');
  assert.equal(isSafeLogicalId(byId.get('missing-license')?.dependencyId), true);
  for (const record of first.value) {
    assert.equal(isSafeLogicalId(record.manifestId), true);
  }
  assertNoLeak(first, [root]);
});

test('dangling SPDX operators fail closed as non_open', async (t) => {
  for (const expression of ['MIT OR', 'MIT AND', 'OR MIT', 'MIT Apache-2.0']) {
    const root = createManifestRoot(t, {
      declared: { alpha: '1.0.0' },
      lockPackages: { 'node_modules/alpha': { version: '1.0.0', license: expression } },
      installed: { alpha: { version: '1.0.0', license: expression } },
    });
    const result = await new FilesystemProcessLicenceEvidenceSource({
      rootDir: root,
    }).enumerateDependencyManifests(makeCtx('spdx-dangling'));
    assert.equal(result.ok, true);
    if (!result.ok) continue;
    assert.equal(result.value.length, 1);
    assert.equal(result.value[0]?.licenceClass, 'non_open', expression);
  }
});

test('missing, malformed, hostile and oversize manifest inputs fail closed without path leaks', async (t) => {
  const missingLock = makeTempDir(t);
  writeJson(path.join(missingLock, 'package.json'), { name: 'x', version: '1.0.0' });
  mkdirSync(path.join(missingLock, 'node_modules'));
  const missingLockResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: missingLock,
  }).enumerateDependencyManifests(makeCtx('missing-lock'));
  assertRefusal(missingLockResult, { refusal: 'internal_error', field: 'evidence' });
  assertNoLeak(missingLockResult, [missingLock]);

  const missingModules = createManifestRoot(t);
  rmSync(path.join(missingModules, 'node_modules'), { recursive: true, force: true });
  const missingModulesResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: missingModules,
  }).enumerateDependencyManifests(makeCtx('missing-modules'));
  assertRefusal(missingModulesResult, { refusal: 'internal_error', field: 'evidence' });

  const malformed = createManifestRoot(t);
  writeFile(path.join(malformed, 'package-lock.json'), '{not-json');
  const malformedResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: malformed,
  }).enumerateDependencyManifests(makeCtx('malformed'));
  assertRefusal(malformedResult, { refusal: 'internal_error', field: 'evidence' });

  const omittedDeclaration = createManifestRoot(t, {
    declared: { alpha: '1.0.0', hidden: '9.9.9' },
  });
  const omittedResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: omittedDeclaration,
  }).enumerateDependencyManifests(makeCtx('omitted'));
  assertRefusal(omittedResult, { refusal: 'internal_error', field: 'evidence' });

  const outside = makeTempDir(t, 'dep-evidence-outside-');
  writeJson(path.join(outside, 'package-lock.json'), { packages: {} });
  const symlinked = createManifestRoot(t);
  rmSync(path.join(symlinked, 'package-lock.json'));
  symlinkSync(path.join(outside, 'package-lock.json'), path.join(symlinked, 'package-lock.json'));
  const symlinkResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: symlinked,
  }).enumerateDependencyManifests(makeCtx('symlink'));
  assertRefusal(symlinkResult, { refusal: 'internal_error', field: 'evidence' });
  assertNoLeak(symlinkResult, [symlinked, outside]);

  const oversized = createManifestRoot(t);
  const oversizedResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: oversized,
    maxFileBytes: 64,
  }).enumerateDependencyManifests(makeCtx('oversize'));
  assertRefusal(oversizedResult, { refusal: 'payload_too_large', field: 'evidence' });
});

test('module graph inspection scans actual source imports without raw paths', async (t) => {
  const cleanRoot = makeTempDir(t, 'dep-evidence-graph-');
  writeFile(
    path.join(cleanRoot, 'src', 'a.ts'),
    [
      'import { local } from "./local.ts";',
      'import type { Diagnosis } from "@types/diagnosis";',
      'const x = require("./local-two.js");',
      'const text = "require(\'gnosis\')";',
      'const template = `import x from "@gnosis/engine"`;',
      'const interpolated = `hello ${text} require(\'gnosis\')`;',
      'const regex = /import x from "gnosis"/;',
      'export const value = local(x);',
      '',
    ].join('\n'),
  );
  const cleanAdapter = new FilesystemProcessLicenceEvidenceSource({ rootDir: cleanRoot });
  const cleanFirst = await cleanAdapter.inspectModuleGraph(makeCtx('graph-clean'));
  const cleanSecond = await cleanAdapter.inspectModuleGraph(makeCtx('graph-clean-2'));
  assert.equal(cleanFirst.ok, true);
  assert.deepEqual(cleanFirst, cleanSecond);
  if (!cleanFirst.ok) return;
  assert.equal(cleanFirst.value.__brand, 'ModuleGraphInspection');
  assert.equal(cleanFirst.value.enginePackage, 'gnosis');
  assert.equal(cleanFirst.value.linkedImport, false);
  assert.deepEqual(cleanFirst.value.importedModuleIds, []);
  assert.equal(cleanFirst.value.inspectedModuleCount, 1);
  assert.match(cleanFirst.value.graphDigest, /^[0-9a-f]{64}$/);

  writeFile(
    path.join(cleanRoot, 'src', 'b.ts'),
    [
      'import { engine } from "gnosis-core";',
      'export async function load() {',
      '  const a = await import("@gnosis/engine");',
      '  const b = require("gnosis");',
      '  const c = require("../vendor/gnosis/index.js");',
      '  return [engine, a, b, c];',
      '}',
      'function noop() {} import { inlineAfterBlock } from "gnosis";',
      '',
    ].join('\n'),
  );
  const linked = await cleanAdapter.inspectModuleGraph(makeCtx('graph-linked'));
  assert.equal(linked.ok, true);
  if (!linked.ok) return;
  assert.equal(linked.value.linkedImport, true);
  assert.equal(linked.value.inspectedModuleCount, 2);
  const moduleIds = linked.value.importedModuleIds.map((id) => String(id));
  assert.ok(moduleIds.includes('gnosis'));
  assert.ok(moduleIds.includes('gnosis.engine'));
  assert.ok(moduleIds.includes('gnosis-core'));
  assert.ok(moduleIds.some((id) => id.startsWith('gnosis-linked-')));
  for (const id of linked.value.importedModuleIds) {
    assert.equal(isSafeLogicalId(id), true, `unsafe module id ${id}`);
    assert.equal(id.includes('/'), false);
  }
  assertNoLeak(linked, [cleanRoot, 'vendor/gnosis']);
  assert.notEqual(linked.value.graphDigest, cleanFirst.value.graphDigest);
  assert.match(linked.value.graphDigest, /^[0-9a-f]{64}$/);

  const missingRoot = makeTempDir(t, 'dep-evidence-graph-missing-');
  const missing = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: missingRoot,
  }).inspectModuleGraph(makeCtx('graph-missing'));
  assertRefusal(missing, { refusal: 'internal_error', field: 'evidence' });
  assertNoLeak(missing, [missingRoot]);

  const oversizedRoot = makeTempDir(t, 'dep-evidence-graph-big-');
  writeFile(path.join(oversizedRoot, 'src', 'big.ts'), `export const x = "${'a'.repeat(500)}";\n`);
  const oversized = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: oversizedRoot,
    maxFileBytes: 64,
  }).inspectModuleGraph(makeCtx('graph-big'));
  assertRefusal(oversized, { refusal: 'payload_too_large', field: 'evidence' });
});

test('process launch inspection requires configured engine identity, rejects decoys and ambiguity', async (t) => {
  const procRoot = createProcRoot(t, {
    extraProcesses: [
      {
        pid: '300',
        cmdline: ['gnosis', '--serve'],
        exe: DEFAULT_SERVICE_EXE,
        maps: '00400000-00401000 r-xp 00000000 00:00 0 /usr/lib/node\n',
      },
    ],
  });
  const first = await processAdapter(procRoot).inspectProcessLaunch(makeCtx('proc-1'));
  const second = await processAdapter(procRoot).inspectProcessLaunch(makeCtx('proc-2'));
  assert.equal(first.ok, true);
  assert.deepEqual(first, second);
  if (!first.ok) return;
  const inspection: ProcessLaunchInspection = first.value;
  assert.equal(inspection.__brand, 'ProcessLaunchInspection');
  assert.equal(inspection.engine, 'gnosis');
  assert.equal(inspection.separateProcess, true);
  assert.equal(inspection.unmodified, true);
  assert.equal(inspection.wireContractOnly, true);
  assert.equal(inspection.linkedImport, false);
  assert.deepEqual(inspection.importedModuleIds, []);
  assert.match(inspection.launchDigest, /^[0-9a-f]{64}$/);
  assertNoLeak(first, [procRoot]);

  const noIdentity = await new FilesystemProcessLicenceEvidenceSource({
    procRoot,
  }).inspectProcessLaunch(makeCtx('proc-no-identity'));
  assertRefusal(noIdentity, { refusal: 'internal_error', field: 'evidence' });

  const decoyOnlyRoot = createProcRoot(t, {
    includeEngine: false,
    extraProcesses: [
      {
        pid: '300',
        cmdline: ['gnosis', '--serve'],
        exe: DEFAULT_SERVICE_EXE,
        maps: '00400000-00401000 r-xp 00000000 00:00 0 /usr/lib/node\n',
      },
    ],
  });
  const decoyOnly = await processAdapter(decoyOnlyRoot).inspectProcessLaunch(
    makeCtx('proc-decoy'),
  );
  assertRefusal(decoyOnly, {
    refusal: 'licence_boundary_violation',
    field: 'engine',
    subject: 'gnosis',
  });

  const ambiguousRoot = createProcRoot(t, {
    extraProcesses: [
      {
        pid: '300',
        cmdline: ['gnosis', '--serve'],
        exe: DEFAULT_ENGINE_EXE,
        maps: '00400000-00401000 r-xp 00000000 00:00 0 /opt/gnosis/bin/gnosis\n',
      },
    ],
  });
  const ambiguous = await processAdapter(ambiguousRoot).inspectProcessLaunch(
    makeCtx('proc-ambiguous'),
  );
  assertRefusal(ambiguous, {
    refusal: 'licence_boundary_violation',
    field: 'engine',
    subject: 'gnosis',
  });

  const absentProc = createProcRoot(t, { includeEngine: false });
  const absent = await processAdapter(absentProc).inspectProcessLaunch(makeCtx('proc-absent'));
  assertRefusal(absent, {
    refusal: 'licence_boundary_violation',
    field: 'engine',
    subject: 'gnosis',
  });

  const sameProcessProc = createProcRoot(t, {
    enginePid: String(process.pid),
    includeService: false,
  });
  const sameProcess = await processAdapter(sameProcessProc).inspectProcessLaunch(
    makeCtx('proc-same'),
  );
  assert.equal(sameProcess.ok, true);
  if (!sameProcess.ok) return;
  assert.equal(sameProcess.value.separateProcess, false);
  assert.equal(sameProcess.value.unmodified, false);
  assert.equal(sameProcess.value.wireContractOnly, false);

  const binaryFile = path.join(makeTempDir(t, 'dep-evidence-binary-'), 'gnosis');
  writeFile(binaryFile, '#!/bin/sh\nexit 0\n');
  const digestRoot = createProcRoot(t, {
    engineExe: binaryFile,
    engineMaps: `00400000-00401000 r-xp 00000000 00:00 0 ${binaryFile}\n`,
  });
  const digestMismatch = await new FilesystemProcessLicenceEvidenceSource({
    procRoot: digestRoot,
    engineExecutablePath: binaryFile,
    expectedEngineBinaryDigest: '0'.repeat(64),
  }).inspectProcessLaunch(makeCtx('proc-digest-bad'));
  assertRefusal(digestMismatch, {
    refusal: 'licence_boundary_violation',
    field: 'engine',
    subject: 'gnosis',
  });
  const actualDigest = createHash('sha256').update(readFileSync(binaryFile)).digest('hex');
  const digestOk = await new FilesystemProcessLicenceEvidenceSource({
    procRoot: digestRoot,
    engineExecutablePath: binaryFile,
    expectedEngineBinaryDigest: actualDigest,
  }).inspectProcessLaunch(makeCtx('proc-digest-ok'));
  assert.equal(digestOk.ok, true);
  if (digestOk.ok) assert.equal(digestOk.value.separateProcess, true);

  const digestOnly = await new FilesystemProcessLicenceEvidenceSource({
    procRoot: digestRoot,
    expectedEngineBinaryDigest: actualDigest,
    allowedEngineMaps: [binaryFile],
  }).inspectProcessLaunch(makeCtx('proc-digest-only'));
  assert.equal(digestOnly.ok, true);
  if (digestOnly.ok) assert.equal(digestOnly.value.separateProcess, true);
});

test('process launch inspection flags linked imports, env preload, unexpected maps and embedded flags', async (t) => {
  const linkedProc = createProcRoot(t, {
    serviceMaps:
      '00400000-00401000 r-xp 00000000 00:00 0 /usr/lib/node\n' +
      '00401000-00402000 r-xp 00000000 00:00 0 /app/node_modules/@gnosis/engine/index.js (deleted)\n' +
      '00402000-00403000 r-xp 00000000 00:00 0 /usr/lib/libgnosis.so\n',
  });
  const linked = await processAdapter(linkedProc).inspectProcessLaunch(makeCtx('proc-linked'));
  assert.equal(linked.ok, true);
  if (!linked.ok) return;
  assert.equal(linked.value.linkedImport, true);
  assert.equal(linked.value.wireContractOnly, false);
  assert.equal(linked.value.unmodified, false);
  assert.equal(linked.value.separateProcess, true);
  assert.deepEqual([...linked.value.importedModuleIds].sort(), [
    'gnosis.engine',
    'libgnosis.so',
  ]);
  assert.equal(isSafeLogicalId(linked.value.importedModuleIds[0], 64), true);
  assertNoLeak(linked, [linkedProc, '/app/node_modules', '/usr/lib/libgnosis.so']);

  const neutralServiceRoot = createProcRoot(t, {
    serviceCmdline: ['node', 'server.js'],
    serviceMaps:
      '00400000-00401000 r-xp 00000000 00:00 0 /usr/lib/node\n' +
      '00401000-00402000 r-xp 00000000 00:00 0 /app/node_modules/gnosis/index.js\n',
  });
  const neutral = await processAdapter(neutralServiceRoot).inspectProcessLaunch(
    makeCtx('proc-neutral'),
  );
  assert.equal(neutral.ok, true);
  if (neutral.ok) {
    assert.equal(neutral.value.linkedImport, true);
    assert.ok(neutral.value.importedModuleIds.map(String).includes('gnosis'));
  }

  const modifiedProc = createProcRoot(t, {
    engineCmdline: ['gnosis', '--serve', '--require', '/tmp/injected/preload.js'],
  });
  const modified = await processAdapter(modifiedProc).inspectProcessLaunch(
    makeCtx('proc-modified'),
  );
  assert.equal(modified.ok, true);
  if (!modified.ok) return;
  assert.equal(modified.value.separateProcess, true);
  assert.equal(modified.value.unmodified, false);
  assert.equal(modified.value.wireContractOnly, false);
  assertNoLeak(modified, ['/tmp/injected']);

  const envModifiedProc = createProcRoot(t, {
    engineEnv: { NODE_OPTIONS: '--require /tmp/injected/env-preload.js' },
  });
  const envModified = await processAdapter(envModifiedProc).inspectProcessLaunch(
    makeCtx('proc-env-node'),
  );
  assert.equal(envModified.ok, true);
  if (envModified.ok) {
    assert.equal(envModified.value.unmodified, false);
    assert.equal(envModified.value.wireContractOnly, false);
    assertNoLeak(envModified, ['NODE_OPTIONS', 'env-preload.js']);
  }

  const ldPreloadProc = createProcRoot(t, {
    serviceEnv: { LD_PRELOAD: '/tmp/injected/libpreload.so' },
  });
  const ldPreload = await processAdapter(ldPreloadProc).inspectProcessLaunch(
    makeCtx('proc-env-ld'),
  );
  assert.equal(ldPreload.ok, true);
  if (ldPreload.ok) {
    assert.equal(ldPreload.value.unmodified, false);
    assert.equal(ldPreload.value.wireContractOnly, false);
  }

  const unexpectedMapProc = createProcRoot(t, {
    engineMaps:
      '00400000-00401000 r-xp 00000000 00:00 0 /opt/gnosis/bin/gnosis\n' +
      '00401000-00402000 r-xp 00000000 00:00 0 /usr/lib/libunexpected.so\n',
  });
  const unexpectedMap = await processAdapter(unexpectedMapProc).inspectProcessLaunch(
    makeCtx('proc-map-unexpected'),
  );
  assert.equal(unexpectedMap.ok, true);
  if (unexpectedMap.ok) {
    assert.equal(unexpectedMap.value.unmodified, false);
    assert.equal(unexpectedMap.value.wireContractOnly, false);
  }
  const allowedMap = await processAdapter(unexpectedMapProc, {
    allowedEngineMaps: ['/usr/lib/libunexpected.so'],
  }).inspectProcessLaunch(makeCtx('proc-map-allowed'));
  assert.equal(allowedMap.ok, true);
  if (allowedMap.ok) {
    assert.equal(allowedMap.value.unmodified, true);
    assert.equal(allowedMap.value.wireContractOnly, true);
  }

  const missingEnvProc = createProcRoot(t);
  rmSync(path.join(missingEnvProc, '200', 'environ'));
  const missingEnv = await processAdapter(missingEnvProc).inspectProcessLaunch(
    makeCtx('proc-env-missing'),
  );
  assertRefusal(missingEnv, { refusal: 'internal_error', field: 'evidence' });

  const embeddedProc = createProcRoot(t, {
    engineCmdline: ['gnosis', '--serve', '--in-process'],
  });
  const embedded = await processAdapter(embeddedProc).inspectProcessLaunch(
    makeCtx('proc-embedded'),
  );
  assert.equal(embedded.ok, true);
  if (embedded.ok) assert.equal(embedded.value.wireContractOnly, false);
});

test('process launch inspection handles gnosis-core.js/gnosis-engine.ts maps/fd and realistic mixed proc', async (t) => {
  const mixedProc = createProcRoot(t, {
    serviceMaps:
      '00400000-00401000 r-xp 00000000 00:00 0 /usr/bin/node\n' +
      '00401000-00402000 r-xp 00000000 00:00 0 /usr/lib/x86_64-linux-gnu/libstdc++.so.6\n' +
      '00402000-00403000 r-xp 00000000 00:00 0 /usr/lib/x86_64-linux-gnu/libssl.so.3\n' +
      '00403000-00404000 r-xp 00000000 00:00 0 /usr/lib/x86_64-linux-gnu/libcrypto.so.3\n' +
      '00404000-00405000 r-xp 00000000 00:00 0 /usr/lib/x86_64-linux-gnu/libuv.so.1\n' +
      '00405000-00406000 r-xp 00000000 00:00 0 /usr/lib/x86_64-linux-gnu/libz.so.1\n' +
      '00406000-00407000 r-xp 00000000 00:00 0 /usr/lib/x86_64-linux-gnu/libc.so.6\n' +
      '00407000-00408000 r-xp 00000000 00:00 0 /lib64/ld-linux-x86-64.so.2\n',
    engineMaps:
      '00400000-00401000 r-xp 00000000 00:00 0 /opt/gnosis/bin/gnosis\n' +
      '00401000-00402000 r-xp 00000000 00:00 0 /opt/gnosis/lib/libgnosis.so\n' +
      '00402000-00403000 r-xp 00000000 00:00 0 /usr/lib/x86_64-linux-gnu/libc.so.6\n',
    extraProcesses: [
      {
        pid: '300',
        cmdline: ['/bin/bash', '-c', 'sleep 1'],
        exe: '/bin/bash',
        maps:
          '00400000-00401000 r-xp 00000000 00:00 0 /usr/lib/libweird.so\n' +
          '00401000-00402000 r-xp 00000000 00:00 0 /usr/lib/x86_64-linux-gnu/libc.so.6\n',
        env: { NODE_OPTIONS: '--require /tmp/unrelated.js' },
      },
      {
        pid: '400',
        cmdline: ['node', 'unreadable.js'],
        exe: '/usr/bin/node',
        maps: '00400000-00401000 r-xp 00000000 00:00 0 /usr/lib/node\n',
      },
    ],
  });
  chmodSync(path.join(mixedProc, '400', 'cmdline'), 0o000);
  chmodSync(path.join(mixedProc, '400', 'maps'), 0o000);
  const mixed = await processAdapter(mixedProc).inspectProcessLaunch(makeCtx('proc-mixed'));
  assert.equal(mixed.ok, true);
  if (mixed.ok) {
    assert.equal(mixed.value.separateProcess, true);
    assert.equal(mixed.value.unmodified, true);
    assert.equal(mixed.value.wireContractOnly, true);
    assert.equal(mixed.value.linkedImport, false);
  }

  const gnosisMapsFdProc = createProcRoot(t, {
    serviceMaps:
      '00400000-00401000 r-xp 00000000 00:00 0 /usr/lib/node\n' +
      '00401000-00402000 r-xp 00000000 00:00 0 /app/gnosis-core.js\n',
    serviceFds: ['/app/gnosis-engine.ts'],
  });
  const gnosisMapsFd = await processAdapter(gnosisMapsFdProc).inspectProcessLaunch(
    makeCtx('proc-gnosis-maps-fd'),
  );
  assert.equal(gnosisMapsFd.ok, true);
  if (gnosisMapsFd.ok) {
    assert.equal(gnosisMapsFd.value.linkedImport, true);
    const ids = gnosisMapsFd.value.importedModuleIds.map(String);
    assert.ok(ids.includes('gnosis-core.js'));
    assert.ok(ids.includes('gnosis-engine.ts'));
  }
});

test('neutral configured service reads env and ambiguous service identity fails closed', async (t) => {
  const neutralServiceExe = '/usr/local/bin/zodiac-service';
  const envCases: ReadonlyArray<Readonly<Record<string, string>>> = [
    { NODE_OPTIONS: '--require /tmp/neutral-preload.js' },
    { LD_PRELOAD: '/tmp/neutral-preload.so' },
  ];
  for (const env of envCases) {
    const procRoot = createProcRoot(t, {
      serviceCmdline: ['node', 'neutral.js'],
      serviceExe: neutralServiceExe,
      serviceEnv: env,
    });
    const result = await processAdapter(procRoot, {
      expectedServiceExecutablePath: neutralServiceExe,
    }).inspectProcessLaunch(makeCtx('proc-neutral-env'));
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.unmodified, false);
      assert.equal(result.value.wireContractOnly, false);
    }
  }

  const ambiguousRoot = createProcRoot(t, {
    serviceExe: neutralServiceExe,
    extraProcesses: [
      {
        pid: '300',
        cmdline: ['node', 'other.js'],
        exe: neutralServiceExe,
        maps: '00400000-00401000 r-xp 00000000 00:00 0 /usr/lib/node\n',
      },
    ],
  });
  const ambiguous = await processAdapter(ambiguousRoot, {
    expectedServiceExecutablePath: neutralServiceExe,
  }).inspectProcessLaunch(makeCtx('proc-service-ambiguous'));
  assertRefusal(ambiguous, { refusal: 'internal_error', field: 'evidence' });
});

test('process launch inspection handles deleted/spaced maps, proc containment and fd bounds', async (t) => {
  const deletedRoot = createProcRoot(t, {
    engineMaps:
      '00400000-00401000 r-xp 00000000 00:00 0 /opt/gnosis/bin/gnosis (deleted)\n',
    serviceMaps:
      '00400000-00401000 r-xp 00000000 00:00 0 /usr/lib/node\n' +
      '00401000-00402000 r-xp 00000000 00:00 0 /usr/lib/My Gnosis/libgnosis.so (deleted)\n',
  });
  const deleted = await processAdapter(deletedRoot).inspectProcessLaunch(
    makeCtx('proc-deleted'),
  );
  assert.equal(deleted.ok, true);
  if (deleted.ok) {
    assert.equal(deleted.value.linkedImport, true);
    assert.ok(deleted.value.importedModuleIds.map(String).includes('libgnosis.so'));
  }

  const manyFdRoot = createProcRoot(t);
  const fdDir = path.join(manyFdRoot, '100', 'fd');
  for (let i = 3; i < 300; i += 1) {
    symlinkSync('/usr/lib/node', path.join(fdDir, String(i)));
  }
  symlinkSync(
    '/app/node_modules/gnosis/index.js',
    path.join(fdDir, '300'),
  );
  const manyFds = await processAdapter(manyFdRoot).inspectProcessLaunch(
    makeCtx('proc-many-fds'),
  );
  assert.equal(manyFds.ok, true);
  if (manyFds.ok) {
    assert.equal(manyFds.value.linkedImport, true);
    assert.ok(manyFds.value.importedModuleIds.map(String).includes('gnosis'));
  }
  const truncatedFds = await processAdapter(manyFdRoot, {
    maxFdsPerProcess: 5,
  }).inspectProcessLaunch(makeCtx('proc-many-fds-truncated'));
  assert.equal(truncatedFds.ok, true);
  if (truncatedFds.ok) {
    assert.equal(truncatedFds.value.unmodified, false);
    assert.equal(truncatedFds.value.wireContractOnly, false);
  }

  const deletedExeRoot = createProcRoot(t, {
    engineExe: `${DEFAULT_ENGINE_EXE} (deleted)`,
    engineMaps:
      '00400000-00401000 r-xp 00000000 00:00 0 /opt/gnosis/bin/gnosis (deleted)\n',
  });
  const deletedExe = await processAdapter(deletedExeRoot).inspectProcessLaunch(
    makeCtx('proc-deleted-exe'),
  );
  assertRefusal(deletedExe, { refusal: 'internal_error', field: 'evidence' });

  const symlinkPidRoot = createProcRoot(t, { includeEngine: false });
  const outsidePid = makeTempDir(t, 'dep-evidence-pid-outside-');
  symlinkSync(outsidePid, path.join(symlinkPidRoot, '200'));
  const symlinkPid = await processAdapter(symlinkPidRoot).inspectProcessLaunch(
    makeCtx('proc-pid-symlink'),
  );
  assertRefusal(symlinkPid, { refusal: 'internal_error', field: 'evidence' });

  const symlinkFdRoot = createProcRoot(t);
  rmSync(path.join(symlinkFdRoot, '200', 'fd'), { recursive: true, force: true });
  symlinkSync('/tmp', path.join(symlinkFdRoot, '200', 'fd'));
  const symlinkFd = await processAdapter(symlinkFdRoot).inspectProcessLaunch(
    makeCtx('proc-fd-symlink'),
  );
  assertRefusal(symlinkFd, { refusal: 'internal_error', field: 'evidence' });

  const oversizeMapsRoot = createProcRoot(t);
  writeFile(
    path.join(oversizeMapsRoot, '200', 'maps'),
    `${'00400000-00401000 r-xp 00000000 00:00 0 /opt/gnosis/bin/gnosis\n'}${'x'.repeat(4 * 1024 * 1024 + 16)}`,
  );
  const oversizeMaps = await processAdapter(oversizeMapsRoot).inspectProcessLaunch(
    makeCtx('proc-maps-oversize'),
  );
  assertRefusal(oversizeMaps, { refusal: 'payload_too_large', field: 'evidence' });
});

test('process launch inspection missing or hostile proc files return redacted canonical refusals', async (t) => {
  const missingProc = makeTempDir(t, 'dep-evidence-proc-missing-');
  const missing = await processAdapter(path.join(missingProc, 'does-not-exist')).inspectProcessLaunch(
    makeCtx('proc-missing'),
  );
  assertRefusal(missing, { refusal: 'internal_error', field: 'evidence' });
  assertNoLeak(missing, [missingProc]);

  const hostileProc = makeTempDir(t, 'dep-evidence-proc-hostile-');
  const pidDir = path.join(hostileProc, '100');
  mkdirSync(path.join(pidDir, 'cmdline'), { recursive: true });
  const hostile = await processAdapter(hostileProc).inspectProcessLaunch(
    makeCtx('proc-hostile'),
  );
  assertRefusal(hostile, { refusal: 'internal_error', field: 'evidence' });
  assertNoLeak(hostile, [hostileProc]);

  const limitedProc = createProcRoot(t);
  const limited = await processAdapter(limitedProc, { maxProcesses: 1 }).inspectProcessLaunch(
    makeCtx('proc-limit'),
  );
  assertRefusal(limited, { refusal: 'payload_too_large', field: 'evidence' });

  const unreadableProc = createProcRoot(t);
  const mapsPath = path.join(unreadableProc, '100', 'maps');
  writeFile(mapsPath, 'unreadable');
  chmodSync(mapsPath, 0o000);
  try {
    const unreadable = await processAdapter(unreadableProc).inspectProcessLaunch(
      makeCtx('proc-unreadable'),
    );
    assertRefusal(unreadable, { refusal: 'internal_error', field: 'evidence' });
  } finally {
    chmodSync(mapsPath, 0o644);
  }
});

test('manifest enumeration handles v1, workspaces, missing installed, per-observation ids and malformed installs', async (t) => {
  const v1Root = createManifestRoot(t, {
    declared: { alpha: '1.0.0' },
    lockFile: {
      name: 'fixture-root',
      version: '0.1.0',
      lockfileVersion: 1,
      dependencies: { alpha: { version: '1.0.0', license: 'MIT' } },
    },
    skipInstalled: true,
  });
  const v1 = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: v1Root,
  }).enumerateDependencyManifests(makeCtx('manifest-v1'));
  assertRefusal(v1, { refusal: 'internal_error', field: 'evidence' });

  const v1Explicit = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: v1Root,
    allowedLockOnlyDependencies: ['alpha'],
  }).enumerateDependencyManifests(makeCtx('manifest-v1-explicit'));
  assert.equal(v1Explicit.ok, true);
  if (v1Explicit.ok) {
    assert.equal(v1Explicit.value.length, 1);
    assert.equal(v1Explicit.value[0]?.licenceId, 'MIT');
    assert.equal(v1Explicit.value[0]?.licenceClass, 'open');
    assert.match(v1Explicit.value[0]?.manifestId ?? '', /^manifest-lock-[a-f0-9]{12}$/);
  }

  const v1InstalledRoot = createManifestRoot(t, {
    declared: { alpha: '1.0.0' },
    lockFile: {
      name: 'fixture-root',
      version: '0.1.0',
      lockfileVersion: 1,
      dependencies: { alpha: { version: '1.0.0', license: 'MIT' } },
    },
  });
  const v1Installed = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: v1InstalledRoot,
  }).enumerateDependencyManifests(makeCtx('manifest-v1-installed'));
  assert.equal(v1Installed.ok, true);
  if (v1Installed.ok) {
    assert.equal(v1Installed.value.length, 1);
    assert.match(v1Installed.value[0]?.manifestId ?? '', /^manifest-installed-[a-f0-9]{12}$/);
  }

  const lockOnlyV3 = createManifestRoot(t, {
    declared: { alpha: '1.0.0' },
    skipInstalled: true,
  });
  const lockOnlyResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: lockOnlyV3,
  }).enumerateDependencyManifests(makeCtx('manifest-lock-only'));
  assertRefusal(lockOnlyResult, { refusal: 'internal_error', field: 'evidence' });

  const workspaceRoot = createManifestRoot(t, {
    declared: { 'workspace-a': '1.0.0' },
    lockFile: {
      name: 'fixture-root',
      version: '0.1.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'fixture-root', version: '0.1.0' },
        'packages/workspace-a': { name: 'workspace-a', version: '1.0.0', license: 'MIT' },
        'packages/unnamed': { version: '2.0.0', license: 'BSD-3-Clause' },
        'node_modules/workspace-a': { resolved: 'packages/workspace-a', link: true },
      },
    },
    skipInstalled: true,
  });
  const workspace = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: workspaceRoot,
  }).enumerateDependencyManifests(makeCtx('manifest-workspace'));
  assert.equal(workspace.ok, true);
  if (workspace.ok) {
    const ids = workspace.value.map((record) => String(record.dependencyId)).sort();
    assert.deepEqual(ids, ['unnamed', 'workspace-a']);
    for (const record of workspace.value) {
      assert.equal(isSafeLogicalId(record.manifestId), true);
      assert.match(record.manifestId, /^manifest-lock-[a-f0-9]{12}$/);
    }
  }

  const malformedInstalled = createManifestRoot(t);
  writeFile(
    path.join(malformedInstalled, 'node_modules', 'alpha', 'package.json'),
    '{broken-json',
  );
  const malformedInstalledResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: malformedInstalled,
  }).enumerateDependencyManifests(makeCtx('manifest-malformed-installed'));
  assertRefusal(malformedInstalledResult, {
    refusal: 'internal_error',
    field: 'evidence',
  });

  const perObservation = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: createManifestRoot(t, {
      declared: {
        alpha: '1.0.0',
        beta: '2.0.0',
      },
      lockPackages: {
        'node_modules/alpha': { version: '1.0.0', license: 'MIT' },
        'node_modules/beta': { version: '2.0.0', license: 'Apache-2.0' },
      },
      installed: {
        alpha: { version: '1.0.0', license: 'MIT' },
        beta: { version: '2.0.0', license: 'Apache-2.0' },
      },
    }),
  }).enumerateDependencyManifests(makeCtx('manifest-per-observation'));
  assert.equal(perObservation.ok, true);
  if (perObservation.ok) {
    const manifestIds = new Set(perObservation.value.map((record) => String(record.manifestId)));
    assert.equal(manifestIds.size, 2);
  }
});

test('module graph scanner fails closed on computed imports and handles templates/regex/side-effect imports', async (t) => {
  const linkedRoot = makeTempDir(t, 'dep-evidence-graph-syntax-');
  writeFile(
    path.join(linkedRoot, 'src', 'a.ts'),
    [
      "import'gnosis';",
      'const tpl = await import(`@gnosis/engine`);',
      "const r = require.resolve('gnosis-core');",
      "const nested = `${require('gnosis-core')}`;",
      'const regex = /require\\("gnosis"\\)/;',
      'export const out = [tpl, r, regex, nested];',
      '',
    ].join('\n'),
  );
  const linked = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: linkedRoot,
  }).inspectModuleGraph(makeCtx('graph-syntax'));
  assert.equal(linked.ok, true);
  if (linked.ok) {
    assert.equal(linked.value.linkedImport, true);
    const ids = linked.value.importedModuleIds.map(String);
    assert.ok(ids.includes('gnosis'));
    assert.ok(ids.includes('gnosis.engine'));
    assert.ok(ids.includes('gnosis-core'));
  }

  for (const dynamicLine of [
    'const suffix = "core"; export const m = await import(`gnosis-${suffix}`);',
    'const name = "gnosis"; export const m = await import(name);',
    'const name = "gnosis"; export const m = require(name);',
    'export const m = require(("gnosis"));',
    'const suffix = "core"; export const m = require("gnosis-" + suffix);',
  ]) {
    const dynamicRoot = makeTempDir(t, 'dep-evidence-graph-dynamic-');
    writeFile(path.join(dynamicRoot, 'src', 'dynamic.ts'), `${dynamicLine}\n`);
    const dynamicResult = await new FilesystemProcessLicenceEvidenceSource({
      rootDir: dynamicRoot,
    }).inspectModuleGraph(makeCtx('graph-dynamic'));
    assertRefusal(dynamicResult, { refusal: 'internal_error', field: 'evidence' });
  }
});

test('module graph handles escaped, property/aliased require, long clauses and JSX', async (t) => {
  const syntaxRoot = makeTempDir(t, 'dep-evidence-graph-delta04-');
  writeFile(
    path.join(syntaxRoot, 'src', 'a.ts'),
    [
      'import x from "gnosis-core.js";',
      "const a = require('\\x67nosis-engine.ts');",
      "const b = module.require('@gnosis/engine');",
      "const c = createRequire(import.meta.url).require('gnosis');",
      "const r = require; const d = r('\\u0067nosis');",
      'export const out = [x, a, b, c, d];',
      '',
    ].join('\n'),
  );
  const syntax = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: syntaxRoot,
  }).inspectModuleGraph(makeCtx('graph-delta04'));
  assert.equal(syntax.ok, true);
  if (syntax.ok) {
    assert.equal(syntax.value.linkedImport, true);
    const ids = syntax.value.importedModuleIds.map(String);
    for (const expected of [
      'gnosis-core.js',
      'gnosis-engine.ts',
      'gnosis.engine',
      'gnosis',
    ]) {
      assert.ok(ids.includes(expected), `missing module id ${expected}`);
    }
  }

  const invalidEscapeRoot = makeTempDir(t, 'dep-evidence-graph-escape-');
  writeFile(
    path.join(invalidEscapeRoot, 'src', 'bad.ts'),
    "export const x = require('\\q');\n",
  );
  const invalidEscape = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: invalidEscapeRoot,
  }).inspectModuleGraph(makeCtx('graph-invalid-escape'));
  assertRefusal(invalidEscape, { refusal: 'internal_error', field: 'evidence' });

  const longNames = Array.from({ length: 320 }, (_, i) => `a${i}`);
  const longRoot = makeTempDir(t, 'dep-evidence-graph-long-');
  writeFile(
    path.join(longRoot, 'src', 'long.ts'),
    `import { ${longNames.join(', ')} } from 'gnosis-long';\nexport const list = [${longNames.join(', ')}];\n`,
  );
  const longImport = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: longRoot,
  }).inspectModuleGraph(makeCtx('graph-long-clause'));
  assert.equal(longImport.ok, true);
  if (longImport.ok) {
    assert.equal(longImport.value.linkedImport, true);
    assert.ok(longImport.value.importedModuleIds.map(String).includes('gnosis-long'));
  }

  const jsxTextRoot = makeTempDir(t, 'dep-evidence-graph-jsx-text-');
  writeFile(
    path.join(jsxTextRoot, 'src', 'text.tsx'),
    [
      'import React from "react";',
      'export function A() {',
      "  return <div title=\"require('gnosis')\">require('gnosis') import('gnosis') text</div>;",
      '}',
      '',
    ].join('\n'),
  );
  const jsxText = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: jsxTextRoot,
  }).inspectModuleGraph(makeCtx('graph-jsx-text'));
  assert.equal(jsxText.ok, true);
  if (jsxText.ok) assert.equal(jsxText.value.linkedImport, false);

  const jsxExprRoot = makeTempDir(t, 'dep-evidence-graph-jsx-expr-');
  writeFile(
    path.join(jsxExprRoot, 'src', 'expr.jsx'),
    'export const B = () => <div>{require("gnosis-core.js")}</div>;\n',
  );
  const jsxExpr = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: jsxExprRoot,
  }).inspectModuleGraph(makeCtx('graph-jsx-expr'));
  assert.equal(jsxExpr.ok, true);
  if (jsxExpr.ok) {
    assert.equal(jsxExpr.value.linkedImport, true);
    assert.ok(jsxExpr.value.importedModuleIds.map(String).includes('gnosis-core.js'));
  }
});

test('module graph enforces file, directory and specifier bounds', async (t) => {
  const highSpecifierRoot = makeTempDir(t, 'dep-evidence-graph-specifiers-');
  const imports = Array.from({ length: 600 }, (_, i) => `import 'gnosis-${i}';`).join('\n');
  writeFile(path.join(highSpecifierRoot, 'src', 'many.ts'), `${imports}\n`);
  const highSpecifiers = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: highSpecifierRoot,
  }).inspectModuleGraph(makeCtx('graph-high-specifiers'));
  assertRefusal(highSpecifiers, { refusal: 'payload_too_large', field: 'evidence' });

  const highEntryRoot = makeTempDir(t, 'dep-evidence-graph-entries-');
  for (let i = 0; i < 70; i += 1) {
    writeFile(path.join(highEntryRoot, 'src', `f${i}.ts`), 'export const value = 1;\n');
  }
  const highEntries = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: highEntryRoot,
    maxFiles: 4,
  }).inspectModuleGraph(makeCtx('graph-high-entries'));
  assertRefusal(highEntries, { refusal: 'payload_too_large', field: 'evidence' });

  const overMaxRoot = makeTempDir(t, 'dep-evidence-graph-maxfiles-');
  for (let i = 0; i < 1026; i += 1) {
    writeFile(path.join(overMaxRoot, 'src', `m${i}.ts`), 'export const x = 1;\n');
  }
  const overMax = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: overMaxRoot,
    maxFiles: 5000,
  }).inspectModuleGraph(makeCtx('graph-over-max'));
  assertRefusal(overMax, { refusal: 'payload_too_large', field: 'evidence' });
});

test('notice and source offer verification reads actual files and fails closed when missing', async (t) => {
  const root = createNoticeRoot(t);
  const adapter = new FilesystemProcessLicenceEvidenceSource({ rootDir: root });
  const first = await adapter.verifyNoticeAndSourceOffer(makeCtx('notice-1'), {
    noticeRef: 'NOTICE',
    sourceOfferRef: 'SOURCE_OFFER',
  });
  const second = await adapter.verifyNoticeAndSourceOffer(makeCtx('notice-2'), {
    noticeRef: 'NOTICE',
    sourceOfferRef: 'SOURCE_OFFER',
  });
  assert.equal(first.ok, true);
  assert.deepEqual(first, second);
  if (!first.ok) return;
  assert.equal(first.value.__brand, 'NoticeSourceOfferEvidence');
  assert.equal(first.value.licence, 'AGPL-3.0-only');
  assert.equal(first.value.noticePresent, true);
  assert.equal(first.value.sourceOfferPresent, true);
  assert.equal(first.value.sourceOfferRef, 'SOURCE_OFFER');
  assert.equal(isSafeLogicalRef(first.value.sourceOfferRef), true);
  assert.match(first.value.noticeEvidenceDigest ?? '', /^[0-9a-f]{64}$/);
  assert.match(first.value.sourceOfferEvidenceDigest ?? '', /^[0-9a-f]{64}$/);
  assert.match(first.value.evidenceDigest, /^[0-9a-f]{64}$/);
  assertNoLeak(first, [root]);

  const withoutRefs = await adapter.verifyNoticeAndSourceOffer(makeCtx('notice-3'), {});
  assert.equal(withoutRefs.ok, true);
  if (withoutRefs.ok) {
    assert.equal(withoutRefs.value.sourceOfferRef, undefined);
    assert.equal(withoutRefs.value.noticePresent, true);
    assert.equal(withoutRefs.value.sourceOfferPresent, true);
  }

  const unsafeRefs = await adapter.verifyNoticeAndSourceOffer(makeCtx('notice-bad'), {
    noticeRef: '../secret',
    sourceOfferRef: 'https://host/offer',
  });
  assertRefusal(unsafeRefs, { refusal: 'validation_error', field: 'noticeRef' });
  assertNoLeak(unsafeRefs, ['../secret', 'https://host/offer']);

  const unsafeOffer = await adapter.verifyNoticeAndSourceOffer(makeCtx('notice-bad2'), {
    sourceOfferRef: '/var/secret/offer',
  });
  assertRefusal(unsafeOffer, { refusal: 'validation_error', field: 'sourceOfferRef' });
  assertNoLeak(unsafeOffer, ['/var/secret/offer']);

  const missingNoticeRef = await adapter.verifyNoticeAndSourceOffer(makeCtx('notice-ref-missing'), {
    noticeRef: 'missing-notice-ref',
  });
  assertRefusal(missingNoticeRef, {
    refusal: 'licence_boundary_violation',
    field: 'noticeRef',
  });
  const missingOfferRef = await adapter.verifyNoticeAndSourceOffer(makeCtx('offer-ref-missing'), {
    sourceOfferRef: 'missing-offer-ref',
  });
  assertRefusal(missingOfferRef, {
    refusal: 'licence_boundary_violation',
    field: 'sourceOfferRef',
  });

  const noNotice = createNoticeRoot(t);
  rmSync(path.join(noNotice, 'NOTICE'));
  const noNoticeResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: noNotice,
  }).verifyNoticeAndSourceOffer(makeCtx('notice-missing'), {});
  assertRefusal(noNoticeResult, { refusal: 'licence_boundary_violation', field: 'notice' });
  assertNoLeak(noNoticeResult, [noNotice]);

  const noOffer = createNoticeRoot(t);
  rmSync(path.join(noOffer, 'SOURCE_OFFER'));
  const noOfferResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: noOffer,
  }).verifyNoticeAndSourceOffer(makeCtx('offer-missing'), {});
  assertRefusal(noOfferResult, { refusal: 'licence_boundary_violation', field: 'sourceOffer' });

  const wrongLicense = createNoticeRoot(t);
  writeFile(path.join(wrongLicense, 'LICENSE'), 'MIT License\nPermission is hereby granted.\n');
  const wrongLicenseResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: wrongLicense,
  }).verifyNoticeAndSourceOffer(makeCtx('licence-wrong'), {});
  assertRefusal(wrongLicenseResult, {
    refusal: 'licence_boundary_violation',
    field: 'licence',
  });

  const markerOnlyLicense = createNoticeRoot(t);
  writeFile(
    path.join(markerOnlyLicense, 'LICENSE'),
    'MIT License\nPermission is hereby granted.\nAGPL-3.0-only\n',
  );
  const markerOnlyResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: markerOnlyLicense,
  }).verifyNoticeAndSourceOffer(makeCtx('licence-marker'), {});
  assertRefusal(markerOnlyResult, {
    refusal: 'licence_boundary_violation',
    field: 'licence',
  });

  for (const craftedLicense of [
    'GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3, 19 November 2007\n',
    'GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3\nPreamble\nTerms and Conditions\n',
    'MIT License\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n',
    'AGPL-3.0-only\n',
  ]) {
    const craftedRoot = createNoticeRoot(t);
    writeFile(path.join(craftedRoot, 'LICENSE'), craftedLicense);
    const crafted = await new FilesystemProcessLicenceEvidenceSource({
      rootDir: craftedRoot,
    }).verifyNoticeAndSourceOffer(makeCtx('licence-crafted'), {});
    assertRefusal(crafted, {
      refusal: 'licence_boundary_violation',
      field: 'licence',
    });
  }

  const markerStuffedLicense = [
    'GNU AFFERO GENERAL PUBLIC LICENSE',
    'Version 3, 19 November 2007',
    'Preamble',
    'TERMS AND CONDITIONS',
    '0. Definitions',
    '1. Source Code',
    '2. Basic Permissions',
    "3. Protecting Users' Legal Rights From Anti-Circumvention Law",
    '4. Conveying Verbatim Copies',
    '5. Conveying Modified Source Versions',
    '6. Conveying Non-Source Forms',
    '7. Additional Terms',
    '8. Termination',
    '9. Acceptance Not Required for Having Copies',
    '10. Automatic Licensing of Downstream Recipients',
    '11. Patents',
    "12. No Surrender of Others' Freedom",
    '13. Remote Network Interaction',
    '14. Revised Versions of this License',
    '15. Disclaimer of Warranty',
    '16. Limitation of Liability',
    '17. Interpretation of Sections 15 and 16',
    'END OF TERMS AND CONDITIONS',
    'Synthetic marker-stuffed text with no canonical body.',
  ].join('\n');
  const stuffedRoot = createNoticeRoot(t);
  writeFile(path.join(stuffedRoot, 'LICENSE'), markerStuffedLicense);
  const stuffed = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: stuffedRoot,
  }).verifyNoticeAndSourceOffer(makeCtx('licence-stuffed'), {});
  assertRefusal(stuffed, {
    refusal: 'licence_boundary_violation',
    field: 'licence',
  });

  const shortNotice = createNoticeRoot(t);
  writeFile(path.join(shortNotice, 'NOTICE'), 'x');
  const shortNoticeResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: shortNotice,
  }).verifyNoticeAndSourceOffer(makeCtx('notice-short'), {});
  assertRefusal(shortNoticeResult, {
    refusal: 'licence_boundary_violation',
    field: 'notice',
  });

  const keywordNotice = createNoticeRoot(t);
  writeFile(
    path.join(keywordNotice, 'NOTICE'),
    'notice copyright license agpl source product software\nlicense notice source',
  );
  const keywordNoticeResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: keywordNotice,
  }).verifyNoticeAndSourceOffer(makeCtx('notice-keywords'), {});
  assertRefusal(keywordNoticeResult, {
    refusal: 'licence_boundary_violation',
    field: 'notice',
  });

  const shortOffer = createNoticeRoot(t);
  writeFile(path.join(shortOffer, 'SOURCE_OFFER'), 'x');
  const shortOfferResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: shortOffer,
  }).verifyNoticeAndSourceOffer(makeCtx('offer-short'), {});
  assertRefusal(shortOfferResult, {
    refusal: 'licence_boundary_violation',
    field: 'sourceOffer',
  });

  const keywordOffer = createNoticeRoot(t);
  writeFile(
    path.join(keywordOffer, 'SOURCE_OFFER'),
    'source offer available provided written distribution recipient corresponding source code.',
  );
  const keywordOfferResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: keywordOffer,
  }).verifyNoticeAndSourceOffer(makeCtx('offer-keywords'), {});
  assertRefusal(keywordOfferResult, {
    refusal: 'licence_boundary_violation',
    field: 'sourceOffer',
  });

  const outside = makeTempDir(t, 'dep-evidence-license-outside-');
  writeFile(path.join(outside, 'LICENSE'), AGPL_LICENSE);
  const symlinked = createNoticeRoot(t);
  rmSync(path.join(symlinked, 'LICENSE'));
  symlinkSync(path.join(outside, 'LICENSE'), path.join(symlinked, 'LICENSE'));
  const symlinkResult = await new FilesystemProcessLicenceEvidenceSource({
    rootDir: symlinked,
  }).verifyNoticeAndSourceOffer(makeCtx('licence-symlink'), {});
  assertRefusal(symlinkResult, { refusal: 'internal_error', field: 'evidence' });
  assertNoLeak(symlinkResult, [symlinked, outside]);
});

test('sealed production guard accepts only real adapter; rejects fixture, injected, forged and subclass', async (t) => {
  const root = createNoticeRoot(t);
  const adapter = createFilesystemProcessLicenceEvidenceSource({ rootDir: root });
  assert.equal(assertProductionEvidenceSource(adapter).ok, true);

  const fixture = new FixtureLicenceEvidenceSource();
  assertRefusal(assertProductionEvidenceSource(fixture), {
    refusal: 'internal_error',
    field: 'evidence',
  });

  const injected = new InjectedLicenceEvidenceSource(
    {
      enumerateDependencyManifests: (ctx) => fixture.enumerateDependencyManifests(ctx),
      inspectModuleGraph: (ctx) => fixture.inspectModuleGraph(ctx),
      inspectProcessLaunch: (ctx) => fixture.inspectProcessLaunch(ctx),
      verifyNoticeAndSourceOffer: (ctx, input) => fixture.verifyNoticeAndSourceOffer(ctx, input),
    },
    'filesystem_process',
  );
  assertRefusal(assertProductionEvidenceSource(injected), {
    refusal: 'internal_error',
    field: 'evidence',
  });

  const forged = {
    evidenceKind: 'filesystem_process',
    enumerateDependencyManifests: (ctx: unknown) => fixture.enumerateDependencyManifests(ctx as never),
    inspectModuleGraph: (ctx: unknown) => fixture.inspectModuleGraph(ctx as never),
    inspectProcessLaunch: (ctx: unknown) => fixture.inspectProcessLaunch(ctx as never),
    verifyNoticeAndSourceOffer: (ctx: unknown, input: { noticeRef?: string; sourceOfferRef?: string }) =>
      fixture.verifyNoticeAndSourceOffer(ctx as never, input),
  };
  assertRefusal(assertProductionEvidenceSource(forged as never), {
    refusal: 'internal_error',
    field: 'evidence',
  });

  const proxied = new Proxy(adapter, {});
  assertRefusal(assertProductionEvidenceSource(proxied), {
    refusal: 'internal_error',
    field: 'evidence',
  });

  class ForgedSubclass extends FilesystemProcessLicenceEvidenceSource {
    constructor() {
      super({ rootDir: root });
    }
  }
  const subclass = new ForgedSubclass();
  assertRefusal(assertProductionEvidenceSource(subclass), {
    refusal: 'internal_error',
    field: 'evidence',
  });

  assertRefusal(
    createProductionDeploymentLicenceSurface({
      identity: {} as never,
      keyCustody: {} as never,
      evidence: fixture,
      verifyPublicationDeletionGate: () => false,
    }),
    { refusal: 'internal_error', field: 'evidence' },
  );
  assertRefusal(
    createProductionDeploymentLicenceSurface({
      identity: {} as never,
      keyCustody: {} as never,
      evidence: forged as never,
      verifyPublicationDeletionGate: () => false,
    }),
    { refusal: 'internal_error', field: 'evidence' },
  );

  let getterCalls = 0;
  const getterDeps = {
    identity: {} as never,
    keyCustody: {} as never,
    verifyPublicationDeletionGate: () => false,
    get evidence() {
      getterCalls += 1;
      return getterCalls === 1 ? adapter : fixture;
    },
  };
  assertRefusal(
    createProductionDeploymentLicenceSurface(getterDeps as never),
    { refusal: 'internal_error', field: 'evidence' },
  );
  assert.ok(getterCalls <= 1);

  const proxiedDeps = new Proxy(
    {
      identity: {} as never,
      keyCustody: {} as never,
      evidence: adapter,
      verifyPublicationDeletionGate: () => false,
    },
    {},
  );
  assertRefusal(
    createProductionDeploymentLicenceSurface(proxiedDeps as never),
    { refusal: 'internal_error', field: 'evidence' },
  );

  assert.throws(
    () => new FilesystemProcessLicenceEvidenceSource({ census: [] } as never),
    TypeError,
  );
  assert.throws(
    () => new FilesystemProcessLicenceEvidenceSource({ rootDir: 7 } as never),
    TypeError,
  );
});

test('production surface completes profile validation and licence lint with sealed adapter', async (t) => {
  const root = createCompleteRoot(t);
  const procRoot = createProcRoot(t);
  const { surface } = createProductionSurface(root, procRoot);
  assert.ok(surface !== undefined);
  if (surface === undefined) return;

  const profileResult = await surface.validateDeploymentProfile({
    ctx: makeCtx('prod-profile'),
    profile: profileInput({ noticeRef: 'NOTICE', sourceOfferRef: 'SOURCE_OFFER' }),
  });
  assert.equal(profileResult.ok, true);
  if (!profileResult.ok) return;
  assert.equal(profileResult.value.licence, 'AGPL-3.0-only');
  assert.equal(profileResult.value.sourceOffer.ref, 'SOURCE_OFFER');
  assert.match(profileResult.value.gnosisProcess.moduleGraphDigest, /^[0-9a-f]{64}$/);
  assert.match(profileResult.value.gnosisProcess.processLaunchDigest, /^[0-9a-f]{64}$/);

  const lintResult = await surface.runLicenceLint({ ctx: makeCtx('prod-lint') });
  assert.equal(lintResult.ok, true);
  if (!lintResult.ok) return;
  assert.equal(lintResult.value.status, 'passed');
  assert.equal(lintResult.value.checkedDependencies, 1);
  assert.equal(lintResult.value.engineSeam, 'separate_unmodified_process');
  assertNoLeak(profileResult, [root, procRoot]);
  assertNoLeak(lintResult, [root, procRoot]);
});
