import { gdriveAdapter } from '@scopemcp/adapter-gdrive';
import { notionAdapter } from '@scopemcp/adapter-notion';
import { AdapterRegistry, loadVaultKeyring, schema, UpstreamOAuthStateError } from '@scopemcp/core';
import { type NodeDatabase, openDatabase } from '@scopemcp/core/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MOCK_NOTION_PERSON_ID,
  type MockNotionUpstream,
  startMockNotionUpstream,
} from '../../../packages/core/test/support/mock-notion-upstream.js';
import { createApp } from '../src/app.js';
import { startServer } from '../src/server.js';
import { createUpstreamServices } from '../src/upstream.js';
import {
  appFetcher,
  BASE,
  type Fetcher,
  httpFetcher,
  makeApp,
  mcp,
  obtainTokens,
  seedNotion,
  setupAdmin,
  signInWithNotion,
  TEST_SETUP_CODE,
  TOOLS_LIST,
} from './helpers.js';

describe.each(['HTTP', 'in-process'] as const)('Notion OAuth connection (%s)', (mode) => {
  let mock: MockNotionUpstream;
  let db: NodeDatabase;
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
          setupCode: TEST_SETUP_CODE,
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
    admin = await setupAdmin({ db }, now);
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

  it('reconnects only the owner and preserves identity on disconnect', async () => {
    const signInOptions = { mockFetch: mode === 'HTTP' ? globalThis.fetch : mock.fetch };
    const supplied = await signInWithNotion(fetch, mock, signInOptions);
    const owner = db.select().from(schema.users).get();
    const credential = db.select().from(schema.upstreamCredentials).get();

    mock.self = { type: 'person', id: 'ca12cf00-20c9-42c0-b823-34f73167ebe3' };
    const denied = await callbackRequest(await begin());
    expect(denied.headers.get('Location')).toBe(
      '/ui/?connect_error=notion&reason=different_account',
    );
    expect(db.select().from(schema.upstreamCredentials).get()).toEqual(credential);

    mock.self = { type: 'person', id: MOCK_NOTION_PERSON_ID };
    const reconnected = await callbackRequest(await begin());
    expect(reconnected.headers.get('Location')).toBe('/ui/?connected=notion');
    expect(db.select().from(schema.upstreamCredentials).get()?.encryptedBlob).not.toBe(
      credential?.encryptedBlob,
    );

    expect((await fetch(disconnect, post())).status).toBe(200);
    expect(db.select().from(schema.upstreamCredentials).all()).toEqual([]);
    expect(db.select().from(schema.users).get()).toEqual(owner);
    expect((await fetch('/api/session', { headers: { Cookie: supplied.cookie } })).status).toBe(
      200,
    );
    await signInWithNotion(fetch, mock, signInOptions);
    expect(db.select().from(schema.upstreamCredentials).get()?.status).toBe('active');
  });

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
      adapters: [
        { id: 'notion', configured: true, status: 'active' },
        { id: 'gdrive', configured: false, status: 'not_configured' },
      ],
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
      result: {
        structuredContent: {
          adapters: [{ status: 'active' }, { id: 'gdrive', status: 'not_configured' }],
        },
      },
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
    const disconnected = await fetch(disconnect, post());
    expect(disconnected.status).toBe(200);
    expect(await disconnected.json()).toEqual({ ok: true, upstreamRevoked: true });
    expect(mock.counts.revoke).toBe(2);
    expect(mock.revocationRequests.map((params) => params.get('token_type_hint')).sort()).toEqual([
      'access_token',
      'refresh_token',
    ]);
    expect(mock.revocationRequests.every((params) => params.get('client_id'))).toBe(true);
    expect(db.select().from(schema.upstreamCredentials).all()).toEqual([]);
    expect(db.select().from(schema.upstreamOauthStates).all()).toEqual([]);
    expect((await callbackRequest(pending)).headers.get('Location')).toBe(
      '/ui/?connect_error=notion',
    );
    expect(await tools()).toEqual(['scope_status']);
    expect(await call('scope_status')).toMatchObject({
      result: {
        structuredContent: {
          adapters: [{ status: 'not_connected' }, { id: 'gdrive', status: 'not_configured' }],
        },
      },
    });
    await expect(invoker.invoke('notion-search', { query: 'q' })).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    });
  });

  it('requires a matching iss when the server advertises RFC 9207', async () => {
    const user = db.select().from(schema.users).get();
    if (!user) throw new Error('Missing admin');
    const direct = await begin();
    await expect(
      upstream.connector.complete({
        userId: user.id,
        adapterId: 'notion',
        state: direct.searchParams.get('state') ?? '',
        code: direct.searchParams.get('code') ?? '',
      }),
    ).rejects.toBeInstanceOf(UpstreamOAuthStateError);

    const missing = await begin();
    missing.searchParams.delete('iss');
    expect((await callbackRequest(missing)).headers.get('Location')).toBe(
      '/ui/?connect_error=notion',
    );
    const mismatched = await begin();
    mismatched.searchParams.set('iss', 'https://evil.example');
    expect((await callbackRequest(mismatched)).headers.get('Location')).toBe(
      '/ui/?connect_error=notion',
    );
    expect(mock.counts.codeExchange).toBe(0);
    expect((await callbackRequest(await begin())).headers.get('Location')).toBe(
      '/ui/?connected=notion',
    );
  });

  it('accepts a missing iss when not advertised but rejects a mismatch', async () => {
    mock.issParameterSupported = false;
    const missing = await begin();
    missing.searchParams.delete('iss');
    expect((await callbackRequest(missing)).headers.get('Location')).toBe('/ui/?connected=notion');
    const mismatched = await begin();
    mismatched.searchParams.set('iss', 'https://evil.example');
    expect((await callbackRequest(mismatched)).headers.get('Location')).toBe(
      '/ui/?connect_error=notion',
    );
    expect(mock.counts.codeExchange).toBe(1);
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
    const disconnected = await fetch(disconnect, post());
    expect(disconnected.status).toBe(200);
    expect(await disconnected.json()).toEqual({ ok: true, upstreamRevoked: false });
    expect((await completion).headers.get('Location')).toBe('/ui/?connect_error=notion');
    expect(db.select().from(schema.upstreamCredentials).all()).toEqual([]);
    expect(db.select().from(schema.upstreamOauthStates).all()).toEqual([]);
  });
});

