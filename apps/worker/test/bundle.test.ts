import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { repoRoot, workerRoot, wranglerBin } from './support/wrangler.js';

it('bundles the Durable Object SQLite driver and excludes the Node entry point', async () => {
  const out = mkdtempSync(join(tmpdir(), 'scopemcp-worker-bundle-'));
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [wranglerBin, 'deploy', '--dry-run', '--outdir', out],
      {
        cwd: repoRoot,
        env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' },
      },
    );
    expect(stdout).toContain('SCOPEMCP');
    expect(stdout).toContain('ScopeMcpDurableObject');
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

it('declares a root deploy target with Free-plan storage, assets and secret prompts', () => {
  const read = (file: string) => readFileSync(join(repoRoot, file), 'utf8');
  expect(JSON.parse(read('wrangler.jsonc'))).toMatchObject({
    main: 'apps/worker/src/index.ts',
    assets: { directory: 'apps/web/dist' },
    migrations: [{ new_sqlite_classes: ['ScopeMcpDurableObject'] }],
    keep_vars: true,
  });
  expect(existsSync(join(workerRoot, 'wrangler.jsonc'))).toBe(false);
  const pkg = JSON.parse(read('package.json'));
  expect(pkg.scripts.deploy).toBe('wrangler deploy');
  expect(pkg.devDependencies.wrangler).toBeTruthy();
  expect(Object.keys(pkg.cloudflare.bindings).sort()).toEqual(['SETUP_CODE', 'VAULT_MASTER_KEY']);
  for (const binding of Object.values<{ description: string }>(pkg.cloudflare.bindings)) {
    expect(binding.description.trim()).not.toBe('');
  }
  expect(read('.dev.vars.example')).toBe('VAULT_MASTER_KEY=\nSETUP_CODE=\n');
  expect(read('.gitignore').split('\n')).toContain('!.dev.vars.example');
});
