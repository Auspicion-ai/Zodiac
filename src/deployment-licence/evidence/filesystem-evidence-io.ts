import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, opendir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  DependencyManifestRecord,
  ModuleGraphInspection,
  NoticeSourceOfferEvidence,
  Outcome,
  ProcessLaunchInspection,
  SafeLogicalId,
  SafeLogicalRef,
} from '../interface.ts';
import { isPlainObject } from '../../shared/validation.ts';
import {
  JSON_REQUEST_BODY_BYTES_MAX,
  MAX_EVIDENCE_ITEMS,
  REQUEST_TIMEOUT_MS,
  serializeByteLength,
  utf8ByteLength,
} from '../bounds/limits.ts';
import { stableDigest, sha256Hex } from '../bounds/digest.ts';
import { deepFreeze } from '../bounds/freeze.ts';
import {
  guardedRead,
  isSafeField,
  isSafeLogicalId,
  isSafeLogicalRef,
  ok,
  refuse,
  safeObjectSnapshot,
} from '../errors/refusal-mapping.ts';

export interface EngineProcessIdentityOption {
  readonly executablePath?: string;
  readonly binarySha256?: string;
  readonly binaryDigest?: string;
}

export interface FilesystemProcessEvidenceSourceOptions {
  readonly rootDir?: string;
  readonly sourceRoots?: readonly string[];
  readonly procRoot?: string;
  readonly noticeRoot?: string;
  readonly sourceOfferRoot?: string;
  readonly timeoutMs?: number;
  readonly maxFileBytes?: number;
  readonly maxFiles?: number;
  readonly maxProcesses?: number;
  readonly maxFdsPerProcess?: number;
  readonly engineIdentity?: EngineProcessIdentityOption;
  readonly enginePath?: string;
  readonly engineExecutablePath?: string;
  readonly expectedEngineExecutablePath?: string;
  readonly engineBinarySha256?: string;
  readonly engineBinaryDigest?: string;
  readonly expectedEngineBinaryDigest?: string;
  readonly serviceExecutablePath?: string;
  readonly expectedServiceExecutablePath?: string;
  readonly serviceBinarySha256?: string;
  readonly allowedEngineMaps?: readonly string[];
  readonly allowedServiceMaps?: readonly string[];
  readonly allowedMaps?: readonly string[];
  readonly allowedLibraryPaths?: readonly string[];
  readonly allowedLockOnlyDependencies?: readonly string[];
  readonly allowLockOnlyDeclaredDependencies?: boolean;
}

export interface ResolvedFilesystemProcessEvidenceOptions {
  readonly rootDir: string;
  readonly sourceRoots: readonly string[];
  readonly procRoot: string;
  readonly noticeRoot: string;
  readonly sourceOfferRoot: string;
  readonly timeoutMs: number;
  readonly maxFileBytes: number;
  readonly maxFiles: number;
  readonly maxProcesses: number;
  readonly maxFdsPerProcess: number;
  readonly expectedEngineExecutablePath?: string;
  readonly expectedEngineBinaryDigest?: string;
  readonly expectedServiceExecutablePath?: string;
  readonly allowedEngineMaps: readonly string[];
  readonly allowedServiceMaps: readonly string[];
  readonly allowedLockOnlyDependencies: readonly string[];
  readonly allowLockOnlyDeclaredDependencies: boolean;
}

const DEFAULT_ROOT_DIR = fileURLToPath(new URL('../../../', import.meta.url));
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_FILES = MAX_EVIDENCE_ITEMS;
const DEFAULT_MAX_PROCESSES = 2048;
const DEFAULT_MAX_FDS_PER_PROCESS = 1024;
const MAX_PROC_ADDRESS_SPACE_BYTES = 65536;
const MAX_PROC_ENVIRON_BYTES = 256 * 1024;
const MAX_PROC_MAPS_BYTES = 4 * 1024 * 1024;
const MAX_PROCESS_EXTRA_REFS = 512;
const MAX_DIRECTORY_ENTRIES = Math.max(64, MAX_EVIDENCE_ITEMS * 4);
const MAX_SPECIFIERS_PER_FILE = 512;
const MAX_TOKENS_PER_FILE = 200000;

const OPTION_KEYS = [
  'rootDir',
  'sourceRoots',
  'procRoot',
  'noticeRoot',
  'sourceOfferRoot',
  'timeoutMs',
  'maxFileBytes',
  'maxFiles',
  'maxProcesses',
  'maxFdsPerProcess',
  'engineIdentity',
  'enginePath',
  'engineExecutablePath',
  'expectedEngineExecutablePath',
  'engineBinarySha256',
  'engineBinaryDigest',
  'expectedEngineBinaryDigest',
  'serviceExecutablePath',
  'expectedServiceExecutablePath',
  'serviceBinarySha256',
  'allowedEngineMaps',
  'allowedServiceMaps',
  'allowedMaps',
  'allowedLibraryPaths',
  'allowedLockOnlyDependencies',
  'allowLockOnlyDeclaredDependencies',
] as const;

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveConfiguredPath(rootDir: string, value: string): string {
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(rootDir, value);
}

function validateNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new TypeError(`invalid filesystem evidence option ${label}`);
  }
  return value;
}

function validatePositiveInt(
  value: unknown,
  label: string,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > max
  ) {
    throw new TypeError(`invalid filesystem evidence option ${label}`);
  }
  return value;
}

export function resolveFilesystemProcessEvidenceOptions(
  rawOptions: unknown,
): ResolvedFilesystemProcessEvidenceOptions {
  const options: unknown = rawOptions === undefined ? {} : rawOptions;
  if (!isPlainObject(options)) {
    throw new TypeError('invalid filesystem evidence options');
  }
  for (const key of Object.keys(options)) {
    if (!(OPTION_KEYS as readonly string[]).includes(key)) {
      throw new TypeError('unknown filesystem evidence option');
    }
  }
  const rootDirInput = options.rootDir;
  const rootDir =
    rootDirInput === undefined
      ? path.resolve(DEFAULT_ROOT_DIR)
      : resolveConfiguredPath(
          process.cwd(),
          validateNonEmptyString(rootDirInput, 'rootDir'),
        );

  let sourceRoots: readonly string[];
  if (options.sourceRoots === undefined) {
    sourceRoots = Object.freeze([path.resolve(rootDir, 'src')]);
  } else {
    if (!Array.isArray(options.sourceRoots) || options.sourceRoots.length === 0) {
      throw new TypeError('invalid filesystem evidence option sourceRoots');
    }
    if (options.sourceRoots.length > 32) {
      throw new TypeError('invalid filesystem evidence option sourceRoots');
    }
    const resolved: string[] = [];
    for (const entry of options.sourceRoots as readonly unknown[]) {
      const value = validateNonEmptyString(entry, 'sourceRoots');
      const resolvedEntry = resolveConfiguredPath(rootDir, value);
      if (!isInsideRoot(rootDir, resolvedEntry)) {
        throw new TypeError('invalid filesystem evidence option sourceRoots');
      }
      if (!resolved.some((existing) => existing === resolvedEntry)) {
        resolved.push(resolvedEntry);
      }
    }
    sourceRoots = Object.freeze(resolved);
  }

  const procRoot =
    options.procRoot === undefined
      ? '/proc'
      : resolveConfiguredPath(
          rootDir,
          validateNonEmptyString(options.procRoot, 'procRoot'),
        );
  const noticeRoot =
    options.noticeRoot === undefined
      ? rootDir
      : resolveConfiguredPath(
          rootDir,
          validateNonEmptyString(options.noticeRoot, 'noticeRoot'),
        );
  const sourceOfferRoot =
    options.sourceOfferRoot === undefined
      ? rootDir
      : resolveConfiguredPath(
          rootDir,
          validateNonEmptyString(options.sourceOfferRoot, 'sourceOfferRoot'),
        );

  const timeoutMs =
    options.timeoutMs === undefined
      ? REQUEST_TIMEOUT_MS
      : validatePositiveInt(options.timeoutMs, 'timeoutMs', 10 * 60 * 1000);
  const maxFileBytes =
    options.maxFileBytes === undefined
      ? DEFAULT_MAX_FILE_BYTES
      : validatePositiveInt(options.maxFileBytes, 'maxFileBytes', 64 * 1024 * 1024);
  const maxFiles =
    options.maxFiles === undefined
      ? DEFAULT_MAX_FILES
      : validatePositiveInt(options.maxFiles, 'maxFiles', 10000);
  const maxProcesses =
    options.maxProcesses === undefined
      ? DEFAULT_MAX_PROCESSES
      : validatePositiveInt(options.maxProcesses, 'maxProcesses', 10000);
  const maxFdsPerProcess =
    options.maxFdsPerProcess === undefined
      ? DEFAULT_MAX_FDS_PER_PROCESS
      : validatePositiveInt(options.maxFdsPerProcess, 'maxFdsPerProcess', 100000);

  const engineIdentityRaw = options.engineIdentity;
  if (engineIdentityRaw !== undefined) {
    if (!isPlainObject(engineIdentityRaw)) {
      throw new TypeError('invalid filesystem evidence option engineIdentity');
    }
    for (const key of Object.keys(engineIdentityRaw)) {
      if (key !== 'executablePath' && key !== 'binarySha256' && key !== 'binaryDigest') {
        throw new TypeError('invalid filesystem evidence option engineIdentity');
      }
    }
  }
  const engineIdentity = isPlainObject(engineIdentityRaw) ? engineIdentityRaw : undefined;
  const pickString = (...values: readonly unknown[]): string | undefined => {
    for (const value of values) {
      if (value !== undefined) return validateNonEmptyString(value, 'identity');
    }
    return undefined;
  };
  const engineExecutableInput = pickString(
    options.enginePath,
    options.engineExecutablePath,
    options.expectedEngineExecutablePath,
    engineIdentity?.executablePath,
  );
  const expectedEngineExecutablePath =
    engineExecutableInput === undefined
      ? undefined
      : resolveConfiguredPath(rootDir, engineExecutableInput);
  const normalizeDigest = (value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^[a-fA-F0-9]{64}$/.test(value)) {
      throw new TypeError('invalid filesystem evidence option digest');
    }
    return value.toLowerCase();
  };
  const expectedEngineBinaryDigest = normalizeDigest(
    options.engineBinarySha256 ??
      options.engineBinaryDigest ??
      options.expectedEngineBinaryDigest ??
      engineIdentity?.binarySha256 ??
      engineIdentity?.binaryDigest,
  );
  const serviceExecutableInput = pickString(
    options.serviceExecutablePath,
    options.expectedServiceExecutablePath,
  );
  const expectedServiceExecutablePath =
    serviceExecutableInput === undefined
      ? undefined
      : resolveConfiguredPath(rootDir, serviceExecutableInput);
  if (
    options.serviceBinarySha256 !== undefined &&
    typeof options.serviceBinarySha256 !== 'string'
  ) {
    throw new TypeError('invalid filesystem evidence option serviceBinarySha256');
  }

  const normalizeAllowedList = (value: unknown, label: string): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 256) {
      throw new TypeError(`invalid filesystem evidence option ${label}`);
    }
    const out: string[] = [];
    for (const entry of value as readonly unknown[]) {
      const raw = validateNonEmptyString(entry, label);
      if (raw.endsWith('/')) {
        const resolved = resolveConfiguredPath(rootDir, raw.slice(0, -1));
        out.push(resolved.endsWith('/') ? resolved : `${resolved}/`);
      } else {
        out.push(resolveConfiguredPath(rootDir, raw));
      }
    }
    return out;
  };
  const allowedBase = normalizeAllowedList(options.allowedMaps, 'allowedMaps');
  const allowedLibraryPaths = normalizeAllowedList(
    options.allowedLibraryPaths,
    'allowedLibraryPaths',
  );
  const allowedEngineMaps = [
    ...normalizeAllowedList(options.allowedEngineMaps, 'allowedEngineMaps'),
    ...allowedBase,
    ...allowedLibraryPaths,
  ];
  const allowedServiceMaps = [
    ...normalizeAllowedList(options.allowedServiceMaps, 'allowedServiceMaps'),
    ...allowedBase,
    ...allowedLibraryPaths,
  ];
  const allowedLockOnlyDependencies: string[] = [];
  if (options.allowedLockOnlyDependencies !== undefined) {
    if (
      !Array.isArray(options.allowedLockOnlyDependencies) ||
      options.allowedLockOnlyDependencies.length > 256
    ) {
      throw new TypeError('invalid filesystem evidence option allowedLockOnlyDependencies');
    }
    for (const entry of options.allowedLockOnlyDependencies as readonly unknown[]) {
      allowedLockOnlyDependencies.push(
        validateNonEmptyString(entry, 'allowedLockOnlyDependencies'),
      );
    }
  }
  if (
    options.allowLockOnlyDeclaredDependencies !== undefined &&
    typeof options.allowLockOnlyDeclaredDependencies !== 'boolean'
  ) {
    throw new TypeError('invalid filesystem evidence option allowLockOnlyDeclaredDependencies');
  }
  const allowLockOnlyDeclaredDependencies =
    options.allowLockOnlyDeclaredDependencies === true;

  return Object.freeze({
    rootDir,
    sourceRoots,
    procRoot,
    noticeRoot,
    sourceOfferRoot,
    timeoutMs,
    maxFileBytes,
    maxFiles,
    maxProcesses,
    maxFdsPerProcess,
    ...(expectedEngineExecutablePath !== undefined
      ? { expectedEngineExecutablePath }
      : {}),
    ...(expectedEngineBinaryDigest !== undefined
      ? { expectedEngineBinaryDigest }
      : {}),
    ...(expectedServiceExecutablePath !== undefined
      ? { expectedServiceExecutablePath }
      : {}),
    allowedEngineMaps: Object.freeze(allowedEngineMaps),
    allowedServiceMaps: Object.freeze(allowedServiceMaps),
    allowedLockOnlyDependencies: Object.freeze(allowedLockOnlyDependencies),
    allowLockOnlyDeclaredDependencies,
  });
}

type FailureReason =
  | 'missing'
  | 'io'
  | 'unsafe'
  | 'too_large'
  | 'not_regular'
  | 'malformed'
  | 'timeout';

type Result<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: FailureReason };

function failure<T>(reason: FailureReason): Result<T> {
  return { ok: false, reason };
}

function timeoutExpired(deadlineAt: number): boolean {
  return Date.now() >= deadlineAt;
}

