import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as composition from '../../src/backup/composition.ts';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const srcBackupRoot = join(repoRoot, 'src', 'backup');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

const files = sourceFiles(srcBackupRoot).map((full) => ({
  path: relative(repoRoot, full).split(sep).join('/'),
  text: readFileSync(full, 'utf8'),
}));

test('BKP-REV2-08 production adapter guard has no exported bypass and reference adapter is boundary-contained', () => {
  // Composition exports only the fail-closed production entry and guard/gates.
  const exportedKeys = Object.keys(composition).sort();
  assert.deepEqual(exportedKeys, [
    'BACKUP_ADAPTER_RELEASE_GATES',
    'assertProductionRepositoryFactory',
    'createBackupRepositoryService',
  ]);
  assert.equal('allowReferenceAdapter' in composition, false);
  assert.equal('createReferenceBackupRepositoryService' in composition, false);
  assert.equal('BackupRepositoryService' in composition, false);

  const compositionFile = files.find((f) => f.path === 'src/backup/composition.ts');
  assert.ok(compositionFile);
  assert.ok(!compositionFile.text.includes('allowReferenceAdapter'));
  assert.ok(!compositionFile.text.includes('createReferenceBackupRepositoryService'));
  assert.ok(!compositionFile.text.includes('InMemoryResticRepository'));
  assert.ok(compositionFile.text.includes('BACKUP_ADAPTER_RELEASE_GATES'));
  assert.ok(compositionFile.text.includes('assertProductionRepositoryFactory(deps.repositoryFactory)'));

  // Reference adapter construction/capability markers are contained to the
  // adapter module; no service/composition module can silently instantiate it.
  const referenceTokens = [
    'InMemoryResticRepositoryFactory',
    'InMemoryResticRepository',
    'IN_MEMORY_REFERENCE_CAPABILITIES',
  ];
  for (const file of files) {
    if (file.path === 'src/backup/repository/restic-repository.ts') continue;
    for (const token of referenceTokens) {
      assert.ok(
        !file.text.includes(token),
        `${file.path} must not reference reference-adapter token ${token}`,
      );
    }
  }

  // BackupRepositoryService construction is only inside its own module and
  // composition (which calls assertProductionRepositoryFactory first).
  for (const file of files) {
    if (
      file.path === 'src/backup/service/backup-repository-service.ts' ||
      file.path === 'src/backup/composition.ts'
    ) {
      continue;
    }
    assert.ok(
      !file.text.includes('new BackupRepositoryService'),
      `${file.path} must not construct BackupRepositoryService directly`,
    );
  }

  // Declared dependency boundary: only port files may be imported from siblings.
  for (const file of files) {
    const importLines = file.text.split('\n').filter((line) => line.includes('from '));
    for (const line of importLines) {
      if (!line.includes('identity-tenancy') && !line.includes('gnosis-sync')) continue;
      assert.ok(
        line.includes('/ports/'),
        `${file.path} may import sibling types only from declared port files: ${line}`,
      );
    }
  }

  // D-09 release gates remain explicit and tracked.
  assert.deepEqual([...composition.BACKUP_ADAPTER_RELEASE_GATES].sort(), [
    'embedded-rustic-core-adapter',
    's3-compatible-backend-fixture-parity',
    'stock-restic-inspect-restore-oracle',
  ]);
});
