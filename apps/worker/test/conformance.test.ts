import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  LEGACY_USER_ID,
  legacyOwnedTables,
} from '../../../packages/core/test/support/legacy-owner-fixture.js';
import { EXPECTED_WRITE_GUARD_RESULTS } from '../../../packages/core/test/support/write-guard-scenarios.js';
import { startWrangler } from './support/wrangler.js';

it('enforces all seven write guards with real workerd Durable Object SQLite', async () => {
  const persistTo = mkdtempSync(join(tmpdir(), 'scopemcp-do-conformance-'));
  let worker: Awaited<ReturnType<typeof startWrangler>> | undefined;
  try {
    worker = await startWrangler({
      config: 'test/conformance/wrangler.jsonc',
      persistTo,
      readyPath: '/',
    });
    const response = await fetch(worker.url);
    const data = await response.text();
    expect(response.status, data + worker.output()).toBe(200);
    expect(JSON.parse(data)).toEqual({
      guards: EXPECTED_WRITE_GUARD_RESULTS,
      capabilities: {
        granted: true,
        oldGrantRestored: false,
        oldHandleSeesNewGrant: false,
        newGrant: true,
      },
    });
    const upgrade = await fetch(`${worker.url}/upgrade`);
    const upgradeData = await upgrade.text();
    expect(upgrade.status, upgradeData + worker.output()).toBe(200);
    const { before, after, owner, foreignKeys, foreignKeyCheck } = JSON.parse(upgradeData);
    for (const table of legacyOwnedTables) expect(before[table]).toHaveLength(1);
    expect(after).toEqual(before);
    expect(owner).toEqual({ id: LEGACY_USER_ID, notion_user_id_hash: null });
    expect(foreignKeys).toEqual({ foreign_keys: 1 });
    expect(foreignKeyCheck).toEqual([]);
  } finally {
    await worker?.stop();
    rmSync(persistTo, { recursive: true, force: true });
  }
});