function errnoCode(error: unknown): string | undefined {
  try {
    if (error !== null && typeof error === 'object') {
      const code = guardedRead(error, 'code');
      return typeof code === 'string' ? code : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function realpathContained(
  baseReal: string,
  targetPath: string,
): Promise<Result<string>> {
  let resolved: string;
  try {
    resolved = await realpath(targetPath);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return failure('missing');
    if (code === 'ELOOP') return failure('unsafe');
    return failure('io');
  }
  if (!isInsideRoot(baseReal, resolved)) return failure('unsafe');
  return { ok: true, value: resolved };
}

async function resolveRootDirectory(rootPath: string): Promise<Result<string>> {
  let resolved: string;
  try {
    resolved = await realpath(rootPath);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return failure('missing');
    return failure('io');
  }
  try {
    const stats = await lstat(resolved);
    if (!stats.isDirectory()) return failure('not_regular');
  } catch {
    return failure('io');
  }
  return { ok: true, value: resolved };
}

async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  deadlineAt: number,
  verifyRootReal?: string,
): Promise<Result<Buffer>> {
  if (timeoutExpired(deadlineAt)) return failure('timeout');
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let handle;
  try {
    handle = await open(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | noFollow,
    );
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return failure('missing');
    if (code === 'ELOOP') return failure('unsafe');
    return failure('io');
  }
  try {
    if (verifyRootReal !== undefined) {
      let openedPath: string;
      try {
        openedPath = (await readlink(`/proc/self/fd/${handle.fd}`)).replace(
          / \(deleted\)$/,
          '',
        );
      } catch {
        return failure('unsafe');
      }
      if (!path.isAbsolute(openedPath) || !isInsideRoot(verifyRootReal, openedPath)) {
        return failure('unsafe');
      }
    }
    const stats = await handle.stat();
    if (!stats.isFile()) return failure('not_regular');
    if (stats.size > maxBytes) return failure('too_large');
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      if (timeoutExpired(deadlineAt)) return failure('timeout');
      const chunk = Buffer.alloc(Math.min(65536, maxBytes + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return failure('too_large');
      chunks.push(chunk.subarray(0, bytesRead));
    }
    if (timeoutExpired(deadlineAt)) return failure('timeout');
    return { ok: true, value: Buffer.concat(chunks, total) };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ELOOP') return failure('unsafe');
    return failure('io');
  } finally {
    try {
      await handle.close();
    } catch {
      // Ignore close failures; the read outcome already determines fail-closed behavior.
    }
  }
}

async function readContainedFile(
  baseReal: string,
  targetPath: string,
  maxBytes: number,
  deadlineAt: number,
): Promise<Result<Buffer>> {
  if (timeoutExpired(deadlineAt)) return failure('timeout');
  const contained = await realpathContained(baseReal, targetPath);
  if (!contained.ok) return contained;
  return readBoundedRegularFile(contained.value, maxBytes, deadlineAt, baseReal);
}

interface BoundedDirectoryEntry {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly isSymbolicLink: boolean;
}

async function readDirectoryEntriesBounded(
  dirPath: string,
  maxEntries: number,
  deadlineAt: number,
): Promise<Result<readonly BoundedDirectoryEntry[]>> {
  if (timeoutExpired(deadlineAt)) return failure('timeout');
  let directory;
  try {
    directory = await opendir(dirPath);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return failure('missing');
    if (code === 'EACCES' || code === 'EPERM') return failure('io');
    return failure('io');
  }
  const entries: BoundedDirectoryEntry[] = [];
  try {
    for await (const entry of directory) {
      if (timeoutExpired(deadlineAt)) return failure('timeout');
      if (entry.name === '.' || entry.name === '..') continue;
      if (entries.length >= maxEntries) return failure('too_large');
      entries.push({
        name: entry.name,
        isDirectory: entry.isDirectory(),
        isSymbolicLink: entry.isSymbolicLink(),
      });
    }
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return failure('missing');
    return failure('io');
  } finally {
    try {
      await directory.close();
    } catch {
      // Ignore close failures; the directory read outcome already decides fail-closed behavior.
    }
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { ok: true, value: entries };
}

async function readContainedJsonObject(
  baseReal: string,
  targetPath: string,
  maxBytes: number,
  deadlineAt: number,
): Promise<Result<Record<string, unknown>>> {
  const read = await readContainedFile(baseReal, targetPath, maxBytes, deadlineAt);
  if (!read.ok) return read;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.value.toString('utf8'));
  } catch {
    return failure('malformed');
  }
  if (!isPlainObject(parsed)) return failure('malformed');
  return { ok: true, value: parsed };
}

function mapIoFailure<T>(reason: FailureReason, field = 'evidence'): Outcome<T> {
  if (reason === 'too_large') return refuse<T>('payload_too_large', { field });
  return refuse<T>('internal_error', { field });
}

function logicalIdFromRaw(raw: string, fallbackPrefix: string): SafeLogicalId {
  let candidate = raw.trim();
  if (candidate.startsWith('@')) candidate = candidate.slice(1);
  candidate = candidate
    .replace(/[\/\\%@:+\s]+/g, '.')
    .replace(/[^A-Za-z0-9._:-]/g, '.')
    .replace(/\.{2,}/g, '.')
    .replace(/^[^A-Za-z0-9]+/g, '')
    .replace(/[^A-Za-z0-9]+$/g, '');
  if (candidate.length === 0) candidate = fallbackPrefix;
  if (utf8ByteLength(candidate) > 64 || !isSafeLogicalId(candidate, 64)) {
    const digest = sha256Hex(raw).slice(0, 12);
    let prefix = candidate.slice(0, 51).replace(/[^A-Za-z0-9]+$/g, '');
    if (prefix.length === 0) prefix = fallbackPrefix.slice(0, 12);
    const hashed = `${prefix}.${digest}`;
    if (isSafeLogicalId(hashed, 64)) return hashed;
    return `${fallbackPrefix.slice(0, 16)}.${digest}` as SafeLogicalId;
  }
  return candidate as SafeLogicalId;
}

function manifestIdFor(source: 'lock' | 'installed', key: string): SafeLogicalId {
  const digest = sha256Hex(`${source}\0${key}`).slice(0, 12);
  return logicalIdFromRaw(`manifest-${source}-${digest}`, 'manifest');
}

function packageNameFromLockKey(key: string): string | undefined {
  const marker = 'node_modules/';
  const index = key.lastIndexOf(marker);
  if (index >= 0) {
    const tail = key.slice(index + marker.length);
    if (tail.length > 0) return tail;
  }
  const segments = key.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1];
  return last !== undefined && last.length > 0 ? last : undefined;
}

const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const SAFE_LICENCE_EXPR_RE = /^[A-Za-z0-9][A-Za-z0-9.+\-() ]*$/;

const OPEN_LICENCES: ReadonlySet<string> = new Set([
  '0BSD',
  'AGPL-1.0-only',
  'AGPL-1.0-or-later',
  'AGPL-3.0-only',
  'AGPL-3.0-or-later',
  'Apache-1.1',
  'Apache-2.0',
  'Artistic-2.0',
  'BlueOak-1.0.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BSD-3-Clause-Clear',
  'BSL-1.0',
  'CC-BY-4.0',
  'CC0-1.0',
  'EPL-1.0',
  'EPL-2.0',
  'EUPL-1.2',
  'GPL-2.0-only',
  'GPL-2.0-or-later',
  'GPL-3.0-only',
  'GPL-3.0-or-later',
  'ISC',
  'JSON',
  'LGPL-2.1-only',
  'LGPL-2.1-or-later',
  'LGPL-3.0-only',
  'LGPL-3.0-or-later',
  'MIT',
  'MIT-0',
  'MPL-1.1',
  'MPL-2.0',
  'NCSA',
  'PostgreSQL',
  'PSF-2.0',
  'Python-2.0',
  'Unlicense',
  'UPL-1.0',
  'WTFPL',
  'Zlib',
]);

const OPEN_EXCEPTIONS: ReadonlySet<string> = new Set([
  'LLVM-exception',
  'Classpath-exception-2.0',
  'GCC-exception-3.1',
]);

function safeVersion(raw: unknown): string {
  if (typeof raw !== 'string') return 'unknown';
  const value = raw.trim();
  if (value.length === 0) return 'unknown';
  if (utf8ByteLength(value) > 64) return 'unknown';
  if (/[\/\\%\s\0-\x1f\x7f]/.test(value) || value.includes('..')) return 'unknown';
  if (!SAFE_VERSION_RE.test(value)) return 'unknown';
  return value;
}

function extractLicenseRaw(rawPackage: Record<string, unknown>): string | undefined {
  const license = guardedRead(rawPackage, 'license');
  if (typeof license === 'string') return license;
  if (license !== null && typeof license === 'object' && !Array.isArray(license)) {
    const type = guardedRead(license, 'type');
    if (typeof type === 'string') return type;
  }
  const licenses = guardedRead(rawPackage, 'licenses');
  if (Array.isArray(licenses)) {
    const types: string[] = [];
    for (const entry of licenses) {
      if (typeof entry === 'string') types.push(entry);
      else if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        const type = guardedRead(entry, 'type');
        if (typeof type === 'string') types.push(type);
      }
    }
    if (types.length > 0) return types.join(' OR ');
  }
  return undefined;
}

function safeLicenceId(raw: string | undefined): string {
  if (raw === undefined) return 'NOASSERTION';
  const value = raw.trim().replace(/[ \t]+/g, ' ');
  if (value.length === 0) return 'NOASSERTION';
  if (utf8ByteLength(value) > 128) return 'NOASSERTION';
  if (/[\/\\%\0-\x1f\x7f]/.test(value) || value.includes('..')) return 'NOASSERTION';
  if (!SAFE_LICENCE_EXPR_RE.test(value)) return 'NOASSERTION';
  return value;
}

