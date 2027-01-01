import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openDatabase } from '../src/db/node.js';
import {
  EXPECTED_WRITE_GUARD_RESULTS,
  runWriteGuardScenarios,
} from './support/write-guard-scenarios.js';

it.each(['memory', 'file'])('enforces all seven write guards with better-sqlite3 (%s)', (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'scopemcp-conformance-'));
  const db = openDatabase(mode === 'memory' ? ':memory:' : join(dir, 'test.db'));
  try {
    expect(runWriteGuardScenarios(db)).toEqual(EXPECTED_WRITE_GUARD_RESULTS);
  } finally {
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('uses driver-neutral writes in shared runtime code', () => {
  const root = join(import.meta.dirname, '../../..');
  const offending: string[] = [];
  for (const group of ['apps', 'packages']) {
    for (const member of readdirSync(join(root, group))) {
      const src = join(root, group, member, 'src');
      for (const path of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
        if (!path.endsWith('.ts') || path.endsWith('.d.ts')) continue;
        if (/\.changes\b/.test(readFileSync(join(src, path), 'utf8')))
          offending.push(join(src, path));
      }
    }
  }
  expect(offending).toEqual([]);
});
