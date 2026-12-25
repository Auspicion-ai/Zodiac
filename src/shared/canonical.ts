import { readFileSync } from 'node:fs';

export interface CanonicalRefusal {
  readonly name: string;
  readonly phase: string;
  readonly httpStatus: number;
  readonly summary: string;
  readonly owners: readonly string[];
}

export interface CanonicalLimit {
  readonly key: string;
  readonly phase: string;
  readonly value: number | null;
  readonly unit: string;
  readonly status: string;
  readonly decision?: string;
  readonly note?: string;
  readonly source?: string;
}

export interface CanonicalDecision {
  readonly id: string;
  readonly status: string;
  readonly phase: string;
  readonly title: string;
  readonly affected: readonly string[];
}

export interface CanonicalContracts {
  readonly product: Readonly<Record<string, unknown>>;
  readonly encryptionLevels: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly providerPorts: readonly {
    readonly id: string;
    readonly owner: string;
    readonly purpose: string;
  }[];
  readonly faultPoints: readonly string[];
  readonly [key: string]: unknown;
}

export interface CanonicalFacts {
  readonly contracts: CanonicalContracts;
  readonly refusals: readonly CanonicalRefusal[];
  readonly limits: readonly CanonicalLimit[];
  readonly decisions: readonly CanonicalDecision[];
  readonly registry: Readonly<Record<string, unknown>>;
  readonly layout: Readonly<Record<string, unknown>>;
}

function loadJson(name: string): unknown {
  const url = new URL(`../../strata/canonical/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as unknown;
}

function loadCanonical(): CanonicalFacts {
  const refusals = loadJson('refusals.json') as { refusals: CanonicalRefusal[] };
  const limits = loadJson('limits.json') as { limits: CanonicalLimit[] };
  const decisions = loadJson('decisions.json') as { decisions: CanonicalDecision[] };
  const contracts = loadJson('contracts.json') as CanonicalContracts;
  const registry = loadJson('registry.json') as Record<string, unknown>;
  const layout = loadJson('layout.json') as Record<string, unknown>;
  return {
    contracts,
    refusals: refusals.refusals,
    limits: limits.limits,
    decisions: decisions.decisions,
    registry,
    layout,
  };
}

export const canonical: CanonicalFacts = loadCanonical();

const refusalByName = new Map(canonical.refusals.map((r) => [r.name, r]));
const limitByKey = new Map(canonical.limits.map((l) => [l.key, l]));

export function getRefusal(name: string): CanonicalRefusal | undefined {
  return refusalByName.get(name);
}

export function getLimit(key: string): CanonicalLimit {
  const limit = limitByKey.get(key);
  if (!limit) throw new Error(`unknown canonical limit: ${key}`);
  return limit;
}

export function getLimitNumber(key: string): number {
  const limit = getLimit(key);
  if (typeof limit.value !== 'number') {
    throw new Error(`canonical limit ${key} has no numeric value (status=${limit.status})`);
  }
  return limit.value;
}

export function hasCanonicalRefusal(name: string): boolean {
  return refusalByName.has(name);
}