function classifyLicence(raw: string | undefined, licenceId: string): 'open' | 'non_open' {
  if (raw === undefined || licenceId === 'NOASSERTION') return 'non_open';
  const tokens = licenceId
    .replace(/[()]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return 'non_open';
  let index = 0;
  let sawLicence = false;
  while (index < tokens.length) {
    const licence = tokens[index] as string;
    if (!OPEN_LICENCES.has(licence)) return 'non_open';
    sawLicence = true;
    index += 1;
    if (tokens[index] === 'WITH') {
      index += 1;
      const exception = tokens[index];
      if (exception === undefined || !OPEN_EXCEPTIONS.has(exception)) return 'non_open';
      index += 1;
    }
    if (index === tokens.length) break;
    const operator = tokens[index];
    if (operator !== 'AND' && operator !== 'OR') return 'non_open';
    index += 1;
    if (index === tokens.length) return 'non_open';
  }
  return sawLicence ? 'open' : 'non_open';
}

interface PackageObservation {
  readonly name: string;
  readonly version: string;
  readonly licenceRaw: string | undefined;
  readonly manifestId: SafeLogicalId;
  readonly priority: number;
  readonly source: 'lock' | 'installed';
  readonly workspace: boolean;
}

interface LockObservations {
  readonly observations: readonly PackageObservation[];
  readonly workspaceNames: ReadonlySet<string>;
  readonly linkedNames: ReadonlySet<string>;
}

function collectLockObservations(
  lock: Record<string, unknown>,
  maxEntries: number,
): Result<LockObservations> {
  const out: PackageObservation[] = [];
  const workspaceNames = new Set<string>();
  const linkedNames = new Set<string>();
  const packages = guardedRead(lock, 'packages');
  if (isPlainObject(packages)) {
    for (const key of Object.keys(packages)) {
      if (key === '') continue;
      const entry = guardedRead(packages, key);
      if (!isPlainObject(entry)) continue;
      const explicitName = guardedRead(entry, 'name');
      const name =
        typeof explicitName === 'string' && explicitName.length > 0
          ? explicitName
          : packageNameFromLockKey(key);
      if (name === undefined) continue;
      if (guardedRead(entry, 'link') === true) {
        linkedNames.add(name);
        continue;
      }
      const isWorkspace = !key.includes('node_modules/');
      if (isWorkspace) workspaceNames.add(name);
      if (out.length >= maxEntries) return failure('too_large');
      out.push({
        name,
        version: safeVersion(guardedRead(entry, 'version')),
        licenceRaw: extractLicenseRaw(entry),
        manifestId: manifestIdFor('lock', `packages:${key}`),
        priority: 1,
        source: 'lock',
        workspace: isWorkspace,
      });
    }
    return { ok: true, value: { observations: out, workspaceNames, linkedNames } };
  }
  const dependencies = guardedRead(lock, 'dependencies');
  if (isPlainObject(dependencies)) {
    const visit = (
      deps: Record<string, unknown>,
      depth: number,
      prefix: string,
    ): Result<void> => {
      if (depth > 16) return failure('malformed');
      for (const name of Object.keys(deps)) {
        const entry = guardedRead(deps, name);
        if (!isPlainObject(entry)) continue;
        if (out.length >= maxEntries) return failure('too_large');
        const key = prefix.length > 0 ? `${prefix}>${name}` : name;
        out.push({
          name,
          version: safeVersion(guardedRead(entry, 'version')),
          licenceRaw: extractLicenseRaw(entry),
          manifestId: manifestIdFor('lock', `v1:${key}`),
          priority: 1,
          source: 'lock',
          workspace: false,
        });
        const nested = guardedRead(entry, 'dependencies');
        if (isPlainObject(nested)) {
          const nestedResult = visit(nested, depth + 1, key);
          if (!nestedResult.ok) return nestedResult;
        }
      }
      return { ok: true, value: undefined };
    };
    const result = visit(dependencies, 0, '');
    if (!result.ok) return result;
    return { ok: true, value: { observations: out, workspaceNames, linkedNames } };
  }
  return failure('malformed');
}

function packageNameFromFolder(folderName: string, scope?: string): string {
  return scope === undefined ? folderName : `@${scope}/${folderName}`;
}

async function collectInstalledObservations(
  rootReal: string,
  options: ResolvedFilesystemProcessEvidenceOptions,
  deadlineAt: number,
): Promise<Result<PackageObservation[]>> {
  const nodeModulesPath = path.resolve(rootReal, 'node_modules');
  const nodeModulesContained = await realpathContained(rootReal, nodeModulesPath);
  if (!nodeModulesContained.ok) return nodeModulesContained;
  try {
    const stats = await lstat(nodeModulesContained.value);
    if (!stats.isDirectory()) return failure('not_regular');
  } catch {
    return failure('io');
  }

  const observations: PackageObservation[] = [];
  const maxPackageDirs = Math.min(
    MAX_DIRECTORY_ENTRIES,
    Math.max(64, options.maxFiles * 4),
  );
  const maxDirEntries = Math.min(
    MAX_DIRECTORY_ENTRIES,
    Math.max(64, options.maxFiles * 8),
  );
  let visitedDirs = 0;

  const scanNodeModulesDir = async (
    modulesDirReal: string,
    depth: number,
  ): Promise<Result<void>> => {
    if (depth > 4) return { ok: true, value: undefined };
    if (timeoutExpired(deadlineAt)) return failure('timeout');
    const listed = await readDirectoryEntriesBounded(
      modulesDirReal,
      maxDirEntries,
      deadlineAt,
    );
    if (!listed.ok) return listed;
    const names = listed.value
      .filter((entry) => entry.name !== '.bin')
      .map((entry) => entry.name);

    const scanPackageDir = async (dirName: string, scope?: string): Promise<Result<void>> => {
      if (visitedDirs >= maxPackageDirs) return failure('too_large');
      visitedDirs += 1;
      if (timeoutExpired(deadlineAt)) return failure('timeout');
      const packagePath = path.resolve(modulesDirReal, dirName);
      const packageReal = await realpathContained(rootReal, packagePath);
      if (!packageReal.ok) return packageReal;
      try {
        const stats = await lstat(packageReal.value);
        if (!stats.isDirectory()) return { ok: true, value: undefined };
      } catch {
        return failure('io');
      }
      const pkgResult = await readContainedJsonObject(
        rootReal,
        path.resolve(packageReal.value, 'package.json'),
        options.maxFileBytes,
        deadlineAt,
      );
      if (!pkgResult.ok) return pkgResult;
      const pkg = pkgResult.value;
      const declaredName = guardedRead(pkg, 'name');
      const name =
        typeof declaredName === 'string' && declaredName.length > 0
          ? declaredName
          : packageNameFromFolder(dirName, scope);
      if (observations.length >= MAX_EVIDENCE_ITEMS * 2) return failure('too_large');
      const installedKey = path
        .relative(rootReal, packageReal.value)
        .split(path.sep)
        .join('/');
      observations.push({
        name,
        version: safeVersion(guardedRead(pkg, 'version')),
        licenceRaw: extractLicenseRaw(pkg),
        manifestId: manifestIdFor('installed', installedKey),
        priority: 2,
        source: 'installed',
        workspace: false,
      });
      const nestedModules = path.resolve(packageReal.value, 'node_modules');
      try {
        const nestedStats = await lstat(nestedModules);
        if (nestedStats.isDirectory()) {
          const nestedReal = await realpathContained(rootReal, nestedModules);
          if (!nestedReal.ok) return nestedReal;
          return scanNodeModulesDir(nestedReal.value, depth + 1);
        }
      } catch (error) {
        const code = errnoCode(error);
        if (code !== 'ENOENT') return failure('io');
      }
      return { ok: true, value: undefined };
    };

    for (const name of names) {
      if (timeoutExpired(deadlineAt)) return failure('timeout');
      if (name.startsWith('.')) continue;
      const candidatePath = path.resolve(modulesDirReal, name);
      let stats;
      try {
        stats = await lstat(candidatePath);
      } catch {
        continue;
      }
      if (stats.isSymbolicLink()) {
        // Resolve through containment checks in scanPackageDir.
      } else if (!stats.isDirectory()) {
        continue;
      }
      if (name.startsWith('@')) {
        const scopeReal = await realpathContained(rootReal, candidatePath);
        if (!scopeReal.ok) return scopeReal;
        const scopeEntries = await readDirectoryEntriesBounded(
          scopeReal.value,
          maxDirEntries,
          deadlineAt,
        );
        if (!scopeEntries.ok) return scopeEntries;
        const scopeNames = scopeEntries.value.map((entry) => entry.name);
        for (const scopeName of scopeNames) {
          if (timeoutExpired(deadlineAt)) return failure('timeout');
          const relativeDir = path.join(name, scopeName);
          const childResult = await scanPackageDir(relativeDir, name.slice(1));
          if (!childResult.ok) return childResult;
        }
      } else {
        const childResult = await scanPackageDir(name);
        if (!childResult.ok) return childResult;
      }
    }
    return { ok: true, value: undefined };
  };

  const scanResult = await scanNodeModulesDir(nodeModulesContained.value, 0);
  if (!scanResult.ok) return scanResult;
  return { ok: true, value: observations };
}

function declaredDependencyNames(rootPackage: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  for (const group of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const value = guardedRead(rootPackage, group);
    if (!isPlainObject(value)) continue;
    for (const name of Object.keys(value)) {
      if (name.length > 0) names.add(name);
    }
  }
  return names;
}

export async function enumerateDependencyManifestsFromFilesystem(
  options: ResolvedFilesystemProcessEvidenceOptions,
  deadlineAt: number = Date.now() + options.timeoutMs,
): Promise<Outcome<readonly DependencyManifestRecord[]>> {
  try {
    if (timeoutExpired(deadlineAt)) return mapIoFailure('timeout');
    const rootReal = await resolveRootDirectory(options.rootDir);
    if (!rootReal.ok) return mapIoFailure(rootReal.reason);

    const packageJson = await readContainedJsonObject(
      rootReal.value,
      path.resolve(rootReal.value, 'package.json'),
      options.maxFileBytes,
      deadlineAt,
    );
    if (!packageJson.ok) return mapIoFailure(packageJson.reason);

    const lockJson = await readContainedJsonObject(
      rootReal.value,
      path.resolve(rootReal.value, 'package-lock.json'),
      options.maxFileBytes,
      deadlineAt,
    );
    if (!lockJson.ok) return mapIoFailure(lockJson.reason);

    const lockObservations = collectLockObservations(
      lockJson.value,
      MAX_EVIDENCE_ITEMS * 4,
    );
    if (!lockObservations.ok) return mapIoFailure(lockObservations.reason);

    const installed = await collectInstalledObservations(rootReal.value, options, deadlineAt);
    if (!installed.ok) return mapIoFailure(installed.reason);

    const observations = [...installed.value, ...lockObservations.value.observations];
    const installedNames = new Set(
      installed.value
        .filter((entry) => entry.source === 'installed')
        .map((entry) => entry.name),
    );
    const explicitLockOnlyAllowed = new Set(options.allowedLockOnlyDependencies);
    for (const declared of declaredDependencyNames(packageJson.value)) {
      const allowedWithoutInstalled =
        lockObservations.value.workspaceNames.has(declared) ||
        lockObservations.value.linkedNames.has(declared) ||
        explicitLockOnlyAllowed.has(declared) ||
        options.allowLockOnlyDeclaredDependencies;
      if (!installedNames.has(declared) && !allowedWithoutInstalled) {
        return refuse<readonly DependencyManifestRecord[]>('internal_error', {
          field: 'evidence',
        });
      }
    }

    interface MergedRecord {
      dependencyId: SafeLogicalId;
      version: string;
      licenceId: string;
      licenceClass: 'open' | 'non_open';
      manifestId: SafeLogicalId;
      priority: number;
    }
    observations.sort((a, b) => {
      if (a.name !== b.name) return a.name < b.name ? -1 : 1;
      if (a.version !== b.version) return a.version < b.version ? -1 : 1;
      if (a.priority !== b.priority) return b.priority - a.priority;
      return a.manifestId < b.manifestId ? -1 : a.manifestId > b.manifestId ? 1 : 0;
    });
    const merged = new Map<string, MergedRecord>();
    for (const observation of observations) {
      if (timeoutExpired(deadlineAt)) return mapIoFailure('timeout');
      const dependencyId = logicalIdFromRaw(observation.name, 'pkg');
      const version = observation.version;
      const licenceId = safeLicenceId(observation.licenceRaw);
      const licenceClass = classifyLicence(observation.licenceRaw, licenceId);
      const key = `${dependencyId}\0${version}`;
      const existing = merged.get(key);
      if (existing === undefined) {
        merged.set(key, {
          dependencyId,
          version,
          licenceId,
          licenceClass,
          manifestId: observation.manifestId,
          priority: observation.priority,
        });
        continue;
      }
      const combinedClass: 'open' | 'non_open' =
        existing.licenceClass === 'open' && licenceClass === 'open' ? 'open' : 'non_open';
      let combinedLicenceId = existing.licenceId;
      if (existing.licenceClass === 'open' && licenceClass === 'non_open') {
        combinedLicenceId = licenceId;
      } else if (
        existing.licenceClass === 'non_open' &&
        licenceClass === 'non_open' &&
        licenceId < existing.licenceId
      ) {
        combinedLicenceId = licenceId;
      }
      const combinedManifestId =
        observation.priority > existing.priority ? observation.manifestId : existing.manifestId;
      merged.set(key, {
        dependencyId,
        version,
        licenceId: combinedLicenceId,
        licenceClass: combinedClass,
        manifestId: combinedManifestId,
        priority: Math.max(existing.priority, observation.priority),
      });
    }

    const records: DependencyManifestRecord[] = [...merged.values()].map((entry) => ({
      dependencyId: entry.dependencyId,
      version: entry.version,
      licenceId: entry.licenceId,
      licenceClass: entry.licenceClass,
      manifestId: entry.manifestId,
    }));
    if (records.length > MAX_EVIDENCE_ITEMS) {
      return refuse<readonly DependencyManifestRecord[]>('payload_too_large', {
        field: 'evidence',
      });
    }
    records.sort((a, b) => {
      if (a.dependencyId !== b.dependencyId) return a.dependencyId < b.dependencyId ? -1 : 1;
      if (a.version !== b.version) return a.version < b.version ? -1 : 1;
      return 0;
    });
    const bytes = serializeByteLength(records);
    if (bytes === undefined) {
      return refuse<readonly DependencyManifestRecord[]>('internal_error', {
        field: 'evidence',
      });
    }
    if (bytes > JSON_REQUEST_BODY_BYTES_MAX) {
      return refuse<readonly DependencyManifestRecord[]>('payload_too_large', {
        field: 'evidence',
      });
    }
    return ok(deepFreeze(records));
  } catch {
    return refuse<readonly DependencyManifestRecord[]>('internal_error', {
      field: 'evidence',
    });
  }
}

const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

type SourceTokenType = 'identifier' | 'string' | 'template' | 'number' | 'punct' | 'other';

interface SourceToken {
  readonly type: SourceTokenType;
  readonly value: string;
  readonly dynamic?: boolean;
}

function isIdentifierStartChar(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentifierPartChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

function canStartRegexLiteral(previous: SourceToken | undefined): boolean {
  if (previous === undefined) return true;
  if (previous.type === 'identifier') {
    return [
      'return',
      'throw',
      'case',
      'delete',
      'void',
      'typeof',
      'instanceof',
      'in',
      'of',
      'new',
      'yield',
      'await',
      'else',
      'do',
    ].includes(previous.value);
  }
  if (previous.type === 'punct') {
    return previous.value !== ')' && previous.value !== ']' && previous.value !== '}';
  }
  return false;
}

function skipRegexLiteral(source: string, start: number): number {
  let j = start + 1;
  let inClass = false;
  while (j < source.length) {
    const ch = source[j] as string;
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') return j;
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      j += 1;
      while (j < source.length && /[A-Za-z]/.test(source[j] as string)) j += 1;
      return j;
    }
    j += 1;
  }
  return j;
}

type DecodeEscapeResult =
  | { readonly ok: true; readonly value: string; readonly next: number }
  | { readonly ok: false; readonly reason: FailureReason };

function decodeStringEscape(
  source: string,
  slashIndex: number,
): DecodeEscapeResult {
  const nextIndex = slashIndex + 1;
  if (nextIndex >= source.length) return { ok: false, reason: 'malformed' };
  const ch = source[nextIndex] as string;
  const simple: Readonly<Record<string, string>> = {
    n: '\n',
    r: '\r',
    t: '\t',
    b: '\b',
    f: '\f',
    v: '\v',
    '\\': '\\',
    "'": "'",
    '"': '"',
    '`': '`',
    $: '$',
    '{': '{',
    '}': '}',
    '/': '/',
  };
  if (Object.hasOwn(simple, ch)) {
    return { ok: true, value: simple[ch] as string, next: nextIndex + 1 };
  }
  if (ch === '0') {
    const after = source[nextIndex + 1];
    if (after !== undefined && /[0-9]/.test(after)) return { ok: false, reason: 'malformed' };
    return { ok: true, value: '\0', next: nextIndex + 1 };
  }
  if (ch === '\n') return { ok: true, value: '', next: nextIndex + 1 };
  if (ch === '\r') {
    return {
      ok: true,
      value: '',
      next: source[nextIndex + 1] === '\n' ? nextIndex + 2 : nextIndex + 1,
    };
  }
  if (ch === 'x') {
    const hex = source.slice(nextIndex + 1, nextIndex + 3);
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) return { ok: false, reason: 'malformed' };
    return {
      ok: true,
      value: String.fromCharCode(Number.parseInt(hex, 16)),
      next: nextIndex + 3,
    };
  }
  if (ch === 'u') {
    if (source[nextIndex + 1] === '{') {
      const close = source.indexOf('}', nextIndex + 2);
      if (close < 0) return { ok: false, reason: 'malformed' };
      const hex = source.slice(nextIndex + 2, close);
      if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return { ok: false, reason: 'malformed' };
      const codePoint = Number.parseInt(hex, 16);
      if (codePoint > 0x10ffff) return { ok: false, reason: 'malformed' };
      return {
        ok: true,
        value: String.fromCodePoint(codePoint),
        next: close + 1,
      };
    }
    const hex = source.slice(nextIndex + 1, nextIndex + 5);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return { ok: false, reason: 'malformed' };
    return {
      ok: true,
      value: String.fromCharCode(Number.parseInt(hex, 16)),
      next: nextIndex + 5,
    };
  }
  return { ok: false, reason: 'malformed' };
}

function canStartJsxToken(previous: SourceToken | undefined): boolean {
  if (previous === undefined) return true;
  if (previous.type === 'identifier') {
    return ['return', 'case', 'throw', 'else', 'do', 'yield', 'await'].includes(
      previous.value,
    );
  }
  if (previous.type === 'punct') {
    return ['(', '[', '{', ',', '=', ':', '?', '!', '&', '|', '>'].includes(
      previous.value,
    );
  }
  return false;
}

