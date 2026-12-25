import type { CatalogItemKind } from '../ports/catalog-port.ts';

export interface MatchableRow {
  readonly kind: CatalogItemKind;
  readonly itemId: string;
  readonly revision: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly embedding?: readonly number[];
}

export interface MatchOptions {
  readonly text?: string;
  readonly embedding?: readonly number[];
  readonly kinds?: readonly CatalogItemKind[];
  readonly itemId?: string;
  readonly offset: number;
  readonly limit: number;
}

function payloadContainsText(payload: Readonly<Record<string, unknown>>, needle: string): boolean {
  const lowerNeedle = needle.toLowerCase();
  const stack: unknown[] = [payload];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || value === undefined) continue;
    if (typeof value === 'string') {
      if (value.toLowerCase().includes(lowerNeedle)) return true;
      continue;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      if (String(value).toLowerCase().includes(lowerNeedle)) return true;
      continue;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) stack.push(value[i]);
      continue;
    }
    if (typeof value === 'object') {
      for (const nested of Object.values(value as Record<string, unknown>)) stack.push(nested);
    }
  }
  return false;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function matchAndPaginate<T extends MatchableRow>(
  rows: readonly T[],
  options: MatchOptions,
): { readonly items: readonly T[]; readonly total: number } {
  const kindSet = options.kinds && options.kinds.length > 0 ? new Set(options.kinds) : null;
  let candidates: T[] = [];
  for (const row of rows) {
    if (kindSet && !kindSet.has(row.kind)) continue;
    if (options.itemId !== undefined && row.itemId !== options.itemId) continue;
    if (options.text !== undefined && !payloadContainsText(row.payload, options.text)) continue;
    if (options.embedding !== undefined && row.embedding === undefined) continue;
    candidates.push(row);
  }
  if (options.embedding !== undefined) {
    const queryVec = options.embedding;
    const scored = candidates.map((row) => ({
      row,
      score: cosineSimilarity(queryVec, row.embedding ?? []),
    }));
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.row.kind !== b.row.kind) return a.row.kind < b.row.kind ? -1 : 1;
      if (a.row.itemId !== b.row.itemId) return a.row.itemId < b.row.itemId ? -1 : 1;
      return 0;
    });
    candidates = scored.map((entry) => entry.row);
  } else {
    candidates.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
      if (a.itemId !== b.itemId) return a.itemId < b.itemId ? -1 : 1;
      return 0;
    });
  }
  const total = candidates.length;
  const start = options.offset;
  const end = Math.min(total, start + options.limit);
  const page = start >= total ? [] : candidates.slice(start, end);
  return { items: page, total };
}
