#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  repoRoot,
  loadCanonical,
  renderGeneratedViews,
  renderBlock,
  injectBlock,
  generatedDir,
  targetDocuments,
  allCorpusMarkdown,
} from './canonical.mjs';

const errors = [];
const warnings = [];
const err = (m) => errors.push(m);
const warn = (m) => warnings.push(m);

const c = loadCanonical();
const { layout, contracts, refusals, limits, registry, decisions } = c;

// --- canonical integrity -------------------------------------------------
const decisionIds = new Set(decisions.decisions.map((d) => d.id));
const decisionStatus = new Map(decisions.decisions.map((d) => [d.id, d.status]));
if (decisionIds.size !== decisions.decisions.length) err('duplicate decision id in decisions.json');

if (refusals.refusals.length !== new Set(refusals.refusals.map((r) => r.name)).size)
  err('duplicate refusal name in refusals.json');
if (limits.limits.length !== new Set(limits.limits.map((l) => l.key)).size)
  err('duplicate limit key in limits.json');

const compNames = new Set(registry.components.map((x) => x.name));
if (compNames.size !== registry.components.length) err('duplicate component name in registry.json');
const prefixes = new Set(registry.components.map((x) => x.prefix));
if (prefixes.size !== registry.components.length) err('duplicate component prefix in registry.json');

const comp = new Map(registry.components.map((x) => [x.name, x]));
for (const component of registry.components) {
  for (const dep of component.dependencies) {
    if (!comp.has(dep)) err(`component ${component.name} depends on unknown component ${dep}`);
    else if (comp.get(dep).wave >= component.wave)
      err(`component ${component.name} (wave ${component.wave}) must have wave greater than dependency ${dep} (wave ${comp.get(dep).wave})`);
  }
  for (const port of component.provides) {
    const p = contracts.providerPorts.find((x) => x.id === port);
    if (!p) err(`component ${component.name} provides unregistered port ${port}`);
    else if (p.owner !== component.name) err(`component ${component.name} provides ${port}, owned by ${p.owner}`);
  }
  for (const port of component.consumes) {
    if (!contracts.providerPorts.some((x) => x.id === port))
      err(`component ${component.name} consumes unregistered port ${port}`);
  }
}
for (const port of contracts.providerPorts) {
  if (!comp.has(port.owner)) err(`provider port ${port.id} owner unknown: ${port.owner}`);
}

// acyclic dependency graph (DFS)
{
  const state = new Map();
  const visit = (name, trail) => {
    const s = state.get(name) ?? 0;
    if (s === 2) return;
    if (s === 1) {
      err(`dependency cycle: ${[...trail, name].join(' -> ')}`);
      return;
    }
    state.set(name, 1);
    for (const dep of comp.get(name)?.dependencies ?? []) visit(dep, [...trail, name]);
    state.set(name, 2);
  };
  for (const component of registry.components) visit(component.name, []);
}

for (const l of limits.limits) {
  if (l.status === 'pending' && (!l.decision || !decisionIds.has(l.decision)))
    err(`pending limit ${l.key} must reference a canonical pending decision`);
  if (l.decision && decisionIds.has(l.decision) && decisionStatus.get(l.decision) !== 'pending' && l.status === 'pending')
    err(`limit ${l.key} marked pending but decision ${l.decision} is not pending`);
}

const avIds = new Set(registry.attackVectors.map((a) => a.id));
if (avIds.size !== registry.attackVectors.length) err('duplicate AV id in registry.json');
const batIds = new Set();
for (const b of registry.e2eBatteries) {
  if (batIds.has(b.id)) err(`duplicate battery id ${b.id}`);
  batIds.add(b.id);
  for (const v of b.vectors) if (!avIds.has(v)) err(`battery ${b.id} references unknown vector ${v}`);
}
for (const av of registry.attackVectors) {
  for (const o of av.owners) if (!compNames.has(o)) err(`vector ${av.id} has unknown owner ${o}`);
}

// --- generated views and injected blocks --------------------------------
const views = renderGeneratedViews(c);
for (const [name, content] of Object.entries(views)) {
  const file = path.join(generatedDir(), name);
  if (!fs.existsSync(file)) err(`missing generated view strata/canonical/generated/${name} — run docs-generate`);
  else if (fs.readFileSync(file, 'utf8') !== content)
    err(`stale generated view strata/canonical/generated/${name} — run docs-generate`);
}