function findBalancedBrace(
  source: string,
  openIndex: number,
  deadlineAt: number,
): Result<{ readonly contentStart: number; readonly contentEnd: number; readonly next: number }> {
  let j = openIndex + 1;
  let depth = 1;
  while (j < source.length) {
    if ((j & 1023) === 0 && timeoutExpired(deadlineAt)) return failure('timeout');
    const ch = source[j] as string;
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      j += 1;
      while (j < source.length) {
        const q = source[j] as string;
        if (q === '\\') j += 2;
        else if (q === quote) {
          j += 1;
          break;
        } else {
          j += 1;
        }
      }
      continue;
    }
    if (ch === '`') {
      j += 1;
      while (j < source.length) {
        const q = source[j] as string;
        if (q === '\\') j += 2;
        else if (q === '`') {
          j += 1;
          break;
        } else {
          j += 1;
        }
      }
      continue;
    }
    if (ch === '/' && source[j + 1] === '/') {
      j += 2;
      while (j < source.length && source[j] !== '\n') j += 1;
      continue;
    }
    if (ch === '/' && source[j + 1] === '*') {
      j += 2;
      while (j < source.length && !(source[j] === '*' && source[j + 1] === '/')) j += 1;
      if (j < source.length) j += 2;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return { ok: true, value: { contentStart: openIndex + 1, contentEnd: j, next: j + 1 } };
      }
    }
    j += 1;
  }
  return failure('malformed');
}

function consumeJsxElement(
  source: string,
  start: number,
  deadlineAt: number,
  depth: number,
): Result<{ readonly next: number; readonly tokens: readonly SourceToken[] }> {
  if (depth > 32) return failure('malformed');
  const tokens: SourceToken[] = [];
  let i = start + 1;
  if (i >= source.length) return failure('malformed');
  let tagName = '';
  if (source[i] !== '>') {
    const nameStart = i;
    while (i < source.length && /[A-Za-z0-9_$.:-]/.test(source[i] as string)) i += 1;
    if (i === nameStart) return failure('malformed');
    tagName = source.slice(nameStart, i);
  } else {
    i += 1;
  }
  let selfClosing = false;
  // Attributes / opening tag end.
  if (source[i - 1] !== '>') {
    for (;;) {
      if (i >= source.length) return failure('malformed');
      if ((i & 1023) === 0 && timeoutExpired(deadlineAt)) return failure('timeout');
      const ch = source[i] as string;
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i += 1;
        while (i < source.length) {
          const q = source[i] as string;
          if (q === '\\') i += 2;
          else if (q === quote) {
            i += 1;
            break;
          } else {
            i += 1;
          }
        }
        continue;
      }
      if (ch === '{') {
        const balanced = findBalancedBrace(source, i, deadlineAt);
        if (!balanced.ok) return balanced;
        const inner = tokenizeSource(
          source.slice(balanced.value.contentStart, balanced.value.contentEnd),
          deadlineAt,
          depth + 1,
          true,
        );
        if (!inner.ok) return inner;
        tokens.push(...inner.value);
        i = balanced.value.next;
        continue;
      }
      if (ch === '/' && source[i + 1] === '>') {
        selfClosing = true;
        i += 2;
        break;
      }
      if (ch === '>') {
        i += 1;
        break;
      }
      i += 1;
    }
  }
  if (selfClosing) return { ok: true, value: { next: i, tokens } };
  // Children until matching close tag; text is intentionally masked.
  for (;;) {
    if (i >= source.length) return failure('malformed');
    if ((i & 1023) === 0 && timeoutExpired(deadlineAt)) return failure('timeout');
    const ch = source[i] as string;
    if (ch === '<' && source[i + 1] === '/') {
      let j = i + 2;
      let closeName = '';
      if (source[j] !== '>') {
        const nameStart = j;
        while (j < source.length && /[A-Za-z0-9_$.:-]/.test(source[j] as string)) j += 1;
        closeName = source.slice(nameStart, j);
      }
      while (j < source.length && /\s/.test(source[j] as string)) j += 1;
      if (source[j] !== '>' || closeName !== tagName) return failure('malformed');
      return { ok: true, value: { next: j + 1, tokens } };
    }
    if (ch === '<') {
      const nested = consumeJsxElement(source, i, deadlineAt, depth + 1);
      if (!nested.ok) return nested;
      tokens.push(...nested.value.tokens);
      i = nested.value.next;
      continue;
    }
    if (ch === '{') {
      const balanced = findBalancedBrace(source, i, deadlineAt);
      if (!balanced.ok) return balanced;
      const inner = tokenizeSource(
        source.slice(balanced.value.contentStart, balanced.value.contentEnd),
        deadlineAt,
        depth + 1,
        true,
      );
      if (!inner.ok) return inner;
      tokens.push(...inner.value);
      i = balanced.value.next;
      continue;
    }
    i += 1;
  }
}

function tokenizeSource(
  source: string,
  deadlineAt: number,
  depth = 0,
  allowJsx = false,
): Result<readonly SourceToken[]> {
  if (depth > 32) return failure('malformed');
  const tokens: SourceToken[] = [];
  let i = 0;
  while (i < source.length) {
    if ((i & 1023) === 0 && timeoutExpired(deadlineAt)) return failure('timeout');
    const ch = source[i] as string;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if ((i & 1023) === 0 && timeoutExpired(deadlineAt)) return failure('timeout');
        i += 1;
      }
      if (i < source.length) i += 2;
      continue;
    }
    if (tokens.length >= MAX_TOKENS_PER_FILE) return failure('too_large');
    if (ch === '/' && canStartRegexLiteral(tokens[tokens.length - 1])) {
      i = skipRegexLiteral(source, i);
      tokens.push({ type: 'other', value: '' });
      continue;
    }
    if (
      allowJsx &&
      ch === '<' &&
      source[i + 1] !== '/' &&
      (source[i + 1] === '>' || /[A-Za-z_$]/.test(source[i + 1] ?? '')) &&
      canStartJsxToken(tokens[tokens.length - 1])
    ) {
      const jsx = consumeJsxElement(source, i, deadlineAt, depth + 1);
      if (!jsx.ok) return jsx;
      for (const jsxToken of jsx.value.tokens) {
        if (tokens.length >= MAX_TOKENS_PER_FILE) return failure('too_large');
        tokens.push(jsxToken);
      }
      i = jsx.value.next;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let content = '';
      let closed = false;
      while (j < source.length) {
        if ((j & 1023) === 0 && timeoutExpired(deadlineAt)) return failure('timeout');
        const inner = source[j] as string;
        if (inner === '\\') {
          const decoded = decodeStringEscape(source, j);
          if (!decoded.ok) return decoded;
          content += decoded.value;
          j = decoded.next;
          continue;
        }
        if (inner === quote) {
          closed = true;
          j += 1;
          break;
        }
        if (inner === '\n') break;
        content += inner;
        j += 1;
      }
      if (!closed) return failure('malformed');
      tokens.push({ type: 'string', value: content });
      i = j;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      let content = '';
      let dynamic = false;
      let closed = false;
      const nestedTokenGroups: Array<readonly SourceToken[]> = [];
      while (j < source.length) {
        if ((j & 1023) === 0 && timeoutExpired(deadlineAt)) return failure('timeout');
        const inner = source[j] as string;
        if (inner === '\\') {
          const decoded = decodeStringEscape(source, j);
          if (!decoded.ok) return decoded;
          content += decoded.value;
          j = decoded.next;
          continue;
        }
        if (inner === '`') {
          closed = true;
          j += 1;
          break;
        }
        if (inner === '$' && source[j + 1] === '{') {
          dynamic = true;
          const balanced = findBalancedBrace(source, j + 1, deadlineAt);
          if (!balanced.ok) return balanced;
          const nestedResult = tokenizeSource(
            source.slice(balanced.value.contentStart, balanced.value.contentEnd),
            deadlineAt,
            depth + 1,
            allowJsx,
          );
          if (!nestedResult.ok) return nestedResult;
          nestedTokenGroups.push(nestedResult.value);
          j = balanced.value.next;
          continue;
        }
        content += inner;
        j += 1;
      }
      if (!closed) return failure('malformed');
      tokens.push({
        type: 'template',
        value: dynamic ? '' : content,
        dynamic,
      });
      for (const group of nestedTokenGroups) {
        for (const nestedToken of group) {
          if (tokens.length >= MAX_TOKENS_PER_FILE) return failure('too_large');
          tokens.push(nestedToken);
        }
      }
      i = j;
      continue;
    }
    if (isIdentifierStartChar(ch)) {
      let j = i + 1;
      while (j < source.length && isIdentifierPartChar(source[j] as string)) j += 1;
      tokens.push({ type: 'identifier', value: source.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[0-9A-Fa-fxXoObBeE._+-]/.test(source[j] as string)) {
        j += 1;
      }
      tokens.push({ type: 'number', value: source.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ type: 'punct', value: ch });
    i += 1;
  }
  return { ok: true, value: tokens };
}

function extractImportedSpecifiers(
  source: string,
  deadlineAt: number,
  allowJsx = false,
): Result<readonly string[]> {
  const tokenized = tokenizeSource(source, deadlineAt, 0, allowJsx);
  if (!tokenized.ok) return tokenized;
  const tokens = tokenized.value;
  const specifiers: string[] = [];
  const isPunct = (token: SourceToken | undefined, value: string): boolean =>
    token !== undefined && token.type === 'punct' && token.value === value;
  const isIdent = (token: SourceToken | undefined, value?: string): boolean =>
    token !== undefined &&
    token.type === 'identifier' &&
    (value === undefined || token.value === value);

  const addSpecifier = (value: string): Result<void> => {
    if (value.length === 0 || value.length > 512) return failure('malformed');
    if (specifiers.length >= MAX_SPECIFIERS_PER_FILE) return failure('too_large');
    specifiers.push(value);
    return { ok: true, value: undefined };
  };

  const requireAliases = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    if ((i & 63) === 0 && timeoutExpired(deadlineAt)) return failure('timeout');
    const token = tokens[i] as SourceToken;
    if (
      token.type !== 'identifier' ||
      (token.value !== 'const' && token.value !== 'let' && token.value !== 'var')
    ) {
      continue;
    }
    const aliasToken = tokens[i + 1];
    if (aliasToken === undefined || aliasToken.type !== 'identifier') continue;
    if (!isPunct(tokens[i + 2], '=')) continue;
    let depth = 0;
    let sawRequire = false;
    for (let j = i + 3; j < tokens.length && j < i + 96; j += 1) {
      const rhs = tokens[j] as SourceToken;
      if (rhs.type === 'punct' && (rhs.value === '(' || rhs.value === '[' || rhs.value === '{')) {
        depth += 1;
        continue;
      }
      if (rhs.type === 'punct' && (rhs.value === ')' || rhs.value === ']' || rhs.value === '}')) {
        depth -= 1;
        continue;
      }
      if (depth === 0 && isPunct(rhs, ';')) break;
      if (isIdent(rhs, 'require') && !isPunct(tokens[j + 1], '(')) {
        sawRequire = true;
        break;
      }
    }
    if (sawRequire) requireAliases.add(aliasToken.value);
  }

  const scanForFrom = (
    start: number,
  ): Result<{ readonly specifier?: string; readonly nextIndex: number }> => {
    let j = start;
    while (j < tokens.length) {
      if ((j & 63) === 0 && timeoutExpired(deadlineAt)) return failure('timeout');
      const token = tokens[j] as SourceToken;
      if (token.type === 'punct' && (token.value === ';' || token.value === ':' || token.value === '=')) {
        break;
      }
      if (
        j > start &&
        token.type === 'identifier' &&
        [
          'import',
          'export',
          'const',
          'let',
          'var',
          'function',
          'class',
          'return',
          'throw',
          'if',
          'for',
          'while',
          'try',
        ].includes(token.value)
      ) {
        break;
      }
      if (isIdent(token, 'from')) {
        const next = tokens[j + 1];
        if (next !== undefined && next.type === 'string') {
          return { ok: true, value: { specifier: next.value, nextIndex: j + 2 } };
        }
        if (next !== undefined && next.type === 'template') {
          if (next.dynamic === true) return failure('malformed');
          return { ok: true, value: { specifier: next.value, nextIndex: j + 2 } };
        }
        break;
      }
      j += 1;
    }
    return { ok: true, value: { nextIndex: start } };
  };

  const handleRequireCall = (
    openIndex: number,
  ): Result<{ readonly nextIndex: number; readonly specifier?: string }> => {
    const arg = tokens[openIndex + 1];
    const close = tokens[openIndex + 2];
    if (arg !== undefined && arg.type === 'string' && isPunct(close, ')')) {
      return { ok: true, value: { nextIndex: openIndex + 3, specifier: arg.value } };
    }
    if (
      arg !== undefined &&
      arg.type === 'template' &&
      arg.dynamic !== true &&
      isPunct(close, ')')
    ) {
      return { ok: true, value: { nextIndex: openIndex + 3, specifier: arg.value } };
    }
    return failure('malformed');
  };

  let i = 0;
  while (i < tokens.length) {
    if ((i & 63) === 0 && timeoutExpired(deadlineAt)) return failure('timeout');
    const token = tokens[i] as SourceToken;
    const previous = tokens[i - 1];
    if (isIdent(token, 'import')) {
      const next = tokens[i + 1];
      if (next !== undefined && next.type === 'string') {
        const added = addSpecifier(next.value);
        if (!added.ok) return added;
        i += 2;
        continue;
      }
      if (next !== undefined && next.type === 'template') {
        if (next.dynamic === true) return failure('malformed');
        const added = addSpecifier(next.value);
        if (!added.ok) return added;
        i += 2;
        continue;
      }
      if (isPunct(next, '(')) {
        const arg = tokens[i + 2];
        const close = tokens[i + 3];
        if (arg !== undefined && arg.type === 'string' && isPunct(close, ')')) {
          const added = addSpecifier(arg.value);
          if (!added.ok) return added;
          i = i + 4;
          continue;
        }
        if (
          arg !== undefined &&
          arg.type === 'template' &&
          arg.dynamic !== true &&
          isPunct(close, ')')
        ) {
          const added = addSpecifier(arg.value);
          if (!added.ok) return added;
          i = i + 4;
          continue;
        }
        return failure('malformed');
      }
      if (isPunct(next, '.') || isPunct(previous, '.')) {
        i += 1;
        continue;
      }
      const scan = scanForFrom(i + 1);
      if (!scan.ok) return scan;
      if (scan.value.specifier !== undefined) {
        const added = addSpecifier(scan.value.specifier);
        if (!added.ok) return added;
        i = Math.max(i + 1, scan.value.nextIndex);
        continue;
      }
      i += 1;
      continue;
    }
    if (isIdent(token, 'export') && !isPunct(previous, '.')) {
      const next = tokens[i + 1];
      const afterNext = tokens[i + 2];
      const exportFromForm =
        isPunct(next, '{') ||
        isPunct(next, '*') ||
        (isIdent(next, 'type') && (isPunct(afterNext, '{') || isPunct(afterNext, '*')));
      if (exportFromForm) {
        const scan = scanForFrom(i + 1);
        if (!scan.ok) return scan;
        if (scan.value.specifier !== undefined) {
          const added = addSpecifier(scan.value.specifier);
          if (!added.ok) return added;
          i = Math.max(i + 1, scan.value.nextIndex);
          continue;
        }
      }
      i += 1;
      continue;
    }
    if (isIdent(token, 'require')) {
      const next = tokens[i + 1];
      if (isPunct(next, '(')) {
        const call = handleRequireCall(i + 1);
        if (!call.ok) return call;
        if (call.value.specifier !== undefined) {
          const added = addSpecifier(call.value.specifier);
          if (!added.ok) return added;
        }
        i = call.value.nextIndex;
        continue;
      }
      if (isPunct(next, '.') && isIdent(tokens[i + 2], 'resolve') && isPunct(tokens[i + 3], '(')) {
        const call = handleRequireCall(i + 3);
        if (!call.ok) return call;
        if (call.value.specifier !== undefined) {
          const added = addSpecifier(call.value.specifier);
          if (!added.ok) return added;
        }
        i = call.value.nextIndex;
        continue;
      }
    }
    if (token.type === 'identifier' && requireAliases.has(token.value)) {
      let openIndex = i + 1;
      if (isPunct(tokens[openIndex], '.') && isIdent(tokens[openIndex + 1], 'resolve')) {
        openIndex += 2;
      }
      if (isPunct(tokens[openIndex], '(')) {
        const call = handleRequireCall(openIndex);
        if (!call.ok) return call;
        if (call.value.specifier !== undefined) {
          const added = addSpecifier(call.value.specifier);
          if (!added.ok) return added;
        }
        i = call.value.nextIndex;
        continue;
      }
    }
    i += 1;
  }
  return { ok: true, value: specifiers };
}

