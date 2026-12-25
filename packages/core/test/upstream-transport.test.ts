import { assertValidManifest, type ScopeAdapter } from '@scopemcp/adapter-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notionAdapter } from '../../adapter-notion/src/index.js';
import {
  createScopedUpstreamInvoker,
  loadVaultKeyring,
  openDatabase,
  schema,
  TokenVault,
  UpstreamTransport,
} from '../src/index.js';
import { readTokenResponse } from '../src/upstream-http.js';
import {
  type MockNotionUpstream,
  startMockNotionUpstream,
} from './support/mock-notion-upstream.js';

describe('readTokenResponse', () => {
  const parse = (access_token: string) =>
    readTokenResponse(
      Response.json({
        access_token,
        refresh_token: 'v2:refresh:abc',
        token_type: 'bearer',
        expires_in: 28800,
        scope: '',
      }),
      () => 1_000,
    );

  it('accepts non-whitespace printable ASCII access tokens', async () => {
    await expect(parse('v2:access:abc-123_~+/=')).resolves.toEqual({
      accessToken: 'v2:access:abc-123_~+/=',
      refreshToken: 'v2:refresh:abc',
      scope: '',
      expiresAt: 1_000 + 28_800_000,
    });
    for (const token of ['!', '~', '!"#$%&\'()*,;<>?@[\\]^`{|}~']) {
      await expect(parse(token)).resolves.toHaveProperty('accessToken', token);
    }
  });

  it('rejects empty access tokens and access tokens with whitespace, controls, or non-ASCII', async () => {
    for (const token of [
      '',
      ' ',
      '\t',
      'a b',
      '\r\n',
      'a\r\nX-Injected: 1',
      '\x00',
      '\x1f',
      '\x7f',
      'é',
      'v2:access:é',
    ]) {
      await expect(parse(token)).rejects.toThrow('Invalid upstream token response');
    }
  });
});

