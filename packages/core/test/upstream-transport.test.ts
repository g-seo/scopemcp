import { assertValidManifest, type ScopeAdapter } from '@scopemcp/adapter-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notionAdapter } from '../../adapter-notion/src/index.js';
import { openDatabase } from '../src/db/node.js';
import {
  createScopedUpstreamInvoker,
  loadVaultKeyring,
  schema,
  TokenVault,
  UpstreamTransport,
} from '../src/index.js';
import { readTokenResponse } from '../src/upstream-http.js';
import {
  DRIVE_READONLY_SCOPE,
  type MockGoogleUpstream,
  startMockGoogleUpstream,
} from './support/mock-google-upstream.js';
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

const gdriveAdapter: ScopeAdapter = {
  manifest: {
    id: 'gdrive',
    displayName: 'Google Drive (test)',
    upstreamEndpoint: 'https://drivemcp.googleapis.com/mcp/v1',
    authSpec: { kind: 'oauth2_gcp', scopes: [DRIVE_READONLY_SCOPE, 'openid'] },
    selectorSchema: { type: 'object' },
    exposedTools: [],
    upstreamAllowlist: [
      { upstreamName: 'search_files', action: 'read' },
      { upstreamName: 'read_file_content', action: 'read' },
      { upstreamName: 'get_file_metadata', action: 'read' },
      { upstreamName: 'create_file', action: 'write' },
    ],
  },
  browseScope: async () => {
    throw new Error('unused');
  },
  executeTool: async () => ({ decision: 'DENY', reasonCode: 'UNUSED' }),
};
const otherAdapter: ScopeAdapter = {
  ...gdriveAdapter,
  manifest: { ...gdriveAdapter.manifest, id: 'other' },
};
const QUOTA_PROJECT = 'scopemcp-quota-project';