describe('Notion disconnect upstream revocation (in-process)', () => {
  let mock: MockNotionUpstream;
  let db: NodeDatabase;
  let fetch: Fetcher;
  let admin: Awaited<ReturnType<typeof setupAdmin>>;
  let now: number;
  let upstream: ReturnType<typeof createUpstreamServices>;
  const post = (action: 'connect' | 'disconnect') =>
    fetch(`/api/adapters/notion/${action}`, {
      method: 'POST',
      headers: { Cookie: admin.cookie, 'X-CSRF-Token': admin.csrfToken },
    });
  const callbackRequest = (callback: URL) =>
    fetch(callback.pathname + callback.search, { headers: { Cookie: admin.cookie } });

  beforeEach(async () => {
    mock = await startMockNotionUpstream({ http: false });
    db = openDatabase(':memory:');
    now = Date.now();
    const clock = () => now;
    const vaultKeyring = loadVaultKeyring({ databasePath: ':memory:' });
    upstream = createUpstreamServices({
      db,
      vaultKeyring,
      now: clock,
      fetch: mock.fetch,
      revocationTimeoutMs: 50,
    });
    fetch = appFetcher(
      createApp({
        db,
        publicBaseUrl: BASE,
        adapters: new AdapterRegistry([notionAdapter, gdriveAdapter]),
        now: clock,
        notionMcpUrl: mock.mcpUrl,
        upstream,
      }),
    );
    admin = await setupAdmin({ db }, now);
  });

  afterEach(async () => {
    db.$client.close();
    await mock.close();
  });

  async function begin() {
    const response = await post('connect');
    expect(response.status).toBe(200);
    const { authorizationUrl } = (await response.json()) as { authorizationUrl: string };
    const redirect = await mock.fetch(authorizationUrl, { redirect: 'manual' });
    expect(redirect.status).toBe(302);
    return new URL(redirect.headers.get('Location') ?? '');
  }

  async function connectNotion() {
    expect((await callbackRequest(await begin())).headers.get('Location')).toBe(
      '/ui/?connected=notion',
    );
  }

  function expectLocalStateDeleted() {
    expect(db.select().from(schema.upstreamCredentials).all()).toEqual([]);
    expect(db.select().from(schema.upstreamOauthStates).all()).toEqual([]);
  }

  async function disconnect() {
    const response = await post('disconnect');
    expect(response.status).toBe(200);
    expectLocalStateDeleted();
    return response.json();
  }

  it.each(['token', 'revoke'] as const)(
    'revokes both tokens with client authentication at /%s',
    async (endpoint) => {
      mock.revocationEndpoint = endpoint;
      mock.revocationStatus = (hint) => (hint === 'access_token' ? 204 : 200);
      await connectNotion();
      expect(await disconnect()).toEqual({ ok: true, upstreamRevoked: true });
      expect(mock.counts.revoke).toBe(2);
      const clientId = mock.lastAuthorizeParams?.get('client_id');
      expect(clientId).toBeTruthy();
      expect(mock.revocationRequests.map((params) => Object.fromEntries(params))).toEqual(
        expect.arrayContaining([
          {
            token: mock.lastTokens?.refresh_token,
            token_type_hint: 'refresh_token',
            client_id: clientId,
          },
          {
            token: mock.lastTokens?.access_token,
            token_type_hint: 'access_token',
            client_id: clientId,
          },
        ]),
      );
    },
  );

  it.each(['partial', 'full'] as const)(
    'reports %s upstream failure after local deletion',
    async (failure) => {
      mock.revocationStatus = (hint) => (failure === 'full' || hint === 'access_token' ? 500 : 200);
      await connectNotion();
      expect(await disconnect()).toEqual({ ok: true, upstreamRevoked: false });
      expect(mock.counts.revoke).toBe(2);
    },
  );

  it('deletes local state before waiting for the configured revocation timeout', async () => {
    await connectNotion();
    const pending = await begin();
    expect(db.select().from(schema.upstreamOauthStates).all()).toHaveLength(1);
    mock.revocationDelayMs = 5_000;
    const start = performance.now();
    const disconnected = disconnect();
    await vi.waitFor(() => expect(mock.counts.revoke).toBe(2), { interval: 5 });
    expectLocalStateDeleted();
    expect((await callbackRequest(pending)).headers.get('Location')).toBe(
      '/ui/?connect_error=notion',
    );
    expect(await disconnected).toEqual({ ok: true, upstreamRevoked: false });
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(mock.counts.codeExchange).toBe(1);
  });

  it('deletes legacy credentials without a stored revocation endpoint', async () => {
    seedNotion({ db, fetch, upstream }, mock, now);
    expect(await disconnect()).toEqual({ ok: true, upstreamRevoked: false });
    expect(mock.counts.revoke).toBe(0);
  });

  it('deletes undecryptable credentials and pending states', async () => {
    await connectNotion();
    await begin();
    db.update(schema.upstreamCredentials).set({ keyId: 'missing' }).run();
    expect(await disconnect()).toEqual({ ok: true, upstreamRevoked: false });
    expect(mock.counts.revoke).toBe(0);
  });
});