function normalizeSpecifierParts(specifier: string): string[] {
  return specifier
    .split(/[?#]/)[0]!
    .split(/[\\/]+/)
    .filter((part) => part.length > 0);
}

function isEnginePackageName(name: string): boolean {
  const lower = name.toLowerCase();
  if (/^libgnosis(?:$|[._-])/.test(lower)) return true;
  const sourceExtension = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
  const base = lower.replace(sourceExtension, '');
  if (
    base === 'gnosis-sync' ||
    base === 'gnosis-export-port' ||
    base.startsWith('gnosis-sync-') ||
    base.startsWith('gnosis-sync.')
  ) {
    return false;
  }
  if (base === 'gnosis') return true;
  if (base.startsWith('gnosis-') || base.endsWith('-gnosis')) return true;
  if (/(?:^|[._-])gnosis(?:$|[._-])/.test(base)) return true;
  if (lower.startsWith('gnosis.')) {
    const extension = lower.slice(lower.lastIndexOf('.'));
    if (!SOURCE_EXTENSIONS.has(extension)) return true;
  }
  return false;
}

function isEngineFileOrDirectoryName(part: string): boolean {
  const lower = part.toLowerCase();
  if (lower.startsWith('@')) return isEnginePackageName(lower.slice(1));
  return isEnginePackageName(lower);
}

function isEngineRelativePathSpecifier(specifier: string): boolean {
  const parts = normalizeSpecifierParts(specifier).map((part) => part.toLowerCase());
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] as string;
    if (part === 'gnosis-sync') continue;
    if (isEngineFileOrDirectoryName(part)) return true;
  }
  return false;
}

