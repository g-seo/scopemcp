import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdapterRegistry, loadVaultKeyring } from '@scopemcp/core';
import { type NodeDatabase, openDatabase } from '@scopemcp/core/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { nodeUi } from '../src/node-ui.js';
import { createUpstreamServices } from '../src/upstream.js';
import { BASE } from './helpers.js';

describe('createApp', () => {
  let dir: string;
  let db: NodeDatabase;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'scopemcp-'));
    const webDist = join(dir, 'web');
    mkdirSync(join(webDist, 'assets'), { recursive: true });
    writeFileSync(join(webDist, 'index.html'), '<title>ScopeMCP</title>');
    writeFileSync(join(webDist, 'assets', 'app.js'), 'export {};');
    writeFileSync(join(dir, 'secret.txt'), 'outside web root');
    db = openDatabase(':memory:');
    const upstream = createUpstreamServices({
      db,
      vaultKeyring: loadVaultKeyring({ databasePath: ':memory:' }),
    });
    app = createApp({
      db,
      registerUi: nodeUi(webDist),
      publicBaseUrl: BASE,
      adapters: new AdapterRegistry(),
      upstream,
    });
  });

  afterEach(() => {
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects transportSessionLimitPerUser=%s',
    (transportSessionLimitPerUser) => {
      expect(() =>
        createApp({
          db,
          registerUi: nodeUi(dir),
          publicBaseUrl: BASE,
          adapters: new AdapterRegistry(),
          upstream: createUpstreamServices({
            db,
            vaultKeyring: loadVaultKeyring({ databasePath: ':memory:' }),
          }),
          transportSessionLimitPerUser,
        }),
      ).toThrow('transportSessionLimitPerUser must be a positive safe integer');
    },
  );

  it('reports health from the database state', async () => {
    const healthy = await app.request('/healthz');
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toEqual({ status: 'ok' });

    db.$client.close();
    expect((await app.request('/healthz')).status).toBe(503);
  });

  it('serves the web UI and its client-side routes under /ui', async () => {
    const root = await app.request('/');
    expect(root.status).toBe(302);
    expect(root.headers.get('location')).toBe('/ui/');

    for (const path of ['/ui/', '/ui/setup', '/ui/login', '/ui/approvals/123']) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('<title>ScopeMCP</title>');
    }
    expect(await (await app.request('/ui/assets/app.js')).text()).toBe('export {};');
  });

  it('requires authentication for GET /mcp', async () => {
    expect((await app.request('/mcp')).status).toBe(401);
  });

  it.each(['/api/unknown', '/.well-known/unknown', '/ui/assets/missing.js'])(
    'returns 404 for %s',
    async (path) => {
      expect((await app.request(path)).status).toBe(404);
    },
  );

  it.each(['/ui/%2e%2e/secret.txt', '/ui/..%2fsecret.txt', '/ui/assets/..%2f..%2fsecret.txt'])(
    'does not serve files outside the web root for %s',
    async (path) => {
      expect(await (await app.request(path)).text()).not.toContain('outside web root');
    },
  );
});
