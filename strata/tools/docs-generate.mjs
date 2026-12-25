#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  loadCanonical,
  renderGeneratedViews,
  renderBlock,
  injectBlock,
  generatedDir,
  targetDocuments,
} from './canonical.mjs';

const c = loadCanonical();
const outDir = generatedDir();
fs.mkdirSync(outDir, { recursive: true });

const views = renderGeneratedViews(c);
for (const [name, content] of Object.entries(views)) {
  fs.writeFileSync(path.join(outDir, name), content, 'utf8');
}

const block = renderBlock(c);
let touched = 0;
for (const file of targetDocuments()) {
  const before = fs.readFileSync(file, 'utf8');
  const after = injectBlock(before, block, c.layout);
  if (after !== before) {
    fs.writeFileSync(file, after, 'utf8');
    touched += 1;
  }
}

console.log(`generated ${Object.keys(views).length} canonical views; updated ${touched} L1/L2 documents`);