function isEngineBareSpecifier(specifier: string): boolean {
  const withoutQuery = specifier.split(/[?#]/)[0]!;
  if (withoutQuery.startsWith('file:')) {
    return isEngineRelativePathSpecifier(withoutQuery.slice(5));
  }
  if (withoutQuery.startsWith('.') || withoutQuery.startsWith('/')) return false;
  const parts = withoutQuery.split('/').filter((part) => part.length > 0);
  if (parts.length === 0) return false;
  const first = parts[0]!.toLowerCase();
  if (first.startsWith('@')) {
    const second = (parts[1] ?? '').toLowerCase();
    const scope = first.slice(1);
    if (scope === 'gnosis') return true;
    return isEnginePackageName(second);
  }
  return isEnginePackageName(first);
}

function isEngineImportSpecifier(specifier: string): boolean {
  const withoutQuery = specifier.split(/[?#]/)[0]!;
  if (withoutQuery.startsWith('.') || withoutQuery.startsWith('/')) {
    return isEngineRelativePathSpecifier(withoutQuery);
  }
  if (withoutQuery.startsWith('file:')) {
    return isEngineRelativePathSpecifier(withoutQuery.slice(5));
  }
  return isEngineBareSpecifier(withoutQuery);
}

function logicalModuleIdForSpecifier(specifier: string): SafeLogicalId {
  const withoutQuery = specifier.split(/[?#]/)[0]!;
  if (withoutQuery.startsWith('.') || withoutQuery.startsWith('/') || withoutQuery.startsWith('file:')) {
    return `gnosis-linked-${sha256Hex(withoutQuery).slice(0, 12)}` as SafeLogicalId;
  }
  const parts = withoutQuery.split('/').filter((part) => part.length > 0);
  let packageName = parts[0] ?? 'gnosis';
  if (packageName.startsWith('@') && parts.length > 1) {
    packageName = `${packageName}/${parts[1]}`;
  }
  return logicalIdFromRaw(packageName, 'gnosis');
}

interface ModuleFileFact {
  readonly fileId: string;
  readonly engineModuleIds: readonly SafeLogicalId[];
}

interface SourceWalkState {
  count: number;
  directoryCount: number;
  readonly maxFiles: number;
  readonly maxDirectories: number;
  readonly moduleIds: Set<SafeLogicalId>;
}

async function collectSourceFiles(
  rootReal: string,
  sourceRoot: string,
  options: ResolvedFilesystemProcessEvidenceOptions,
  deadlineAt: number,
  facts: ModuleFileFact[],
  state: SourceWalkState,
): Promise<Result<void>> {
  const rootContained = await realpathContained(rootReal, sourceRoot);
  if (!rootContained.ok) return rootContained;
  let rootStats;
  try {
    rootStats = await lstat(rootContained.value);
  } catch {
    return failure('io');
  }
  if (!rootStats.isDirectory()) return failure('not_regular');
  if (state.directoryCount >= state.maxDirectories) return failure('too_large');
  state.directoryCount += 1;

  const visitedDirectories = new Set<string>([rootContained.value]);
  const maxDirEntries = Math.min(
    MAX_DIRECTORY_ENTRIES,
    Math.max(64, options.maxFiles * 4),
  );
  const walk = async (dirReal: string): Promise<Result<void>> => {
    if (timeoutExpired(deadlineAt)) return failure('timeout');
    const listed = await readDirectoryEntriesBounded(
      dirReal,
      maxDirEntries,
      deadlineAt,
    );
    if (!listed.ok) return listed;
    for (const entry of listed.value) {
      if (timeoutExpired(deadlineAt)) return failure('timeout');
      const entryPath = path.resolve(dirReal, entry.name);
      let stats;
      try {
        stats = await lstat(entryPath);
      } catch {
        return failure('io');
      }
      let realForEntry: string;
      if (stats.isSymbolicLink()) {
        const resolved = await realpathContained(rootReal, entryPath);
        if (!resolved.ok) return resolved;
        realForEntry = resolved.value;
        try {
          stats = await lstat(realForEntry);
        } catch {
          return failure('io');
        }
      } else {
        realForEntry = entryPath;
      }
      if (stats.isDirectory()) {
        const childReal = await realpathContained(rootReal, entryPath);
        if (!childReal.ok) return childReal;
        if (visitedDirectories.has(childReal.value)) continue;
        if (state.directoryCount >= state.maxDirectories) return failure('too_large');
        state.directoryCount += 1;
        visitedDirectories.add(childReal.value);
        const nested = await walk(childReal.value);
        if (!nested.ok) return nested;
        continue;
      }
      if (!stats.isFile()) continue;
      if (!SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      if (state.count >= state.maxFiles) return failure('too_large');
      const fileReal = await realpathContained(rootReal, entryPath);
      if (!fileReal.ok) return fileReal;
      const read = await readBoundedRegularFile(
        fileReal.value,
        options.maxFileBytes,
        deadlineAt,
        rootReal,
      );
      if (!read.ok) return read;
      state.count += 1;
      const text = read.value.toString('utf8');
      const sourceExtension = path.extname(entry.name).toLowerCase();
      const allowJsx = sourceExtension === '.tsx' || sourceExtension === '.jsx';
      const specifiersResult = extractImportedSpecifiers(text, deadlineAt, allowJsx);
      if (!specifiersResult.ok) return specifiersResult;
      const specifiers = specifiersResult.value;
      const moduleIds = new Set<SafeLogicalId>();
      for (let index = 0; index < specifiers.length; index += 1) {
        if ((index & 63) === 0 && timeoutExpired(deadlineAt)) return failure('timeout');
        const specifier = specifiers[index] as string;
        if (!isEngineImportSpecifier(specifier)) continue;
        const moduleId = logicalModuleIdForSpecifier(specifier);
        moduleIds.add(moduleId);
        state.moduleIds.add(moduleId);
        if (state.moduleIds.size > MAX_EVIDENCE_ITEMS) return failure('too_large');
      }
      const relative = path.relative(rootReal, fileReal.value).split(path.sep).join('/');
      facts.push({
        fileId: relative,
        engineModuleIds: [...moduleIds].sort(),
      });
    }
    return { ok: true, value: undefined };
  };
  return walk(rootContained.value);
}

export async function inspectModuleGraphFromFilesystem(
  options: ResolvedFilesystemProcessEvidenceOptions,
  deadlineAt: number = Date.now() + options.timeoutMs,
): Promise<Outcome<ModuleGraphInspection>> {
  try {
    if (timeoutExpired(deadlineAt)) return mapIoFailure('timeout');
    const rootReal = await resolveRootDirectory(options.rootDir);
    if (!rootReal.ok) return mapIoFailure(rootReal.reason);
    const facts: ModuleFileFact[] = [];
    const effectiveMaxFiles = Math.min(options.maxFiles, MAX_EVIDENCE_ITEMS);
    const state: SourceWalkState = {
      count: 0,
      directoryCount: 0,
      maxFiles: effectiveMaxFiles,
      maxDirectories: MAX_EVIDENCE_ITEMS,
      moduleIds: new Set<SafeLogicalId>(),
    };
    for (const sourceRoot of options.sourceRoots) {
      if (timeoutExpired(deadlineAt)) return mapIoFailure('timeout');
      const result = await collectSourceFiles(
        rootReal.value,
        sourceRoot,
        options,
        deadlineAt,
        facts,
        state,
      );
      if (!result.ok) return mapIoFailure(result.reason);
    }
    facts.sort((a, b) => (a.fileId < b.fileId ? -1 : a.fileId > b.fileId ? 1 : 0));
    const importedIds = new Set<SafeLogicalId>();
    for (const fact of facts) {
      for (const id of fact.engineModuleIds) importedIds.add(id);
    }
    const importedModuleIds = [...importedIds].sort();
    const linkedImport = importedModuleIds.length > 0;
    const graphDigest = stableDigest({
      enginePackage: 'gnosis',
      files: facts.map((fact) => ({
        fileId: fact.fileId,
        engineModuleIds: fact.engineModuleIds,
      })),
    });
    const inspection: ModuleGraphInspection = {
      __brand: 'ModuleGraphInspection',
      enginePackage: 'gnosis',
      linkedImport,
      importedModuleIds,
      inspectedModuleCount: facts.length,
      graphDigest,
    };
    if (inspection.inspectedModuleCount > MAX_EVIDENCE_ITEMS) {
      return refuse<ModuleGraphInspection>('payload_too_large', { field: 'evidence' });
    }
    const bytes = serializeByteLength(inspection);
    if (bytes === undefined) {
      return refuse<ModuleGraphInspection>('internal_error', { field: 'evidence' });
    }
    if (bytes > JSON_REQUEST_BODY_BYTES_MAX) {
      return refuse<ModuleGraphInspection>('payload_too_large', { field: 'evidence' });
    }
    return ok(deepFreeze(inspection));
  } catch {
    return refuse<ModuleGraphInspection>('internal_error', { field: 'evidence' });
  }
}

function isEngineProcessToken(token: string): boolean {
  if (token.length === 0 || token.length > 4096) return false;
  const lower = token.toLowerCase();
  if (lower.startsWith('-')) return false;
  if (lower === 'gnosis' || lower === '@gnosis') return true;
  if (lower.startsWith('@gnosis/')) return true;
  const parts = normalizeSpecifierParts(token).map((part) => part.toLowerCase());
  for (const rawPart of parts) {
    if (isEngineFileOrDirectoryName(rawPart)) return true;
  }
  return false;
}

function isServiceMarker(token: string): boolean {
  const lower = token.toLowerCase();
  if (lower.includes('service-api')) return true;
  if (lower.includes('zodiac-service')) return true;
  if (lower === 'zodiac' || lower.endsWith('/zodiac') || lower.endsWith('\\zodiac')) return true;
  const parts = normalizeSpecifierParts(token).map((part) => part.toLowerCase());
  return parts.some(
    (part) =>
      part === 'service-api' ||
      part.startsWith('service-api.') ||
      part.startsWith('service-api-') ||
      part === 'zodiac-service',
  );
}

function isEngineReferenceTarget(target: string): boolean {
  if (target.length === 0 || target.length > 4096) return false;
  if (target.startsWith('socket:') || target.startsWith('pipe:') || target.startsWith('anon_inode:')) {
    return false;
  }
  const lower = target.toLowerCase();
  if (lower.startsWith('node:')) return false;
  const parts = normalizeSpecifierParts(target).map((part) => part.toLowerCase());
  for (const rawPart of parts) {
    if (isEngineFileOrDirectoryName(rawPart)) return true;
  }
  return false;
}

function logicalModuleIdFromReference(target: string): SafeLogicalId {
  const afterNodeModules = /node_modules[\\/](.+)$/.exec(target);
  const candidate = afterNodeModules !== null ? afterNodeModules[1]! : target;
  const parts = normalizeSpecifierParts(candidate);
  if (parts.length === 0) return 'gnosis' as SafeLogicalId;
  let packageName = parts[0]!;
  if (packageName.startsWith('@') && parts.length > 1) {
    packageName = `${packageName}/${parts[1]}`;
  }
  if (!isEnginePackageName(packageName)) {
    const index = parts.findIndex((part) => isEngineFileOrDirectoryName(part));
    if (index >= 0) {
      const part = parts[index]!;
      if (part.startsWith('@') && parts[index + 1] !== undefined) {
        packageName = `${part}/${parts[index + 1]}`;
      } else {
        packageName = part;
      }
    }
  }
  return logicalIdFromRaw(packageName, 'gnosis');
}

function parseMapsReferences(mapsText: string): string[] {
  const references: string[] = [];
  for (const rawLine of mapsText.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.trim().length === 0) continue;
    const match = /^\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+(?:\s+(.*))?$/.exec(line);
    if (match === null) continue;
    let rest = (match[1] ?? '').trim();
    if (rest.length === 0) continue;
    if (rest.endsWith(' (deleted)')) rest = rest.slice(0, -10).trimEnd();
    if (rest.length === 0) continue;
    references.push(rest);
  }
  return references;
}

function engineFlagsFromCmdline(tokens: readonly string[]): {
  readonly safeFlags: readonly string[];
  readonly preloadInjection: boolean;
  readonly embeddedMode: boolean;
} {
  const safeFlags: string[] = [];
  let preloadInjection = false;
  let embeddedMode = false;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (
      lower === '--require' ||
      lower === '-r' ||
      lower === '--import' ||
      lower === '--loader' ||
      lower.startsWith('--require=') ||
      lower.startsWith('--import=') ||
      lower.startsWith('--loader=')
    ) {
      preloadInjection = true;
      continue;
    }
    if (
      lower === '--in-process' ||
      lower === '--embedded' ||
      lower === '--embed' ||
      lower === '--library' ||
      lower === '--linked' ||
      lower === 'in-process' ||
      lower === 'embedded'
    ) {
      embeddedMode = true;
      continue;
    }
    if (/^--?[a-z0-9][a-z0-9-]{0,31}$/i.test(token)) safeFlags.push(lower);
  }
  safeFlags.sort();
  return {
    safeFlags: [...new Set(safeFlags)].sort(),
    preloadInjection,
    embeddedMode,
  };
}

const ENGINE_ENV_KEYS: ReadonlySet<string> = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
]);

const DEFAULT_ALLOWED_MAP_EXACT: ReadonlySet<string> = new Set([
  '/usr/bin/node',
  '/usr/local/bin/node',
  '/usr/lib/node',
]);

const STANDARD_LIB_DIRS: readonly string[] = [
  '/lib/',
  '/lib64/',
  '/usr/lib/',
  '/usr/lib64/',
  '/usr/lib/x86_64-linux-gnu/',
  '/lib/x86_64-linux-gnu/',
  '/usr/lib/aarch64-linux-gnu/',
  '/lib/aarch64-linux-gnu/',
  '/usr/lib/arm-linux-gnueabihf/',
  '/lib/arm-linux-gnueabihf/',
];

const COMMON_SYSTEM_LIBRARIES: readonly string[] = [
  'c',
  'm',
  'dl',
  'pthread',
  'rt',
  'gcc_s',
  'stdc++',
  'uv',
  'z',
  'ssl',
  'crypto',
  'resolv',
  'nsl',
  'tinfo',
  'ncurses',
  'ncursesw',
  'readline',
  'sqlite',
  'sqlite3',
  'expat',
  'ffi',
  'pcre',
  'pcre2-8',
  'pcre2-16',
  'icuuc',
  'icui18n',
  'icudata',
  'idn2',
  'glib-2.0',
  'gobject-2.0',
  'gmodule-2.0',
  'gthread-2.0',
  'atomic',
  'unwind',
  'unwind-x86_64',
  'gnutls',
  'krb5',
  'k5crypto',
  'com_err',
  'gssapi_krb5',
  'sasl2',
  'ldap',
  'brotli',
  'brotlidec',
  'brotlienc',
  'brotlicommon',
  'nghttp2',
  'psl',
  'curl',
  'cares',
  'xml2',
  'zstd',
  'lzma',
  'lz4',
  'dbus-1',
  'systemd',
  'selinux',
  'cap',
  'acl',
  'attr',
  'mount',
  'blkid',
  'uuid',
];

const STANDARD_LIB_PATTERN = new RegExp(
  `^(?:ld-linux[^/]*|ld-musl[^/]*|ld\\.so[^/]*|lib(?:${COMMON_SYSTEM_LIBRARIES.map((name) =>
    name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
  ).join('|')})\\.so(?:\\.[^/]*)?)$`,
);

function isPseudoMapPath(mapPath: string): boolean {
  if (mapPath.startsWith('[') && mapPath.endsWith(']')) return true;
  return (
    mapPath.startsWith('anon_inode:') ||
    mapPath.startsWith('memfd:') ||
    mapPath.startsWith('socket:') ||
    mapPath.startsWith('pipe:') ||
    mapPath.startsWith('psm:')
  );
}

function normalizeMapPath(mapPath: string): string {
  return mapPath.replace(/\\/g, '/');
}

function isAllowedMapPath(
  mapPath: string,
  allowedEntries: readonly string[],
  expectedExecutablePath: string | undefined,
): boolean {
  if (isPseudoMapPath(mapPath)) return true;
  const normalized = normalizeMapPath(mapPath);
  if (
    expectedExecutablePath !== undefined &&
    normalized === normalizeMapPath(expectedExecutablePath)
  ) {
    return true;
  }
  for (const entry of allowedEntries) {
    const normalizedEntry = normalizeMapPath(entry);
    if (normalizedEntry.endsWith('/')) {
      if (normalized.startsWith(normalizedEntry)) return true;
    } else if (
      normalized === normalizedEntry ||
      normalized.startsWith(`${normalizedEntry}/`)
    ) {
      return true;
    }
  }
  if (DEFAULT_ALLOWED_MAP_EXACT.has(normalized)) return true;
  if (expectedExecutablePath !== undefined) {
    const normalizedExpected = normalizeMapPath(expectedExecutablePath);
    const engineDir = path.posix.dirname(normalizedExpected);
    const engineInstallRoot = `${path.posix.dirname(engineDir)}/`;
    if (
      (normalized.startsWith(`${engineDir}/`) ||
        normalized.startsWith(engineInstallRoot)) &&
      isEnginePackageName(path.posix.basename(normalized))
    ) {
      return true;
    }
  }
  if (STANDARD_LIB_DIRS.some((dir) => normalized.startsWith(dir))) {
    if (STANDARD_LIB_PATTERN.test(path.posix.basename(normalized))) return true;
  }
  return false;
}

function environmentHasModification(env: ReadonlyMap<string, string>): boolean {
  for (const key of ENGINE_ENV_KEYS) {
    const value = env.get(key);
    if (value !== undefined && value.trim().length > 0) return true;
  }
  return false;
}

function normalizeExecutablePath(executablePath: string): string {
  const cleaned = executablePath.replace(/ \(deleted\)$/, '');
  return path.resolve(cleaned);
}

async function hashFileBounded(
  filePath: string,
  maxBytes: number,
  deadlineAt: number,
): Promise<Result<string>> {
  if (timeoutExpired(deadlineAt)) return failure('timeout');
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let handle;
  try {
    handle = await open(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | noFollow,
    );
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return failure('missing');
    if (code === 'ELOOP') return failure('unsafe');
    return failure('io');
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return failure('not_regular');
    if (stats.size > maxBytes) return failure('too_large');
    const hash = createHash('sha256');
    let total = 0;
    for (;;) {
      if (timeoutExpired(deadlineAt)) return failure('timeout');
      const chunk = Buffer.alloc(65536);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return failure('too_large');
      hash.update(chunk.subarray(0, bytesRead));
    }
    return { ok: true, value: hash.digest('hex') };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ELOOP') return failure('unsafe');
    return failure('io');
  } finally {
    try {
      await handle.close();
    } catch {
      // Ignore close failures; the hash outcome already decides fail-closed behavior.
    }
  }
}

interface ProcessSnapshot {
  readonly pid: string;
  readonly cmdline: readonly string[];
  readonly cmdlineUnreadable: boolean;
  readonly exe: string | undefined;
  readonly exeDeleted: boolean;
  readonly isServiceMarker: boolean;
}

async function readProcLink(filePath: string): Promise<string | undefined> {
  try {
    const target = await readlink(filePath);
    return target.replace(/ \(deleted\)$/, '');
  } catch {
    return undefined;
  }
}

async function readProcExe(
  pidDir: string,
): Promise<{ readonly path?: string; readonly deleted: boolean }> {
  try {
    const raw = await readlink(path.resolve(pidDir, 'exe'));
    const deleted = raw.endsWith(' (deleted)');
    return {
      path: deleted ? raw.slice(0, -10) : raw,
      deleted,
    };
  } catch {
    return { deleted: false };
  }
}

async function readProcRegularFile(
  filePath: string,
  maxBytes: number,
  deadlineAt: number,
  procRootReal: string,
): Promise<Result<string>> {
  if (timeoutExpired(deadlineAt)) return failure('timeout');
  let stats;
  try {
    stats = await lstat(filePath);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return failure('missing');
    return failure('io');
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return failure('not_regular');
  const read = await readBoundedRegularFile(
    filePath,
    maxBytes,
    deadlineAt,
    procRootReal,
  );
  if (!read.ok) return read;
  return { ok: true, value: read.value.toString('utf8') };
}

async function readProcessEnviron(
  pidDir: string,
  procRootReal: string,
  deadlineAt: number,
): Promise<Result<ReadonlyMap<string, string>>> {
  const read = await readProcRegularFile(
    path.resolve(pidDir, 'environ'),
    MAX_PROC_ENVIRON_BYTES,
    deadlineAt,
    procRootReal,
  );
  if (!read.ok) return read;
  const env = new Map<string, string>();
  for (const entry of read.value.split('\0')) {
    if (entry.length === 0) continue;
    const separator = entry.indexOf('=');
    if (separator <= 0) continue;
    env.set(entry.slice(0, separator), entry.slice(separator + 1));
  }
  return { ok: true, value: env };
}

async function snapshotProcess(
  pidDir: string,
  pid: string,
  procRootReal: string,
  deadlineAt: number,
): Promise<Result<ProcessSnapshot | undefined>> {
  if (timeoutExpired(deadlineAt)) return failure('timeout');
  let pidStats;
  try {
    pidStats = await lstat(pidDir);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: true, value: undefined };
    return failure('io');
  }
  if (pidStats.isSymbolicLink()) return failure('unsafe');
  if (!pidStats.isDirectory()) return failure('not_regular');
  const cmdlinePath = path.resolve(pidDir, 'cmdline');
  const cmdlineRead = await readProcRegularFile(
    cmdlinePath,
    MAX_PROC_ADDRESS_SPACE_BYTES,
    deadlineAt,
    procRootReal,
  );
  let tokens: string[] = [];
  let cmdlineUnreadable = false;
  if (!cmdlineRead.ok) {
    if (cmdlineRead.reason === 'missing') return { ok: true, value: undefined };
    if (cmdlineRead.reason === 'io') {
      cmdlineUnreadable = true;
    } else {
      return cmdlineRead;
    }
  } else {
    tokens = cmdlineRead.value.split('\0').filter((token) => token.length > 0);
    if (tokens.length === 0) return { ok: true, value: undefined };
  }
  const exeInfo = await readProcExe(pidDir);
  if (cmdlineUnreadable && exeInfo.path === undefined) {
    return { ok: true, value: undefined };
  }
  const tokensForMarker =
    exeInfo.path !== undefined ? [exeInfo.path, ...tokens] : tokens;
  const serviceMarkerFlag =
    pid === String(process.pid) ||
    tokensForMarker.some((token) => isServiceMarker(token));
  return {
    ok: true,
    value: {
      pid,
      cmdline: tokens,
      cmdlineUnreadable,
      exe: exeInfo.path,
      exeDeleted: exeInfo.deleted,
      isServiceMarker: serviceMarkerFlag,
    },
  };
}

async function readFdNamesBounded(
  fdDir: string,
  maxFds: number,
  deadlineAt: number,
  procRootReal: string,
): Promise<Result<{ readonly names: readonly string[]; readonly truncated: boolean }>> {
  if (timeoutExpired(deadlineAt)) return failure('timeout');
  let fdStats;
  try {
    fdStats = await lstat(fdDir);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: true, value: { names: [], truncated: false } };
    }
    return failure('io');
  }
  if (fdStats.isSymbolicLink()) return failure('unsafe');
  if (!fdStats.isDirectory()) return failure('not_regular');
  const contained = await realpathContained(procRootReal, fdDir);
  if (!contained.ok) return contained;
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  const directoryFlag =
    typeof fsConstants.O_DIRECTORY === 'number' ? fsConstants.O_DIRECTORY : 0;
  let dirHandle;
  try {
    dirHandle = await open(
      contained.value,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | noFollow | directoryFlag,
    );
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: true, value: { names: [], truncated: false } };
    }
    if (code === 'ELOOP') return failure('unsafe');
    return failure('io');
  }
  let directory;
  try {
    let openedPath: string;
    try {
      openedPath = (await readlink(`/proc/self/fd/${dirHandle.fd}`)).replace(
        / \(deleted\)$/,
        '',
      );
    } catch {
      return failure('unsafe');
    }
    if (!path.isAbsolute(openedPath) || !isInsideRoot(procRootReal, openedPath)) {
      return failure('unsafe');
    }
    try {
      directory = await opendir(`/proc/self/fd/${dirHandle.fd}`);
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { ok: true, value: { names: [], truncated: false } };
      }
      return failure('io');
    }
  } finally {
    // Keep the directory handle open while iterating the proc fd symlink.
    if (directory === undefined) {
      try {
        await dirHandle.close();
      } catch {
        // Ignore close failures; fail-closed outcome already decided.
      }
    }
  }
  const names: string[] = [];
  let truncated = false;
  try {
    for await (const entry of directory) {
      if (timeoutExpired(deadlineAt)) return failure('timeout');
      if (!/^\d+$/.test(entry.name)) continue;
      if (names.length >= maxFds) {
        truncated = true;
        break;
      }
      names.push(entry.name);
    }
  } catch (error) {
    const code = errnoCode(error);
    if (code !== 'ENOENT') return failure('io');
  } finally {
    try {
      await directory.close();
    } catch {
      // Ignore close failures; the read outcome already decides fail-closed behavior.
    }
    try {
      await dirHandle.close();
    } catch {
      // Ignore close failures; the read outcome already decides fail-closed behavior.
    }
  }
  names.sort((a, b) => Number(a) - Number(b));
  return { ok: true, value: { names, truncated } };
}