const block = renderBlock(c);
for (const file of targetDocuments()) {
  const rel = path.relative(repoRoot, file);
  const text = fs.readFileSync(file, 'utf8');
  const begin = layout.generatedBlockBegin;
  const end = layout.generatedBlockEnd;
  if (!text.includes(begin) || !text.includes(end)) {
    err(`${rel}: missing generated canonical-reference block — run docs-generate`);
    continue;
  }
  try {
    if (injectBlock(text, block, layout) !== text)
      err(`${rel}: stale generated canonical-reference block — run docs-generate`);
  } catch (e) {
    err(`${rel}: ${e.message}`);
  }
}

// --- required component documents ----------------------------------------
for (const component of registry.components) {
  const dir = path.join(repoRoot, 'strata', 'L2', component.name);
  for (const doc of layout.requiredL2Documents) {
    const file = path.join(dir, doc);
    if (!fs.existsSync(file)) err(`missing component document strata/L2/${component.name}/${doc}`);
    else if (fs.readFileSync(file, 'utf8').trim().length < 200)
      err(`strata/L2/${component.name}/${doc} is suspiciously short`);
  }
  for (const doc of layout.requiredL3Documents) {
    const file = path.join(dir, 'L3', doc);
    if (!fs.existsSync(file)) err(`missing component document strata/L2/${component.name}/L3/${doc}`);
    else if (fs.readFileSync(file, 'utf8').trim().length < 200)
      err(`strata/L2/${component.name}/L3/${doc} is suspiciously short`);
  }
}

// --- corpus checks -------------------------------------------------------
const corpusFiles = allCorpusMarkdown();

const retired = registry.retiredTokens.map((t) => t.token.toLowerCase());
for (const file of corpusFiles) {
  const rel = path.relative(repoRoot, file);
  const text = fs.readFileSync(file, 'utf8');
  const lower = text.toLowerCase();
  for (let i = 0; i < retired.length; i++) {
    if (lower.includes(retired[i])) {
      const token = registry.retiredTokens[i].token;
      err(`${rel}: contains retired token "${token}"`);
    }
  }
}

const pendingRe = /Pending architectural decision (D-\d{2})/g;
for (const file of corpusFiles) {
  const rel = path.relative(repoRoot, file);
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(pendingRe)) {
    const id = m[1];
    if (!decisionIds.has(id)) err(`${rel}: marker references unknown decision ${id}`);
    else if (decisionStatus.get(id) !== 'pending')
      err(`${rel}: stale pending marker for ${id} (status: ${decisionStatus.get(id)})`);
  }
}

// case ID validity, ownership, definitions and integration-review coverage
const caseIdRe = /\b([A-Z]{2,4})-(IT|UT)-(\d{2,3})\b/g;
for (const file of corpusFiles) {
  const rel = path.relative(repoRoot, file);
  const text = fs.readFileSync(file, 'utf8');
  const parts = rel.split(path.sep);
  const compDir = parts[1] === 'L2' && parts[2] ? parts[2] : null;
  for (const m of text.matchAll(caseIdRe)) {
    const [id, prefix] = [m[0], m[1]];
    if (!prefixes.has(prefix)) err(`${rel}: case id ${id} uses unregistered prefix ${prefix}`);
    const owner = [...comp.values()].find((x) => x.prefix === prefix)?.name;
    if (compDir && owner && compDir !== owner)
      err(`${rel}: case id ${id} uses prefix ${prefix}, owned by ${owner}`);
  }
}

