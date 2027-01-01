import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { startServer } from '../src/server.js';
import {
  BASE,
  type Fetcher,
  httpFetcher,
  makeApp,
  mcp,
  obtainTokens,
  setupAdmin,
  TEST_SETUP_CODE,
  TOOLS_LIST,
} from './helpers.js';

let dir: string;
let gateway:
  | { fetch: Fetcher; close(): Promise<void>; db: ReturnType<typeof makeApp>['db'] }
  | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scopemcp-restart-'));
});

afterEach(async () => {
  try {
    await gateway?.close();
  } finally {
    gateway = undefined;
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['HTTP', 'in-process'] as const)(
  'serves health and UI and preserves MCP access after a server restart (%s)',
  async (transport) => {
    const webDist = join(dir, 'web');
    mkdirSync(webDist);
    writeFileSync(join(webDist, 'index.html'), '<title>ScopeMCP</title>');
    const config = {
      host: '127.0.0.1',
      port: 0,
      databasePath: join(dir, 'scope.db'),
      webDist,
      publicBaseUrl: BASE,
      setupCode: TEST_SETUP_CODE,
    };

    async function startGateway() {
      if (transport === 'HTTP') {
        const server = await startServer(config);
        return { fetch: httpFetcher(server.url), close: server.close, db: server.db };
      }
      const app = makeApp({ dbPath: config.databasePath, publicBaseUrl: BASE, webDist });
      return {
        fetch: app.fetch,
        db: app.db,
        close: async () => {
          app.db.$client.close();
        },
      };
    }

    gateway = await startGateway();
    const fetch = gateway.fetch;
    expect(await (await fetch('/healthz')).json()).toEqual({ status: 'ok' });
    expect(await (await fetch('/ui/')).text()).toContain('<title>ScopeMCP</title>');
    const { tokens, client } = await obtainTokens(fetch, setupAdmin(gateway));
    const send = (body: unknown, headers?: RequestInit['headers']) =>
      mcp(fetch, tokens.access_token, body, headers);

    const discover = await send({ jsonrpc: '2.0', id: 1, method: 'server/discover' });
    expect(discover.status).toBe(200);
    expect(await discover.json()).toMatchObject({
      result: {
        supportedVersions: expect.arrayContaining(['2025-11-25', '2025-06-18', '2025-03-26']),
      },
    });

    const init = await send(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' },
      },
      { Origin: 'https://claude.ai' },
    );
    expect(init.status).toBe(200);
    expect(await init.json()).toMatchObject({ result: { protocolVersion: '2025-06-18' } });
    const sessionId = init.headers.get('Mcp-Session-Id');
    if (!sessionId) throw new Error('Missing Mcp-Session-Id');
    const headers = { 'Mcp-Session-Id': sessionId };
    const notification = await send(
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      headers,
    );
    expect(notification.status).toBe(202);
    expect(await notification.text()).toBe('');
    const list = await send(TOOLS_LIST, headers);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ result: { tools: [{ name: 'scope_status' }] } });

    const call = {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'scope_status', _meta: { 'com.anthropic/session': 'v1.test-conversation' } },
    };
    const expected = {
      gateway: { status: 'ok', version: '0.0.0', mcpUrl: `${BASE}/mcp` },
      auth: { authenticated: true, clientId: client.clientId, scope: 'mcp' },
      adapters: [
        { id: 'notion', displayName: 'Notion', configured: true, status: 'not_connected' },
        { id: 'gdrive', displayName: 'Google Drive', configured: false, status: 'not_configured' },
      ],
      session: { binding: 'anthropic_session', status: 'unbound' },
    };
    const before = await send(call, headers);
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({ result: { structuredContent: expected } });

    await gateway.close();
    gateway = undefined;
    gateway = await startGateway();
    const restarted = gateway.fetch;
    for (const id of [sessionId, 'never-issued']) {
      const after = await mcp(restarted, tokens.access_token, call, { 'Mcp-Session-Id': id });
      expect(after.status).toBe(200);
      const text = await after.text();
      expect(text).not.toContain('v1.test-conversation');
      const payload = JSON.parse(text);
      expect(payload).not.toHaveProperty('error');
      expect(payload).toMatchObject({ result: { structuredContent: expected } });
    }
  },
);
