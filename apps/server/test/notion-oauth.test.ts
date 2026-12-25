import { notionAdapter } from '@scopemcp/adapter-notion';
import { type Database, loadVaultKeyring, schema } from '@scopemcp/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type MockNotionUpstream,
  startMockNotionUpstream,
} from '../../../packages/core/test/support/mock-notion-upstream.js';
import { startServer } from '../src/server.js';
import { createUpstreamServices } from '../src/upstream.js';
import {
  BASE,
  type Fetcher,
  httpFetcher,
  makeApp,
  mcp,
  obtainTokens,
  setupAdmin,
  TOOLS_LIST,
} from './helpers.js';

describe.each(['HTTP', 'in-process'] as const)('Notion OAuth connection (%s)', (mode) => {
  let mock: MockNotionUpstream;
  let db: Database;
  let closeGateway: (() => void | Promise<void>) | undefined;
  let fetch: Fetcher;
  let admin: Awaited<ReturnType<typeof setupAdmin>>;
  let now: number;
  let upstream: ReturnType<typeof createUpstreamServices>;
  const connect = '/api/adapters/notion/connect';
  const disconnect = '/api/adapters/notion/disconnect';
  const post = (csrf = true) => ({
    method: 'POST',
    headers: { Cookie: admin.cookie, ...(csrf ? { 'X-CSRF-Token': admin.csrfToken } : {}) },
  });

  beforeEach(async () => {
    closeGateway = undefined;
    mock = await startMockNotionUpstream({ http: mode === 'HTTP' });
    mock.expiresIn = 120;
    now = Date.now();
    const clock = () => now;
    if (mode === 'HTTP') {
      const vaultKeyring = loadVaultKeyring({ databasePath: ':memory:' });
      const server = await startServer(
        {
          host: '127.0.0.1',
          port: 0,
          databasePath: ':memory:',
          webDist: '.',
          publicBaseUrl: BASE,
          notionMcpUrl: mock.mcpUrl,
        },
        { now: clock, vaultKeyring },
      );
      db = server.db;
      closeGateway = server.close;
      upstream = createUpstreamServices({ db, vaultKeyring, now: clock });
      fetch = httpFetcher(server.url);
    } else {
      const app = makeApp({ clock, notionMcpUrl: mock.mcpUrl, fetch: mock.fetch });
      ({ db, upstream, fetch } = app);
      closeGateway = () => {
        db.$client.close();
      };
    }
    admin = await setupAdmin(fetch);
  });

  afterEach(async () => {
    await Promise.all([closeGateway?.(), mock?.close()]);
  });

  async function begin() {
    const response = await fetch(connect, post());
    expect(response.status).toBe(200);
    const { authorizationUrl } = (await response.json()) as { authorizationUrl: string };
    const authorization = new URL(authorizationUrl);
    expect(authorization.origin + authorization.pathname).toBe(`${mock.url}/authorize`);
    expect(authorization.searchParams.get('resource')).toBe(mock.mcpUrl);
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorization.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authorization.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authorization.searchParams.has('scope')).toBe(false);

    const redirect = await (mode === 'HTTP' ? globalThis.fetch : mock.fetch)(authorization, {
      redirect: 'manual',
    });
    expect(redirect.status).toBe(302);
    const callback = new URL(redirect.headers.get('Location') ?? '');
    expect(callback.origin + callback.pathname).toBe(`${BASE}/api/adapters/notion/callback`);
    return callback;
  }

  const callbackRequest = (callback: URL) =>
    fetch(callback.pathname + callback.search, { headers: { Cookie: admin.cookie } });

  it('connects, advertises tools, refreshes and disconnects with the original login', async () => {
    expect((await fetch(connect, { method: 'POST' })).status).toBe(401);
    expect((await fetch(connect, post(false))).status).toBe(403);
    const callback = await begin();
    const accepted = await callbackRequest(callback);
    expect(accepted.status).toBe(302);
    expect(accepted.headers.get('Location')).toBe('/ui/?connected=notion');
    expect(accepted.headers.get('Cache-Control')).toBe('no-store');
    expect(accepted.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect((await callbackRequest(callback)).headers.get('Location')).toBe(
      '/ui/?connect_error=notion',
    );

    const row = db.select().from(schema.upstreamCredentials).get();
    if (!row || !mock.lastTokens) throw new Error('Missing Notion credentials');
    expect(row).toMatchObject({ adapterId: 'notion', keyId: 'default', status: 'active' });
    expect(JSON.parse(row.encryptedBlob)).toMatchObject({
      v: 1,
      alg: 'aes-256-gcm',
      key_id: 'default',
    });
    expect(row.encryptedBlob).not.toContain(mock.lastTokens.access_token);
    expect(row.encryptedBlob).not.toContain(mock.lastTokens.refresh_token);
    expect(
      await (await fetch('/api/status', { headers: { Cookie: admin.cookie } })).json(),
    ).toMatchObject({
      adapters: [{ id: 'notion', status: 'active' }],
    });

    const { tokens } = await obtainTokens(fetch, admin);
    const rpc = (request: Record<string, unknown>) => mcp(fetch, tokens.access_token, request);
    const tools = async () => {
      const response = await rpc(TOOLS_LIST);
      const { result } = (await response.json()) as { result: { tools: { name: string }[] } };
      return result.tools.map(({ name }) => name);
    };
    const call = async (name: string) =>
      (
        await rpc({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name, _meta: { 'com.anthropic/session': 'v1.notion-oauth-test' } },
        })
      ).json();
    expect(await tools()).toEqual([
      'scope_status',
      'scope_setup',
      'scope_request_expansion',
      'notion_search',
      'notion_fetch',
      'notion_query_database',
    ]);
    expect(await call('scope_status')).toMatchObject({
      result: { structuredContent: { adapters: [{ status: 'active' }] } },
    });
    expect(await call('notion_fetch')).toMatchObject({
      result: {
        isError: true,
        structuredContent: {
          error: 'SCOPE_NOT_CONFIGURED',
          setupUrl: expect.stringContaining(`${BASE}/ui/bind?ticket=`),
        },
      },
    });
    expect(mock.counts.toolCalls).toBe(0);

    now += 120_001;
    mock.expireAccessTokens();
    const invoker = upstream.transport.scopedInvoker({
      adapter: notionAdapter,
      userId: row.userId,
      allowedActions: ['read'],
    });
    await expect(invoker.invoke('notion-search', { query: 'q' })).resolves.toHaveProperty(
      'content',
    );
    expect(mock.counts.refresh).toBe(1);
    expect(mock.counts.toolCalls).toBe(1);

    const pending = await begin();
    expect((await fetch(disconnect, { method: 'POST' })).status).toBe(401);
    expect((await fetch(disconnect, post(false))).status).toBe(403);
    expect((await fetch(disconnect, post())).status).toBe(200);
    expect(db.select().from(schema.upstreamCredentials).all()).toEqual([]);
    expect(db.select().from(schema.upstreamOauthStates).all()).toEqual([]);
    expect((await callbackRequest(pending)).headers.get('Location')).toBe(
      '/ui/?connect_error=notion',
    );
    expect(await tools()).toEqual(['scope_status']);
    expect(await call('scope_status')).toMatchObject({
      result: { structuredContent: { adapters: [{ status: 'not_connected' }] } },
    });
    await expect(invoker.invoke('notion-search', { query: 'q' })).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    });
  });

  it('rejects forged, foreign and expired states before the token exchange', async () => {
    const callback = await begin();
    const state = callback.searchParams.get('state') ?? '';
    const code = callback.searchParams.get('code') ?? '';
    await expect(
      upstream.connector.complete({ userId: 'another-user', adapterId: 'notion', state, code }),
    ).rejects.toThrow('Invalid upstream OAuth state');
    expect((await fetch(callback.pathname + callback.search)).headers.get('Location')).toBe(
      '/ui/login?next=/ui/',
    );

    callback.searchParams.append('state', state);
    expect((await callbackRequest(callback)).headers.get('Location')).toBe(
      '/ui/?connect_error=notion',
    );
    callback.searchParams.set('state', 'forged');
    expect((await callbackRequest(callback)).headers.get('Location')).toBe(
      '/ui/?connect_error=notion',
    );
    callback.searchParams.set('state', state);
    now += 600_001;
    expect((await callbackRequest(callback)).headers.get('Location')).toBe(
      '/ui/?connect_error=notion',
    );
    expect(mock.counts.codeExchange).toBe(0);
  });

  it('preserves disconnect while an OAuth callback is exchanging its code', async () => {
    const callback = await begin();
    mock.exchangeDelayMs = 100;
    const completion = callbackRequest(callback);
    await vi.waitFor(() => expect(mock.counts.codeExchange).toBe(1), { interval: 5 });
    expect((await fetch(disconnect, post())).status).toBe(200);
    expect((await completion).headers.get('Location')).toBe('/ui/?connect_error=notion');
    expect(db.select().from(schema.upstreamCredentials).all()).toEqual([]);
    expect(db.select().from(schema.upstreamOauthStates).all()).toEqual([]);
  });
});
