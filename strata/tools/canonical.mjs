import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '..', '..');

export function canonicalDir() {
  return path.join(repoRoot, 'strata', 'canonical');
}

export function generatedDir() {
  return path.join(canonicalDir(), 'generated');
}

export function loadJson(name) {
  const file = path.join(canonicalDir(), name);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function loadCanonical() {
  const layout = loadJson('layout.json');
  const contracts = loadJson('contracts.json');
  const refusals = loadJson('refusals.json');
  const limits = loadJson('limits.json');
  const registry = loadJson('registry.json');
  const decisions = loadJson('decisions.json');
  return { layout, contracts, refusals, limits, registry, decisions };
}

function table(headers, rows) {
  const esc = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`),
  ].join('\n');
}

export function renderGeneratedViews(c) {
  const { contracts, refusals, limits, registry, decisions } = c;
  const views = {};

  const portLines = contracts.providerPorts.map(
    (p) => `- \`${p.id}\` — owner \`${p.owner}\` — ${p.purpose}`,
  );
  views['contracts.md'] = [
    '# Canonical contracts (generated)',
    '',
    '_Generated from `strata/canonical/contracts.json`; do not hand-edit._',
    '',
    `- Product: **${contracts.product.name}** — licence ${contracts.product.licence}`,
    `- Managed service: ${contracts.product.managedService}; self-instantiated parity: ${contracts.product.selfInstantiatedParity}`,
    `- Gnosis seam: ${contracts.product.gnosisProcessSeam}`,
    `- Encryption levels: ${Object.keys(contracts.encryptionLevels).map((k) => `\`${k}\``).join(', ')}`,
    `- Publication states: ${contracts.publication.states.map((s) => `\`${s}\``).join(', ')}; one-way: ${contracts.publication.oneWay}; exit: ${contracts.publication.exit}`,
    `- Visibility tiers: ${contracts.visibility.tiers.map((t) => `\`${t}\``).join(', ')}`,
    `- Tenancy: ${contracts.tenancy.unit}; isolation: ${contracts.tenancy.isolation}`,
    `- Backup substrate: ${contracts.backup.substrate} (${contracts.backup.repositoryFormat} format)`,
    `- Catalog: ${contracts.catalog.store}`,
    `- Sync: ${contracts.gnosisSync.exportRoute}; feed: ${contracts.gnosisSync.changeFeed}`,
    `- Discovery: ${contracts.discovery.plane} — ${contracts.discovery.role}`,
    '',
    '## Provider ports',
    '',
    ...portLines,
    '',
  ].join('\n');

  views['refusals.md'] = [
    '# Canonical refusals (generated)',
    '',
    '_Generated from `strata/canonical/refusals.json`; do not hand-edit._',
    '',
    table(
      ['Name', 'Phase', 'HTTP', 'Summary', 'Owners'],
      refusals.refusals.map((r) => [
        `\`${r.name}\``,
        r.phase,
        r.httpStatus,
        r.summary,
        r.owners.join(', '),
      ]),
    ),
    '',
  ].join('\n');

  views['limits.md'] = [
    '# Canonical limits (generated)',
    '',
    '_Generated from `strata/canonical/limits.json`; do not hand-edit._',
    '',
    table(
      ['Key', 'Phase', 'Value', 'Unit', 'Status', 'Decision', 'Note'],
      limits.limits.map((l) => [
        `\`${l.key}\``,
        l.phase,
        l.value === null ? (l.status === 'pending' ? '(pending)' : '—') : l.value,
        l.unit,
        l.status,
        l.decision ?? '',
        l.note ?? l.source ?? '',
      ]),
    ),
    '',
  ].join('\n');

  views['decisions.md'] = [
    '# Canonical decisions index (generated)',
    '',
    '_Generated from `strata/canonical/decisions.json`; do not hand-edit. Full records live in `strata/L1/decisions.md`._',
    '',
    table(
      ['ID', 'Status', 'Phase', 'Title', 'Affected'],
      decisions.decisions.map((d) => [
        d.id,
        d.status,
        d.phase,
        d.title,
        d.affected.join(', '),
      ]),
    ),
    '',
  ].join('\n');

  views['registry.md'] = [
    '# Canonical registry (generated)',
    '',
    '_Generated from `strata/canonical/registry.json`; do not hand-edit._',
    '',
    '## Components',
    '',
    table(
      ['Component', 'Prefix', 'Wave', 'Depends on', 'Provides', 'Consumes', 'Summary'],
      registry.components.map((c) => [
        c.name,
        c.prefix,
        c.wave,
        c.dependencies.join(', ') || '—',
        c.provides.join(', ') || '—',
        c.consumes.join(', ') || '—',
        c.summary,
      ]),
    ),
    '',
    '## Global attack vectors',
    '',
    table(
      ['ID', 'Title', 'Owners'],
      registry.attackVectors.map((a) => [a.id, a.title, a.owners.join(', ')]),
    ),
    '',
    '## E2E attack batteries',
    '',
    table(
      ['ID', 'Title', 'Vectors'],
      registry.e2eBatteries.map((b) => [b.id, b.title, b.vectors.join(', ')]),
    ),
    '',
    '## Fault points',
    '',
    ...contracts.faultPoints.map((f) => `- \`${f}\``),
    '',
    '## Retired tokens (count)',
    '',
    `- ${registry.retiredTokens.length} retired tokens are enforced by \`docs-lint.mjs\`; names are intentionally not reproduced in this generated view.`,
    '',
  ].join('\n');

  return views;
}

