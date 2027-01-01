import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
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
  } finally {
    await worker?.stop();
    rmSync(persistTo, { recursive: true, force: true });
  }
});