interface ProcessReferences {
  readonly references: readonly string[];
  readonly mapPaths: readonly string[];
  readonly fdTruncated: boolean;
}

async function gatherProcessReferences(
  pidDir: string,
  procRootReal: string,
  deadlineAt: number,
  maxFds: number,
  bestEffort: boolean,
): Promise<Result<ProcessReferences>> {
  const references: string[] = [];
  const mapPaths: string[] = [];
  const mapsPath = path.resolve(pidDir, 'maps');
  let mapsStats;
  try {
    mapsStats = await lstat(mapsPath);
  } catch (error) {
    const code = errnoCode(error);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      if (bestEffort) return { ok: true, value: { references, mapPaths, fdTruncated: false } };
      return failure('io');
    }
    mapsStats = undefined;
  }
  if (mapsStats !== undefined) {
    if (mapsStats.isSymbolicLink() || !mapsStats.isFile()) {
      if (bestEffort) return { ok: true, value: { references, mapPaths, fdTruncated: false } };
      return failure('not_regular');
    }
    const mapsRead = await readBoundedRegularFile(
      mapsPath,
      MAX_PROC_MAPS_BYTES,
      deadlineAt,
      procRootReal,
    );
    if (!mapsRead.ok) {
      if (mapsRead.reason !== 'missing') {
        if (bestEffort) return { ok: true, value: { references, mapPaths, fdTruncated: false } };
        return mapsRead;
      }
    } else {
      const found = parseMapsReferences(mapsRead.value.toString('utf8'));
      for (const ref of found) {
        mapPaths.push(ref);
        if (!isEngineReferenceTarget(ref)) continue;
        if (references.length >= MAX_PROCESS_EXTRA_REFS) break;
        references.push(ref);
      }
    }
  }
  const fdDir = path.resolve(pidDir, 'fd');
  let fdDirStats;
  try {
    fdDirStats = await lstat(fdDir);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: true, value: { references, mapPaths, fdTruncated: false } };
    }
    if (bestEffort) return { ok: true, value: { references, mapPaths, fdTruncated: false } };
    return failure('io');
  }
  if (fdDirStats.isSymbolicLink() || !fdDirStats.isDirectory()) {
    if (bestEffort) return { ok: true, value: { references, mapPaths, fdTruncated: false } };
    return failure(fdDirStats.isSymbolicLink() ? 'unsafe' : 'not_regular');
  }
  const fdEntries = await readFdNamesBounded(
    fdDir,
    maxFds,
    deadlineAt,
    procRootReal,
  );
  if (!fdEntries.ok) {
    if (bestEffort) return { ok: true, value: { references, mapPaths, fdTruncated: false } };
    return fdEntries;
  }
  for (const fdName of fdEntries.value.names) {
    if (timeoutExpired(deadlineAt)) return failure('timeout');
    const target = await readProcLink(path.resolve(fdDir, fdName));
    if (target === undefined) continue;
    if (references.length < MAX_PROCESS_EXTRA_REFS && isEngineReferenceTarget(target)) {
      references.push(target);
    }
  }
  return {
    ok: true,
    value: {
      references,
      mapPaths,
      fdTruncated: fdEntries.value.truncated,
    },
  };
}

export async function inspectProcessLaunchFromFilesystem(
  options: ResolvedFilesystemProcessEvidenceOptions,
  deadlineAt: number = Date.now() + options.timeoutMs,
): Promise<Outcome<ProcessLaunchInspection>> {
  try {
    if (timeoutExpired(deadlineAt)) return mapIoFailure('timeout');
    if (
      options.expectedEngineExecutablePath === undefined &&
      options.expectedEngineBinaryDigest === undefined
    ) {
      return refuse<ProcessLaunchInspection>('internal_error', { field: 'evidence' });
    }
    const procReal = await resolveRootDirectory(options.procRoot);
    if (!procReal.ok) return mapIoFailure(procReal.reason);
    const listed = await readDirectoryEntriesBounded(
      procReal.value,
      Math.min(options.maxProcesses, MAX_DIRECTORY_ENTRIES),
      deadlineAt,
    );
    if (!listed.ok) return mapIoFailure(listed.reason);
    const pidEntries = listed.value
      .filter((entry) => /^\d+$/.test(entry.name))
      .sort((a, b) => Number(a.name) - Number(b.name));
    if (pidEntries.length > options.maxProcesses) {
      return refuse<ProcessLaunchInspection>('payload_too_large', { field: 'evidence' });
    }
    const snapshots: ProcessSnapshot[] = [];
    for (const entry of pidEntries) {
      if (timeoutExpired(deadlineAt)) return mapIoFailure('timeout');
      if (entry.isSymbolicLink) {
        return refuse<ProcessLaunchInspection>('internal_error', { field: 'evidence' });
      }
      if (!entry.isDirectory) continue;
      const snapshot = await snapshotProcess(
        path.resolve(procReal.value, entry.name),
        entry.name,
        procReal.value,
        deadlineAt,
      );
      if (!snapshot.ok) return mapIoFailure(snapshot.reason);
      if (snapshot.value !== undefined) snapshots.push(snapshot.value);
    }

    const engineMatches: ProcessSnapshot[] = [];
    const digestCache = new Map<string, string | undefined>();
    let digestOnlyPathsScanned = 0;
    for (const snapshot of snapshots) {
      if (snapshot.exe === undefined) continue;
      if (snapshot.exeDeleted) {
        if (
          options.expectedEngineExecutablePath !== undefined &&
          normalizeExecutablePath(snapshot.exe) ===
            normalizeExecutablePath(options.expectedEngineExecutablePath)
        ) {
          return refuse<ProcessLaunchInspection>('internal_error', { field: 'evidence' });
        }
        continue;
      }
      let matches = true;
      if (options.expectedEngineExecutablePath !== undefined) {
        matches =
          normalizeExecutablePath(snapshot.exe) ===
          normalizeExecutablePath(options.expectedEngineExecutablePath);
      }
      if (matches && options.expectedEngineBinaryDigest !== undefined) {
        const cacheKey = normalizeExecutablePath(snapshot.exe);
        let digestValue: string | undefined;
        if (digestCache.has(cacheKey)) {
          digestValue = digestCache.get(cacheKey);
        } else {
          if (
            options.expectedEngineExecutablePath === undefined &&
            digestOnlyPathsScanned >= 64
          ) {
            return refuse<ProcessLaunchInspection>('internal_error', { field: 'evidence' });
          }
          if (options.expectedEngineExecutablePath === undefined) digestOnlyPathsScanned += 1;
          const digest = await hashFileBounded(
            snapshot.exe,
            512 * 1024 * 1024,
            deadlineAt,
          );
          if (!digest.ok) {
            if (options.expectedEngineExecutablePath !== undefined) {
              return mapIoFailure(digest.reason);
            }
            digestValue = undefined;
          } else {
            digestValue = digest.value;
          }
          digestCache.set(cacheKey, digestValue);
        }
        matches = digestValue === options.expectedEngineBinaryDigest;
      }
      if (matches) engineMatches.push(snapshot);
    }
    if (engineMatches.length !== 1) {
      return refuse<ProcessLaunchInspection>('licence_boundary_violation', {
        field: 'engine',
        subject: 'gnosis',
      });
    }
    const engineProcess = engineMatches[0] as ProcessSnapshot;
    if (engineProcess.cmdlineUnreadable) {
      return refuse<ProcessLaunchInspection>('internal_error', { field: 'evidence' });
    }
    const nonEngine = snapshots.filter((snapshot) => snapshot.pid !== engineProcess.pid);

    let configuredService: ProcessSnapshot | undefined;
    let explicitServiceCandidates: ProcessSnapshot[] = [];
    if (options.expectedServiceExecutablePath !== undefined) {
      const matchingService = nonEngine.filter(
        (snapshot) =>
          snapshot.exe !== undefined &&
          !snapshot.exeDeleted &&
          normalizeExecutablePath(snapshot.exe) ===
            normalizeExecutablePath(options.expectedServiceExecutablePath!),
      );
      if (matchingService.length !== 1) {
        return refuse<ProcessLaunchInspection>('internal_error', { field: 'evidence' });
      }
      configuredService = matchingService[0] as ProcessSnapshot;
      explicitServiceCandidates = [configuredService];
    } else {
      explicitServiceCandidates = nonEngine.filter(
        (snapshot) => snapshot.isServiceMarker,
      );
    }
    const explicitServicePids = new Set(
      explicitServiceCandidates.map((snapshot) => snapshot.pid),
    );

    const enginePidDir = path.resolve(procReal.value, engineProcess.pid);
    const engineRefs = await gatherProcessReferences(
      enginePidDir,
      procReal.value,
      deadlineAt,
      options.maxFdsPerProcess,
      false,
    );
    if (!engineRefs.ok) return mapIoFailure(engineRefs.reason);
    const engineEnv = await readProcessEnviron(
      enginePidDir,
      procReal.value,
      deadlineAt,
    );
    if (!engineEnv.ok) return mapIoFailure(engineEnv.reason);
    const engineFlags = engineFlagsFromCmdline(engineProcess.cmdline);
    let envModified = environmentHasModification(engineEnv.value);
    let unexpectedMapping = false;
    let fdTruncated = engineRefs.value.fdTruncated;
    const engineSignatures = new Set<SafeLogicalId>();
    for (const ref of engineRefs.value.references) {
      if (isEngineReferenceTarget(ref)) {
        engineSignatures.add(logicalModuleIdFromReference(ref));
      }
    }
    const allowedEngineIdentityPath =
      options.expectedEngineExecutablePath ?? engineProcess.exe;
    for (const mapPath of engineRefs.value.mapPaths) {
      if (
        !isAllowedMapPath(
          mapPath,
          options.allowedEngineMaps,
          allowedEngineIdentityPath,
        )
      ) {
        unexpectedMapping = true;
      }
      if (isEngineReferenceTarget(mapPath)) {
        engineSignatures.add(logicalModuleIdFromReference(mapPath));
      }
    }

    const serviceModuleIds = new Set<SafeLogicalId>();
    let linkedImport = false;
    let envUnverifiable = false;

    const applyServiceReferences = (
      serviceProcess: ProcessSnapshot,
      refs: ProcessReferences,
      requiredService: boolean,
    ): boolean => {
      if (refs.fdTruncated) fdTruncated = true;
      let serviceHasEngineRef = false;
      for (const ref of refs.references) {
        if (isEngineReferenceTarget(ref)) {
          serviceHasEngineRef = true;
          linkedImport = true;
          serviceModuleIds.add(logicalModuleIdFromReference(ref));
        }
      }
      for (const mapPath of refs.mapPaths) {
        if (
          !isAllowedMapPath(
            mapPath,
            options.allowedServiceMaps,
            options.expectedServiceExecutablePath,
          )
        ) {
          unexpectedMapping = true;
        }
        if (isEngineReferenceTarget(mapPath)) {
          serviceHasEngineRef = true;
          linkedImport = true;
          serviceModuleIds.add(logicalModuleIdFromReference(mapPath));
        }
      }
      const serviceLike =
        requiredService ||
        serviceProcess.isServiceMarker ||
        serviceHasEngineRef;
      return serviceLike;
    };

    for (const serviceProcess of explicitServiceCandidates) {
      if (timeoutExpired(deadlineAt)) return mapIoFailure('timeout');
      const servicePidDir = path.resolve(procReal.value, serviceProcess.pid);
      const serviceRefs = await gatherProcessReferences(
        servicePidDir,
        procReal.value,
        deadlineAt,
        options.maxFdsPerProcess,
        false,
      );
      if (!serviceRefs.ok) return mapIoFailure(serviceRefs.reason);
      const requiredService = serviceProcess.pid === configuredService?.pid;
      applyServiceReferences(serviceProcess, serviceRefs.value, true);
      if (requiredService || serviceProcess.isServiceMarker) {
        const serviceEnv = await readProcessEnviron(
          servicePidDir,
          procReal.value,
          deadlineAt,
        );
        if (!serviceEnv.ok) return mapIoFailure(serviceEnv.reason);
        if (environmentHasModification(serviceEnv.value)) envModified = true;
      }
    }

    for (const otherProcess of nonEngine) {
      if (explicitServicePids.has(otherProcess.pid)) continue;
      if (timeoutExpired(deadlineAt)) return mapIoFailure('timeout');
      const otherPidDir = path.resolve(procReal.value, otherProcess.pid);
      const refs = await gatherProcessReferences(
        otherPidDir,
        procReal.value,
        deadlineAt,
        options.maxFdsPerProcess,
        true,
      );
      if (!refs.ok) continue;
      const hasEngineRef =
        refs.value.references.some((ref) => isEngineReferenceTarget(ref)) ||
        refs.value.mapPaths.some((mapPath) => isEngineReferenceTarget(mapPath));
      if (!hasEngineRef) continue;
      const serviceLike = applyServiceReferences(otherProcess, refs.value, false);
      if (!serviceLike) continue;
      if (otherProcess.cmdlineUnreadable) {
        envUnverifiable = true;
        continue;
      }
      const env = await readProcessEnviron(
        otherPidDir,
        procReal.value,
        deadlineAt,
      );
      if (!env.ok) {
        envUnverifiable = true;
        continue;
      }
      if (environmentHasModification(env.value)) envModified = true;
    }

    const importedModuleIds = [...serviceModuleIds].sort();
    const separateProcess =
      engineProcess.pid !== String(process.pid) &&
      !engineProcess.isServiceMarker &&
      configuredService?.pid !== engineProcess.pid;
    const unmodified =
      separateProcess &&
      !engineFlags.preloadInjection &&
      !envModified &&
      !unexpectedMapping &&
      !envUnverifiable &&
      !fdTruncated;
    const wireContractOnly =
      separateProcess &&
      !linkedImport &&
      !engineFlags.embeddedMode &&
      !engineFlags.preloadInjection &&
      !envModified &&
      !unexpectedMapping &&
      !envUnverifiable &&
      !fdTruncated;
    const launchDigest = stableDigest({
      engine: 'gnosis',
      engineFound: true,
      engineCount: engineMatches.length,
      separateProcess,
      unmodified,
      linkedImport,
      wireContractOnly,
      importedModuleIds,
      engineSignatures: [...engineSignatures].sort(),
      engineFlags: [...engineFlags.safeFlags].sort(),
      envModified,
      unexpectedMapping,
      envUnverifiable,
      fdTruncated,
    });
    const inspection: ProcessLaunchInspection = {
      __brand: 'ProcessLaunchInspection',
      engine: 'gnosis',
      separateProcess,
      unmodified,
      linkedImport,
      importedModuleIds,
      wireContractOnly,
      launchDigest,
    };
    const bytes = serializeByteLength(inspection);
    if (bytes === undefined) {
      return refuse<ProcessLaunchInspection>('internal_error', { field: 'evidence' });
    }
    if (bytes > JSON_REQUEST_BODY_BYTES_MAX) {
      return refuse<ProcessLaunchInspection>('payload_too_large', { field: 'evidence' });
    }
    return ok(deepFreeze(inspection));
  } catch {
    return refuse<ProcessLaunchInspection>('internal_error', { field: 'evidence' });
  }
}