export function renderBlock(c) {
  const { layout, contracts, refusals, limits, registry, decisions } = c;
  const pending = decisions.decisions.filter((d) => d.status === 'pending').map((d) => d.id);
  const pendingLimits = limits.limits.filter((l) => l.status === 'pending').map((l) => `\`${l.key}\``);
  const av = registry.attackVectors.map((a) => a.id);
  const bat = registry.e2eBatteries.map((b) => b.id);
  return [
    layout.generatedBlockBegin,
    '_Generated by `strata/tools/docs-generate.mjs` from `strata/canonical/*.json`. Do not hand-edit._',
    '',
    `- **Product:** ${contracts.product.name} — ${contracts.product.licence}; managed service with self-instantiated parity.`,
    `- **Phases:** P1 (${contracts.phases.P1.status}) — ${contracts.phases.P1.title}; P3 (${contracts.phases.P3.status}).`,
    `- **Phases / components (${registry.components.length}):** ${registry.components.map((x) => `\`${x.name}\` (${x.prefix}, wave ${x.wave})`).join('; ')}.`,
    `- **Pending decisions:** ${pending.join(', ') || 'none'}.`,
    `- **Canonical censuses:** ${refusals.refusals.length} refusals; ${limits.limits.length} limits (pending keys: ${pendingLimits.join(', ') || 'none'}).`,
    `- **Global attack vectors:** ${av[0] ?? '—'}–${av[av.length - 1] ?? '—'} (${av.length}); **batteries:** ${bat[0] ?? '—'}–${bat[bat.length - 1] ?? '—'} (${bat.length}).`,
    `- **Retired tokens:** ${registry.retiredTokens.length} (names are not reproduced here; enforced by \`docs-lint.mjs\`).`,
    layout.generatedBlockEnd,
  ].join('\n');
}

export function injectBlock(text, block, layout) {
  const begin = layout.generatedBlockBegin;
  const end = layout.generatedBlockEnd;
  const bi = text.indexOf(begin);
  const ei = text.indexOf(end);
  if (bi === -1 && ei === -1) {
    const trimmed = text.replace(/\s+$/, '');
    return `${trimmed}\n\n${block}\n`;
  }
  if (bi === -1 || ei === -1 || ei < bi) {
    throw new Error('unbalanced generated canonical-reference block markers');
  }
  const after = text.slice(ei + end.length);
  return `${text.slice(0, bi)}${block}${after}`;
}

export function listMarkdown(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'L3' || entry.name === 'node_modules' || entry.name === '.git') continue;
      out.push(...listMarkdown(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out.sort();
}

export function targetDocuments() {
  return [
    ...listMarkdown(path.join(repoRoot, 'strata', 'L1')),
    ...listMarkdown(path.join(repoRoot, 'strata', 'L2')),
  ];
}

export function allCorpusMarkdown() {
  const roots = [path.join(repoRoot, 'strata', 'L1'), path.join(repoRoot, 'strata', 'L2')];
  return roots.flatMap((r) => {
    const out = [];
    if (!fs.existsSync(r)) return out;
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
      }
    };
    walk(r);
    return out;
  }).sort();
}