const componentCase = new Map();
for (const component of registry.components) {
  const dir = path.join(repoRoot, 'strata', 'L2', component.name);
  const itFile = path.join(dir, 'integration-cases.md');
  const utFile = path.join(dir, 'L3', 'unit-tests.md');
  if (!fs.existsSync(itFile) || !fs.existsSync(utFile)) continue;
  const itText = fs.readFileSync(itFile, 'utf8');
  const utText = fs.readFileSync(utFile, 'utf8');
  const itSet = new Set();
  const utSet = new Set();
  for (const line of itText.split('\n')) {
    const m = line.match(new RegExp(`^(?:#{1,6}\\s+.*?|\\s*\\|\\s*\`?)(${component.prefix}-IT-\\d{2,3})\\b`));
    if (m) {
      if (itSet.has(m[1])) err(`strata/L2/${component.name}/integration-cases.md: duplicate definition ${m[1]}`);
      itSet.add(m[1]);
    }
  }
  for (const line of utText.split('\n')) {
    const m = line.match(new RegExp(`^(?:#{1,6}\\s+.*?|\\s*\\|\\s*\`?)(${component.prefix}-UT-\\d{2,3})\\b`));
    if (m) {
      if (utSet.has(m[1])) err(`strata/L2/${component.name}/L3/unit-tests.md: duplicate definition ${m[1]}`);
      utSet.add(m[1]);
    }
  }
  if (!/Integration-test review/i.test(utText))
    err(`strata/L2/${component.name}/L3/unit-tests.md: missing Integration-test review section`);
  for (const id of itSet) {
    if (!utText.includes(id))
      err(`strata/L2/${component.name}/L3/unit-tests.md: integration-test review misses ${id}`);
  }
  const malformedRe = new RegExp(`\\b${component.prefix}-\\d{2,3}\\b`, 'g');
  for (const file of corpusFiles) {
    if (!file.startsWith(dir + path.sep)) continue;
    const rel = path.relative(repoRoot, file);
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(malformedRe))
      err(`${rel}: malformed case id ${m[0]} (expected ${component.prefix}-IT-nn or ${component.prefix}-UT-nn)`);
    for (const m of text.matchAll(caseIdRe)) {
      const [id, kind] = [m[0], m[2]];
      if (!id.startsWith(component.prefix + '-')) continue;
      if (kind === 'IT' && !itSet.has(id))
        err(`${rel}: undefined integration case id ${id}`);
      if (kind === 'UT' && !utSet.has(id))
        err(`${rel}: undefined unit case id ${id}`);
    }
  }
  componentCase.set(component.name, { itSet, utSet });
}

// pending decisions affecting a component must be marked in its documents,
// including its interface and L3 design bodies
for (const decision of decisions.decisions) {
  if (decision.status !== 'pending') continue;
  for (const name of decision.affected) {
    if (!comp.has(name)) continue;
    const dir = path.join(repoRoot, 'strata', 'L2', name);
    if (!fs.existsSync(dir)) continue;
    const marker = `Pending architectural decision ${decision.id}`;
    let found = false;
    const walk = (d) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith('.md')) {
          if (fs.readFileSync(full, 'utf8').includes(marker)) found = true;
        }
      }
    };
    walk(dir);
    if (!found)
      err(`strata/L2/${name}/**: missing pending marker "${marker}" for affected component`);
    for (const required of ['interface.md', 'L3/design.md']) {
      const file = path.join(dir, required);
      if (fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes(marker))
        err(`strata/L2/${name}/${required}: missing pending marker "${marker}"`);
    }
  }
}

// pending_decision_D-xx literals must reference a currently pending decision
for (const file of corpusFiles) {
  const rel = path.relative(repoRoot, file);
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(/pending_decision_(D-\d{2})/g)) {
    const id = m[1];
    if (!decisionIds.has(id)) err(`${rel}: literal references unknown decision ${id}`);
    else if (decisionStatus.get(id) !== 'pending')
      err(`${rel}: stale pending_decision literal for ${id} (status: ${decisionStatus.get(id)})`);
  }
}

// backticked limit-like tokens must be canonical limit keys
const canonicalLimitKeys = new Set(limits.limits.map((l) => l.key));
const limitLikeRe = /`([a-z][a-z0-9_]+_(?:max|min|seconds|days|bytes|rows|minute))`/g;
for (const file of corpusFiles) {
  const rel = path.relative(repoRoot, file);
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(limitLikeRe)) {
    if (!canonicalLimitKeys.has(m[1]))
      err(`${rel}: limit-like token "${m[1]}" is not a canonical limit key`);
  }
}

// duplicate long lines warning ratchet
const longLineSeen = new Map();
for (const file of corpusFiles) {
  const rel = path.relative(repoRoot, file);
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (t.length >= 180) {
      const set = longLineSeen.get(t) ?? new Set();
      set.add(rel);
      longLineSeen.set(t, set);
    }
  }
}
const dupLong = [...longLineSeen.entries()].filter(([, set]) => set.size > 1);
const DUP_LONG_BUDGET = 5;
if (dupLong.length > DUP_LONG_BUDGET) {
  warn(`duplicated long lines across documents: ${dupLong.length} (ratchet budget ${DUP_LONG_BUDGET}) — reference canonical source instead`);
}

const warningsOut = warnings.length ? `\nWarnings (${warnings.length}):\n- ${warnings.join('\n- ')}` : '';
if (errors.length) {
  console.error(`docs-lint: ${errors.length} error(s)\n- ${errors.join('\n- ')}${warningsOut}`);
  process.exit(1);
}
console.log(`docs-lint: 0 errors${warnings.length ? `, ${warnings.length} warning(s)` : ''}${warningsOut}`);