const LICENSE_FILE_CANDIDATES = [
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
  'COPYING',
  'COPYING.md',
  'COPYING.txt',
] as const;
const NOTICE_FILE_CANDIDATES = ['NOTICE', 'NOTICE.md', 'NOTICE.txt'] as const;
const SOURCE_OFFER_FILE_CANDIDATES = [
  'SOURCE_OFFER',
  'SOURCE_OFFER.md',
  'SOURCE_OFFER.txt',
  'SOURCE-OFFER',
  'SOURCE-OFFER.md',
  'SOURCE-OFFER.txt',
  'source-offer',
  'source-offer.md',
  'source-offer.txt',
  'source_offer',
  'source_offer.md',
  'source_offer.txt',
  'WRITTEN_SOURCE_OFFER',
  'WRITTEN_SOURCE_OFFER.md',
  'WRITTEN_SOURCE_OFFER.txt',
  'written-source-offer',
  'offer',
  'offer.md',
  'offer.txt',
] as const;

function refFileCandidates(ref: string): readonly string[] {
  return [ref, `${ref}.md`, `${ref}.txt`];
}

async function readFirstExistingCandidate(
  baseReal: string,
  candidateNames: readonly string[],
  maxBytes: number,
  deadlineAt: number,
): Promise<Result<{ readonly name: string; readonly bytes: Buffer } | undefined>> {
  for (const candidate of candidateNames) {
    if (timeoutExpired(deadlineAt)) return failure('timeout');
    const target = path.resolve(baseReal, candidate);
    const contained = await realpathContained(baseReal, target);
    if (!contained.ok) {
      if (contained.reason === 'missing') continue;
      return contained;
    }
    const read = await readBoundedRegularFile(
      contained.value,
      maxBytes,
      deadlineAt,
      baseReal,
    );
    if (!read.ok) {
      if (read.reason === 'missing') continue;
      return read;
    }
    return { ok: true, value: { name: candidate, bytes: read.value } };
  }
  return { ok: true, value: undefined };
}

function normalizeLicenseText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .toLowerCase()
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

const CANONICAL_AGPL30_NORMALIZED_SHA256 =
  '46cda3cdf6a0b813c56040446c8d78f7cfe5a858621d57de94620a0577c388de';
const CANONICAL_AGPL30_BODY_SHA256 =
  '2246d168c2165e9b6086eea96e0e1f2c76beebb4f5190f44c127e9ee29ed5d4c';

const REQUIRED_AGPL30_SECTION_TITLES: readonly string[] = [
  'preamble',
  'terms and conditions',
  '0. definitions',
  '1. source code',
  '2. basic permissions',
  '3. protecting users\' legal rights from anti-circumvention law',
  '4. conveying verbatim copies',
  '5. conveying modified source versions',
  '6. conveying non-source forms',
  '7. additional terms',
  '8. termination',
  '9. acceptance not required for having copies',
  '10. automatic licensing of downstream recipients',
  '11. patents',
  '12. no surrender of others\' freedom',
  '13. remote network interaction',
  '14. revised versions of this license',
  '15. disclaimer of warranty',
  '16. limitation of liability',
  '17. interpretation of sections 15 and 16',
  'end of terms and conditions',
];

function isAgpl30LicenseText(text: string): boolean {
  const normalized = normalizeLicenseText(text);
  const header = normalized.slice(0, 2048);
  if (!header.includes('gnu affero general public license')) return false;
  if (!/version\s+3\b/.test(header)) return false;
  const endIndex = normalized.indexOf('end of terms and conditions');
  if (endIndex < 0) return false;
  let previousIndex = -1;
  for (const title of REQUIRED_AGPL30_SECTION_TITLES) {
    const index = normalized.indexOf(title, previousIndex + 1);
    if (index < 0) return false;
    previousIndex = index;
  }
  const conflictingLicense =
    /\b(?:mit license|apache license|bsd license|mozilla public license|proprietary license|all rights reserved)\b/.test(
      normalized,
    );
  if (conflictingLicense) return false;
  if (normalized.includes('permission is hereby granted, free of charge')) return false;
  const fullHash = sha256Hex(normalized);
  const bodyHash = sha256Hex(
    normalized.slice(0, endIndex + 'end of terms and conditions'.length),
  );
  return (
    fullHash === CANONICAL_AGPL30_NORMALIZED_SHA256 ||
    bodyHash === CANONICAL_AGPL30_BODY_SHA256
  );
}

function isMeaningfulNoticeText(text: string): boolean {
  const trimmed = text.trim();
  if (utf8ByteLength(trimmed) < 32) return false;
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) return false;
  const copyrightLine = lines.find((line) =>
    /^copyright\s*(?:\(c\)|©)?\s*\d{4}\s+\S+/i.test(line),
  );
  if (copyrightLine === undefined) return false;
  if (
    !lines.some(
      (line) =>
        line !== copyrightLine &&
        /(?:agpl-3\.0-only|gnu affero general public license|licen[cs]e|notice|product|software)/i.test(
          line,
        ),
    )
  ) {
    return false;
  }
  return /notice|zodiac|product|software/i.test(trimmed);
}

function isMeaningfulSourceOfferText(text: string): boolean {
  const trimmed = text.trim();
  if (utf8ByteLength(trimmed) < 64) return false;
  if (!/[.:]/.test(trimmed)) return false;
  if (!/\bsource\b/i.test(trimmed)) return false;
  return (
    /\bwritten\s+source\s+offer\s*:\s*[^.\n]*\b(?:is|are|will|can|may|provides?|contact|write|see)\b/i.test(
      trimmed,
    ) ||
    /\bcorresponding\s+source\s+(?:code\s+)?is\s+(?:available|provided|offered)\b/i.test(
      trimmed,
    ) ||
    /\bsource\s+(?:code\s+)?is\s+(?:available|provided|offered)\b/i.test(trimmed) ||
    /\bwe\s+(?:provide|offer)\b[\s\S]{0,80}\bsource\b/i.test(trimmed)
  );
}

function mapNoticeFailure<T>(reason: FailureReason): Outcome<T> {
  if (reason === 'too_large' || reason === 'timeout') {
    return mapIoFailure<T>(reason, 'evidence');
  }
  return refuse<T>('internal_error', { field: 'evidence' });
}

export async function verifyNoticeAndSourceOfferFromFilesystem(
  options: ResolvedFilesystemProcessEvidenceOptions,
  input: { readonly noticeRef?: string; readonly sourceOfferRef?: string },
  deadlineAt: number = Date.now() + options.timeoutMs,
): Promise<Outcome<NoticeSourceOfferEvidence>> {
  try {
    if (timeoutExpired(deadlineAt)) return mapIoFailure('timeout');
    const snapshot = safeObjectSnapshot(input);
    if (snapshot === undefined) {
      return refuse<NoticeSourceOfferEvidence>('validation_error', { field: 'noticeRef' });
    }
    for (const key of Object.keys(snapshot)) {
      if (key !== 'noticeRef' && key !== 'sourceOfferRef') {
        const field = isSafeField(key) ? key : 'evidence';
        return refuse<NoticeSourceOfferEvidence>('validation_error', { field });
      }
    }
    const noticeRefRaw = snapshot.noticeRef;
    if (noticeRefRaw !== undefined && !isSafeLogicalRef(noticeRefRaw)) {
      return refuse<NoticeSourceOfferEvidence>('validation_error', { field: 'noticeRef' });
    }
    const sourceOfferRefRaw = snapshot.sourceOfferRef;
    if (sourceOfferRefRaw !== undefined && !isSafeLogicalRef(sourceOfferRefRaw)) {
      return refuse<NoticeSourceOfferEvidence>('validation_error', {
        field: 'sourceOfferRef',
      });
    }
    const noticeRef = noticeRefRaw as string | undefined;
    const sourceOfferRef = sourceOfferRefRaw as SafeLogicalRef | undefined;

    const noticeRootResult = await resolveRootDirectory(options.noticeRoot);
    if (!noticeRootResult.ok) return mapNoticeFailure(noticeRootResult.reason);
    const sourceRootResult =
      options.sourceOfferRoot === options.noticeRoot
        ? noticeRootResult
        : await resolveRootDirectory(options.sourceOfferRoot);
    if (!sourceRootResult.ok) return mapNoticeFailure(sourceRootResult.reason);

    const licenseRead = await readFirstExistingCandidate(
      noticeRootResult.value,
      LICENSE_FILE_CANDIDATES,
      options.maxFileBytes,
      deadlineAt,
    );
    if (!licenseRead.ok) return mapNoticeFailure(licenseRead.reason);
    if (licenseRead.value === undefined) {
      return refuse<NoticeSourceOfferEvidence>('licence_boundary_violation', {
        field: 'notice',
      });
    }
    const licenseText = licenseRead.value.bytes.toString('utf8');
    if (!isAgpl30LicenseText(licenseText)) {
      return refuse<NoticeSourceOfferEvidence>('licence_boundary_violation', {
        field: 'licence',
      });
    }

    const noticeRead = await readFirstExistingCandidate(
      noticeRootResult.value,
      noticeRef !== undefined ? refFileCandidates(noticeRef) : NOTICE_FILE_CANDIDATES,
      options.maxFileBytes,
      deadlineAt,
    );
    if (!noticeRead.ok) return mapNoticeFailure(noticeRead.reason);
    if (noticeRead.value === undefined) {
      return refuse<NoticeSourceOfferEvidence>('licence_boundary_violation', {
        field: noticeRef !== undefined ? 'noticeRef' : 'notice',
      });
    }
    const noticeText = noticeRead.value.bytes.toString('utf8');
    if (!isMeaningfulNoticeText(noticeText)) {
      return refuse<NoticeSourceOfferEvidence>('licence_boundary_violation', {
        field: noticeRef !== undefined ? 'noticeRef' : 'notice',
      });
    }

    const sourceOfferRead = await readFirstExistingCandidate(
      sourceRootResult.value,
      sourceOfferRef !== undefined
        ? refFileCandidates(sourceOfferRef)
        : SOURCE_OFFER_FILE_CANDIDATES,
      options.maxFileBytes,
      deadlineAt,
    );
    if (!sourceOfferRead.ok) return mapNoticeFailure(sourceOfferRead.reason);
    if (sourceOfferRead.value === undefined) {
      return refuse<NoticeSourceOfferEvidence>('licence_boundary_violation', {
        field: sourceOfferRef !== undefined ? 'sourceOfferRef' : 'sourceOffer',
      });
    }
    const sourceOfferText = sourceOfferRead.value.bytes.toString('utf8');
    if (!isMeaningfulSourceOfferText(sourceOfferText)) {
      return refuse<NoticeSourceOfferEvidence>('licence_boundary_violation', {
        field: 'sourceOffer',
      });
    }

    const licenseDigest = sha256Hex(normalizeLicenseText(licenseText));
    const noticeDigest = sha256Hex(noticeText);
    const noticeEvidenceDigest = stableDigest({
      licence: 'AGPL-3.0-only',
      licenseDigest,
      noticeDigest,
    });
    const sourceOfferEvidenceDigest = sha256Hex(sourceOfferText);
    const matchedSourceOfferRef = sourceOfferRef;
    const evidenceDigest = stableDigest({
      licence: 'AGPL-3.0-only',
      noticeEvidenceDigest,
      sourceOfferEvidenceDigest,
      sourceOfferRef: matchedSourceOfferRef ?? null,
    });
    const evidence: NoticeSourceOfferEvidence = {
      __brand: 'NoticeSourceOfferEvidence',
      licence: 'AGPL-3.0-only',
      noticePresent: true,
      noticeEvidenceDigest,
      sourceOfferPresent: true,
      ...(matchedSourceOfferRef !== undefined
        ? { sourceOfferRef: matchedSourceOfferRef }
        : {}),
      sourceOfferEvidenceDigest,
      evidenceDigest,
    };
    const bytes = serializeByteLength(evidence);
    if (bytes === undefined) {
      return refuse<NoticeSourceOfferEvidence>('internal_error', { field: 'evidence' });
    }
    if (bytes > JSON_REQUEST_BODY_BYTES_MAX) {
      return refuse<NoticeSourceOfferEvidence>('payload_too_large', { field: 'evidence' });
    }
    return ok(deepFreeze(evidence));
  } catch {
    return refuse<NoticeSourceOfferEvidence>('internal_error', { field: 'evidence' });
  }
}