describe.each(['HTTP', 'in-process'] as const)('UpstreamTransport with Google (%s)', (mode) => {
  let google: MockGoogleUpstream;
  let db: ReturnType<typeof openDatabase>;
  let vault: TokenVault;
  const userId = 'user';
  const now = () => 10_000;
  const fingerprint = 'b'.repeat(64);

  beforeEach(async () => {
    assertValidManifest(gdriveAdapter.manifest);
    google = await startMockGoogleUpstream({ http: mode === 'HTTP' });
    google.addFiles(
      {
        id: '0AbCdEfGhIjKlUk9PVA',
        title: 'Team Drive',
        mimeType: 'application/vnd.google-apps.folder',
        parentId: null,
      },
      {
        id: '1FolderAbCdEfGhIjKlMnOpQrStUv',
        title: 'Reports',
        mimeType: 'application/vnd.google-apps.folder',
        parentId: '0AbCdEfGhIjKlUk9PVA',
        sharedDriveId: '0AbCdEfGhIjKlUk9PVA',
      },
      {
        id: '1DocAbCdEfGhIjKlMnOpQrStUvWxYz',
        title: 'Quarterly',
        mimeType: 'application/vnd.google-apps.document',
        parentId: '1FolderAbCdEfGhIjKlMnOpQrStUv',
        sharedDriveId: '0AbCdEfGhIjKlUk9PVA',
        fileContent: '# Quarterly\nBody',
        commentThreads: [{ content: 'secret comment' }],
      },
      {
        id: '1ImgAbCdEfGhIjKlMnOpQrStUvWxYz',
        title: 'Diagram',
        mimeType: 'image/png',
        parentId: '1FolderAbCdEfGhIjKlMnOpQrStUv',
        sharedDriveId: '0AbCdEfGhIjKlUk9PVA',
        textFormattingNotSupported: true,
      },
      {
        id: '1ShortcutAbCdEfGhIjKlMnOpQrSt',
        title: 'Shortcut',
        mimeType: 'application/vnd.google-apps.shortcut',
        parentId: '1FolderAbCdEfGhIjKlMnOpQrStUv',
        shortcutDetails: { targetId: '1ExternalAbCdEfGhIjKlMnOpQrSt' },
      },
    );
    db = openDatabase(':memory:');
    db.insert(schema.users)
      .values({ id: userId, email: 'user@example.com', passwordHash: 'test', createdAt: now() })
      .run();
    vault = new TokenVault(db, loadVaultKeyring({ databasePath: ':memory:' }));
  });

  afterEach(async () => {
    db?.$client.close();
    await google?.close();
  });

  function seed(adapterId = 'gdrive', expiresAt = now() - 1) {
    const tokens = google.issueTokens();
    vault.saveCredentials(
      userId,
      adapterId,
      {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt,
        scope: `${DRIVE_READONLY_SCOPE} openid`,
        mcpEndpoint: google.mcpUrl,
        resource: null,
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        revocationEndpoint: 'https://oauth2.googleapis.com/revoke',
        client: {
          clientId: google.clientId,
          clientSecret: google.clientSecret,
          authMethod: 'client_secret_post',
        },
        accountKeyHash: fingerprint,
      },
      now(),
    );
    return tokens;
  }
  function invoker(
    adapter = gdriveAdapter,
    extraHeadersByAdapter: Record<string, Record<string, string>> = {
      gdrive: { 'x-goog-user-project': QUOTA_PROJECT },
    },
  ) {
    const transport = new UpstreamTransport({
      vault,
      now,
      fetch: google.fetch,
      extraHeadersByAdapter,
    });
    return transport.scopedInvoker({ userId, adapter, allowedActions: ['read'] });
  }
  const fileId = '1DocAbCdEfGhIjKlMnOpQrStUvWxYz';

  it('shares one refresh without resource, keeps the refresh token and fingerprint, and sends the quota header', async () => {
    const tokens = seed();
    google.refreshGate = google.gate();
    const scoped = invoker();
    const calls = Array.from({ length: 10 }, () =>
      scoped.invoke('read_file_content', { fileId, includeComments: false }),
    );
    await vi.waitFor(() => expect(google.counts.refresh).toBe(1), { interval: 5 });
    google.refreshGate.release();
    const results = await Promise.all(calls);
    for (const result of results) {
      expect(result).toMatchObject({
        structuredContent: { fileContent: '# Quarterly\nBody' },
      });
      expect(JSON.stringify(result)).not.toContain('secret comment');
    }
    expect(google.counts.refresh).toBe(1);
    expect(google.counts.toolCalls).toBe(10);
    const refresh = google.tokenRequests.at(-1);
    expect(Object.fromEntries(refresh?.params ?? [])).toEqual({
      grant_type: 'refresh_token',
      refresh_token: tokens.refreshToken,
      client_id: google.clientId,
      client_secret: google.clientSecret,
    });
    expect(refresh?.headers.get('authorization')).toBeNull();
    expect(refresh?.headers.get('x-goog-user-project')).toBeNull();

    const stored = vault.loadCredentials(userId, 'gdrive');
    expect(stored?.status).toBe('active');
    expect(stored?.credentials.refreshToken).toBe(tokens.refreshToken);
    expect(stored?.credentials.accountKeyHash).toBe(fingerprint);
    expect(stored?.credentials.resource).toBeNull();
    expect(stored?.credentials.accessToken).not.toBe(tokens.accessToken);
    expect(google.toolCalls.map(({ token }) => token)).toEqual(
      Array(10).fill(stored?.credentials.accessToken),
    );
    expect(new Set(google.mcpRequests.map(({ method }) => method))).toEqual(
      new Set(['initialize', 'notifications/initialized', 'tools/call']),
    );
    for (const { headers } of google.mcpRequests) {
      expect(headers.get('x-goog-user-project')).toBe(QUOTA_PROJECT);
      expect(headers.get('authorization')).toBe(`Bearer ${stored?.credentials.accessToken}`);
    }
  });

  it('refreshes on HTTP 401 and keeps the extra header on the retry', async () => {
    seed('gdrive', now() + 3_600_000);
    google.expireAccessTokens();
    await expect(invoker().invoke('get_file_metadata', { fileId })).resolves.toMatchObject({
      structuredContent: { id: fileId, sharedDriveId: '0AbCdEfGhIjKlUk9PVA' },
    });
    expect(google.counts.refresh).toBe(1);
    expect(google.counts.toolCalls).toBe(1);
    expect(google.mcpRequests.length).toBeGreaterThanOrEqual(4);
    for (const { headers } of google.mcpRequests) {
      expect(headers.get('x-goog-user-project')).toBe(QUOTA_PROJECT);
    }
  });

  it('applies extra headers only to their adapter and copies them at construction', async () => {
    seed('gdrive', now() + 3_600_000);
    seed('other', now() + 3_600_000);
    const headers: Record<string, Record<string, string>> = {
      gdrive: { 'X-Goog-User-Project': QUOTA_PROJECT },
    };
    const transport = new UpstreamTransport({
      vault,
      now,
      fetch: google.fetch,
      extraHeadersByAdapter: headers,
    });
    (headers.gdrive as Record<string, string>)['X-Goog-User-Project'] = 'mutated';
    headers.other = { 'x-goog-user-project': 'injected' };
    await transport
      .scopedInvoker({ userId, adapter: gdriveAdapter, allowedActions: ['read'] })
      .invoke('get_file_metadata', { fileId });
    const gdriveRequests = google.mcpRequests.splice(0);
    await transport
      .scopedInvoker({ userId, adapter: otherAdapter, allowedActions: ['read'] })
      .invoke('get_file_metadata', { fileId });
    expect(gdriveRequests.map(({ headers }) => headers.get('x-goog-user-project'))).toEqual(
      Array(3).fill(QUOTA_PROJECT),
    );
    expect(google.mcpRequests.map(({ headers }) => headers.get('x-goog-user-project'))).toEqual(
      Array(3).fill(null),
    );
  });

  it('refuses invalid extra headers and protected header overrides', () => {
    const build = (headers: Record<string, string>) => () =>
      new UpstreamTransport({ vault, extraHeadersByAdapter: { gdrive: headers } });
    for (const name of [
      'Authorization',
      'authorization',
      'AUTHORIZATION',
      'Content-Type',
      'content-TYPE',
      'Accept',
      'MCP-Protocol-Version',
      'mcp-protocol-version',
      'Mcp-Session-Id',
      'MCP-SESSION-ID',
      'Host',
      'Cookie',
    ]) {
      expect(build({ [name]: 'override' }), name).toThrow('Invalid upstream extra header');
    }
    for (const name of ['', 'bad name', 'x-a\r\nx-b', 'x:y', 'x\u0000', 'é', '\tx']) {
      expect(build({ [name]: 'value' }), JSON.stringify(name)).toThrow(
        'Invalid upstream extra header',
      );
    }
    for (const value of [
      '',
      'a\r\nInjected: 1',
      'a\nb',
      'a\u0000',
      'a\u007f',
      '\tproject',
      ' project',
      'project ',
      'é',
    ]) {
      expect(build({ 'x-goog-user-project': value }), JSON.stringify(value)).toThrow(
        'Invalid upstream extra header',
      );
    }
    expect(build({ 'x-goog-user-project': 1 as unknown as string })).toThrow();
    expect(build({ 'X-Goog-User-Project': 'a', 'x-goog-user-project': 'b' })).toThrow();
    expect(build({ 'x-goog-user-project': QUOTA_PROJECT })).not.toThrow();
  });

  it('marks invalid_grant as reauth_required for every waiter without calling tools', async () => {
    const tokens = seed();
    google.refreshFailure = 'invalid_grant';
    const scoped = invoker();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => scoped.invoke('get_file_metadata', { fileId })),
    );
    for (const result of results) {
      expect(result).toMatchObject({ status: 'rejected', reason: { code: 'REAUTH_REQUIRED' } });
      if (result.status !== 'rejected') throw new Error('Expected rejection');
      const text = JSON.stringify(result.reason) + String(result.reason);
      for (const secret of [tokens.accessToken, tokens.refreshToken, google.clientSecret]) {
        expect(text).not.toContain(secret);
      }
    }
    expect(google.counts.refresh).toBe(1);
    expect(google.counts.toolCalls).toBe(0);
    expect(vault.loadCredentials(userId, 'gdrive')?.status).toBe('reauth_required');
  });

  it('enforces the allowlist before reading credentials or making requests', async () => {
    seed();
    const load = vi.spyOn(vault, 'loadCredentials');
    const fetch = vi.fn(google.fetch);
    const transport = new UpstreamTransport({ vault, now, fetch });
    const scoped = transport.scopedInvoker({
      userId,
      adapter: gdriveAdapter,
      allowedActions: ['read'],
    });
    for (const [name, args] of [
      ['create_file', {}],
      ['delete_file', {}],
      ['list_comments', {}],
      ['SEARCH_FILES', {}],
      ['search_files', null],
      ['search_files', []],
      ['search_files', new Map()],
    ] as const) {
      await expect(
        scoped.invoke(name, args as unknown as Record<string, unknown>),
      ).rejects.toMatchObject({ code: 'TOOL_NOT_ALLOWED' });
    }
    expect(load).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['structured', 'text'] as const)(
    'returns published Drive MCP response shapes (%s)',
    async (responseMode) => {
      seed('gdrive', now() + 3_600_000);
      google.responseMode = responseMode;
      const scoped = invoker();
      const parse = (result: unknown) => {
        const record = result as { structuredContent?: unknown; content: { text: string }[] };
        if (responseMode === 'structured') {
          expect(record.structuredContent).toEqual(JSON.parse(record.content[0]?.text ?? ''));
        } else {
          expect(record).not.toHaveProperty('structuredContent');
        }
        return JSON.parse(record.content[0]?.text ?? '');
      };
      expect(parse(await scoped.invoke('get_file_metadata', { fileId }))).toEqual({
        id: fileId,
        title: 'Quarterly',
        mimeType: 'application/vnd.google-apps.document',
        parentId: '1FolderAbCdEfGhIjKlMnOpQrStUv',
        sharedDriveId: '0AbCdEfGhIjKlUk9PVA',
      });
      expect(
        parse(
          await scoped.invoke('get_file_metadata', { fileId: '1ShortcutAbCdEfGhIjKlMnOpQrSt' }),
        ),
      ).toMatchObject({ shortcutDetails: { targetId: '1ExternalAbCdEfGhIjKlMnOpQrSt' } });
      const read = parse(
        await scoped.invoke('read_file_content', { fileId, includeComments: false }),
      );
      expect(read).toEqual({ fileContent: '# Quarterly\nBody' });
      expect(read).not.toHaveProperty('fileId');
      expect(
        parse(
          await scoped.invoke('read_file_content', {
            fileId: '1ImgAbCdEfGhIjKlMnOpQrStUvWxYz',
            includeComments: false,
          }),
        ),
      ).toEqual({ fileContent: '', textFormattingNotSupported: true });
      const query = "'0AbCdEfGhIjKlUk9PVA' in ancestors";
      google.pageSize = 3;
      const first = parse(await scoped.invoke('search_files', { query }));
      expect(first.files).toHaveLength(3);
      expect(first.nextPageToken).toBe('3');
      const second = parse(
        await scoped.invoke('search_files', { query, pageToken: first.nextPageToken }),
      );
      expect(second).not.toHaveProperty('nextPageToken');
      expect([...first.files, ...second.files].map(({ id }: { id: string }) => id).sort()).toEqual(
        [
          '1DocAbCdEfGhIjKlMnOpQrStUvWxYz',
          '1FolderAbCdEfGhIjKlMnOpQrStUv',
          '1ImgAbCdEfGhIjKlMnOpQrStUvWxYz',
          '1ShortcutAbCdEfGhIjKlMnOpQrSt',
        ].sort(),
      );
      expect(google.toolCalls.map(({ name, args }) => [name, args])).toContainEqual([
        'read_file_content',
        { fileId, includeComments: false },
      ]);
      expect(google.toolCalls.at(-1)?.args).toEqual({ query, pageToken: '3' });
      google.toolResult = () => ({ content: [{ type: 'text', text: 'denied' }], isError: true });
      await expect(scoped.invoke('get_file_metadata', { fileId })).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR',
      });
    },
  );
});
