import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { workerRoot, wranglerBin } from './support/wrangler.js';

it('bundles the Durable Object SQLite driver and excludes the Node entry point', async () => {
  const out = mkdtempSync(join(tmpdir(), 'scopemcp-worker-bundle-'));
  try {
    await promisify(execFile)(
      process.execPath,
      [wranglerBin, 'deploy', '--dry-run', '--outdir', out],
      {
        cwd: workerRoot,
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' },
      },
    );
    const js = readdirSync(out, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.js'))
      .map((file) => readFileSync(join(out, file), 'utf8'))
      .join('\n');
    expect(js).toContain('SQLiteDOSession');
    const forbidden = js
      .split('\n')
      .filter(
        (line) =>
          /(?:from |import\s*\(?|require\()['"](?:better-sqlite3|@hono\/node-server)(?:\/|['"])/.test(
            line,
          ) ||
          /^\/\/ .*?(?:\/node_modules\/(?:better-sqlite3|@hono\/node-server)\/|\/node-ui\.ts|\/db\/node\.ts)/.test(
            line,
          ),
      );
    expect(forbidden).toEqual([]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