describe.each(['HTTP', 'in-process'] as const)('UpstreamTransport (%s)', (mode) => {
  let upstream: MockNotionUpstream;
  let db: ReturnType<typeof openDatabase>;
  let vault: TokenVault;
  const userId = 'user';
  const now = () => 10_000;

  beforeEach(async () => {
    upstream = await startMockNotionUpstream({ http: mode === 'HTTP' });
    db = openDatabase(':memory:');
    db.insert(schema.users)
      .values({ id: userId, email: 'user@example.com', passwordHash: 'test', createdAt: now() })
      .run();
    vault = new TokenVault(db, loadVaultKeyring({ databasePath: ':memory:' }));
  });

  afterEach(async () => {
    db?.$client.close();
    await upstream?.close();
  });

  function seed(expiresAt = now() - 1) {
    const tokens = upstream.issueTokens('seed-client');
    vault.saveCredentials(
      userId,
      'notion',
      {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token,
        expiresAt,
        scope: null,
        mcpEndpoint: upstream.mcpUrl,
        resource: upstream.mcpUrl,
        tokenEndpoint: `${upstream.url}/token`,
        client: { clientId: 'seed-client', clientSecret: null, authMethod: 'none' },
      },
      now(),
    );
    const transport = new UpstreamTransport({
      vault,
      now,
      fetch: mode === 'HTTP' ? globalThis.fetch : upstream.fetch,
    });
    const invoker = transport.scopedInvoker({
      userId,
      adapter: notionAdapter,
      allowedActions: ['read'],
    });
    return { tokens, call: () => invoker.invoke('notion-fetch', { id: 'p' }) };
  }

  it('shares one refresh across ten simultaneous calls and persists its result', async () => {
    const { tokens, call } = seed();
    upstream.refreshDelayMs = 25;
    const results = await Promise.all(Array.from({ length: 10 }, call));
    expect(results).toEqual(
      Array.from({ length: 10 }, () => ({
        content: [
          { type: 'text', text: JSON.stringify({ tool: 'notion-fetch', args: { id: 'p' } }) },
        ],
      })),
    );
    expect(upstream.counts.refresh).toBe(1);
    expect(upstream.counts.toolCalls).toBe(10);
    const stored = vault.loadCredentials(userId, 'notion');
    expect(stored?.status).toBe('active');
    expect(stored?.credentials.accessToken).not.toBe(tokens.access_token);
    expect(stored?.credentials.refreshToken).not.toBe(tokens.refresh_token);
    expect(upstream.toolCallTokens).toEqual(Array(10).fill(stored?.credentials.accessToken));
  });

  it('marks invalid_grant as reauth_required and fails closed for every waiter', async () => {
    const { tokens, call } = seed();
    upstream.refreshFailure = 'invalid_grant';
    const results = await Promise.allSettled(Array.from({ length: 10 }, call));
    for (const result of results) {
      expect(result).toMatchObject({ status: 'rejected', reason: { code: 'REAUTH_REQUIRED' } });
      if (result.status !== 'rejected') throw new Error('Expected rejection');
      const errorText = JSON.stringify(result.reason) + String(result.reason);
      expect(errorText).not.toContain(tokens.access_token);
      expect(errorText).not.toContain(tokens.refresh_token);
    }
    expect(vault.loadCredentials(userId, 'notion')?.status).toBe('reauth_required');
    await expect(call()).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
    expect(upstream.counts.refresh).toBe(1);
    expect(upstream.counts.toolCalls).toBe(0);
  });

  it('leaves credentials active on a transient upstream outage', async () => {
    const { call } = seed();
    upstream.refreshFailure = 'server_error';
    await expect(call()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(vault.loadCredentials(userId, 'notion')?.status).toBe('active');
    expect(upstream.counts.toolCalls).toBe(0);
  });

  it('refreshes on HTTP 401 and reads the matching result from an open SSE stream', async () => {
    const { call } = seed(now() + 3_600_000);
    upstream.expireAccessTokens();
    upstream.sse = true;
    await expect(call()).resolves.toHaveProperty('content');
    expect(upstream.counts.refresh).toBe(1);
    expect(upstream.counts.toolCalls).toBe(1);
  });

  it('does not overwrite a replacement connection when an earlier refresh finishes', async () => {
    const { call } = seed();
    upstream.refreshDelayMs = 100;
    const attempt = expect(call()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await vi.waitFor(() => expect(upstream.counts.refresh).toBe(1), { interval: 5 });
    const old = vault.loadCredentials(userId, 'notion');
    if (!old) throw new Error('Missing credential');
    vault.deleteCredentials(userId, 'notion');
    vault.saveCredentials(
      userId,
      'notion',
      { ...old.credentials, accessToken: 'new-connection' },
      now(),
    );
    await attempt;
    expect(vault.loadCredentials(userId, 'notion')?.credentials.accessToken).toBe('new-connection');
    expect(upstream.counts.toolCalls).toBe(0);
  });
});

describe('ScopedUpstreamInvoker', () => {
  it('checks exact tool names, allowed actions and arguments before the transport', async () => {
    const callTool = vi.fn(async () => ({}));
    const options = { userId: 'user', allowedActions: ['read'] as const, transport: { callTool } };
    const notion = createScopedUpstreamInvoker({ ...options, adapter: notionAdapter });
    const synthetic: ScopeAdapter = {
      ...notionAdapter,
      manifest: {
        ...notionAdapter.manifest,
        id: 'synthetic',
        exposedTools: [],
        upstreamAllowlist: [
          { upstreamName: 'x-read', action: 'read' },
          { upstreamName: 'x-write', action: 'write' },
        ],
      },
    };
    assertValidManifest(synthetic.manifest);
    const other = createScopedUpstreamInvoker({ ...options, adapter: synthetic });

    for (const name of [
      'notion-create-pages',
      'connector_search',
      'memory_search',
      'get_context',
      'list_pages',
      'list_page_backlinks',
      'notion-update-page',
      'NOTION-FETCH',
      'notion-fetch ',
      '__proto__',
    ]) {
      await expect(notion.invoke(name, {})).rejects.toMatchObject({ code: 'TOOL_NOT_ALLOWED' });
    }
    await expect(
      notion.invoke('notion-fetch', new Date() as unknown as Record<string, unknown>),
    ).rejects.toMatchObject({ code: 'TOOL_NOT_ALLOWED' });
    await expect(other.invoke('x-write', {})).rejects.toMatchObject({ code: 'TOOL_NOT_ALLOWED' });
    expect(callTool).not.toHaveBeenCalled();

    const readTools = ['notion-fetch', 'notion-search', 'notion-query-data-sources'];
    for (const upstreamToolName of readTools) await notion.invoke(upstreamToolName, { id: 'p' });
    await other.invoke('x-read', {});
    expect(callTool.mock.calls.flat()).toEqual([
      ...readTools.map((upstreamToolName) => ({
        userId: 'user',
        adapterId: 'notion',
        upstreamToolName,
        args: { id: 'p' },
      })),
      { userId: 'user', adapterId: 'synthetic', upstreamToolName: 'x-read', args: {} },
    ]);
  });

  it('does not read credentials or make a request for disallowed calls', async () => {
    const db = openDatabase(':memory:');
    try {
      const vault = new TokenVault(db, loadVaultKeyring({ databasePath: ':memory:' }));
      const load = vi.spyOn(vault, 'loadCredentials');
      const fetch = vi.fn<typeof globalThis.fetch>();
      const transport = new UpstreamTransport({ vault, fetch });
      const invoker = transport.scopedInvoker({
        adapter: notionAdapter,
        userId: 'user',
        allowedActions: ['read'],
      });
      await expect(invoker.invoke('connector_search', {})).rejects.toMatchObject({
        code: 'TOOL_NOT_ALLOWED',
      });
      expect(load).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      db.$client.close();
    }
  });
});
